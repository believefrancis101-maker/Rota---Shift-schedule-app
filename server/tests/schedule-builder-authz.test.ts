import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import { registerScheduleBuilderRoutes } from '../src/modules/schedules/scheduleBuilderRoutes.js';
import { authorizeActiveOrgMembership } from '../src/modules/auth/authorization.js';
import app from '../src/index.js';
import { primaryPool, checkDatabaseHealth, withTenantPgClient } from '../src/config/db.js';

function addDaysIso(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function makeApp(membershipResult: { rows?: any[]; throwError?: Error }) {
  const app = express();
  app.use(express.json());

  const primaryPool = {
    query: vi.fn(async () => {
      if (membershipResult.throwError) throw membershipResult.throwError;
      return { rows: membershipResult.rows ?? [], rowCount: (membershipResult.rows ?? []).length };
    }),
  } as any;

  const requireOrgAccess = (opts?: any) => async (req: any, res: any, next: any) => {
    const teamId = String(req.params.teamId || req.body?.team_id || req.query?.team_id || '').trim();
    if (!teamId) { res.status(403).json({ error: 'Organisation scope is required.', code: 'TENANT_MISMATCH' }); return; }
    const auth = await authorizeActiveOrgMembership(primaryPool as any, teamId, req.user.id, opts);
    if (!auth.ok) { res.status(auth.status).json({ error: auth.error, code: auth.code, ...(auth.details ? { details: auth.details } : {}) }); return; }
    req.orgScope = auth.value;
    req.user.role = auth.value.role;
    next();
  };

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
    requireOrgAccess,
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
  const weekStart = '2026-12-07';
  const prevWeekStart = '2026-11-30';

  async function signupCompany(suffix: string) {
    const res = await request(app).post('/api/auth/signup').send({
      email: `sb-${suffix}-${Date.now()}-${Math.random().toString(16).slice(2)}@example.com`,
      password: 'Password123!',
      name: `Owner ${suffix}`,
      accountType: 'COMPANY',
      teamName: `Team ${suffix} ${Date.now()}`,
    });
    expect(res.status).toBe(201);
    await request(app)
      .post('/api/auth/verification/verify')
      .set('Authorization', `Bearer ${res.body.accessToken}`)
      .send({ code: res.body.devVerificationCode });
    return {
      token: res.body.accessToken as string,
      userId: res.body.user.id as string,
      teamId: res.body.user.teamId as string,
      email: res.body.user.email as string,
    };
  }

  async function inviteAndSignup(teamId: string, ownerToken: string, suffix: string, role: 'MANAGER' | 'STAFF' = 'MANAGER') {
    const email = `sb-${suffix}-${Date.now()}-${Math.random().toString(16).slice(2)}@example.com`;
    const invite = await request(app)
      .post(`/api/teams/${teamId}/invites`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email, role, fullName: `${suffix} User` });
    expect(invite.status).toBe(201);
    const signup = await request(app).post('/api/auth/signup').send({
      email,
      password: 'Password123!',
      name: `${suffix} User`,
      accountType: 'WORKER',
      inviteCode: invite.body.inviteCode,
      inviteToken: invite.body.rawToken,
    });
    expect(signup.status).toBe(201);
    return { token: signup.body.accessToken as string, userId: signup.body.user.id as string, email };
  }

  async function configureManager(teamId: string, ownerToken: string, managerUserId: string, permissions: string[]) {
    const res = await request(app)
      .put(`/api/teams/${teamId}/members/${managerUserId}/manager-permissions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ permissions });
    expect(res.status).toBe(200);
    expect(res.body.managerPermissionsConfigured).toBe(true);
    return res;
  }

  async function setMemberBranches(teamId: string, userId: string, assignedBranch: string | null, authorizedBranches: string[] | null) {
    await primaryPool.query(
      `UPDATE team_memberships SET assigned_branch = $3, authorized_branches = $4, updated_at = NOW() WHERE team_id = $1 AND user_id = $2`,
      [teamId, userId, assignedBranch, authorizedBranches]
    );
  }

  async function insertShift(teamId: string, opts: { id?: string; userId?: string | null; status?: string; branch?: string | null; start?: string; end?: string; roleRequired?: string }) {
    const id = opts.id || crypto.randomUUID();
    const start = opts.start || `${weekStart}T09:00:00Z`;
    const end = opts.end || `${weekStart}T17:00:00Z`;
    await withTenantPgClient(teamId, async (client) => {
      await client.query(
        `INSERT INTO shifts (id, team_id, user_id, role_required, department, branch, start_time, end_time, status, updated_at)
         VALUES ($1,$2,$3,$4,'General',$5,$6::timestamptz,$7::timestamptz,$8,NOW())`,
        [id, teamId, opts.userId ?? null, opts.roleRequired || 'Staff', opts.branch ?? null, start, end, opts.status || 'DRAFT']
      );
    });
    return id;
  }

  it('GET: owner allowed; configured manager with SCHED.SHIFTS.VIEW allowed; unconfigured denied; missing permission denied; cross-org/stale denied; branch filter/scope enforced', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const owner = await signupCompany('get-owner');
    const manager = await inviteAndSignup(owner.teamId, owner.token, 'get-manager');
    const other = await signupCompany('get-other');

    try {
      // Unconfigured manager denied
      const unconfigured = await request(app)
        .get(`/api/teams/${owner.teamId}/schedule-builder?weekStart=${weekStart}`)
        .set('Authorization', `Bearer ${manager.token}`);
      expect(unconfigured.status).toBe(403);
      expect(unconfigured.body.code).toBe('MANAGER_NOT_CONFIGURED');

      // Configured without SCHED.SHIFTS.VIEW denied
      await configureManager(owner.teamId, owner.token, manager.userId, ['SCHED.PUBLISH']);
      const noView = await request(app)
        .get(`/api/teams/${owner.teamId}/schedule-builder?weekStart=${weekStart}`)
        .set('Authorization', `Bearer ${manager.token}`);
      expect(noView.status).toBe(403);

      // Configure with VIEW
      await configureManager(owner.teamId, owner.token, manager.userId, ['SCHED.SHIFTS.VIEW']);
      await setMemberBranches(owner.teamId, manager.userId, 'Main', ['Main']);

      const ownerRes = await request(app)
        .get(`/api/teams/${owner.teamId}/schedule-builder?weekStart=${weekStart}`)
        .set('Authorization', `Bearer ${owner.token}`);
      expect(ownerRes.status).toBe(200);

      const mgrRes = await request(app)
        .get(`/api/teams/${owner.teamId}/schedule-builder?weekStart=${weekStart}`)
        .set('Authorization', `Bearer ${manager.token}`);
      expect(mgrRes.status).toBe(200);

      // Manager cannot request out-of-scope branch filter
      const outOfScopeBranch = await request(app)
        .get(`/api/teams/${owner.teamId}/schedule-builder?weekStart=${weekStart}&branch=OtherBranch`)
        .set('Authorization', `Bearer ${manager.token}`);
      expect(outOfScopeBranch.status).toBe(403);

      // Cross-org denied
      const crossOrg = await request(app)
        .get(`/api/teams/${owner.teamId}/schedule-builder?weekStart=${weekStart}`)
        .set('Authorization', `Bearer ${other.token}`);
      expect(crossOrg.status).toBe(403);

      // Stale membership denied
      await primaryPool.query(`UPDATE team_memberships SET role='STAFF', updated_at=NOW() WHERE team_id=$1 AND user_id=$2`, [owner.teamId, manager.userId]);
      const demoted = await request(app)
        .get(`/api/teams/${owner.teamId}/schedule-builder?weekStart=${weekStart}`)
        .set('Authorization', `Bearer ${manager.token}`);
      expect(demoted.status).toBe(403);
    } finally {
      try { await primaryPool.query('DELETE FROM teams WHERE id IN ($1,$2)', [owner.teamId, other.teamId]); } catch {}
      try { await primaryPool.query('DELETE FROM users WHERE id IN ($1,$2,$3)', [owner.userId, manager.userId, other.userId]); } catch {}
    }
  });

  it('PUT requirements: owner can change teamDefaults and staffing requirements; manager cannot change org-wide requirements/defaults; mixed payload rejected atomically', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;
    const owner = await signupCompany('put-owner');
    const manager = await inviteAndSignup(owner.teamId, owner.token, 'put-manager');
    const other = await signupCompany('put-other');
    const staffInScope = await inviteAndSignup(owner.teamId, owner.token, 'put-staff', 'STAFF');
    try {
      await configureManager(owner.teamId, owner.token, manager.userId, ['SCHED.SHIFTS.EDIT']);
      await setMemberBranches(owner.teamId, manager.userId, 'Main', ['Main']);
      await setMemberBranches(owner.teamId, staffInScope.userId, 'Main', ['Main']);

      const ownerDefaults = await request(app)
        .put(`/api/teams/${owner.teamId}/schedule-builder/requirements`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ weekStart, teamDefaults: { defaultMaxWorkingDays: 5 } });
      expect(ownerDefaults.status).toBe(200);

      // Owner can modify weekly staffing requirements
      const ownerReq = await request(app)
        .put(`/api/teams/${owner.teamId}/schedule-builder/requirements`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ weekStart, requirements: [{ dayIndex: 0, shiftWindow: 'MORNING', requiredCount: 2, department: 'ALL' }] });
      expect(ownerReq.status).toBe(200);

      const mgrDefaults = await request(app)
        .put(`/api/teams/${owner.teamId}/schedule-builder/requirements`)
        .set('Authorization', `Bearer ${manager.token}`)
        .send({ weekStart, teamDefaults: { defaultMaxWorkingDays: 4 } });
      expect(mgrDefaults.status).toBe(403);

      // Manager with SCHED.SHIFTS.EDIT cannot modify organisation-wide staffing requirements
      const mgrReq = await request(app)
        .put(`/api/teams/${owner.teamId}/schedule-builder/requirements`)
        .set('Authorization', `Bearer ${manager.token}`)
        .send({ weekStart, requirements: [{ dayIndex: 1, shiftWindow: 'MORNING', requiredCount: 9, department: 'ALL' }] });
      expect(mgrReq.status).toBe(403);

      // Mixed payload: manager tries requirements + authorized memberLimits -> atomic reject, no partial update
      const mixed = await request(app)
        .put(`/api/teams/${owner.teamId}/schedule-builder/requirements`)
        .set('Authorization', `Bearer ${manager.token}`)
        .send({
          weekStart,
          requirements: [{ dayIndex: 1, shiftWindow: 'MORNING', requiredCount: 9, department: 'ALL' }],
          memberLimits: [{ userId: staffInScope.userId, maxWorkingDays: 3 }],
        });
      expect(mixed.status).toBe(403);
      const staffAfterMixed = await primaryPool.query(`SELECT max_working_days FROM team_memberships WHERE team_id=$1 AND user_id=$2`, [owner.teamId, staffInScope.userId]);
      expect(staffAfterMixed.rows[0].max_working_days).toBeNull();
      const reqAfterMixed = await primaryPool.query(
        `SELECT required_count FROM weekly_staffing_requirements WHERE team_id=$1 AND week_start=$2::date AND day_of_week=1 AND shift_window='MORNING' AND department='ALL'`,
        [owner.teamId, weekStart]
      );
      expect(reqAfterMixed.rowCount).toBe(0); // no new requirement row from rejected mixed request

      // Unconfigured manager denied
      await primaryPool.query(`UPDATE team_memberships SET manager_permissions_configured=false, updated_at=NOW() WHERE team_id=$1 AND user_id=$2`, [owner.teamId, manager.userId]);
      await withTenantPgClient(owner.teamId, (client) =>
        client.query(
          `DELETE FROM membership_permission_grants WHERE team_id=$1 AND membership_id IN (SELECT id FROM team_memberships WHERE team_id=$1 AND user_id=$2)`,
          [owner.teamId, manager.userId]
        )
      );
      const unconfigured = await request(app)
        .put(`/api/teams/${owner.teamId}/schedule-builder/requirements`)
        .set('Authorization', `Bearer ${manager.token}`)
        .send({ weekStart, requirements: [{ dayIndex: 1, shiftWindow: 'MORNING', requiredCount: 1, department: 'ALL' }] });
      expect(unconfigured.status).toBe(403);

      // Cross-org target member denied for memberLimits (manager still cannot affect other org)
      await configureManager(owner.teamId, owner.token, manager.userId, ['SCHED.SHIFTS.EDIT']);
      const crossOrgTarget = await request(app)
        .put(`/api/teams/${owner.teamId}/schedule-builder/requirements`)
        .set('Authorization', `Bearer ${manager.token}`)
        .send({ weekStart, memberLimits: [{ userId: other.userId, maxWorkingDays: 4 }] });
      expect(crossOrgTarget.status).toBe(403);
    } finally {
      try { await primaryPool.query('DELETE FROM teams WHERE id IN ($1,$2)', [owner.teamId, other.teamId]); } catch {}
      try { await primaryPool.query('DELETE FROM users WHERE id = ANY($1::text[])', [[owner.userId, manager.userId, other.userId, staffInScope.userId]]); } catch {}
    }
  });

  it('PUT requirements: member limits enforce workplace scope and fail closed on unknown scope; authorized member allowed', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;
    const owner = await signupCompany('ml-owner');
    const manager = await inviteAndSignup(owner.teamId, owner.token, 'ml-manager');
    const staffInScope = await inviteAndSignup(owner.teamId, owner.token, 'ml-staff-in', 'STAFF');
    const staffOut = await inviteAndSignup(owner.teamId, owner.token, 'ml-staff-out', 'STAFF');
    const staffUnknown = await inviteAndSignup(owner.teamId, owner.token, 'ml-staff-unk', 'STAFF');
    try {
      await configureManager(owner.teamId, owner.token, manager.userId, ['SCHED.SHIFTS.EDIT']);
      await setMemberBranches(owner.teamId, manager.userId, 'Main', ['Main']);
      await setMemberBranches(owner.teamId, staffInScope.userId, 'Main', ['Main']);
      await setMemberBranches(owner.teamId, staffOut.userId, 'Other', ['Other']);
      await setMemberBranches(owner.teamId, staffUnknown.userId, null, []);

      const ok = await request(app)
        .put(`/api/teams/${owner.teamId}/schedule-builder/requirements`)
        .set('Authorization', `Bearer ${manager.token}`)
        .send({ weekStart, memberLimits: [{ userId: staffInScope.userId, maxWorkingDays: 5 }] });
      expect(ok.status).toBe(200);

      const out = await request(app)
        .put(`/api/teams/${owner.teamId}/schedule-builder/requirements`)
        .set('Authorization', `Bearer ${manager.token}`)
        .send({ weekStart, memberLimits: [{ userId: staffOut.userId, maxWorkingDays: 4 }] });
      expect(out.status).toBe(403);

      const unknown = await request(app)
        .put(`/api/teams/${owner.teamId}/schedule-builder/requirements`)
        .set('Authorization', `Bearer ${manager.token}`)
        .send({ weekStart, memberLimits: [{ userId: staffUnknown.userId, maxWorkingDays: 4 }] });
      expect(unknown.status).toBe(403);

      // No partial update when one member is out of scope
      const mixedMembers = await request(app)
        .put(`/api/teams/${owner.teamId}/schedule-builder/requirements`)
        .set('Authorization', `Bearer ${manager.token}`)
        .send({ weekStart, memberLimits: [{ userId: staffInScope.userId, maxWorkingDays: 3 }, { userId: staffOut.userId, maxWorkingDays: 2 }] });
      expect(mixedMembers.status).toBe(403);
      const inScopeRow = await primaryPool.query(`SELECT max_working_days FROM team_memberships WHERE team_id=$1 AND user_id=$2`, [owner.teamId, staffInScope.userId]);
      expect(Number(inScopeRow.rows[0].max_working_days)).toBe(5);
    } finally {
      try { await primaryPool.query('DELETE FROM teams WHERE id=$1', [owner.teamId]); } catch {}
      try { await primaryPool.query('DELETE FROM users WHERE id = ANY($1::text[])', [[owner.userId, manager.userId, staffInScope.userId, staffOut.userId, staffUnknown.userId]]); } catch {}
    }
  });

  it('Publish: enforces SCHED.PUBLISH, workplace scope, no partial publish, explicit ID org/eligibility checks', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;
    const owner = await signupCompany('pub-owner');
    const manager = await inviteAndSignup(owner.teamId, owner.token, 'pub-manager');
    const other = await signupCompany('pub-other');
    try {
      await setMemberBranches(owner.teamId, manager.userId, 'Main', ['Main']);
      const inScopeShift = await insertShift(owner.teamId, { branch: 'Main', status: 'DRAFT' });
      const outScopeShift = await insertShift(owner.teamId, { branch: 'Other', status: 'DRAFT', start: `${weekStart}T10:00:00Z`, end: `${weekStart}T18:00:00Z` });
      const otherShift = await insertShift(other.teamId, { branch: 'Main', status: 'DRAFT' });

      // Unconfigured manager denied
      let res = await request(app).post(`/api/teams/${owner.teamId}/schedule-builder/publish`).set('Authorization', `Bearer ${manager.token}`).send({ weekStart, confirmed: true });
      expect(res.status).toBe(403);

      // Configured without SCHED.PUBLISH denied
      await configureManager(owner.teamId, owner.token, manager.userId, ['SCHED.SHIFTS.VIEW']);
      res = await request(app).post(`/api/teams/${owner.teamId}/schedule-builder/publish`).set('Authorization', `Bearer ${manager.token}`).send({ weekStart, confirmed: true });
      expect(res.status).toBe(403);

      await configureManager(owner.teamId, owner.token, manager.userId, ['SCHED.PUBLISH']);

      // Whole-week publish fails atomically if any affected shift is out of scope
      res = await request(app).post(`/api/teams/${owner.teamId}/schedule-builder/publish`).set('Authorization', `Bearer ${manager.token}`).send({ weekStart, confirmed: true });
      expect(res.status).toBe(403);
      const stillDraft = await primaryPool.query(`SELECT status FROM shifts WHERE id = ANY($1::text[])`, [[inScopeShift, outScopeShift]]);
      expect(stillDraft.rows.every((r: any) => r.status === 'DRAFT')).toBe(true);

      // Explicit mixed in-scope/out-of-scope fails atomically
      res = await request(app).post(`/api/teams/${owner.teamId}/schedule-builder/publish`).set('Authorization', `Bearer ${manager.token}`).send({ weekStart, confirmed: true, shiftIds: [inScopeShift, outScopeShift] });
      expect(res.status).toBe(403);

      // Explicit ID from another org denied
      res = await request(app).post(`/api/teams/${owner.teamId}/schedule-builder/publish`).set('Authorization', `Bearer ${manager.token}`).send({ weekStart, confirmed: true, shiftIds: [otherShift] });
      expect([403,404]).toContain(res.status);

      // Authorized explicit publish succeeds
      res = await request(app).post(`/api/teams/${owner.teamId}/schedule-builder/publish`).set('Authorization', `Bearer ${manager.token}`).send({ weekStart, confirmed: true, shiftIds: [inScopeShift] });
      expect(res.status).toBe(200);
      expect(res.body.publishedCount).toBe(1);

      // Stale/no-longer-eligible cannot be published
      res = await request(app).post(`/api/teams/${owner.teamId}/schedule-builder/publish`).set('Authorization', `Bearer ${manager.token}`).send({ weekStart, confirmed: true, shiftIds: [inScopeShift] });
      expect(res.status).toBeGreaterThanOrEqual(400);
    } finally {
      try { await primaryPool.query('DELETE FROM teams WHERE id IN ($1,$2)', [owner.teamId, other.teamId]); } catch {}
      try { await primaryPool.query('DELETE FROM users WHERE id IN ($1,$2,$3)', [owner.userId, manager.userId, other.userId]); } catch {}
    }
  });

  it('Copy-previous: enforces SCHED.SHIFTS.CREATE, workplace scope, no partial copy, cross-org denied', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;
    const owner = await signupCompany('copy-owner');
    const manager = await inviteAndSignup(owner.teamId, owner.token, 'copy-manager');
    const other = await signupCompany('copy-other');
    try {
      await setMemberBranches(owner.teamId, manager.userId, 'Main', ['Main']);
      await insertShift(owner.teamId, { branch: 'Main', status: 'PUBLISHED', start: `${prevWeekStart}T09:00:00Z`, end: `${prevWeekStart}T17:00:00Z` });
      await insertShift(owner.teamId, { branch: 'Other', status: 'PUBLISHED', start: `${prevWeekStart}T10:00:00Z`, end: `${prevWeekStart}T18:00:00Z` });
      await insertShift(other.teamId, { branch: 'Main', status: 'PUBLISHED', start: `${prevWeekStart}T09:00:00Z`, end: `${prevWeekStart}T17:00:00Z` });

      let res = await request(app).post(`/api/teams/${owner.teamId}/schedule-builder/copy-previous`).set('Authorization', `Bearer ${manager.token}`).send({ targetWeekStart: weekStart, sourceWeekStart: prevWeekStart });
      expect(res.status).toBe(403); // unconfigured

      await configureManager(owner.teamId, owner.token, manager.userId, ['SCHED.SHIFTS.VIEW']);
      res = await request(app).post(`/api/teams/${owner.teamId}/schedule-builder/copy-previous`).set('Authorization', `Bearer ${manager.token}`).send({ targetWeekStart: weekStart, sourceWeekStart: prevWeekStart });
      expect(res.status).toBe(403); // missing CREATE

      await configureManager(owner.teamId, owner.token, manager.userId, ['SCHED.SHIFTS.CREATE']);
      // Mixed in-scope/out-of-scope source shifts -> atomic fail, no partial copy
      res = await request(app).post(`/api/teams/${owner.teamId}/schedule-builder/copy-previous`).set('Authorization', `Bearer ${manager.token}`).send({ targetWeekStart: weekStart, sourceWeekStart: prevWeekStart });
      expect(res.status).toBe(403);
      const copied = await primaryPool.query(`SELECT COUNT(*)::int AS c FROM shifts WHERE team_id=$1 AND start_time >= $2::timestamptz AND start_time < $3::timestamptz`, [owner.teamId, `${weekStart}T00:00:00Z`, `${addDaysIso(weekStart,7)}T00:00:00Z`]);
      expect(copied.rows[0].c).toBe(0);

      // Owner can copy legitimate shifts (includes both branches in org)
      res = await request(app).post(`/api/teams/${owner.teamId}/schedule-builder/copy-previous`).set('Authorization', `Bearer ${owner.token}`).send({ targetWeekStart: weekStart, sourceWeekStart: prevWeekStart });
      expect(res.status).toBe(201);
      expect(res.body.copiedCount).toBe(2);

      // Cross-org: manager cannot copy from other org by targeting other team
      res = await request(app).post(`/api/teams/${other.teamId}/schedule-builder/copy-previous`).set('Authorization', `Bearer ${manager.token}`).send({ targetWeekStart: weekStart, sourceWeekStart: prevWeekStart });
      expect(res.status).toBe(403);
    } finally {
      try { await primaryPool.query('DELETE FROM teams WHERE id IN ($1,$2)', [owner.teamId, other.teamId]); } catch {}
      try { await primaryPool.query('DELETE FROM users WHERE id IN ($1,$2,$3)', [owner.userId, manager.userId, other.userId]); } catch {}
    }
  });
});
