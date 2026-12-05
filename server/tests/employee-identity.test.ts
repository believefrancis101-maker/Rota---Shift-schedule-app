import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import pg from 'pg';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// Mock React Native / Expo runtime modules so the app store executes cleanly under Node Vitest
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('../../app/node_modules/react-native/index.js', () => ({ Platform: { OS: 'web' } }));
vi.mock('expo-secure-store', () => ({
  setItemAsync: vi.fn(async () => {}),
  getItemAsync: vi.fn(async () => null),
  deleteItemAsync: vi.fn(async () => {}),
}));
vi.mock('../../app/node_modules/expo-secure-store/build/SecureStore.js', () => ({
  setItemAsync: vi.fn(async () => {}),
  getItemAsync: vi.fn(async () => null),
  deleteItemAsync: vi.fn(async () => {}),
}));
vi.mock('zustand', async () => {
  const zustand = await import('../../app/node_modules/zustand/index.mjs');
  return zustand;
});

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
import { detectShiftConflicts } from '../src/modules/shifts/conflicts.js';
import {
  useScheduleStore,
  detectLocalShiftConflicts,
  getMemberAvailabilityStatus,
  getEmployeeAvailabilityKey,
  formatEmployeeIdBadge,
} from '../../app/store/schedule.ts';
import { useAuthStore } from '../../app/store/auth.ts';

async function signupCompanyAndVerify(suffix: string, orgName: string, ownerName: string) {
  const ownerRes = await request(app).post('/api/auth/signup').send({
    email: `owner-${suffix}@example.com`,
    password: 'Password123!',
    name: ownerName,
    accountType: 'COMPANY',
    teamName: orgName,
  });
  expect(ownerRes.status).toBe(201);
  if (ownerRes.body.devVerificationCode) {
    await request(app)
      .post('/api/auth/verification/verify')
      .set('Authorization', `Bearer ${ownerRes.body.accessToken}`)
      .send({ code: ownerRes.body.devVerificationCode });
  }
  return ownerRes.body;
}

