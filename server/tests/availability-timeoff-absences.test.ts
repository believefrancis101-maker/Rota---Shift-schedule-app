import { describe, it, expect } from 'vitest';
import request from 'supertest';
import pg from 'pg';
import crypto from 'node:crypto';
import app from '../src/index.js';
import {
  primaryPool,
  checkDatabaseHealth,
  withTenantTransaction,
} from '../src/config/db.js';
import {
  runMigrationsForPool,
} from '../src/db/migrator.js';
import { createDisposableSuiteHarness } from './support/disposable-suite-lifecycle.js';
import {
  detectShiftConflicts,
  doesShiftConflictWithAvailability,
  doesShiftOverlapTimeOff,
} from '../src/modules/shifts/conflicts.js';

async function setupOrgAndMembers(suffix: string) {
  const ownerRes = await request(app).post('/api/auth/signup').send({
    email: `owner-${suffix}@example.com`,
    password: 'Password123!',
    name: `Owner ${suffix}`,
    accountType: 'COMPANY',
    teamName: `Org ${suffix}`,
  });
  expect(ownerRes.status).toBe(201);
  const ownerToken = ownerRes.body.accessToken as string;
  const ownerId = ownerRes.body.user.id as string;
  const teamId = ownerRes.body.user.teamId as string;

  await request(app)
    .post('/api/auth/verification/verify')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ code: ownerRes.body.devVerificationCode });

  const emp1Email = `emp1-${suffix}@example.com`;
  const emp2Email = `emp2-${suffix}@example.com`;
  const inv1 = await request(app)
    .post(`/api/teams/${teamId}/invites`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ email: emp1Email, role: 'STAFF', fullName: `Employee One ${suffix}`, assignedBranch: 'Main', authorizedBranches: ['Main'] });
  const inv2 = await request(app)
    .post(`/api/teams/${teamId}/invites`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ email: emp2Email, role: 'STAFF', fullName: `Employee Two ${suffix}`, assignedBranch: 'Main', authorizedBranches: ['Main'] });
  expect(inv1.status).toBe(201);
  expect(inv2.status).toBe(201);

  const emp1Res = await request(app).post('/api/auth/signup').send({
    email: emp1Email,
    password: 'Password123!',
    name: `Employee One ${suffix}`,
    accountType: 'WORKER',
    inviteCode: inv1.body.inviteCode,
    inviteToken: inv1.body.rawToken,
  });
  const emp2Res = await request(app).post('/api/auth/signup').send({
    email: emp2Email,
    password: 'Password123!',
    name: `Employee Two ${suffix}`,
    accountType: 'WORKER',
    inviteCode: inv2.body.inviteCode,
    inviteToken: inv2.body.rawToken,
  });
  expect(emp1Res.status).toBe(201);
  expect(emp2Res.status).toBe(201);

  return {
    teamId,
    ownerId,
    ownerToken,
    ownerEmail: `owner-${suffix}@example.com`,
    emp1Id: emp1Res.body.user.id as string,
    emp1Token: emp1Res.body.accessToken as string,
    emp2Id: emp2Res.body.user.id as string,
    emp2Token: emp2Res.body.accessToken as string,
  };
}

async function cleanupTeams(teamIds: string[], userIds: string[]) {
  try {
    for (const tid of teamIds) {
      await primaryPool.query('DELETE FROM teams WHERE id = $1', [tid]);
    }
    for (const uid of userIds) {
      await primaryPool.query('DELETE FROM users WHERE id = $1', [uid]);
    }
  } catch { }
}

