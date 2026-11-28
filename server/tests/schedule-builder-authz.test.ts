import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { registerScheduleBuilderRoutes } from '../src/modules/schedules/scheduleBuilderRoutes.js';
import app from '../src/index.js';
import { primaryPool, checkDatabaseHealth } from '../src/config/db.js';

function makeApp(membershipResult: { rows?: any[]; throwError?: Error }) {
  const app = express();
  app.use(express.json());

  const primaryPool = {
    query: vi.fn(async () => {
      if (membershipResult.throwError) throw membershipResult.throwError;
      return { rows: membershipResult.rows ?? [], rowCount: (membershipResult.rows ?? []).length };
    }),
  } as any;

  const deps = {
    authenticate: (req: any, _res: any, next: any) => {
      req.user = { id: 'u-manager', team_id: 'team-a', email: 'manager@example.com', role: 'MANAGER' };
      next();
    },
    enforceTenantIsolation: (req: any, res: any, next: any) => {
      const requestedTeamId = req.params.teamId || req.body?.team_id || req.query?.team_id;
      if (requestedTeamId && requestedTeamId !== req.user.team_id) {
        res.status(403).json({ error: 'Tenant isolation violation' });
        return;
      }
      next();
    },
    requireActiveWorkspace: (_req: any, _res: any, next: any) => next(),
    primaryPool,
    getDbClientForRead: async () => primaryPool,
    isInMemoryFallbackAllowed: () => false,
    markUserWrite: async () => {},
    getMemberWorkplaceScope: async () => ({ exists: false }),
    inMemoryTeams: new Map(),
    inMemoryShiftsByTeam: new Map(),
    inMemoryMembersByTeam: new Map(),
    inMemoryTimeOffByTeam: new Map(),
    inMemoryAvailabilityByTeamUser: new Map(),
    inMemoryStaffingReqByTeamWeek: new Map(),
    inMemoryActivityFeedByTeam: new Map(),
    notificationQueue: { add: async () => {} },
  } as any;

  registerScheduleBuilderRoutes(app, deps);
  return { app, primaryPool };
}

describe('Schedule Builder manager authorisation (fail-closed)', () => {
  const weekStart = '2026-12-07';

  it('denies STAFF membership (DB authoritative) with 403', async () => {
    const { app } = makeApp({ rows: [{ role: 'STAFF', membership_status: 'ACTIVE' }] });
    const res = await request(app).get(`/api/teams/team-a/schedule-builder?weekStart=${weekStart}`);
    expect(res.status).toBe(403);
  });

  it('denies stale MANAGER JWT when DB says STAFF', async () => {
    const { app } = makeApp({ rows: [{ role: 'STAFF', membership_status: 'ACTIVE' }] });
    const res = await request(app)
      .put('/api/teams/team-a/schedule-builder/requirements')
      .send({ weekStart, requirements: [] });
    expect(res.status).toBe(403);
  });

  it('denies stale MANAGER JWT when membership no longer exists', async () => {
    const { app } = makeApp({ rows: [] });
    const res = await request(app)
      .post('/api/teams/team-a/schedule-builder/publish')
      .send({ weekStart, confirmed: true });
    expect(res.status).toBe(403);
  });

  it('denies stale MANAGER JWT when membership is REJECTED', async () => {
    const { app } = makeApp({ rows: [{ role: 'MANAGER', membership_status: 'REJECTED' }] });
    const res = await request(app)
      .post('/api/teams/team-a/schedule-builder/copy-previous')
      .send({ targetWeekStart: '2026-12-14', sourceWeekStart: weekStart });
    expect(res.status).toBe(403);
  });

  it('denies stale MANAGER JWT when membership is PENDING/inactive', async () => {
    const { app } = makeApp({ rows: [{ role: 'MANAGER', membership_status: 'PENDING' }] });
    const res = await request(app).get(`/api/teams/team-a/schedule-builder?weekStart=${weekStart}`);
    expect(res.status).toBe(403);
  });

  it('fails closed with 503 when membership DB lookup fails', async () => {
    const { app } = makeApp({ throwError: new Error('db down') });
    const res = await request(app).get(`/api/teams/team-a/schedule-builder?weekStart=${weekStart}`);
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/unavailable/i);
  });

  it('denies cross-organisation access even with MANAGER JWT role', async () => {
    const { app } = makeApp({ rows: [{ role: 'MANAGER', membership_status: 'ACTIVE' }] });
    const res = await request(app).get(`/api/teams/team-b/schedule-builder?weekStart=${weekStart}`);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/tenant isolation/i);
  });
});