const resolveMig = (name: string) => {
  const a = path.resolve(process.cwd(), 'src/db/migrations', name);
  if (fs.existsSync(a)) return a;
  return path.resolve(process.cwd(), 'server/src/db/migrations', name);
};
describe('Rota MVP Employee Identity, Duplicate Names & Employee Identification', () => {
  beforeEach(() => {
    useScheduleStore.getState().clearForUnassignedWorker();
    useAuthStore.setState({ user: null, accessToken: null } as any);
  });

  it('Tests 1-6: handles two employees named John James across members, shifts, swaps, conflicts, availability & attendance', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ts = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const org = await signupCompanyAndVerify(`dup-${ts}`, 'Shoprite Ops', 'Ops Owner');
    const teamId = org.user.teamId as string;
    const ownerToken = org.accessToken as string;
    const inviteCode = org.team.inviteCode as string;

    // Create 2 distinct workers BOTH named "John James"
    const john1Email = `john.james.1.${ts}@example.com`;
    const john2Email = `john.james.2.${ts}@example.com`;

    const inv1 = await request(app)
      .post(`/api/teams/${teamId}/invites`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        email: john1Email,
        role: 'STAFF',
        fullName: 'John James',
        skillArea: 'Cashier',
        assignedBranch: 'Ikeja Branch',
        companyStaffId: 'EMP-001',
      });
    const inv2 = await request(app)
      .post(`/api/teams/${teamId}/invites`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        email: john2Email,
        role: 'STAFF',
        fullName: 'John James',
        skillArea: 'Supervisor',
        assignedBranch: 'Surulere Branch',
        companyStaffId: 'EMP-002',
      });
    expect(inv1.status).toBe(201);
    expect(inv2.status).toBe(201);

    const john1Signup = await request(app).post('/api/auth/signup').send({
      email: john1Email,
      password: 'Password123!',
      name: 'John James',
      accountType: 'WORKER',
      inviteCode: inv1.body.inviteCode,
      inviteToken: inv1.body.rawToken,
    });
    const john2Signup = await request(app).post('/api/auth/signup').send({
      email: john2Email,
      password: 'Password123!',
      name: 'John James',
      accountType: 'WORKER',
      inviteCode: inv2.body.inviteCode,
      inviteToken: inv2.body.rawToken,
    });
    expect(john1Signup.status).toBe(201);
    expect(john2Signup.status).toBe(201);

    const john1Id = john1Signup.body.user.id as string;
    const john2Id = john2Signup.body.user.id as string;
    const john1Token = john1Signup.body.accessToken as string;
    const john2Token = john2Signup.body.accessToken as string;

    try {
      // --- TEST 1: Distinct users.id, team_memberships.id, and Rota Employee IDs (plus concurrent creation) ---
      const concurrentEmails = [1, 2, 3].map((idx) => `conc.${idx}.${ts}@example.com`);
      const concurrentInvites = await Promise.all(
        concurrentEmails.map((em) =>
          request(app)
            .post(`/api/teams/${teamId}/invites`)
            .set('Authorization', `Bearer ${ownerToken}`)
            .send({ email: em, role: 'STAFF', fullName: 'John James' })
        )
      );
      const concurrentSignups = await Promise.all(
        concurrentEmails.map((em, idx) =>
          request(app).post('/api/auth/signup').send({
            email: em,
            password: 'Password123!',
            name: 'John James',
            accountType: 'WORKER',
            inviteCode: concurrentInvites[idx].body.inviteCode,
            inviteToken: concurrentInvites[idx].body.rawToken,
          })
        )
      );
      for (const res of concurrentSignups) {
        expect(res.status).toBe(201);
        expect(res.body.user.rotaEmployeeId).toMatch(/^ROT-\d{4,}$/);
      }
      const concurrentRotaIds = concurrentSignups.map((r) => r.body.user.rotaEmployeeId as string);
      expect(new Set(concurrentRotaIds).size).toBe(concurrentSignups.length);

      expect(john1Id).not.toBe(john2Id);
      const membersRes = await request(app)
        .get(`/api/teams/${teamId}/members`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(membersRes.status).toBe(200);
      const allRotaIds = membersRes.body.members.map((m: any) => m.rotaEmployeeId);
      expect(new Set(allRotaIds).size).toBe(membersRes.body.members.length);
      const m1 = membersRes.body.members.find((m: any) => m.userId === john1Id);
      const m2 = membersRes.body.members.find((m: any) => m.userId === john2Id);
      expect(m1).toBeTruthy();
      expect(m2).toBeTruthy();
      expect(m1.membershipId).not.toBe(m2.membershipId);
      expect(m1.rotaEmployeeId).toMatch(/^ROT-\d{4,}$/);
      expect(m2.rotaEmployeeId).toMatch(/^ROT-\d{4,}$/);
      expect(m1.rotaEmployeeId).not.toBe(m2.rotaEmployeeId);
      expect(m1.companyStaffId).toBe('EMP-001');
      expect(m2.companyStaffId).toBe('EMP-002');
      expect(formatEmployeeIdBadge(m2)).toBe(`${m2.rotaEmployeeId} · EMP-002`);

      // --- TEST 2: Shift assignment rejects ambiguous name-only & assigns to 2nd John James by ID ---
      const sStart = new Date('2026-07-10T07:00:00.000Z').toISOString();
      const sEnd = new Date('2026-07-10T15:00:00.000Z').toISOString();

      const ambiguousShift = await request(app)
        .post(`/api/teams/${teamId}/shifts`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          roleRequired: 'Shift Lead',
          department: 'Sales Floor',
          branch: 'Surulere Branch',
          startTime: sStart,
          endTime: sEnd,
          assignedStaffName: 'John James',
          status: 'PUBLISHED',
        });
      expect(ambiguousShift.status).toBe(409);

      const john2Shift = await request(app)
        .post(`/api/teams/${teamId}/shifts`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          roleRequired: 'Shift Lead',
          department: 'Sales Floor',
          branch: 'Surulere Branch',
          startTime: sStart,
          endTime: sEnd,
          assignedUserId: john2Id,
          assignedStaffName: 'John James',
          status: 'PUBLISHED',
        });
      expect(john2Shift.status).toBe(201);
      expect(john2Shift.body.shift.assignedUserId).toBe(john2Id);
      expect(john2Shift.body.shift.rotaEmployeeId).toBe(m2.rotaEmployeeId);

      // Reassign OPEN shift explicitly to the 2nd John James
      const openShift = await request(app)
        .post(`/api/teams/${teamId}/shifts`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          roleRequired: 'Stock Lead',
          department: 'Inventory',
          branch: 'Surulere Branch',
          startTime: new Date('2026-07-11T07:00:00.000Z').toISOString(),
          endTime: new Date('2026-07-11T15:00:00.000Z').toISOString(),
          status: 'OPEN',
        });
      expect(openShift.status).toBe(201);

      const reassignRes = await request(app)
        .patch(`/api/teams/${teamId}/shifts/${openShift.body.shift.id}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          assignedUserId: john2Id,
          branch: 'Surulere Branch',
          status: 'PUBLISHED',
        });
      expect(reassignRes.status).toBe(200);
      expect(reassignRes.body.updates.assignedUserId).toBe(john2Id);

      // --- TEST 3: Shift swap targets the exact 2nd John James ---
      const swapInit = await request(app)
        .post(`/api/teams/${teamId}/shifts`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          roleRequired: 'Cashier',
          department: 'Front End',
          branch: 'Ikeja Branch',
          startTime: new Date('2026-07-12T07:00:00.000Z').toISOString(),
          endTime: new Date('2026-07-12T15:00:00.000Z').toISOString(),
          assignedUserId: john1Id,
          status: 'PUBLISHED',
        });
      expect(swapInit.status).toBe(201);

      // Authorize Surulere Branch supervisor John2 for Ikeja Branch too so swap workplace check permits transfer
      await request(app)
        .patch(`/api/teams/${teamId}/members/${john2Id}/workplace`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ assignedBranch: 'Surulere Branch', authorizedBranches: ['Surulere Branch', 'Ikeja Branch'] });

      const swapReq = await request(app)
        .post(`/api/teams/${teamId}/swaps`)
        .set('Authorization', `Bearer ${john1Token}`)
        .send({ shiftId: swapInit.body.shift.id, targetUserId: john2Id });
      expect(swapReq.status).toBe(201);

      const swapApprove = await request(app)
        .post(`/api/teams/${teamId}/swaps/review`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          shiftId: swapInit.body.shift.id,
          decision: 'APPROVE',
          targetUserId: john2Id,
          targetStaffName: 'John James',
        });
      expect(swapApprove.status).toBe(200);
      expect(swapApprove.body.targetUserId).toBe(john2Id);

      // Verify persisted shift now belongs to john2Id, NOT john1Id
      const shiftsRead = await request(app)
        .get(`/api/teams/${teamId}/shifts`)
        .set('Authorization', `Bearer ${ownerToken}`);
      const swappedPersisted = shiftsRead.body.shifts.find((s: any) => s.id === swapInit.body.shift.id);
      expect(swappedPersisted.assignedUserId).toBe(john2Id);
      expect(swappedPersisted.rotaEmployeeId).toBe(m2.rotaEmployeeId);

      // --- TEST 4: Conflict, Leave & Overtime Isolation ---
      const backendAlertsForJohn2 = detectShiftConflicts(
        {
          assignedUserId: john2Id,
          assignedStaffName: 'John James',
          startTime: '2026-07-15T07:00:00.000Z',
          endTime: '2026-07-15T15:00:00.000Z',
        },
        [
          {
            id: 's-john1-a',
            assignedUserId: john1Id,
            assignedStaffName: 'John James',
            startTime: '2026-07-15T08:00:00.000Z',
            endTime: '2026-07-15T20:00:00.000Z',
          },
          {
            id: 's-john1-b',
            assignedUserId: john1Id,
            assignedStaffName: 'John James',
            startTime: '2026-07-16T07:00:00.000Z',
            endTime: '2026-07-17T15:00:00.000Z',
          },
        ],
        [
          {
            userId: john1Id,
            staffName: 'John James',
            startDate: '2026-07-15',
            endDate: '2026-07-15',
            status: 'APPROVED',
          },
        ]
      );
      expect(backendAlertsForJohn2).toEqual([]);

      // Reversed: John James #2's own overlap and leave DOES flag John James #2 without affecting John James #1
      const reverseJohn2Alerts = detectShiftConflicts(
        {
          assignedUserId: john2Id,
          assignedStaffName: 'John James',
          startTime: '2026-07-15T09:00:00.000Z',
          endTime: '2026-07-15T17:00:00.000Z',
        },
        [
          {
            id: 's-john2-a',
            assignedUserId: john2Id,
            assignedStaffName: 'John James',
            startTime: '2026-07-15T08:00:00.000Z',
            endTime: '2026-07-15T12:00:00.000Z',
          },
        ],
        [
          {
            userId: john2Id,
            staffName: 'John James',
            startDate: '2026-07-15',
            endDate: '2026-07-15',
            status: 'APPROVED',
          },
        ]
      );
      expect(reverseJohn2Alerts.some((a) => a.type === 'OVERLAP')).toBe(true);
      expect(reverseJohn2Alerts.some((a) => a.type === 'LEAVE')).toBe(true);

      // --- TEST 5: Weekly Availability Isolation ---
      await request(app)
        .put('/api/users/me/availability')
        .set('Authorization', `Bearer ${john1Token}`)
        .send({
          teamId,
          availability: [{ dayIndex: 0, isAvailable: false, preferredWindow: 'MORNING' }],
        });
      await request(app)
        .put('/api/users/me/availability')
        .set('Authorization', `Bearer ${john2Token}`)
        .send({
          teamId,
          availability: [{ dayIndex: 0, isAvailable: true, preferredWindow: 'EVENING' }],
        });

      const availRes = await request(app)
        .get(`/api/teams/${teamId}/availability`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(availRes.status).toBe(200);
      const a1 = availRes.body.availability.find((r: any) => r.userId === john1Id && r.dayIndex === 0);
      const a2 = availRes.body.availability.find((r: any) => r.userId === john2Id && r.dayIndex === 0);
      expect(a1.isAvailable).toBe(false);
      expect(a1.rotaEmployeeId).toBe(m1.rotaEmployeeId);
      expect(a2.isAvailable).toBe(true);
      expect(a2.preferredWindow).toBe('EVENING');
      expect(a2.rotaEmployeeId).toBe(m2.rotaEmployeeId);

      // Verify store availability keying isolates two John Jameses on Monday
      useScheduleStore.setState({ teamId });
      useAuthStore.setState({ user: { id: john1Id, teamId, email: john1Email, name: 'John James', role: 'STAFF' } } as any);
      useScheduleStore.getState().updateDayAvailability(0, false, 'ALL', undefined, undefined, {
        teamId,
        userId: john1Id,
        staffName: 'John James',
      });
      useScheduleStore.getState().updateDayAvailability(0, true, 'EVENING', undefined, undefined, {
        teamId,
        userId: john2Id,
        staffName: 'John James',
      });
      const availMap = useScheduleStore.getState().employeeAvailabilityByKey;
      const monMorningIso = '2026-07-13T08:00:00'; // Monday
      expect(
        getMemberAvailabilityStatus({ teamId, userId: john1Id, staffName: 'John James' }, monMorningIso, availMap).tone
      ).toBe('OFF');
      expect(
        getMemberAvailabilityStatus({ teamId, userId: john2Id, staffName: 'John James' }, monMorningIso, availMap).tone
      ).toBe('WARN');

      // --- TEST 6: Attendance / Time Entries & CSV Differentiation ---
      const te1 = await request(app)
        .post(`/api/teams/${teamId}/time-entries/clock-in`)
        .set('Authorization', `Bearer ${john1Token}`)
        .send({ locationNote: 'Ikeja POS' });
      const te2 = await request(app)
        .post(`/api/teams/${teamId}/time-entries/clock-in`)
        .set('Authorization', `Bearer ${john2Token}`)
        .send({ shiftId: john2Shift.body.shift.id, locationNote: 'Surulere POS' });
      expect(te1.status).toBe(201);
      expect(te2.status).toBe(201);
      expect(te1.body.entry.userId).toBe(john1Id);
      expect(te1.body.entry.rotaEmployeeId).toBe(m1.rotaEmployeeId);
      expect(te2.body.entry.userId).toBe(john2Id);
      expect(te2.body.entry.rotaEmployeeId).toBe(m2.rotaEmployeeId);

      const teList = await request(app)
        .get(`/api/teams/${teamId}/time-entries`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(teList.status).toBe(200);
      const john1Entries = teList.body.entries.filter((e: any) => e.userId === john1Id);
      const john2Entries = teList.body.entries.filter((e: any) => e.userId === john2Id);
      expect(john1Entries.length).toBe(1);
      expect(john2Entries.length).toBe(1);
      expect(john1Entries[0].companyStaffId).toBe('EMP-001');
      expect(john2Entries[0].companyStaffId).toBe('EMP-002');
    } finally {
      const adminPool = new pg.Pool({ connectionString: getMigrationConnectionStrings()[0].url, max: 1 });
      await adminPool.query(`DELETE FROM teams WHERE id = $1`, [teamId]).catch(() => {});
      await adminPool.query(`DELETE FROM users WHERE id = $1 OR email LIKE $2`, [john1Id, `%.${ts}@example.com`]).catch(() => {});
      await adminPool.query(`DELETE FROM users WHERE id = $1`, [john2Id]).catch(() => {});
      await adminPool.end();
    }
  });

  it('Tests 7-9 & 11: pending invite continuity, Company Staff ID uniqueness, multi-org isolation & branch/role immutability', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ts = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const orgA = await signupCompanyAndVerify(`id-a-${ts}`, 'Org Alpha', 'Owner Alpha');
    const orgB = await signupCompanyAndVerify(`id-b-${ts}`, 'Org Beta', 'Owner Beta');
    const teamA = orgA.user.teamId as string;
    const teamB = orgB.user.teamId as string;
    const tokenA = orgA.accessToken as string;
    const tokenB = orgB.accessToken as string;

    const inv1Email = `prejohn.1.${ts}@example.com`;
    const inv2Email = `prejohn.2.${ts}@example.com`;
    let joinedUserId = '';

    try {
      // Invite two colleagues with identical fullName and distinct emails & Company Staff IDs
      const inv1 = await request(app)
        .post(`/api/teams/${teamA}/invites`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ email: inv1Email, role: 'STAFF', assignedBranch: 'Main', authorizedBranches: ['Main'], fullName: 'John James', companyStaffId: 'STF-101' });
      const inv2 = await request(app)
        .post(`/api/teams/${teamA}/invites`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ email: inv2Email, role: 'STAFF', assignedBranch: 'Main', authorizedBranches: ['Main'], fullName: 'John James', companyStaffId: 'STF-102' });
      expect(inv1.status).toBe(201);
      expect(inv2.status).toBe(201);

      // Pre-assign one shift to inv1Email and one shift to inv2Email
      const shift1 = await request(app)
        .post(`/api/teams/${teamA}/shifts`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          roleRequired: 'Cashier',
          department: 'Sales',
          branch: 'Main', startTime: new Date('2026-08-01T08:00:00.000Z').toISOString(),
          endTime: new Date('2026-08-01T16:00:00.000Z').toISOString(),
          invitedEmail: inv1Email,
          assignedStaffName: 'John James',
          status: 'PUBLISHED',
        });
      const shift2 = await request(app)
        .post(`/api/teams/${teamA}/shifts`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          roleRequired: 'Cashier',
          department: 'Sales',
          branch: 'Main', startTime: new Date('2026-08-02T08:00:00.000Z').toISOString(),
          endTime: new Date('2026-08-02T16:00:00.000Z').toISOString(),
          invitedEmail: inv2Email,
          assignedStaffName: 'John James',
          status: 'PUBLISHED',
        });
      expect(shift1.status).toBe(201);
      expect(shift2.status).toBe(201);

      // --- TEST 8: Company Staff ID uniqueness (case-insensitive, trimmed, pending invites, cross-org allowed) ---
      const dupPendingLowerTrim = await request(app)
        .post(`/api/teams/${teamA}/invites`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ email: `other.${ts}@example.com`, role: 'STAFF', assignedBranch: 'Main', authorizedBranches: ['Main'], fullName: 'Another Staff', companyStaffId: '  stf-101  ' });
      expect(dupPendingLowerTrim.status).toBe(409);

      // Null / empty Company Staff IDs must be allowed multiple times in one org
      const nullStaff1 = await request(app)
        .post(`/api/teams/${teamA}/invites`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ email: `null1.${ts}@example.com`, role: 'STAFF', assignedBranch: 'Main', authorizedBranches: ['Main'], fullName: 'No ID 1', companyStaffId: '' });
      const nullStaff2 = await request(app)
        .post(`/api/teams/${teamA}/invites`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ email: `null2.${ts}@example.com`, role: 'STAFF', assignedBranch: 'Main', authorizedBranches: ['Main'], fullName: 'No ID 2', companyStaffId: '   ' });
      expect(nullStaff1.status).toBe(201);
      expect(nullStaff2.status).toBe(201);

      // Cancelling an invite frees its Company Staff ID cleanly
      const cancelNull1 = await request(app)
        .post(`/api/teams/${teamA}/invites/${inv1.body.inviteId}/cancel`)
        .set('Authorization', `Bearer ${tokenA}`);
      expect(cancelNull1.status).toBe(200);
      const reuseStaff1 = await request(app)
        .post(`/api/teams/${teamA}/invites`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ email: inv1Email, role: 'STAFF', assignedBranch: 'Main', authorizedBranches: ['Main'], fullName: 'John James', companyStaffId: 'STF-101' });
      expect(reuseStaff1.status).toBe(201);

      // Same Company Staff ID ('STF-102') MUST be allowed in Org B
      const sameIdOtherOrg = await request(app)
        .post(`/api/teams/${teamB}/invites`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ email: inv2Email, role: 'MANAGER', fullName: 'John James', companyStaffId: 'STF-102' });
      expect(sameIdOtherOrg.status).toBe(201);

      // --- TEST 7: Invitee 2 registers -> gets pre-assigned shift 2 ONLY (never inv1's shift!) & keeps STF-102 ---
      const reg2 = await request(app).post('/api/auth/signup').send({
        email: inv2Email,
        password: 'Password123!',
        name: 'John James',
        accountType: 'WORKER',
        inviteCode: inv2.body.inviteCode,
        inviteToken: inv2.body.rawToken,
      });
      expect(reg2.status).toBe(201);
      joinedUserId = reg2.body.user.id;
      const orgARotaId = reg2.body.user.rotaEmployeeId;
      expect(orgARotaId).toMatch(/^ROT-\d{4,}$/);
      expect(reg2.body.user.companyStaffId).toBe('STF-102');

      const shiftsAfterReg2 = await request(app)
        .get(`/api/teams/${teamA}/shifts`)
        .set('Authorization', `Bearer ${tokenA}`);
      const s1Row = shiftsAfterReg2.body.shifts.find((s: any) => s.id === shift1.body.shift.id);
      const s2Row = shiftsAfterReg2.body.shifts.find((s: any) => s.id === shift2.body.shift.id);
      expect(s2Row.assignedUserId).toBe(joinedUserId);
      expect(s1Row.assignedUserId).toBeNull(); // Invitee 1's shift stayed unbound to Invitee 2!

      // Duplicate Company Staff ID update against active membership in Org A must reject 409
      const dupActiveUpdate = await request(app)
        .patch(`/api/teams/${teamA}/members/${orgA.user.id}/identity`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ companyStaffId: ' stf-102 ' });
      expect(dupActiveUpdate.status).toBe(409);

      // --- TEST 9: Multi-org worker joins Org B with same global account, independent IDs ---
      const joinB = await request(app)
        .post('/api/teams/join')
        .set('Authorization', `Bearer ${reg2.body.accessToken}`)
        .send({
          inviteCode: sameIdOtherOrg.body.inviteCode,
          inviteToken: sameIdOtherOrg.body.rawToken,
          name: 'John James',
        });
      expect(joinB.status).toBe(200);
      expect(joinB.body.team.rotaEmployeeId).toMatch(/^ROT-\d{4,}$/);
      expect(joinB.body.team.companyStaffId).toBe('STF-102');
      expect(joinB.body.team.membershipId).not.toBe(reg2.body.user.membershipId);

      // Updating Company Staff ID in Org B does NOT change Org A
      const updateB = await request(app)
        .patch(`/api/teams/${teamB}/members/${joinedUserId}/identity`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ companyStaffId: 'BETA-99' });
      expect(updateB.status).toBe(200);
      expect(updateB.body.companyStaffId).toBe('BETA-99');

      const membersA = await request(app)
        .get(`/api/teams/${teamA}/members`)
        .set('Authorization', `Bearer ${tokenA}`);
      const johnInA = membersA.body.members.find((m: any) => m.userId === joinedUserId);
      expect(johnInA.companyStaffId).toBe('STF-102');
      expect(johnInA.rotaEmployeeId).toBe(orgARotaId);

      // --- TEST 11: Immutability of Rota Employee ID & preservation on branch/role changes ---
      const editRotaReject = await request(app)
        .patch(`/api/teams/${teamA}/members/${joinedUserId}/identity`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ rotaEmployeeId: 'ROT-9999' });
      expect(editRotaReject.status).toBe(403);

      const changeBranch = await request(app)
        .patch(`/api/teams/${teamA}/members/${joinedUserId}/workplace`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ assignedBranch: 'Lekki Phase 1' });
      expect(changeBranch.status).toBe(200);

      // Verify DB trigger blocks direct SQL reassignment of rota_employee_id too
      const adminPool = new pg.Pool({ connectionString: getMigrationConnectionStrings()[0].url, max: 1 });
      try {
        await expect(
          adminPool.query(
            `UPDATE team_memberships SET rota_employee_id = 'ROT-8888' WHERE team_id = $1 AND user_id = $2`,
            [teamA, joinedUserId]
          )
        ).rejects.toThrow(/immutable/i);
      } finally {
        await adminPool.end();
      }

      const membersAfterBranch = await request(app)
        .get(`/api/teams/${teamA}/members`)
        .set('Authorization', `Bearer ${tokenA}`);
      const johnAfterBranch = membersAfterBranch.body.members.find((m: any) => m.userId === joinedUserId);
      expect(johnAfterBranch.assignedBranch).toBe('Lekki Phase 1');
      expect(johnAfterBranch.rotaEmployeeId).toBe(orgARotaId);
      expect(johnAfterBranch.companyStaffId).toBe('STF-102');
    } finally {
      const adminPool = new pg.Pool({ connectionString: getMigrationConnectionStrings()[0].url, max: 1 });
      await adminPool.query(`DELETE FROM teams WHERE id IN ($1, $2)`, [teamA, teamB]).catch(() => {});
      if (joinedUserId) {
        await adminPool.query(`DELETE FROM users WHERE id = $1`, [joinedUserId]).catch(() => {});
      }
      await adminPool.end();
    }
  });

  it('Test 10: offline/local store workflow keeps duplicate-name employees isolated across swaps, approvals, invites & attendance', async () => {
    const teamId = 'offline-org-1';
    useScheduleStore.getState().hydrateCompanyWorkspace(
      { id: teamId, name: 'Offline Shoprite', inviteCode: 'ROTA-OFF1' },
      { id: 'owner-off-1', name: 'Ops Owner', email: 'owner@off.test', rotaEmployeeId: 'ROT-0001' }
    );

    useScheduleStore.setState({
      teamMembers: [
        {
          id: 'u-john-1',
          userId: 'u-john-1',
          membershipId: 'tm-john-1',
          rotaEmployeeId: 'ROT-0002',
          companyStaffId: 'EMP-001',
          name: 'John James',
          email: 'john1@off.test',
          role: 'STAFF',
          skillArea: 'Cashier',
          assignedBranch: 'Ikeja',
          membershipStatus: 'ACTIVE',
          joinedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'u-john-2',
          userId: 'u-john-2',
          membershipId: 'tm-john-2',
          rotaEmployeeId: 'ROT-0003',
          companyStaffId: 'EMP-002',
          name: 'John James',
          email: 'john2@off.test',
          role: 'STAFF',
          skillArea: 'Supervisor',
          assignedBranch: 'Surulere',
          membershipStatus: 'PENDING',
          joinedAt: '2026-01-02T00:00:00.000Z',
        },
      ],
      shifts: [
        {
          id: 'sh-john1',
          teamId,
          assignedUserId: 'u-john-1',
          rotaEmployeeId: 'ROT-0002',
          companyStaffId: 'EMP-001',
          invitedEmail: 'john1@off.test',
          assignedStaffName: 'John James',
          assignedStaffRole: 'Cashier',
          roleRequired: 'Cashier',
          department: 'Front',
          startTime: '2026-09-01T08:00:00.000Z',
          endTime: '2026-09-01T16:00:00.000Z',
          rotationPattern: 'Standard',
          status: 'PUBLISHED',
        },
        {
          id: 'sh-pre-john2',
          teamId,
          invitedEmail: 'john2@off.test',
          assignedStaffName: 'John James',
          assignedStaffRole: 'Supervisor',
          roleRequired: 'Supervisor',
          department: 'Floor',
          startTime: '2026-09-02T08:00:00.000Z',
          endTime: '2026-09-02T16:00:00.000Z',
          rotationPattern: 'Standard',
          status: 'PUBLISHED',
        },
      ],
    });

    // Offline approveMember for John #2 must bind ONLY sh-pre-john2 (by email), never touch sh-john1
    await useScheduleStore.getState().approveMember('u-john-2');
    const afterApprove = useScheduleStore.getState().shifts;
    expect(afterApprove.find((s) => s.id === 'sh-john1')?.assignedUserId).toBe('u-john-1');
    expect(afterApprove.find((s) => s.id === 'sh-pre-john2')?.assignedUserId).toBe('u-john-2');

    // Offline duplicate Company Staff ID rejection
    await expect(
      useScheduleStore.getState().sendStaffInvite('john3@off.test', 'STAFF', undefined, {
        fullName: 'John James',
        companyStaffId: ' emp-001 ',
      })
    ).rejects.toThrow(/already in use/i);

    // Offline swap approval explicitly moves sh-john1 to u-john-2 by ID
    await useScheduleStore.getState().approveSwap('sh-john1', {
      userId: 'u-john-2',
      name: 'John James',
      rotaEmployeeId: 'ROT-0003',
      companyStaffId: 'EMP-002',
    });
    const swapped = useScheduleStore.getState().shifts.find((s) => s.id === 'sh-john1')!;
    expect(swapped.assignedUserId).toBe('u-john-2');
    expect(swapped.companyStaffId).toBe('EMP-002');

    // Offline local conflict check + approved leave isolation for John #1 vs John #2
    await useScheduleStore.getState().submitLeaveRequest(
      {
        teamId,
        userId: 'u-john-2',
        rotaEmployeeId: 'ROT-0003',
        companyStaffId: 'EMP-002',
        staffName: 'John James',
      },
      '2026-09-01',
      '2026-09-03',
      'ANNUAL',
      'Family trip'
    );
    const john2LeaveId = useScheduleStore.getState().leaveRequests[0].id;
    await useScheduleStore.getState().reviewLeaveRequest(john2LeaveId, 'APPROVED');

    const noConflictForJohn1 = detectLocalShiftConflicts(
      {
        teamId,
        assignedUserId: 'u-john-1',
        assignedStaffName: 'John James',
        startTime: '2026-09-01T09:00:00.000Z',
        endTime: '2026-09-01T12:00:00.000Z',
      },
      useScheduleStore.getState().shifts,
      useScheduleStore.getState().leaveRequests,
      {}
    );
    expect(noConflictForJohn1).toEqual([]);

    const conflictForJohn2 = detectLocalShiftConflicts(
      {
        teamId,
        assignedUserId: 'u-john-2',
        assignedStaffName: 'John James',
        startTime: '2026-09-01T09:00:00.000Z',
        endTime: '2026-09-01T12:00:00.000Z',
      },
      useScheduleStore.getState().shifts,
      useScheduleStore.getState().leaveRequests,
      {}
    );
    expect(conflictForJohn2.some((c) => c.type === 'OVERLAP')).toBe(true);
    expect(conflictForJohn2.some((c) => c.type === 'LEAVE')).toBe(true);

    // Store shift creation & reassignment selecting 2nd John James
    const createdById = await useScheduleStore.getState().createShiftRotation({
      teamId,
      roleRequired: 'Cashier',
      department: 'Front',
      startTime: '2026-09-05T08:00:00.000Z',
      endTime: '2026-09-05T16:00:00.000Z',
      assignedUserId: 'u-john-2',
      assignedMembershipId: 'tm-john-2',
      rotaEmployeeId: 'ROT-0003',
      companyStaffId: 'EMP-002',
      invitedEmail: 'john2@off.test',
      assignedStaffName: 'John James',
      assignedStaffRole: 'Supervisor',
      rotationPattern: 'Standard',
      status: 'PUBLISHED',
    });
    expect(createdById.assignedUserId).toBe('u-john-2');
    expect(createdById.rotaEmployeeId).toBe('ROT-0003');

    // Offline clock-in carries distinct userId, rotaEmployeeId & companyStaffId for both John Jameses
    useScheduleStore.getState().clockInShift('sh-pre-john2', 'John James', 'Cashier', 'Ikeja', {
      teamId,
      userId: 'u-john-1',
      rotaEmployeeId: 'ROT-0002',
      companyStaffId: 'EMP-001',
    });
    useScheduleStore.getState().clockInShift('sh-john1', 'John James', 'Supervisor', 'Surulere', {
      teamId,
      userId: 'u-john-2',
      rotaEmployeeId: 'ROT-0003',
      companyStaffId: 'EMP-002',
    });
    const entries = useScheduleStore.getState().timeEntries;
    expect(entries.filter((e) => e.userId === 'u-john-1').length).toBe(1);
    expect(entries.filter((e) => e.userId === 'u-john-2').length).toBe(1);
    const csvRows = entries.map(
      (t) => `"${t.staffName}","${t.rotaEmployeeId || ''}","${t.companyStaffId || ''}"`
    );
    expect(csvRows).toContain('"John James","ROT-0002","EMP-001"');
    expect(csvRows).toContain('"John James","ROT-0003","EMP-002"');
    expect(getEmployeeAvailabilityKey(teamId, { userId: 'u-john-1' })).not.toBe(
      getEmployeeAvailabilityKey(teamId, { userId: 'u-john-2' })
    );
  });

  it('Test 12: 007_employee_identity_and_staff_ids.sql safely upgrades legacy data, backfills deterministically once, and preserves all links', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const adminUrl = getMigrationConnectionStrings()[0].url;
    const basePool = new pg.Pool({ connectionString: adminUrl, max: 2 });
    const tempDbName = `rota_mig007_${Date.now()}`;
    const parsedUrl = new URL(adminUrl);
    parsedUrl.pathname = `/${tempDbName}`;
    const tempDbUrl = parsedUrl.toString();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rota-mig-007-'));

    try {
      await basePool.query(`CREATE DATABASE ${tempDbName}`);
      const tempPool = new pg.Pool({ connectionString: tempDbUrl, max: 2 });

      try {
        // Build representative pre-007 (006-state) legacy schema with existing users named "John James"
        await tempPool.query(`
          CREATE ROLE rota_app;
        `).catch(() => {});
        await tempPool.query(`
          DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
              CREATE ROLE rota_app_user LOGIN;
            END IF;
          END $$;
          CREATE TABLE teams (id VARCHAR(36) PRIMARY KEY, name VARCHAR(255) NOT NULL);
          CREATE TABLE users (id VARCHAR(36) PRIMARY KEY, email VARCHAR(255) NOT NULL UNIQUE, name VARCHAR(255) NOT NULL);
          CREATE TABLE team_memberships (
            id VARCHAR(36) PRIMARY KEY,
            user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            role VARCHAR(50) NOT NULL DEFAULT 'STAFF',
            membership_status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE',
            assigned_branch VARCHAR(120),
            authorized_branches TEXT[],
            joined_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT uq_user_team_membership UNIQUE(user_id, team_id)
          );
          CREATE TABLE team_invitations (
            id VARCHAR(36) PRIMARY KEY,
            team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            email VARCHAR(255),
            full_name VARCHAR(255),
            skill_area VARCHAR(150),
            mobile VARCHAR(50),
            invite_code VARCHAR(64) NOT NULL,
            role VARCHAR(50) NOT NULL DEFAULT 'STAFF',
            assigned_branch VARCHAR(120),
            authorized_branches TEXT[],
            token_hash VARCHAR(255) NOT NULL UNIQUE,
            status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
            expires_at TIMESTAMPTZ NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
          );
          CREATE TABLE shifts (
            id VARCHAR(36) PRIMARY KEY,
            team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            user_id VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
            role_required VARCHAR(100) NOT NULL
          );
          CREATE TABLE time_entries (
            id VARCHAR(36) PRIMARY KEY,
            team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
            shift_id VARCHAR(36) REFERENCES shifts(id) ON DELETE SET NULL,
            user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE
          );
        `);

        const t1 = crypto.randomUUID();
        const u1 = crypto.randomUUID();
        const u2 = crypto.randomUUID();
        const m1 = crypto.randomUUID();
        const m2 = crypto.randomUUID();
        const sh1 = crypto.randomUUID();
        const te1 = crypto.randomUUID();

        await tempPool.query(`INSERT INTO teams (id, name) VALUES ($1, 'Legacy Retail')`, [t1]);
        await tempPool.query(
          `INSERT INTO users (id, email, name) VALUES ($1, 'j1@legacy.test', 'John James'), ($2, 'j2@legacy.test', 'John James')`,
          [u1, u2]
        );
        await tempPool.query(
          `INSERT INTO team_memberships (id, user_id, team_id, role, membership_status, assigned_branch, joined_at)
           VALUES ($1, $3, $5, 'STAFF', 'ACTIVE', 'Branch 1', '2025-01-01T00:00:00Z'),
                  ($2, $4, $5, 'MANAGER', 'ACTIVE', 'Branch 2', '2025-01-02T00:00:00Z')`,
          [m1, m2, u1, u2, t1]
        );
        await tempPool.query(
          `INSERT INTO shifts (id, team_id, user_id, role_required) VALUES ($1, $2, $3, 'Cashier')`,
          [sh1, t1, u1]
        );
        await tempPool.query(
          `INSERT INTO time_entries (id, team_id, shift_id, user_id) VALUES ($1, $2, $3, $4)`,
          [te1, t1, sh1, u1]
        );

        fs.copyFileSync(
          resolveMig('007_employee_identity_and_staff_ids.sql'),
          path.join(tmpDir, '007_employee_identity_and_staff_ids.sql')
        );

        const migRes = await runMigrationsForPool(tempPool, {
          migrationsDir: tmpDir,
          initSqlPath: path.join(tmpDir, 'none.sql'),
        });
        expect(migRes.applied).toEqual(['007_employee_identity_and_staff_ids.sql']);

        // Re-running migration check skips without regenerating IDs
        const migRerun = await runMigrationsForPool(tempPool, {
          migrationsDir: tmpDir,
          initSqlPath: path.join(tmpDir, 'none.sql'),
        });
        expect(migRerun.skipped).toEqual(['007_employee_identity_and_staff_ids.sql']);

        const memRows = await tempPool.query(
          `SELECT id, user_id, role, assigned_branch, rota_employee_id FROM team_memberships ORDER BY joined_at ASC`
        );
        expect(memRows.rows).toEqual([
          { id: m1, user_id: u1, role: 'STAFF', assigned_branch: 'Branch 1', rota_employee_id: 'ROT-0001' },
          { id: m2, user_id: u2, role: 'MANAGER', assigned_branch: 'Branch 2', rota_employee_id: 'ROT-0002' },
        ]);

        // Historical operational records preserved identically
        const shiftCheck = await tempPool.query(`SELECT user_id FROM shifts WHERE id = $1`, [sh1]);
        expect(shiftCheck.rows[0].user_id).toBe(u1);
        const teCheck = await tempPool.query(`SELECT user_id, shift_id FROM time_entries WHERE id = $1`, [te1]);
        expect(teCheck.rows[0]).toEqual({ user_id: u1, shift_id: sh1 });

        // Next auto-created membership continues cleanly at ROT-0003
        const u3 = crypto.randomUUID();
        const m3 = crypto.randomUUID();
        await tempPool.query(`INSERT INTO users (id, email, name) VALUES ($1, 'j3@legacy.test', 'John James')`, [u3]);
        await tempPool.query(
          `INSERT INTO team_memberships (id, user_id, team_id, role, membership_status) VALUES ($1, $2, $3, 'STAFF', 'ACTIVE')`,
          [m3, u3, t1]
        );
        const m3Row = await tempPool.query(`SELECT rota_employee_id FROM team_memberships WHERE id = $1`, [m3]);
        expect(m3Row.rows[0].rota_employee_id).toBe('ROT-0003');
      } finally {
        await tempPool.end();
      }
    } finally {
      await basePool.query(`DROP DATABASE IF EXISTS ${tempDbName} WITH (FORCE)`).catch(() => {});
      await basePool.end();
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });
});