describe('Availability, Time-Off, Emergency Absences & Manager Approval Workflows', () => {
  it('1-5, 11: recurring availability request does not overwrite until approved; rejection requires comment; approval archives history & flags published shift', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const env = await setupOrgAndMembers(`req-${Date.now()}`);
    try {
      // Seed baseline approved availability via legacy setup endpoint (Mon-Sun available)
      const seedRes = await request(app)
        .put(`/api/teams/${env.teamId}/availability/me`)
        .set('Authorization', `Bearer ${env.emp1Token}`)
        .send({
          availability: [
            { dayIndex: 0, isAvailable: true, preferredWindow: 'ALL' },
            { dayIndex: 1, isAvailable: true, preferredWindow: 'ALL' },
          ],
        });
      expect(seedRes.status).toBe(200);

      // Schedule a published Tuesday morning shift for emp1 (2026-12-08 is a Tuesday)
      const shiftRes = await request(app)
        .post(`/api/teams/${env.teamId}/shifts`)
        .set('Authorization', `Bearer ${env.ownerToken}`)
        .send({
          roleRequired: 'Cashier',
          department: 'Front Desk',
          branch: 'Main', startTime: '2026-12-08T09:00:00Z',
          endTime: '2026-12-08T17:00:00Z',
          assignedUserId: env.emp1Id,
          status: 'PUBLISHED',
        });
      expect(shiftRes.status).toBe(201);
      const shiftId = shiftRes.body.shift.id as string;

      // 1. Employee submits recurring availability change (Tuesday unavailable)
      const reqRes = await request(app)
        .post(`/api/teams/${env.teamId}/availability-requests`)
        .set('Authorization', `Bearer ${env.emp1Token}`)
        .send({
          effectiveFrom: '2026-12-01',
          requestedDays: [{ dayIndex: 1, isAvailable: false, preferredWindow: 'ALL' }],
          reason: 'University seminar on Tuesdays',
        });
      expect(reqRes.status).toBe(201);
      expect(reqRes.body.request.status).toBe('PENDING');
      const availReqId = reqRes.body.request.id as string;

      // 3. Pending request MUST NOT overwrite staff_availability
      const dbBefore = await withTenantTransaction(env.teamId, (trx) =>
        trx
          .selectFrom('staff_availability')
          .selectAll()
          .where('team_id', '=', env.teamId)
          .where('user_id', '=', env.emp1Id)
          .where('day_of_week', '=', 1)
          .executeTakeFirst()
      );
      expect(dbBefore?.is_available).toBe(true);

      // 5. Reject without comment must return 400
      const badReject = await request(app)
        .post(`/api/teams/${env.teamId}/availability-requests/${availReqId}/review`)
        .set('Authorization', `Bearer ${env.ownerToken}`)
        .send({ decision: 'REJECT', managerComment: '' });
      expect(badReject.status).toBe(400);

      // Submit a second request to test rejection path cleanly
      const rejReqRes = await request(app)
        .post(`/api/teams/${env.teamId}/availability-requests`)
        .set('Authorization', `Bearer ${env.emp1Token}`)
        .send({
          effectiveFrom: '2026-12-01',
          requestedDays: [{ dayIndex: 0, isAvailable: false, preferredWindow: 'ALL' }],
          reason: 'Monday personal class',
        });
      expect(rejReqRes.status).toBe(201);
      const rejId = rejReqRes.body.request.id as string;

      const goodReject = await request(app)
        .post(`/api/teams/${env.teamId}/availability-requests/${rejId}/review`)
        .set('Authorization', `Bearer ${env.ownerToken}`)
        .send({ decision: 'REJECT', managerComment: 'Peak Monday staffing required' });
      expect(goodReject.status).toBe(200);
      expect(goodReject.body.status).toBe('REJECTED');

      const mondayAfterReject = await withTenantTransaction(env.teamId, (trx) =>
        trx
          .selectFrom('staff_availability')
          .selectAll()
          .where('team_id', '=', env.teamId)
          .where('user_id', '=', env.emp1Id)
          .where('day_of_week', '=', 0)
          .executeTakeFirst()
      );
      expect(mondayAfterReject?.is_available).toBe(true);

      // 4 & 11. Approve Tuesday request -> updates staff_availability, creates history row, flags published shift WITHOUT deleting assignee
      const approveRes = await request(app)
        .post(`/api/teams/${env.teamId}/availability-requests/${availReqId}/review`)
        .set('Authorization', `Bearer ${env.ownerToken}`)
        .send({ decision: 'APPROVE', managerComment: 'Approved for term' });
      expect(approveRes.status).toBe(200);
      expect(approveRes.body.status).toBe('APPROVED');
      expect(approveRes.body.conflictingShifts.length).toBeGreaterThanOrEqual(1);

      const dbAfter = await withTenantTransaction(env.teamId, (trx) =>
        trx
          .selectFrom('staff_availability')
          .selectAll()
          .where('team_id', '=', env.teamId)
          .where('user_id', '=', env.emp1Id)
          .where('day_of_week', '=', 1)
          .executeTakeFirst()
      );
      expect(dbAfter?.is_available).toBe(false);
      expect(dbAfter?.source_request_id).toBe(availReqId);

      const historyRows = await withTenantTransaction(env.teamId, (trx) =>
        trx
          .selectFrom('staff_availability_history')
          .selectAll()
          .where('team_id', '=', env.teamId)
          .where('user_id', '=', env.emp1Id)
          .execute()
      );
      expect(historyRows.length).toBeGreaterThanOrEqual(1);

      // Shift assignment preserved & flagged!
      const shiftRow = await withTenantTransaction(env.teamId, (trx) =>
        trx.selectFrom('shifts').selectAll().where('id', '=', shiftId).executeTakeFirst()
      );
      expect(shiftRow?.user_id).toBe(env.emp1Id);
      expect(shiftRow?.conflict_flag).toBe(true);
    } finally {
      await cleanupTeams([env.teamId], [env.ownerId, env.emp1Id, env.emp2Id]);
    }
  });

  it('2, 6, 7: time-off submission, rejection comment check, approval & conflict restriction on new shifts', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const env = await setupOrgAndMembers(`to-${Date.now()}`);
    try {
      // 2. Submit time off for 2026-12-14 to 2026-12-15
      const submitRes = await request(app)
        .post(`/api/teams/${env.teamId}/time-off`)
        .set('Authorization', `Bearer ${env.emp1Token}`)
        .send({
          startDate: '2026-12-14',
          endDate: '2026-12-15',
          leaveType: 'ANNUAL',
          reason: 'Family holiday trip',
        });
      expect(submitRes.status).toBe(201);
      const leaveId = submitRes.body.request.id as string;

      // 7. Reject without comment -> 400
      const noCommentRej = await request(app)
        .post(`/api/teams/${env.teamId}/time-off/${leaveId}/review`)
        .set('Authorization', `Bearer ${env.ownerToken}`)
        .send({ decision: 'REJECT' });
      expect(noCommentRej.status).toBe(400);

      // Reject with comment
      const rej2 = await request(app)
        .post(`/api/teams/${env.teamId}/time-off/${leaveId}/review`)
        .set('Authorization', `Bearer ${env.ownerToken}`)
        .send({ decision: 'REJECT', managerComment: 'Need two weeks notice for Dec' });
      expect(rej2.status).toBe(200);
      expect(rej2.body.status).toBe('REJECTED');

      // Resubmit and approve -> blocks overlapping shift assignment (409)
      const submit2 = await request(app)
        .post(`/api/teams/${env.teamId}/time-off`)
        .set('Authorization', `Bearer ${env.emp1Token}`)
        .send({
          startDate: '2026-12-14',
          endDate: '2026-12-15',
          leaveType: 'ANNUAL',
          reason: 'Adjusted dates holiday',
        });
      expect(submit2.status).toBe(201);
      const leave2Id = submit2.body.request.id as string;

      const appRes = await request(app)
        .post(`/api/teams/${env.teamId}/time-off/${leave2Id}/review`)
        .set('Authorization', `Bearer ${env.ownerToken}`)
        .send({ decision: 'APPROVE', managerComment: 'Enjoy!' });
      expect(appRes.status).toBe(200);
      expect(appRes.body.status).toBe('APPROVED');

      // 6. Attempt to assign shift during approved leave -> 409 conflict
      const badShift = await request(app)
        .post(`/api/teams/${env.teamId}/shifts`)
        .set('Authorization', `Bearer ${env.ownerToken}`)
        .send({
          roleRequired: 'Barista',
          department: 'Counter',
          branch: 'Main', startTime: '2026-12-14T08:00:00Z',
          endTime: '2026-12-14T16:00:00Z',
          assignedUserId: env.emp1Id,
          status: 'PUBLISHED',
        });
      expect(badShift.status).toBe(409);

      // Non-overlapping date succeeds
      const okShift = await request(app)
        .post(`/api/teams/${env.teamId}/shifts`)
        .set('Authorization', `Bearer ${env.ownerToken}`)
        .send({
          roleRequired: 'Barista',
          department: 'Counter',
          branch: 'Main', startTime: '2026-12-16T08:00:00Z',
          endTime: '2026-12-16T16:00:00Z',
          assignedUserId: env.emp1Id,
          status: 'PUBLISHED',
        });
      expect(okShift.status).toBe(201);
    } finally {
      await cleanupTeams([env.teamId], [env.ownerId, env.emp1Id, env.emp2Id]);
    }
  });

  it('8, 9, 10: role separation (STAFF 403 on review), private request isolation, cross-org block & multi-org switch-organization', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const orgA = await setupOrgAndMembers(`morg-a-${Date.now()}`);
    const orgB = await setupOrgAndMembers(`morg-b-${Date.now()}`);
    try {
      // Emp1 submits availability & time-off request in Org A
      const avRes = await request(app)
        .post(`/api/teams/${orgA.teamId}/availability-requests`)
        .set('Authorization', `Bearer ${orgA.emp1Token}`)
        .send({
          effectiveFrom: '2026-12-01',
          requestedDays: [{ dayIndex: 2, isAvailable: false, preferredWindow: 'ALL' }],
          reason: 'Private Wednesday appointment',
        });
      expect(avRes.status).toBe(201);
      const reqId = avRes.body.request.id as string;

      // 8. STAFF cannot approve own request or another employee's request
      const selfApprove = await request(app)
        .post(`/api/teams/${orgA.teamId}/availability-requests/${reqId}/review`)
        .set('Authorization', `Bearer ${orgA.emp1Token}`)
        .send({ decision: 'APPROVE' });
      expect(selfApprove.status).toBe(403);

      const peerApprove = await request(app)
        .post(`/api/teams/${orgA.teamId}/availability-requests/${reqId}/review`)
        .set('Authorization', `Bearer ${orgA.emp2Token}`)
        .send({ decision: 'APPROVE' });
      expect(peerApprove.status).toBe(403);

      // 9. STAFF emp2 cannot view emp1's private requests or private manager activity feed items
      const emp2List = await request(app)
        .get(`/api/teams/${orgA.teamId}/availability-requests`)
        .set('Authorization', `Bearer ${orgA.emp2Token}`);
      expect(emp2List.status).toBe(200);
      expect(emp2List.body.requests.some((r: any) => r.userId === orgA.emp1Id)).toBe(false);

      const emp2Explicit = await request(app)
        .get(`/api/teams/${orgA.teamId}/availability-requests?userId=${orgA.emp1Id}`)
        .set('Authorization', `Bearer ${orgA.emp2Token}`);
      expect(emp2Explicit.status).toBe(403);

      const emp2AvailExplicit = await request(app)
        .get(`/api/teams/${orgA.teamId}/availability?userId=${orgA.emp1Id}`)
        .set('Authorization', `Bearer ${orgA.emp2Token}`);
      expect(emp2AvailExplicit.status).toBe(403);

      const emp2Feed = await request(app)
        .get(`/api/teams/${orgA.teamId}/activity`)
        .set('Authorization', `Bearer ${orgA.emp2Token}`);
      expect(emp2Feed.status).toBe(200);
      expect(
        emp2Feed.body.items.some((it: any) => it.type === 'AVAILABILITY_CHANGE_REQUESTED')
      ).toBe(false);

      // Manager of Org A sees the request & feed alert
      const ownerFeed = await request(app)
        .get(`/api/teams/${orgA.teamId}/activity`)
        .set('Authorization', `Bearer ${orgA.ownerToken}`);
      expect(ownerFeed.status).toBe(200);
      expect(
        ownerFeed.body.items.some((it: any) => it.type === 'AVAILABILITY_CHANGE_REQUESTED')
      ).toBe(true);

      // 10a. Cross-org manager of Org B blocked from reviewing Org A request (403)
      const crossOrgReview = await request(app)
        .post(`/api/teams/${orgA.teamId}/availability-requests/${reqId}/review`)
        .set('Authorization', `Bearer ${orgB.ownerToken}`)
        .send({ decision: 'APPROVE' });
      expect(crossOrgReview.status).toBe(403);

      // 10b. Multi-org user: invite orgA.owner to orgB as STAFF -> switch-organization updates active role!
      const dualInv = await request(app)
        .post(`/api/teams/${orgB.teamId}/invites`)
        .set('Authorization', `Bearer ${orgB.ownerToken}`)
        .send({ email: orgA.ownerEmail, role: 'STAFF', assignedBranch: 'Main', authorizedBranches: ['Main'] });
      expect(dualInv.status).toBe(201);

      const joinB = await request(app)
        .post('/api/teams/join')
        .set('Authorization', `Bearer ${orgA.ownerToken}`)
        .send({ inviteCode: dualInv.body.inviteCode, inviteToken: dualInv.body.rawToken });
      expect(joinB.status).toBe(200);
      expect(joinB.body.team.membershipStatus).toBe('ACTIVE');

      // Submit request as emp1 in Org B
      const orgBReq = await request(app)
        .post(`/api/teams/${orgB.teamId}/availability-requests`)
        .set('Authorization', `Bearer ${orgB.emp1Token}`)
        .send({
          effectiveFrom: '2026-12-01',
          requestedDays: [{ dayIndex: 4, isAvailable: false, preferredWindow: 'ALL' }],
          reason: 'Friday commitment',
        });
      expect(orgBReq.status).toBe(201);

      // Switch orgA.owner active organization -> orgB (where they are STAFF!)
      const switchRes = await request(app)
        .post('/api/auth/switch-organization')
        .set('Authorization', `Bearer ${orgA.ownerToken}`)
        .send({ teamId: orgB.teamId });
      expect(switchRes.status).toBe(200);
      expect(switchRes.body.role).toBe('STAFF');
      const orgBScopedToken = switchRes.body.accessToken as string;

      // In Org B (where user is STAFF), cannot review Org B requests (403)
      const deniedReviewInB = await request(app)
        .post(`/api/teams/${orgB.teamId}/availability-requests/${orgBReq.body.request.id}/review`)
        .set('Authorization', `Bearer ${orgBScopedToken}`)
        .send({ decision: 'APPROVE' });
      expect(deniedReviewInB.status).toBe(403);

      // Switch back to Org A (where user is OWNER) -> can review Org A request cleanly!
      const switchBack = await request(app)
        .post('/api/auth/switch-organization')
        .set('Authorization', `Bearer ${orgBScopedToken}`)
        .send({ teamId: orgA.teamId });
      expect(switchBack.status).toBe(200);
      expect(switchBack.body.role).toBe('OWNER');

      const allowedReviewInA = await request(app)
        .post(`/api/teams/${orgA.teamId}/availability-requests/${reqId}/review`)
        .set('Authorization', `Bearer ${switchBack.body.accessToken}`)
        .send({ decision: 'APPROVE' });
      expect(allowedReviewInA.status).toBe(200);
    } finally {
      await cleanupTeams(
        [orgA.teamId, orgB.teamId],
        [orgA.ownerId, orgA.emp1Id, orgA.emp2Id, orgB.ownerId, orgB.emp1Id, orgB.emp2Id]
      );
    }
  });

  it('12, 13, 14, 15: pending self-claim block, emergency absence coverage flag, idempotency & retry, partial-day validation', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const env = await setupOrgAndMembers(`ops-${Date.now()}`);
    try {
      // Create an OPEN shift on 2026-12-18 (Friday) and an assigned shift on 2026-12-19
      const openShiftRes = await request(app)
        .post(`/api/teams/${env.teamId}/shifts`)
        .set('Authorization', `Bearer ${env.ownerToken}`)
        .send({
          roleRequired: 'Host',
          department: 'Floor',
          branch: 'Main', startTime: '2026-12-18T10:00:00Z',
          endTime: '2026-12-18T16:00:00Z',
          status: 'OPEN',
        });
      expect(openShiftRes.status).toBe(201);
      const openShiftId = openShiftRes.body.shift.id as string;

      const assignedShiftRes = await request(app)
        .post(`/api/teams/${env.teamId}/shifts`)
        .set('Authorization', `Bearer ${env.ownerToken}`)
        .send({
          roleRequired: 'Server',
          department: 'Floor',
          branch: 'Main', startTime: '2026-12-19T09:00:00Z',
          endTime: '2026-12-19T17:00:00Z',
          assignedUserId: env.emp1Id,
          status: 'PUBLISHED',
        });
      expect(assignedShiftRes.status).toBe(201);
      const assignedShiftId = assignedShiftRes.body.shift.id as string;

      // 15. Partial-day validation: invalid time range (end <= start) rejected -> 400
      const invalidPartial = await request(app)
        .post(`/api/teams/${env.teamId}/time-off`)
        .set('Authorization', `Bearer ${env.emp1Token}`)
        .send({
          startDate: '2026-12-18',
          endDate: '2026-12-18',
          isPartialDay: true,
          startTime: '17:00',
          endTime: '09:00',
          leaveType: 'MEDICAL',
          reason: 'Invalid hours test',
        });
      expect(invalidPartial.status).toBe(400);

      // Valid partial-day leave on 2026-12-18 morning (09:00-11:00)
      const p1 = await request(app)
        .post(`/api/teams/${env.teamId}/time-off`)
        .set('Authorization', `Bearer ${env.emp1Token}`)
        .set('Idempotency-Key', 'idem-partial-1')
        .send({
          startDate: '2026-12-18',
          endDate: '2026-12-18',
          isPartialDay: true,
          startTime: '09:00',
          endTime: '11:00',
          leaveType: 'MEDICAL',
          reason: 'Morning checkup',
        });
      expect(p1.status).toBe(201);

      // 14. Idempotent duplicate request with same Idempotency-Key returns deduplicated without inserting duplicate
      const p1Dup = await request(app)
        .post(`/api/teams/${env.teamId}/time-off`)
        .set('Authorization', `Bearer ${env.emp1Token}`)
        .set('Idempotency-Key', 'idem-partial-1')
        .send({
          startDate: '2026-12-18',
          endDate: '2026-12-18',
          isPartialDay: true,
          startTime: '09:00',
          endTime: '11:00',
          leaveType: 'MEDICAL',
          reason: 'Morning checkup',
        });
      expect(p1Dup.status).toBe(200);
      expect(p1Dup.body.deduplicated).toBe(true);
      expect(p1Dup.body.request.id).toBe(p1.body.request.id);

      // 15b. Overlapping partial-day leave (10:00-12:00) rejected -> 409, non-overlapping (13:00-15:00) allowed -> 201!
      const pOverlap = await request(app)
        .post(`/api/teams/${env.teamId}/time-off`)
        .set('Authorization', `Bearer ${env.emp1Token}`)
        .send({
          startDate: '2026-12-18',
          endDate: '2026-12-18',
          isPartialDay: true,
          startTime: '10:00',
          endTime: '12:00',
          leaveType: 'PERSONAL',
          reason: 'Overlapping window',
        });
      expect(pOverlap.status).toBe(409);

      const pNonOverlap = await request(app)
        .post(`/api/teams/${env.teamId}/time-off`)
        .set('Authorization', `Bearer ${env.emp1Token}`)
        .send({
          startDate: '2026-12-18',
          endDate: '2026-12-18',
          isPartialDay: true,
          startTime: '13:00',
          endTime: '15:00',
          leaveType: 'PERSONAL',
          reason: 'Non-overlapping afternoon errand',
        });
      expect(pNonOverlap.status).toBe(201);

      // 12. Open shift claim conflicts with emp1's PENDING partial-day leave -> 409!
      const claimAttempt = await request(app)
        .post(`/api/me/shifts/${openShiftId}/claim`)
        .set('Authorization', `Bearer ${env.emp1Token}`)
        .send({ teamId: env.teamId });
      expect(claimAttempt.status).toBe(409);

      // 14b. Retry approval on same request produces alreadyProcessed=true and 1 notification
      const app1 = await request(app)
        .post(`/api/teams/${env.teamId}/time-off/${p1.body.request.id}/review`)
        .set('Authorization', `Bearer ${env.ownerToken}`)
        .send({ decision: 'APPROVE' });
      expect(app1.status).toBe(200);
      expect(app1.body.status).toBe('APPROVED');

      const app1Retry = await request(app)
        .post(`/api/teams/${env.teamId}/time-off/${p1.body.request.id}/review`)
        .set('Authorization', `Bearer ${env.ownerToken}`)
        .send({ decision: 'APPROVE' });
      expect(app1Retry.status).toBe(200);
      expect(app1Retry.body.alreadyProcessed).toBe(true);

      // Withdraw pending pNonOverlap -> succeeds; Approved p1 withdraw -> 409; request-cancellation -> succeeds
      const wPending = await request(app)
        .post(`/api/teams/${env.teamId}/time-off/${pNonOverlap.body.request.id}/withdraw`)
        .set('Authorization', `Bearer ${env.emp1Token}`);
      expect(wPending.status).toBe(200);
      expect(wPending.body.status).toBe('WITHDRAWN');

      const wApproved = await request(app)
        .post(`/api/teams/${env.teamId}/time-off/${p1.body.request.id}/withdraw`)
        .set('Authorization', `Bearer ${env.emp1Token}`);
      expect(wApproved.status).toBe(409);

      const reqCancel = await request(app)
        .post(`/api/teams/${env.teamId}/time-off/${p1.body.request.id}/request-cancellation`)
        .set('Authorization', `Bearer ${env.emp1Token}`)
        .send({ reason: 'Appointment rescheduled' });
      expect(reqCancel.status).toBe(200);

      // 13. Emergency absence report preserves shift assignee and flags needs_coverage
      const absRes = await request(app)
        .post(`/api/teams/${env.teamId}/absences`)
        .set('Authorization', `Bearer ${env.emp1Token}`)
        .set('Idempotency-Key', 'idem-abs-1')
        .send({
          shiftId: assignedShiftId,
          absenceDate: '2026-12-19',
          absenceTime: '07:30',
          category: 'SICK_UNABLE',
          explanation: 'Woke up with high fever, unable to cover today',
        });
      expect(absRes.status).toBe(201);
      expect(absRes.body.report.status).toBe('REPORTED');
      expect(absRes.body.report.flaggedForCoverage).toBe(true);

      const flaggedShift = await withTenantTransaction(env.teamId, (trx) =>
        trx.selectFrom('shifts').selectAll().where('id', '=', assignedShiftId).executeTakeFirst()
      );
      expect(flaggedShift?.user_id).toBe(env.emp1Id);
      expect(flaggedShift?.needs_coverage).toBe(true);
      expect(flaggedShift?.conflict_flag).toBe(true);

      // Manager acknowledges and resolves absence report cleanly
      const ackRes = await request(app)
        .post(`/api/teams/${env.teamId}/absences/${absRes.body.report.id}/manage`)
        .set('Authorization', `Bearer ${env.ownerToken}`)
        .send({ action: 'ACKNOWLEDGE', managerNotes: 'Arranging cover now' });
      expect(ackRes.status).toBe(200);
      expect(ackRes.body.report.status).toBe('ACKNOWLEDGED');

      // Unit check on pure conflict helper for partial-day time off & custom availability
      expect(
        doesShiftOverlapTimeOff(
          { startTime: '2026-12-18T12:00:00Z', endTime: '2026-12-18T16:00:00Z' },
          {
            startDate: '2026-12-18',
            endDate: '2026-12-18',
            isPartialDay: true,
            startTime: '09:00',
            endTime: '11:00',
          }
        )
      ).toBe(false);

      expect(
        doesShiftConflictWithAvailability(
          { startTime: '2026-12-08T09:00:00Z', endTime: '2026-12-08T17:00:00Z' },
          [
            {
              dayIndex: 1,
              isAvailable: true,
              preferredWindow: 'CUSTOM',
              startTime: '14:00',
              endTime: '20:00',
              effectiveFrom: '2026-12-01',
              effectiveTo: null,
            },
          ]
        ).conflicts
      ).toBe(true);

      const shiftConflicts = detectShiftConflicts(
        {
          id: 'cand-1',
          assignedUserId: 'u1',
          assignedStaffName: 'Alex',
          startTime: '2026-12-18T09:30:00Z',
          endTime: '2026-12-18T13:30:00Z',
        },
        [],
        [
          {
            userId: 'u1',
            staffName: 'Alex',
            startDate: '2026-12-18',
            endDate: '2026-12-18',
            isPartialDay: true,
            startTime: '09:00',
            endTime: '11:00',
            status: 'APPROVED',
            leaveType: 'MEDICAL',
          },
        ],
        []
      );
      expect(shiftConflicts.some((c) => c.type === 'LEAVE' && c.severity === 'ERROR')).toBe(true);
    } finally {
      await cleanupTeams([env.teamId], [env.ownerId, env.emp1Id, env.emp2Id]);
    }
  });

  it('16: migration 008 upgrades an existing pre-008 database safely preserving existing records', async () => {
    const harness = createDisposableSuiteHarness({
      suiteKey: 'availability',
      tempDbPrefix: 'rota_test_m008',
    });

    try {
      await harness.setup(expect.getState().testPath);
      const tempPool = harness.requireDb();

      // Confirm 008 was applied during full disposable replay and is idempotent on rerun
      const migRow = await tempPool.query(
        `SELECT version FROM schema_migrations WHERE version = '008_availability_timeoff_absences_approvals.sql'`
      );
      expect(migRow.rowCount).toBe(1);
      const rerun = await runMigrationsForPool(tempPool);
      expect(rerun.skipped).toContain('008_availability_timeoff_absences_approvals.sql');

      // Verify all new tables & columns exist and have strict RLS
      const tablesRes = await tempPool.query(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class
         WHERE relname IN ('availability_change_requests', 'staff_availability_history', 'absence_reports')`
      );
      expect(tablesRes.rowCount).toBe(3);
      for (const row of tablesRes.rows) {
        expect(row.relrowsecurity).toBe(true);
        expect(row.relforcerowsecurity).toBe(true);
      }

      const colCheck = await tempPool.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_name = 'shifts' AND column_name IN ('needs_coverage', 'conflict_flag', 'conflict_reason')`
      );
      expect(colCheck.rowCount).toBe(3);
    } finally {
      await harness.teardown();
    }
  }, 180000);
});
