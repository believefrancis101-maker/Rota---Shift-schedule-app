import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../src/index.js';
import { primaryPool, checkDatabaseHealth, withTenantTransaction } from '../src/config/db.js';
import { evaluateWeeklySchedule } from '../src/modules/shifts/conflicts.js';

describe('Mobile Weekly Schedule Builder Workflows & Review Engine', () => {
  it('1. manager schedule builder loads week, blocks STAFF (403), saves staffing requirements, copies previous week as draft, and publishes with confirmation', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ts = Date.now();
    const ownerRes = await request(app).post('/api/auth/signup').send({
      email: `sb-owner-${ts}@example.com`,
      password: 'Password123!',
      name: 'Mary Smith',
      accountType: 'COMPANY',
      teamName: `Shoprite Main ${ts}`,
    });
    expect(ownerRes.status).toBe(201);
    const ownerToken = ownerRes.body.accessToken as string;
    const ownerId = ownerRes.body.user.id as string;
    const teamId = ownerRes.body.user.teamId as string;

    await request(app)
      .post('/api/auth/verification/verify')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ code: ownerRes.body.devVerificationCode });

    const inv = await request(app)
      .post(`/api/teams/${teamId}/invites`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email: `sb-staff-${ts}@example.com`, role: 'STAFF', fullName: 'Sarah Johnson', assignedBranch: 'Main', authorizedBranches: ['Main'] });
    expect(inv.status).toBe(201);

    const staffRes = await request(app).post('/api/auth/signup').send({
      email: `sb-staff-${ts}@example.com`,
      password: 'Password123!',
      name: 'Sarah Johnson',
      accountType: 'WORKER',
      inviteCode: inv.body.inviteCode,
      inviteToken: inv.body.rawToken,
    });
    expect(staffRes.status).toBe(201);
    const staffId = staffRes.body.user.id as string;
    const staffToken = staffRes.body.accessToken as string;

    try {
      const weekStart = '2026-12-07';

      // STAFF strictly blocked (403)
      const staffDenied = await request(app)
        .get(`/api/teams/${teamId}/schedule-builder?weekStart=${weekStart}`)
        .set('Authorization', `Bearer ${staffToken}`);
      expect(staffDenied.status).toBe(403);

      // Save staffing requirements & working-day/hour rules
      const reqSave = await request(app)
        .put(`/api/teams/${teamId}/schedule-builder/requirements`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          weekStart,
          teamDefaults: {
            defaultTargetWorkingDays: 4,
            defaultMaxWorkingDays: 4,
            defaultWeeklyHoursLimit: 32,
          },
          requirements: [
            { dayIndex: 0, shiftWindow: 'MORNING', requiredCount: 2, department: 'ALL' },
            { dayIndex: 0, shiftWindow: 'EVENING', requiredCount: 1, department: 'ALL' },
          ],
        });
      expect(reqSave.status).toBe(200);

      // Create 1 DRAFT shift (Morning) + 1 already-PUBLISHED shift (Evening)
      const draftShift = await request(app)
        .post(`/api/teams/${teamId}/shifts`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          roleRequired: 'Sales Assistant',
          department: 'Floor',
          branch: 'Main',
          startTime: '2026-12-07T07:00:00Z',
          endTime: '2026-12-07T15:00:00Z',
          assignedUserId: staffId,
          status: 'DRAFT',
        });
      expect(draftShift.status).toBe(201);

      const existingPub = await request(app)
        .post(`/api/teams/${teamId}/shifts`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          roleRequired: 'Cashier',
          department: 'Floor',
          branch: 'Main',
          startTime: '2026-12-08T15:00:00Z',
          endTime: '2026-12-08T23:00:00Z',
          assignedUserId: staffId,
          status: 'PUBLISHED',
        });
      expect(existingPub.status).toBe(201);

      // Load builder state & verify coverage + review issues (Morning needs 2, has 1 -> INSUFFICIENT_STAFFING)
      const builderRes = await request(app)
        .get(`/api/teams/${teamId}/schedule-builder?weekStart=${weekStart}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(builderRes.status).toBe(200);
      expect(builderRes.body.counts.draftShifts).toBe(1);
      expect(builderRes.body.counts.publishedShifts).toBe(1);
      expect(
        builderRes.body.issues.some((i: any) => i.category === 'INSUFFICIENT_STAFFING')
      ).toBe(true);

      // Publish without explicit confirmation rejected (400)
      const noConfirmPub = await request(app)
        .post(`/api/teams/${teamId}/schedule-builder/publish`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ weekStart, confirmed: false });
      expect(noConfirmPub.status).toBe(400);

      // Publish with confirmation promotes DRAFT -> PUBLISHED & preserves existing published shift
      const confirmPub = await request(app)
        .post(`/api/teams/${teamId}/schedule-builder/publish`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ weekStart, confirmed: true });
      expect(confirmPub.status).toBe(200);
      expect(confirmPub.body.publishedCount).toBe(1);

      const postShifts = await withTenantTransaction(teamId, (trx) =>
        trx.selectFrom('shifts').selectAll().where('team_id', '=', teamId).execute()
      );
      expect(postShifts.length).toBe(2);
      expect(postShifts.every((s) => s.status === 'PUBLISHED')).toBe(true);

      // Copy week 2026-12-07 into 2026-12-14 as DRAFT
      const copyRes = await request(app)
        .post(`/api/teams/${teamId}/schedule-builder/copy-previous`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ targetWeekStart: '2026-12-14', sourceWeekStart: weekStart });
      expect(copyRes.status).toBe(201);
      expect(copyRes.body.copiedCount).toBe(2);
      expect(copyRes.body.shifts.every((s: any) => s.status === 'DRAFT')).toBe(true);
    } finally {
      try {
        await primaryPool.query('DELETE FROM teams WHERE id = $1', [teamId]);
        await primaryPool.query('DELETE FROM users WHERE id IN ($1, $2)', [ownerId, staffId]);
      } catch { }
    }
  });

  it('2. evaluateWeeklySchedule detects all 7 review criteria accurately and RLS enforces tenant isolation on weekly_staffing_requirements', async () => {
    const leaveMap = new Map();
    leaveMap.set('u1', [
      {
        userId: 'u1',
        staffName: 'Sarah',
        startDate: '2026-12-09',
        endDate: '2026-12-09',
        status: 'APPROVED' as const,
      },
    ]);
    const availMap = new Map();
    availMap.set('u1', [
      {
        dayIndex: 1, // Tuesday unavailable evening
        isAvailable: false,
        preferredWindow: 'EVENING' as const,
      },
    ]);

    const res = evaluateWeeklySchedule({
      weekStart: '2026-12-07',
      minRestHours: 11, // org-configured
      members: [
        {
          userId: 'u1',
          staffName: 'Sarah',
          targetWorkingDays: 2,
          maxWorkingDays: 2,
          targetWeeklyHours: 20,
          maxWeeklyHours: 20,
        },
      ],
      staffingRequirements: [
        { dayIndex: 0, shiftWindow: 'MORNING', requiredCount: 3 },
      ],
      leaveRequestsByUser: leaveMap,
      availabilityByUser: availMap,
      shifts: [
        // Mon Morning + Evening overlap / rest < 11h
        {
          id: 's1',
          assignedUserId: 'u1',
          assignedStaffName: 'Sarah',
          roleRequired: 'Cashier',
          startTime: '2026-12-07T07:00:00Z',
          endTime: '2026-12-07T15:00:00Z',
          status: 'DRAFT',
        },
        {
          id: 's2',
          assignedUserId: 'u1',
          assignedStaffName: 'Sarah',
          roleRequired: 'Cashier',
          startTime: '2026-12-07T14:00:00Z',
          endTime: '2026-12-07T22:00:00Z',
          status: 'DRAFT',
        },
        // Tue Evening (availability conflict) + early Wed (short rest + leave conflict + 3 days > max 2 + 24h > max 20)
        {
          id: 's3',
          assignedUserId: 'u1',
          assignedStaffName: 'Sarah',
          roleRequired: 'Cashier',
          startTime: '2026-12-08T15:00:00Z',
          endTime: '2026-12-08T23:00:00Z',
          status: 'DRAFT',
        },
        {
          id: 's4',
          assignedUserId: 'u1',
          assignedStaffName: 'Sarah',
          roleRequired: 'Cashier',
          startTime: '2026-12-09T06:00:00Z',
          endTime: '2026-12-09T14:00:00Z',
          status: 'DRAFT',
        },
      ],
    });

    const categories = new Set(res.issues.map((i) => i.category));
    expect(categories.has('INSUFFICIENT_STAFFING')).toBe(true);
    expect(categories.has('LEAVE')).toBe(true);
    expect(categories.has('AVAILABILITY')).toBe(true);
    expect(categories.has('OVERLAP')).toBe(true);
    expect(categories.has('FATIGUE')).toBe(true);
    expect(categories.has('EXCESSIVE_DAYS')).toBe(true);
    expect(categories.has('WEEKLY_HOURS')).toBe(true);

    const health = await checkDatabaseHealth();
    if (health.primaryConnected) {
      const rlsCheck = await primaryPool.query(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'weekly_staffing_requirements'`
      );
      expect(rlsCheck.rows[0]?.relrowsecurity).toBe(true);
      expect(rlsCheck.rows[0]?.relforcerowsecurity).toBe(true);
    }
  });
});