describe('Schedule Builder manager authorisation (DB-backed integration)', () => {
  it('allows active OWNER and MANAGER, denies cross-org/stale membership, preserves legitimate operations', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ts = Date.now();
    const ownerRes = await request(app).post('/api/auth/signup').send({
      email: `sb-authz-owner-${ts}@example.com`,
      password: 'Password123!',
      name: 'Owner User',
      accountType: 'COMPANY',
      teamName: `Authz Team ${ts}`,
    });
    expect(ownerRes.status).toBe(201);
    const ownerToken = ownerRes.body.accessToken as string;
    const ownerId = ownerRes.body.user.id as string;
    const teamId = ownerRes.body.user.teamId as string;

    await request(app)
      .post('/api/auth/verification/verify')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ code: ownerRes.body.devVerificationCode });

    const managerInvite = await request(app)
      .post(`/api/teams/${teamId}/invites`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email: `sb-authz-manager-${ts}@example.com`, role: 'MANAGER', fullName: 'Manager User' });
    expect(managerInvite.status).toBe(201);

    const managerRes = await request(app).post('/api/auth/signup').send({
      email: `sb-authz-manager-${ts}@example.com`,
      password: 'Password123!',
      name: 'Manager User',
      accountType: 'WORKER',
      inviteCode: managerInvite.body.inviteCode,
    });
    expect(managerRes.status).toBe(201);
    const managerToken = managerRes.body.accessToken as string;
    const managerId = managerRes.body.user.id as string;

    const otherOrg = await request(app).post('/api/auth/signup').send({
      email: `sb-authz-other-${ts}@example.com`,
      password: 'Password123!',
      name: 'Other Owner',
      accountType: 'COMPANY',
      teamName: `Other Org ${ts}`,
    });
    expect(otherOrg.status).toBe(201);
    const otherToken = otherOrg.body.accessToken as string;
    const otherUserId = otherOrg.body.user.id as string;
    const otherTeamId = otherOrg.body.user.teamId as string;

    try {
      const weekStart = '2026-12-07';

      // 1. Active OWNER can access
      const ownerAccess = await request(app)
        .get(`/api/teams/${teamId}/schedule-builder?weekStart=${weekStart}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(ownerAccess.status).toBe(200);

      // 2. Active MANAGER can access
      const managerAccess = await request(app)
        .get(`/api/teams/${teamId}/schedule-builder?weekStart=${weekStart}`)
        .set('Authorization', `Bearer ${managerToken}`);
      expect(managerAccess.status).toBe(200);

      // 8. MANAGER in another organisation cannot access target org
      const crossOrg = await request(app)
        .get(`/api/teams/${teamId}/schedule-builder?weekStart=${weekStart}`)
        .set('Authorization', `Bearer ${otherToken}`);
      expect(crossOrg.status).toBe(403);

      // 9. Workplace/branch filter still works for legitimate manager (existing behaviour preserved)
      const filtered = await request(app)
        .get(`/api/teams/${teamId}/schedule-builder?weekStart=${weekStart}&branch=Main`)
        .set('Authorization', `Bearer ${managerToken}`);
      expect(filtered.status).toBe(200);

      // 10. Existing legitimate operation continues to work
      const saveReq = await request(app)
        .put(`/api/teams/${teamId}/schedule-builder/requirements`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({
          weekStart,
          requirements: [{ dayIndex: 0, shiftWindow: 'MORNING', requiredCount: 1, department: 'ALL' }],
        });
      expect(saveReq.status).toBe(200);

      // 4. Stale MANAGER JWT denied when DB says STAFF
      await primaryPool.query(
        `UPDATE team_memberships SET role = 'STAFF', updated_at = NOW() WHERE team_id = $1 AND user_id = $2`,
        [teamId, managerId]
      );
      const demoted = await request(app)
        .get(`/api/teams/${teamId}/schedule-builder?weekStart=${weekStart}`)
        .set('Authorization', `Bearer ${managerToken}`);
      expect(demoted.status).toBe(403);

      // 5. Missing membership denied
      await primaryPool.query(`DELETE FROM team_memberships WHERE team_id = $1 AND user_id = $2`, [teamId, managerId]);
      const missing = await request(app)
        .post(`/api/teams/${teamId}/schedule-builder/publish`)
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ weekStart, confirmed: true });
      expect(missing.status).toBe(403);
    } finally {
      try { await primaryPool.query('DELETE FROM teams WHERE id IN ($1, $2)', [teamId, otherTeamId]); } catch {}
      try { await primaryPool.query('DELETE FROM users WHERE id IN ($1, $2, $3)', [ownerId, managerId, otherUserId]); } catch {}
    }
  });
});
