import { describe, it, expect } from 'vitest';
import request from 'supertest';
import pg from 'pg';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import app from '../src/index.js';
import {
  primaryPool,
  checkDatabaseHealth,
  withTenantTransaction,
} from '../src/config/db.js';
import {
  getMigrationConnectionStrings,
  runMigrationsForPool,
} from '../src/db/migrator.js';

const resolveMig = (name: string) => {
  const a = path.resolve(process.cwd(), 'src/db/migrations', name);
  if (fs.existsSync(a)) return a;
  return path.resolve(process.cwd(), 'server/src/db/migrations', name);
};
describe('Phase 1 Targeted MVP Hardening (Multi-Org Accounts, Seats, Assignees & Branch Integrity)', () => {
  it('1. isolates staff_availability per (team_id, user_id, day_of_week) for multi-organization workers', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ts = Date.now();
    const orgA = await request(app).post('/api/auth/signup').send({
      email: `owner-avail-a-${ts}@example.com`,
      password: 'Password123!',
      name: 'Owner Avail A',
      accountType: 'COMPANY',
      teamName: 'Company Alpha',
    });
    const orgB = await request(app).post('/api/auth/signup').send({
      email: `owner-avail-b-${ts}@example.com`,
      password: 'Password123!',
      name: 'Owner Avail B',
      accountType: 'COMPANY',
      teamName: 'Company Beta',
    });
    const orgC = await request(app).post('/api/auth/signup').send({
      email: `owner-avail-c-${ts}@example.com`,
      password: 'Password123!',
      name: 'Owner Avail C',
      accountType: 'COMPANY',
      teamName: 'Company Gamma',
    });

    const teamA = orgA.body.user.teamId as string;
    const teamB = orgB.body.user.teamId as string;
    const teamC = orgC.body.user.teamId as string;

    await request(app)
      .post('/api/auth/verification/verify')
      .set('Authorization', `Bearer ${orgA.body.accessToken}`)
      .send({ code: orgA.body.devVerificationCode });
    await request(app)
      .post('/api/auth/verification/verify')
      .set('Authorization', `Bearer ${orgB.body.accessToken}`)
      .send({ code: orgB.body.devVerificationCode });

    const johnEmail = `john.multiorg.${ts}@example.com`;
    // Invite John to Company A as MANAGER and Company B as STAFF
    const invA = await request(app)
      .post(`/api/teams/${teamA}/invites`)
      .set('Authorization', `Bearer ${orgA.body.accessToken}`)
      .send({ email: johnEmail, role: 'MANAGER', fullName: 'John Multi' });
    const invB = await request(app)
      .post(`/api/teams/${teamB}/invites`)
      .set('Authorization', `Bearer ${orgB.body.accessToken}`)
      .send({ email: johnEmail, role: 'STAFF', assignedBranch: 'Main', authorizedBranches: ['Main'], fullName: 'John Multi' });
    expect(invA.status).toBe(201);
    expect(invB.status).toBe(201);

    // John signs up once (Company A Manager) and also joins Company B (Staff) with one global account
    const johnSignup = await request(app).post('/api/auth/signup').send({
      email: johnEmail,
      password: 'Password123!',
      name: 'John Multi',
      accountType: 'WORKER',
      inviteCode: invA.body.inviteCode,
      inviteToken: invA.body.rawToken,
    });
    expect(johnSignup.status).toBe(201);
    const johnId = johnSignup.body.user.id as string;
    const johnToken = johnSignup.body.accessToken as string;

    const johnJoinB = await request(app)
      .post('/api/teams/join')
      .set('Authorization', `Bearer ${johnToken}`)
      .send({ inviteCode: invB.body.inviteCode, inviteToken: invB.body.rawToken });
    expect(johnJoinB.status).toBe(200);
    expect(johnJoinB.body.memberships.length).toBe(2);

    try {
      // Set Sunday availability differently in Company A vs Company B
      const saveA = await request(app)
        .put('/api/users/me/availability')
        .set('Authorization', `Bearer ${johnToken}`)
        .send({
          teamId: teamA,
          availability: [{ dayIndex: 6, isAvailable: true, preferredWindow: 'MORNING' }],
        });
      expect(saveA.status).toBe(200);

      const saveB = await request(app)
        .put('/api/users/me/availability')
        .set('Authorization', `Bearer ${johnToken}`)
        .send({
          teamId: teamB,
          availability: [{ dayIndex: 6, isAvailable: false, preferredWindow: 'EVENING' }],
        });
      expect(saveB.status).toBe(200);

      // Setting availability for Org C without membership must fail closed (403)
      const saveC = await request(app)
        .put('/api/users/me/availability')
        .set('Authorization', `Bearer ${johnToken}`)
        .send({
          teamId: teamC,
          availability: [{ dayIndex: 6, isAvailable: true, preferredWindow: 'NIGHT' }],
        });
      expect(saveC.status).toBe(403);

      // Verify Company A and Company B both retained independent availability rows
      const getA = await request(app)
        .get(`/api/teams/${teamA}/availability`)
        .set('Authorization', `Bearer ${orgA.body.accessToken}`);
      const getB = await request(app)
        .get(`/api/teams/${teamB}/availability`)
        .set('Authorization', `Bearer ${orgB.body.accessToken}`);

      expect(getA.status).toBe(200);
      expect(getB.status).toBe(200);
      const johnAvailA = getA.body.availability.find((r: any) => r.userId === johnId && r.dayIndex === 6);
      const johnAvailB = getB.body.availability.find((r: any) => r.userId === johnId && r.dayIndex === 6);
      expect(johnAvailA).toMatchObject({ teamId: teamA, isAvailable: true, preferredWindow: 'MORNING' });
      expect(johnAvailB).toMatchObject({ teamId: teamB, isAvailable: false, preferredWindow: 'EVENING' });
    } finally {
      const adminPool = new pg.Pool({ connectionString: getMigrationConnectionStrings()[0].url, max: 1 });
      await adminPool.query(`DELETE FROM teams WHERE id IN ($1, $2, $3)`, [teamA, teamB, teamC]).catch(() => {});
      await adminPool.query(`DELETE FROM users WHERE id = $1`, [johnId]).catch(() => {});
      await adminPool.end();
    }
  });

  it('2. counts seats from team_memberships (including multi-organization workers) on billing summary & invites', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ts = Date.now();
    const orgA = await request(app).post('/api/auth/signup').send({
      email: `seat-a-${ts}@example.com`,
      password: 'Password123!',
      name: 'Owner SeatA',
      accountType: 'COMPANY',
      teamName: 'Seat Org A',
    });
    const orgB = await request(app).post('/api/auth/signup').send({
      email: `seat-b-${ts}@example.com`,
      password: 'Password123!',
      name: 'Owner SeatB',
      accountType: 'COMPANY',
      teamName: 'Seat Org B',
    });

    const teamA = orgA.body.user.teamId as string;
    const teamB = orgB.body.user.teamId as string;

    await request(app)
      .post('/api/auth/verification/verify')
      .set('Authorization', `Bearer ${orgA.body.accessToken}`)
      .send({ code: orgA.body.devVerificationCode });
    await request(app)
      .post('/api/auth/verification/verify')
      .set('Authorization', `Bearer ${orgB.body.accessToken}`)
      .send({ code: orgB.body.devVerificationCode });

    // Test setup only: apply the STARTER 5-seat cap directly in the database.
    // The legacy billing activation endpoint is disabled and must not be used.
    const setupPool = new pg.Pool({ connectionString: getMigrationConnectionStrings()[0].url, max: 1 });
    try {
      await setupPool.query(
        `UPDATE teams SET plan = 'STARTER', seats_limit = 5, extra_seats = 0, updated_at = NOW() WHERE id = $1`,
        [teamB]
      );
    } finally {
      await setupPool.end().catch(() => {});
    }

    // Worker signs up into Team A first (so users.team_id = teamA) and then joins Team B via team_memberships
    const multiEmail = `multi.seat.${ts}@example.com`;
    const invMultiA = await request(app)
      .post(`/api/teams/${teamA}/invites`)
      .set('Authorization', `Bearer ${orgA.body.accessToken}`)
      .send({ email: multiEmail, role: 'STAFF', fullName: 'Multi Seat Worker' });
    expect(invMultiA.status).toBe(201);
    const workerSignup = await request(app).post('/api/auth/signup').send({
      email: multiEmail,
      password: 'Password123!',
      name: 'Multi Seat Worker',
      accountType: 'WORKER',
      inviteCode: invMultiA.body.inviteCode,
      inviteToken: invMultiA.body.rawToken,
    });
    expect(workerSignup.status).toBe(201);
    const workerId = workerSignup.body.user.id as string;

    // Invite multiEmail to Team B -> active after joining -> users.team_id remains teamA!
    const invMultiB = await request(app)
      .post(`/api/teams/${teamB}/invites`)
      .set('Authorization', `Bearer ${orgB.body.accessToken}`)
      .send({ email: multiEmail, role: 'STAFF', assignedBranch: 'Main', authorizedBranches: ['Main'] });
    expect(invMultiB.status).toBe(201);

    await request(app)
      .post('/api/teams/join')
      .set('Authorization', `Bearer ${workerSignup.body.accessToken}`)
      .send({ inviteCode: invMultiB.body.inviteCode, inviteToken: invMultiB.body.rawToken });

    // Join 3 more workers to Team B via inviteCode so Team B has 5 members total in team_memberships (Owner B + MultiWorker + 3 = 5)
    const extraWorkerIds: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const extraEmail = `extra.seat.${i}.${ts}@example.com`;
      const invExtra = await request(app)
        .post(`/api/teams/${teamB}/invites`)
        .set('Authorization', `Bearer ${orgB.body.accessToken}`)
        .send({ email: extraEmail, role: 'STAFF', fullName: `Extra Worker ${i}` });
      expect(invExtra.status).toBe(201);
      const wRes = await request(app).post('/api/auth/signup').send({
        email: extraEmail,
        password: 'Password123!',
        name: `Extra Worker ${i}`,
        accountType: 'WORKER',
        inviteCode: invExtra.body.inviteCode,
      });
      expect(wRes.status).toBe(201);
      extraWorkerIds.push(wRes.body.user.id);
    }

    try {
      const summary = await request(app)
        .get(`/api/teams/${teamB}/billing/summary`)
        .set('Authorization', `Bearer ${orgB.body.accessToken}`);
      expect(summary.status).toBe(200);
      // Owner B (1 active) + MultiWorker (1 active via team_memberships!) = 2 active, + 3 pending = 5 seats total
      expect(summary.body.activeSeats).toBe(2);
      expect(summary.body.pendingSeats).toBe(3);

      // Approving 1 of the pending workers succeeds (3 active <= 5) with PD-3.0-014 fields
      const approve1 = await request(app)
        .post(`/api/teams/${teamB}/members/${extraWorkerIds[0]}/review`)
        .set('Authorization', `Bearer ${orgB.body.accessToken}`)
        .send({
          decision: 'APPROVE',
          relationshipConfirmed: true,
          relationshipType: 'EMPLOYEE',
          primaryWorkplace: 'Main',
          department: 'Operations',
          role: 'STAFF',
          position: 'Staff Member',
        });
      expect(approve1.status).toBe(200);

      // Trying to invite a 6th seat (Owner+Multi+3 extra = 5 used in team_memberships) is rejected!
      const invite6 = await request(app)
        .post(`/api/teams/${teamB}/invites`)
        .set('Authorization', `Bearer ${orgB.body.accessToken}`)
        .send({ email: `sixth.${ts}@example.com`, role: 'STAFF', assignedBranch: 'Main', authorizedBranches: ['Main'] });
      expect(invite6.status).toBe(403);
      expect(invite6.body.error).toMatch(/seat|capacity|limit|upgrade/i);
    } finally {
      const adminPool = new pg.Pool({ connectionString: getMigrationConnectionStrings()[0].url, max: 1 });
      await adminPool.query(`DELETE FROM teams WHERE id IN ($1, $2)`, [teamA, teamB]).catch(() => {});
      await adminPool
        .query(`DELETE FROM users WHERE id = ANY($1::varchar[])`, [[workerId, ...extraWorkerIds]])
        .catch(() => {});
      await adminPool.end();
    }
  });

  it('3. rejects cross-organization email resolution in resolveTeamAssignee without linking external users', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ts = Date.now();
    const orgA = await request(app).post('/api/auth/signup').send({
      email: `assignee-a-${ts}@example.com`,
      password: 'Password123!',
      name: 'Owner A',
      accountType: 'COMPANY',
      teamName: 'Org Alpha Assign',
    });
    const aliceEmail = `alice.orgb.${ts}@example.com`;
    const orgB = await request(app).post('/api/auth/signup').send({
      email: aliceEmail,
      password: 'Password123!',
      name: 'Alice OrgB',
      accountType: 'COMPANY',
      teamName: 'Org Beta Assign',
    });

    const teamA = orgA.body.user.teamId as string;
    const teamB = orgB.body.user.teamId as string;
    const sStart = new Date(Date.now() + 3600_000).toISOString();
    const sEnd = new Date(Date.now() + 7200_000).toISOString();

    try {
      // Attempting to create shift in Org A with Org B user's email must be rejected (403)
      const crossCreate = await request(app)
        .post(`/api/teams/${teamA}/shifts`)
        .set('Authorization', `Bearer ${orgA.body.accessToken}`)
        .send({
          roleRequired: 'Cashier',
          department: 'Sales',
          invitedEmail: aliceEmail,
          assignedStaffName: 'Alice OrgB',
          branch: 'Main', startTime: sStart,
          endTime: sEnd,
        });
      expect(crossCreate.status).toBe(403);
      expect(crossCreate.body.error).toMatch(/not a valid member/i);

      // Create valid OPEN shift in Org A, then attempt PATCH reassignment to Org B's email -> 403
      const openShift = await request(app)
        .post(`/api/teams/${teamA}/shifts`)
        .set('Authorization', `Bearer ${orgA.body.accessToken}`)
        .send({
          roleRequired: 'Cashier',
          department: 'Sales',
          branch: 'Main', startTime: sStart,
          endTime: sEnd,
          status: 'OPEN',
        });
      expect(openShift.status).toBe(201);

      const crossPatch = await request(app)
        .patch(`/api/teams/${teamA}/shifts/${openShift.body.shift.id}`)
        .set('Authorization', `Bearer ${orgA.body.accessToken}`)
        .send({ invitedEmail: aliceEmail });
      expect(crossPatch.status).toBe(403);
    } finally {
      const adminPool = new pg.Pool({ connectionString: getMigrationConnectionStrings()[0].url, max: 1 });
      await adminPool.query(`DELETE FROM teams WHERE id IN ($1, $2)`, [teamA, teamB]).catch(() => {});
      await adminPool.end();
    }
  });

  it('4 & 5. normalizes branch trigger comparisons case-insensitively, propagates renames without mutating users.location, and blocks unsafe deletes', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ts = Date.now();
    const orgA = await request(app).post('/api/auth/signup').send({
      email: `branch-owner-${ts}@example.com`,
      password: 'Password123!',
      name: 'Branch Owner',
      accountType: 'COMPANY',
      teamName: 'Shoprite Ops',
    });
    const teamA = orgA.body.user.teamId as string;

    await request(app)
      .post('/api/auth/verification/verify')
      .set('Authorization', `Bearer ${orgA.body.accessToken}`)
      .send({ code: orgA.body.devVerificationCode });

    const createdDepts = await request(app)
      .post(`/api/teams/${teamA}/departments/batch`)
      .set('Authorization', `Bearer ${orgA.body.accessToken}`)
      .send({
        departments: [
          { name: 'Ikeja Branch', category: 'Branches' },
          { name: 'Unused Temp Branch', category: 'Branches' },
        ],
      });
    expect(createdDepts.status).toBe(201);
    const ikejaId = createdDepts.body.departments.find((d: any) => d.name === 'Ikeja Branch').id as string;
    const unusedId = createdDepts.body.departments.find((d: any) => d.name === 'Unused Temp Branch').id as string;

    const empEmail = `emp.branch.${ts}@example.com`;
    const empInv = await request(app)
      .post(`/api/teams/${teamA}/invites`)
      .set('Authorization', `Bearer ${orgA.body.accessToken}`)
      .send({
        email: empEmail,
        role: 'STAFF',
        fullName: 'Kemi Staff',
        assignedBranch: 'Ikeja Branch',
      });
    expect(empInv.status).toBe(201);

    const empSignup = await request(app).post('/api/auth/signup').send({
      email: empEmail,
      password: 'Password123!',
      name: 'Kemi Staff',
      accountType: 'WORKER',
      inviteCode: empInv.body.inviteCode,
      inviteToken: empInv.body.rawToken,
    });
    expect(empSignup.status).toBe(201);
    const empId = empSignup.body.user.id as string;
    const empToken = empSignup.body.accessToken as string;

    try {
      // Employee sets personal profile location ("Surulere Home") via PATCH /api/users/me
      const profUpdate = await request(app)
        .patch('/api/users/me')
        .set('Authorization', `Bearer ${empToken}`)
        .send({ location: 'Surulere Personal Home' });
      expect(profUpdate.status).toBe(200);

      // 4. PostgreSQL trigger accepts trimmed case-insensitive branch ("  ikeja branch  ") and preserves display casing
      const sStart = new Date(Date.now() + 3600_000).toISOString();
      const sEnd = new Date(Date.now() + 7200_000).toISOString();
      const ciShiftId = crypto.randomUUID();
      await withTenantTransaction(teamA, (trx) =>
        trx
          .insertInto('shifts')
          .values({
            id: ciShiftId,
            team_id: teamA,
            user_id: empId,
            role_required: 'Cashier',
            department: 'Sales Floor',
            branch: '  ikeja branch  ',
            start_time: new Date(sStart),
            end_time: new Date(sEnd),
            status: 'PUBLISHED',
            updated_at: new Date(),
          })
          .execute()
      );

      // Clock in to record attendance linked to that shift
      const clockRes = await request(app)
        .post(`/api/teams/${teamA}/time-entries/clock-in`)
        .set('Authorization', `Bearer ${empToken}`)
        .send({ shiftId: ciShiftId, locationNote: 'Ikeja Gate 1' });
      expect(clockRes.status).toBe(201);

      // Trigger rejects mismatching branch even with whitespace/case differences
      await expect(
        withTenantTransaction(teamA, (trx) =>
          trx
            .insertInto('shifts')
            .values({
              id: crypto.randomUUID(),
              team_id: teamA,
              user_id: empId,
              role_required: 'Cashier',
              department: 'Sales Floor',
              branch: '  surulere branch  ',
              start_time: new Date(sStart),
              end_time: new Date(sEnd),
              status: 'PUBLISHED',
              updated_at: new Date(),
            })
            .execute()
        )
      ).rejects.toThrow(/not authorized for workplace/i);

      // 5a. Renaming referenced branch transactionally updates shifts + team_memberships without mutating users.location
      const renameRes = await request(app)
        .patch(`/api/teams/${teamA}/departments/${ikejaId}`)
        .set('Authorization', `Bearer ${orgA.body.accessToken}`)
        .send({ name: 'Ikeja Main Flagship' });
      expect(renameRes.status).toBe(200);
      expect(renameRes.body.name).toBe('Ikeja Main Flagship');

      const dbShift = await withTenantTransaction(teamA, (trx) =>
        trx.selectFrom('shifts').select(['branch']).where('id', '=', ciShiftId).executeTakeFirst()
      );
      expect(dbShift?.branch).toBe('Ikeja Main Flagship');

      const memRow = await primaryPool.query(
        `SELECT assigned_branch, authorized_branches FROM team_memberships WHERE team_id = $1 AND user_id = $2`,
        [teamA, empId]
      );
      expect(memRow.rows[0].assigned_branch).toBe('Ikeja Main Flagship');
      expect(memRow.rows[0].authorized_branches).toEqual(['Ikeja Main Flagship']);

      // Personal users.location MUST remain untouched!
      const userLocRes = await primaryPool.query(`SELECT location FROM users WHERE id = $1`, [empId]);
      expect(userLocRes.rows[0].location).toBe('Surulere Personal Home');

      // 5b. Attempting to delete referenced branch fails closed (409) preserving shifts & attendance
      const delReferenced = await request(app)
        .delete(`/api/teams/${teamA}/departments/${ikejaId}`)
        .set('Authorization', `Bearer ${orgA.body.accessToken}`);
      expect(delReferenced.status).toBe(409);

      // 5c. Deleting unreferenced branch succeeds cleanly (200)
      const delUnused = await request(app)
        .delete(`/api/teams/${teamA}/departments/${unusedId}`)
        .set('Authorization', `Bearer ${orgA.body.accessToken}`);
      expect(delUnused.status).toBe(200);

      // 5d. Unscheduled attendance time_entries (shiftId = null, locationNote matching branch) also block delete (409)
      const unscheduledBranchRes = await request(app)
        .post(`/api/teams/${teamA}/departments`)
        .set('Authorization', `Bearer ${orgA.body.accessToken}`)
        .send({ name: 'Lekki Unscheduled Kiosk', category: 'Branches' });
      expect(unscheduledBranchRes.status).toBe(201);
      const lekkiKioskId = unscheduledBranchRes.body.department.id as string;

      const unscheduledClock = await request(app)
        .post(`/api/teams/${teamA}/time-entries/clock-in`)
        .set('Authorization', `Bearer ${empToken}`)
        .send({ locationNote: 'Lekki Unscheduled Kiosk' });
      expect(unscheduledClock.status).toBe(201);

      const delAttendanceBlocked = await request(app)
        .delete(`/api/teams/${teamA}/departments/${lekkiKioskId}`)
        .set('Authorization', `Bearer ${orgA.body.accessToken}`);
      expect(delAttendanceBlocked.status).toBe(409);
    } finally {
      const adminPool = new pg.Pool({ connectionString: getMigrationConnectionStrings()[0].url, max: 1 });
      await adminPool.query(`DELETE FROM teams WHERE id = $1`, [teamA]).catch(() => {});
      await adminPool.query(`DELETE FROM users WHERE id = $1`, [empId]).catch(() => {});
      await adminPool.end();
    }
  });

  it('6. verifies PUT /api/teams/:teamId/availability/me membership isolation and blocks rejected members', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ts = Date.now();
    const orgA = await request(app).post('/api/auth/signup').send({
      email: `avail2-a-${ts}@example.com`,
      password: 'Password123!',
      name: 'Owner Avail2 A',
      accountType: 'COMPANY',
      teamName: 'Avail Two A',
    });
    const orgB = await request(app).post('/api/auth/signup').send({
      email: `avail2-b-${ts}@example.com`,
      password: 'Password123!',
      name: 'Owner Avail2 B',
      accountType: 'COMPANY',
      teamName: 'Avail Two B',
    });
    const teamA = orgA.body.user.teamId as string;
    const teamB = orgB.body.user.teamId as string;

    await request(app)
      .post('/api/auth/verification/verify')
      .set('Authorization', `Bearer ${orgA.body.accessToken}`)
      .send({ code: orgA.body.devVerificationCode });
    const staffEmail = `avail2-staff-${ts}@example.com`;
    const staffInv = await request(app)
      .post(`/api/teams/${teamA}/invites`)
      .set('Authorization', `Bearer ${orgA.body.accessToken}`)
      .send({ email: staffEmail, role: 'STAFF', fullName: 'Rejected Check Staff' });
    expect(staffInv.status).toBe(201);

    const staffRes = await request(app).post('/api/auth/signup').send({
      email: staffEmail,
      password: 'Password123!',
      name: 'Rejected Check Staff',
      accountType: 'WORKER',
      inviteCode: staffInv.body.inviteCode,
    });
    expect(staffRes.status).toBe(201);
    const staffId = staffRes.body.user.id as string;
    const staffToken = staffRes.body.accessToken as string;

    try {
      // Valid team-scoped availability route works cleanly
      const validPut = await request(app)
        .put(`/api/teams/${teamA}/availability/me`)
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ availability: [{ dayIndex: 1, isAvailable: true, preferredWindow: 'MORNING' }] });
      // Stage 3.1: PENDING membership is not ACTIVE - DB-authoritative access requires ACTIVE.
      expect(validPut.status).toBe(403);

      // Activate membership to verify legitimate same-org availability write.
      await primaryPool.query("UPDATE team_memberships SET membership_status='ACTIVE' WHERE team_id=$1 AND user_id=$2", [teamA, staffId]);
      const activePut = await request(app)
        .put(`/api/teams/${teamA}/availability/me`)
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ availability: [{ dayIndex: 1, isAvailable: true, preferredWindow: 'MORNING' }] });
      expect(activePut.status).toBe(200);

      // Cross-org team availability route is rejected (403)
      const crossOrgPut = await request(app)
        .put(`/api/teams/${teamB}/availability/me`)
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ availability: [{ dayIndex: 1, isAvailable: true, preferredWindow: 'EVENING' }] });
      expect(crossOrgPut.status).toBe(403);

      // Once staff is REJECTED in Team A, even PUT /api/users/me/availability with Team A is rejected (403)
      const rejectRes = await request(app)
        .post(`/api/teams/${teamA}/members/${staffId}/review`)
        .set('Authorization', `Bearer ${orgA.body.accessToken}`)
        .send({ decision: 'REJECT' });
      expect(rejectRes.status).toBe(200);

      const postRejectPut = await request(app)
        .put('/api/users/me/availability')
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ availability: [{ dayIndex: 1, isAvailable: false, preferredWindow: 'ALL' }] });
      expect(postRejectPut.status).toBe(403);
    } finally {
      const adminPool = new pg.Pool({ connectionString: getMigrationConnectionStrings()[0].url, max: 1 });
      await adminPool.query(`DELETE FROM teams WHERE id IN ($1, $2)`, [teamA, teamB]).catch(() => {});
      await adminPool.query(`DELETE FROM users WHERE id = $1`, [staffId]).catch(() => {});
      await adminPool.end();
    }
  });

  it('7. preserves existing staff_availability rows when upgrading legacy uq_user_day_avail via 006_mvp_hardening.sql', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const adminUrl = getMigrationConnectionStrings()[0].url;
    const adminPool = new pg.Pool({ connectionString: adminUrl, max: 2 });
    const schemaName = `avail_upgrade_${Date.now()}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rota-mig-006-'));

    try {
      await adminPool.query(`CREATE SCHEMA ${schemaName}`);
      const isolatedPool = new pg.Pool({
        connectionString: adminUrl,
        max: 1,
        options: `-c search_path=${schemaName}`,
      });

      try {
        await isolatedPool.query(`
          CREATE TABLE teams (id VARCHAR(36) PRIMARY KEY, name VARCHAR(255) NOT NULL);
          CREATE TABLE users (id VARCHAR(36) PRIMARY KEY, email VARCHAR(255) NOT NULL);
          CREATE TABLE team_memberships (
            id VARCHAR(36) PRIMARY KEY,
            user_id VARCHAR(36) NOT NULL,
            team_id VARCHAR(36) NOT NULL,
            role VARCHAR(50) NOT NULL,
            membership_status VARCHAR(30) NOT NULL,
            assigned_branch VARCHAR(120),
            authorized_branches TEXT[]
          );
          CREATE TABLE staff_availability (
            id VARCHAR(36) PRIMARY KEY,
            user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            day_of_week INT NOT NULL,
            is_available BOOLEAN NOT NULL DEFAULT TRUE,
            preferred_window VARCHAR(20) NOT NULL DEFAULT 'ALL',
            CONSTRAINT uq_user_day_avail UNIQUE(user_id, day_of_week)
          );
        `);

        const u1 = crypto.randomUUID();
        const t1 = crypto.randomUUID();
        const t2 = crypto.randomUUID();
        await isolatedPool.query(`INSERT INTO teams (id, name) VALUES ($1, 'T1'), ($2, 'T2')`, [t1, t2]);
        await isolatedPool.query(`INSERT INTO users (id, email) VALUES ($1, 'legacy@example.com')`, [u1]);
        // Seed existing pre-upgrade records across teams on different days
        await isolatedPool.query(
          `INSERT INTO staff_availability (id, user_id, team_id, day_of_week, is_available, preferred_window)
           VALUES ($1, $2, $3, 1, true, 'MORNING'), ($4, $2, $5, 2, false, 'NIGHT')`,
          [crypto.randomUUID(), u1, t1, crypto.randomUUID(), t2]
        );

        fs.copyFileSync(
          resolveMig('006_mvp_hardening.sql'),
          path.join(tmpDir, '006_mvp_hardening.sql')
        );
        const migRes = await runMigrationsForPool(isolatedPool, {
          migrationsDir: tmpDir,
          initSqlPath: path.join(tmpDir, 'none.sql'),
        });
        expect(migRes.applied).toEqual(['006_mvp_hardening.sql']);

        // Pre-existing rows survived intact
        const preserved = await isolatedPool.query(
          `SELECT team_id, day_of_week, preferred_window FROM staff_availability WHERE user_id = $1 ORDER BY day_of_week`,
          [u1]
        );
        expect(preserved.rows).toEqual([
          { team_id: t1, day_of_week: 1, preferred_window: 'MORNING' },
          { team_id: t2, day_of_week: 2, preferred_window: 'NIGHT' },
        ]);

        // Same user can now also save day_of_week = 1 for Team 2 without overwriting Team 1
        await isolatedPool.query(
          `INSERT INTO staff_availability (id, user_id, team_id, day_of_week, is_available, preferred_window)
           VALUES ($1, $2, $3, 1, false, 'EVENING')`,
          [crypto.randomUUID(), u1, t2]
        );
        const afterBoth = await isolatedPool.query(
          `SELECT COUNT(*)::int AS cnt FROM staff_availability WHERE user_id = $1 AND day_of_week = 1`,
          [u1]
        );
        expect(afterBoth.rows[0].cnt).toBe(2);
      } finally {
        await isolatedPool.end();
      }
    } finally {
      await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => {});
      await adminPool.end();
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });
});
