import { describe, it, expect, afterAll, vi } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import app from '../src/index.js';
import { primaryPool, withTenantPgClient, checkDatabaseHealth } from '../src/config/db.js';

async function setupOrg(suffix: string) {
  const ownerRes = await request(app).post('/api/auth/signup').send({
    email: `claim-owner-${suffix}@example.com`,
    password: 'Password123!',
    name: `Owner ${suffix}`,
    accountType: 'COMPANY',
    teamName: `Claim Org ${suffix}`,
  });
  expect(ownerRes.status).toBe(201);
  const ownerToken = ownerRes.body.accessToken as string;
  const teamId = ownerRes.body.user.teamId as string;
  const ownerId = ownerRes.body.user.id as string;

  await request(app)
    .post('/api/auth/verification/verify')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ code: ownerRes.body.devVerificationCode });

  const inviteEmp = async (label: string) => {
    const email = `claim-${label}-${suffix}@example.com`;
    const inv = await request(app)
      .post(`/api/teams/${teamId}/invites`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email, role: 'STAFF', fullName: `Emp ${label} ${suffix}`, assignedBranch: 'Main', authorizedBranches: ['Main'] });
    expect(inv.status).toBe(201);
    const empRes = await request(app).post('/api/auth/signup').send({
      email,
      password: 'Password123!',
      name: `Emp ${label} ${suffix}`,
      accountType: 'WORKER',
      inviteCode: inv.body.inviteCode,
      inviteToken: inv.body.rawToken,
    });
    expect(empRes.status).toBe(201);
    return { id: empRes.body.user.id as string, token: empRes.body.accessToken as string, email };
  };

  return { ownerToken, teamId, ownerId, inviteEmp };
}

async function cleanup(teamIds: string[], userIds: string[]) {
  for (const teamId of teamIds) {
    try {
      await primaryPool.query('DELETE FROM activity_feed WHERE team_id = $1', [teamId]);
      await primaryPool.query('DELETE FROM shifts WHERE team_id = $1', [teamId]);
      await primaryPool.query('DELETE FROM time_off_requests WHERE team_id = $1', [teamId]);
      await primaryPool.query('DELETE FROM staff_availability WHERE team_id = $1', [teamId]);
      await primaryPool.query('DELETE FROM availability_change_requests WHERE team_id = $1', [teamId]);
      await primaryPool.query('DELETE FROM team_memberships WHERE team_id = $1', [teamId]);
      await primaryPool.query('DELETE FROM team_invitations WHERE team_id = $1', [teamId]);
      await primaryPool.query('DELETE FROM teams WHERE id = $1', [teamId]);
    } catch { /* best-effort */ }
  }
  for (const userId of userIds) {
    try { await primaryPool.query('DELETE FROM users WHERE id = $1', [userId]); } catch { /* best-effort */ }
  }
}

describe('Stage 2B shift claim reliability', () => {
  const createdTeams: string[] = [];
  const createdUsers: string[] = [];

  afterAll(async () => {
    await cleanup(createdTeams, createdUsers);
  });

  it('successful claim assigns OPEN shift atomically and records activity', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;
    const suffix = `ok-${Date.now()}`;
    const env = await setupOrg(suffix);
    createdTeams.push(env.teamId);
    const emp = await env.inviteEmp('a');
    createdUsers.push(env.ownerId, emp.id);

    const start = '2026-12-14T09:00:00.000Z';
    const end = '2026-12-14T17:00:00.000Z';
    const create = await request(app)
      .post(`/api/teams/${env.teamId}/shifts`)
      .set('Authorization', `Bearer ${env.ownerToken}`)
      .send({ roleRequired: 'Cashier', department: 'Ops', branch: 'Main', startTime: start, endTime: end, status: 'OPEN' });
    expect(create.status).toBe(201);
    const shiftId = create.body.shift.id;

    const claim = await request(app)
      .post(`/api/me/shifts/${shiftId}/claim`)
      .set('Authorization', `Bearer ${emp.token}`)
      .send({ teamId: env.teamId, staffName: 'Emp A' });
    expect(claim.status).toBe(200);
    expect(claim.body.success).toBe(true);
    expect(claim.body.status).toBe('PUBLISHED');

    const dbShift = await withTenantPgClient(env.teamId, (c) =>
      c.query(`SELECT status, user_id as "userId" FROM shifts WHERE id = $1 AND team_id = $2`, [shiftId, env.teamId])
    );
    expect(dbShift.rows[0].status).toBe('PUBLISHED');
    expect(dbShift.rows[0].userId).toBe(emp.id);

    const act = await withTenantPgClient(env.teamId, (c) =>
      c.query(`SELECT type FROM activity_feed WHERE team_id = $1 AND type = 'SHIFT_CLAIMED'`, [env.teamId])
    );
    expect(act.rowCount).toBeGreaterThanOrEqual(1);
  });

  it('two concurrent claims allow exactly one success and one 409', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;
    const suffix = `race-${Date.now()}`;
    const env = await setupOrg(suffix);
    createdTeams.push(env.teamId);
    const emp1 = await env.inviteEmp('r1');
    const emp2 = await env.inviteEmp('r2');
    createdUsers.push(env.ownerId, emp1.id, emp2.id);

    const start = '2026-12-15T09:00:00.000Z';
    const end = '2026-12-15T17:00:00.000Z';
    const create = await request(app)
      .post(`/api/teams/${env.teamId}/shifts`)
      .set('Authorization', `Bearer ${env.ownerToken}`)
      .send({ roleRequired: 'Runner', department: 'Ops', branch: 'Main', startTime: start, endTime: end, status: 'OPEN' });
    expect(create.status).toBe(201);
    const shiftId = create.body.shift.id;

    const [r1, r2] = await Promise.all([
      request(app).post(`/api/me/shifts/${shiftId}/claim`).set('Authorization', `Bearer ${emp1.token}`).send({ teamId: env.teamId }),
      request(app).post(`/api/me/shifts/${shiftId}/claim`).set('Authorization', `Bearer ${emp2.token}`).send({ teamId: env.teamId }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);

    const dbShift = await withTenantPgClient(env.teamId, (c) =>
      c.query(`SELECT user_id as "userId", status FROM shifts WHERE id = $1 AND team_id = $2`, [shiftId, env.teamId])
    );
    expect(dbShift.rows[0].status).toBe('PUBLISHED');
    expect([emp1.id, emp2.id]).toContain(dbShift.rows[0].userId);

    const acts = await withTenantPgClient(env.teamId, (c) =>
      c.query(`SELECT id FROM activity_feed WHERE team_id = $1 AND type = 'SHIFT_CLAIMED' AND details::text LIKE $2`, [env.teamId, `%${shiftId}%`])
    );
    expect(acts.rowCount).toBe(1);
  });

  it('stale/already claimed shift returns 409 and does not create extra activity', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;
    const suffix = `stale-${Date.now()}`;
    const env = await setupOrg(suffix);
    createdTeams.push(env.teamId);
    const emp1 = await env.inviteEmp('s1');
    const emp2 = await env.inviteEmp('s2');
    createdUsers.push(env.ownerId, emp1.id, emp2.id);

    const create = await request(app)
      .post(`/api/teams/${env.teamId}/shifts`)
      .set('Authorization', `Bearer ${env.ownerToken}`)
      .send({ roleRequired: 'Host', department: 'Ops', branch: 'Main', startTime: '2026-12-16T09:00:00.000Z', endTime: '2026-12-16T17:00:00.000Z', status: 'OPEN' });
    const shiftId = create.body.shift.id;

    const first = await request(app).post(`/api/me/shifts/${shiftId}/claim`).set('Authorization', `Bearer ${emp1.token}`).send({ teamId: env.teamId });
    expect(first.status).toBe(200);
    const second = await request(app).post(`/api/me/shifts/${shiftId}/claim`).set('Authorization', `Bearer ${emp2.token}`).send({ teamId: env.teamId });
    expect(second.status).toBe(409);

    const acts = await withTenantPgClient(env.teamId, (c) =>
      c.query(`SELECT id FROM activity_feed WHERE team_id = $1 AND type = 'SHIFT_CLAIMED' AND details::text LIKE $2`, [env.teamId, `%${shiftId}%`])
    );
    expect(acts.rowCount).toBe(1);
  });

  it('cross-organisation claim is rejected (no active membership in target org)', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;
    const suffix = `xorg-${Date.now()}`;
    const a = await setupOrg(`${suffix}-a`);
    const b = await setupOrg(`${suffix}-b`);
    createdTeams.push(a.teamId, b.teamId);
    const empA = await a.inviteEmp('xa');
    createdUsers.push(a.ownerId, b.ownerId, empA.id);

    const create = await request(app)
      .post(`/api/teams/${b.teamId}/shifts`)
      .set('Authorization', `Bearer ${b.ownerToken}`)
      .send({ roleRequired: 'Barista', department: 'Ops', branch: 'Main', startTime: '2026-12-17T09:00:00.000Z', endTime: '2026-12-17T17:00:00.000Z', status: 'OPEN' });
    expect(create.status).toBe(201);
    const shiftId = create.body.shift.id;

    const claim = await request(app)
      .post(`/api/me/shifts/${shiftId}/claim`)
      .set('Authorization', `Bearer ${empA.token}`)
      .send({ teamId: b.teamId });
    expect([403, 404]).toContain(claim.status); // 403 no active membership; 404 also acceptable if not found in tenant scope
  });

  it('approved time-off conflict blocks claim with 409', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;
    const suffix = `leave-${Date.now()}`;
    const env = await setupOrg(suffix);
    createdTeams.push(env.teamId);
    const emp = await env.inviteEmp('l1');
    createdUsers.push(env.ownerId, emp.id);

    const create = await request(app)
      .post(`/api/teams/${env.teamId}/shifts`)
      .set('Authorization', `Bearer ${env.ownerToken}`)
      .send({ roleRequired: 'Cashier', department: 'Ops', branch: 'Main', startTime: '2026-12-18T09:00:00.000Z', endTime: '2026-12-18T17:00:00.000Z', status: 'OPEN' });
    const shiftId = create.body.shift.id;

    const leave = await request(app)
      .post(`/api/teams/${env.teamId}/time-off`)
      .set('Authorization', `Bearer ${emp.token}`)
      .send({ startDate: '2026-12-18', endDate: '2026-12-18', leaveType: 'ANNUAL', reason: 'Off' });
    expect(leave.status).toBe(201);
    const review = await request(app)
      .post(`/api/teams/${env.teamId}/time-off/${leave.body.request.id}/review`)
      .set('Authorization', `Bearer ${env.ownerToken}`)
      .send({ decision: 'APPROVE' });
    expect(review.status).toBe(200);

    const claim = await request(app)
      .post(`/api/me/shifts/${shiftId}/claim`)
      .set('Authorization', `Bearer ${emp.token}`)
      .send({ teamId: env.teamId });
    expect(claim.status).toBe(409);
  });

  it('approved availability conflict prevents invalid claim (DB-backed)', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;
    const suffix = `avail-${Date.now()}`;
    const env = await setupOrg(suffix);
    createdTeams.push(env.teamId);
    const emp = await env.inviteEmp('av1');
    createdUsers.push(env.ownerId, emp.id);

    // Set Monday (2026-12-14 is a Monday) as unavailable via approved availability.
    const availRes = await request(app)
      .put(`/api/teams/${env.teamId}/availability/me`)
      .set('Authorization', `Bearer ${emp.token}`)
      .send({
        availability: [
          { dayIndex: 0, isAvailable: false, preferredWindow: 'ALL' },
          { dayIndex: 1, isAvailable: true, preferredWindow: 'ALL' },
          { dayIndex: 2, isAvailable: true, preferredWindow: 'ALL' },
          { dayIndex: 3, isAvailable: true, preferredWindow: 'ALL' },
          { dayIndex: 4, isAvailable: true, preferredWindow: 'ALL' },
          { dayIndex: 5, isAvailable: true, preferredWindow: 'ALL' },
          { dayIndex: 6, isAvailable: true, preferredWindow: 'ALL' },
        ],
      });
    expect([200, 201]).toContain(availRes.status);

    const create = await request(app)
      .post(`/api/teams/${env.teamId}/shifts`)
      .set('Authorization', `Bearer ${env.ownerToken}`)
      .send({ roleRequired: 'Cashier', department: 'Ops', branch: 'Main', startTime: '2026-12-14T09:00:00.000Z', endTime: '2026-12-14T17:00:00.000Z', status: 'OPEN' });
    expect(create.status).toBe(201);
    const shiftId = create.body.shift.id;

    const claim = await request(app)
      .post(`/api/me/shifts/${shiftId}/claim`)
      .set('Authorization', `Bearer ${emp.token}`)
      .send({ teamId: env.teamId });
    expect(claim.status).toBe(409);
  });

  it('overlapping assigned shift is detected and blocks claim (DB-backed)', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;
    const suffix = `overlap-${Date.now()}`;
    const env = await setupOrg(suffix);
    createdTeams.push(env.teamId);
    const emp = await env.inviteEmp('ov1');
    createdUsers.push(env.ownerId, emp.id);

    // Assigned shift for employee
    const assigned = await request(app)
      .post(`/api/teams/${env.teamId}/shifts`)
      .set('Authorization', `Bearer ${env.ownerToken}`)
      .send({
        roleRequired: 'Existing',
        department: 'Ops',
        branch: 'Main',
        startTime: '2026-12-21T09:00:00.000Z',
        endTime: '2026-12-21T17:00:00.000Z',
        assignedUserId: emp.id,
        status: 'PUBLISHED',
      });
    expect([200, 201]).toContain(assigned.status);

    // Overlapping OPEN shift
    const openShift = await request(app)
      .post(`/api/teams/${env.teamId}/shifts`)
      .set('Authorization', `Bearer ${env.ownerToken}`)
      .send({ roleRequired: 'Open', department: 'Ops', branch: 'Main', startTime: '2026-12-21T10:00:00.000Z', endTime: '2026-12-21T18:00:00.000Z', status: 'OPEN' });
    expect(openShift.status).toBe(201);

    const claim = await request(app)
      .post(`/api/me/shifts/${openShift.body.shift.id}/claim`)
      .set('Authorization', `Bearer ${emp.token}`)
      .send({ teamId: env.teamId });
    expect(claim.status).toBe(409);
  });

  it('fatigue warning remains non-blocking and universal 40h is not imposed when org max is high/unrestrictive (DB-backed)', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;
    const suffix = `warn-${Date.now()}`;
    const env = await setupOrg(suffix);
    createdTeams.push(env.teamId);
    const emp = await env.inviteEmp('w1');
    createdUsers.push(env.ownerId, emp.id);

    // Set high org limits to prove no universal 40h warning/block is imposed by Rota.
    await primaryPool.query(`UPDATE teams SET default_weekly_hours_limit = 999, default_max_working_days = 7 WHERE id = $1`, [env.teamId]);
    await primaryPool.query(`UPDATE team_memberships SET max_weekly_hours = NULL, max_working_days = NULL WHERE team_id = $1 AND user_id = $2`, [env.teamId, emp.id]);

    // Existing shift gives <11h rest before candidate (fatigue WARNING, should not block).
    const existing = await request(app)
      .post(`/api/teams/${env.teamId}/shifts`)
      .set('Authorization', `Bearer ${env.ownerToken}`)
      .send({
        roleRequired: 'Early',
        department: 'Ops',
        branch: 'Main',
        startTime: '2026-12-22T06:00:00.000Z',
        endTime: '2026-12-22T14:00:00.000Z',
        assignedUserId: emp.id,
        status: 'PUBLISHED',
      });
    expect([200, 201]).toContain(existing.status);

    // Candidate starts 4h after previous ends (fatigue) and would push total >40h, but org has no configured max.
    const openShift = await request(app)
      .post(`/api/teams/${env.teamId}/shifts`)
      .set('Authorization', `Bearer ${env.ownerToken}`)
      .send({ roleRequired: 'Late', department: 'Ops', branch: 'Main', startTime: '2026-12-22T18:00:00.000Z', endTime: '2026-12-23T08:00:00.000Z', status: 'OPEN' });
    expect(openShift.status).toBe(201);

    const claim = await request(app)
      .post(`/api/me/shifts/${openShift.body.shift.id}/claim`)
      .set('Authorization', `Bearer ${emp.token}`)
      .send({ teamId: env.teamId });
    expect(claim.status).toBe(200);
  });

  it('membership verification DB failure returns 503 in production/fallback-disallowed mode (fault injection)', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;
    const suffix = `m503-${Date.now()}`;
    const env = await setupOrg(suffix);
    createdTeams.push(env.teamId);
    const emp = await env.inviteEmp('m503');
    createdUsers.push(env.ownerId, emp.id);

    const create = await request(app)
      .post(`/api/teams/${env.teamId}/shifts`)
      .set('Authorization', `Bearer ${env.ownerToken}`)
      .send({ roleRequired: 'Cashier', department: 'Ops', branch: 'Main', startTime: '2026-12-24T09:00:00.000Z', endTime: '2026-12-24T17:00:00.000Z', status: 'OPEN' });
    const shiftId = create.body.shift.id;

    const prevFallback = process.env.ALLOW_IN_MEMORY_FALLBACK;
    const prevReqDb = process.env.REQUIRE_DATABASE;
    process.env.ALLOW_IN_MEMORY_FALLBACK = 'false';
    process.env.REQUIRE_DATABASE = 'true';
    const orig = primaryPool.query.bind(primaryPool);
    const spy = vi.spyOn(primaryPool, 'query').mockImplementation(async (sql: any, params?: any) => {
      const text = typeof sql === 'string' ? sql : sql?.text || '';
      if (text.includes('FROM team_memberships') && text.includes('membership_status') && params?.[0] === emp.id && params?.[1] === env.teamId) {
        throw new Error('injected db failure');
      }
      return orig(sql as any, params as any);
    });
    try {
      const claim = await request(app)
        .post(`/api/me/shifts/${shiftId}/claim`)
        .set('Authorization', `Bearer ${emp.token}`)
        .send({ teamId: env.teamId });
      expect(claim.status).toBe(503);
    } finally {
      spy.mockRestore();
      if (prevFallback === undefined) delete process.env.ALLOW_IN_MEMORY_FALLBACK; else process.env.ALLOW_IN_MEMORY_FALLBACK = prevFallback;
      if (prevReqDb === undefined) delete process.env.REQUIRE_DATABASE; else process.env.REQUIRE_DATABASE = prevReqDb;
    }
  });

  it('activity-feed insertion failure rolls back assignment (fault injection, DB-backed)', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;
    const suffix = `rb-${Date.now()}`;
    const env = await setupOrg(suffix);
    createdTeams.push(env.teamId);
    const emp = await env.inviteEmp('rb1');
    createdUsers.push(env.ownerId, emp.id);

    const create = await request(app)
      .post(`/api/teams/${env.teamId}/shifts`)
      .set('Authorization', `Bearer ${env.ownerToken}`)
      .send({ roleRequired: 'Cashier', department: 'Ops', branch: 'Main', startTime: '2026-12-25T09:00:00.000Z', endTime: '2026-12-25T17:00:00.000Z', status: 'OPEN' });
    const shiftId = create.body.shift.id;

    const prevFallback = process.env.ALLOW_IN_MEMORY_FALLBACK;
    const prevReqDb = process.env.REQUIRE_DATABASE;
    process.env.ALLOW_IN_MEMORY_FALLBACK = 'false';
    process.env.REQUIRE_DATABASE = 'true';

    // Intercept client.query at prototype level to fail the tx activity insert after claim UPDATE.
    const proto = (await import('pg')).default.Client.prototype as any;
    const realQuery = proto.query;
    let sawClaimUpdate = false;
    proto.query = function patchedQuery(this: any, sql: any, params?: any, cb?: any) {
      const text = typeof sql === 'string' ? sql : sql?.text || '';
      if (text.includes('UPDATE shifts') && text.includes("status = 'PUBLISHED'") && text.includes('RETURNING')) {
        sawClaimUpdate = true;
      }
      if (sawClaimUpdate && text.includes('INSERT INTO activity_feed') && text.includes('SHIFT_CLAIMED')) {
        const err = new Error('injected activity insert failure');
        if (typeof params === 'function') return params(err);
        if (typeof cb === 'function') return cb(err);
        return Promise.reject(err);
      }
      return realQuery.call(this, sql, params, cb);
    };

    try {
      const claim = await request(app)
        .post(`/api/me/shifts/${shiftId}/claim`)
        .set('Authorization', `Bearer ${emp.token}`)
        .send({ teamId: env.teamId });
      expect(claim.status).toBe(503);

      const dbShift = await withTenantPgClient(env.teamId, (c) =>
        c.query(`SELECT status, user_id as "userId" FROM shifts WHERE id = $1 AND team_id = $2`, [shiftId, env.teamId])
      );
      expect(dbShift.rows[0].status).toBe('OPEN');
      expect(dbShift.rows[0].userId).toBeNull();

      const acts = await withTenantPgClient(env.teamId, (c) =>
        c.query(`SELECT id FROM activity_feed WHERE team_id = $1 AND type = 'SHIFT_CLAIMED' AND details::text LIKE $2`, [env.teamId, `%${shiftId}%`])
      );
      expect(acts.rowCount).toBe(0);
    } finally {
      proto.query = realQuery;
      if (prevFallback === undefined) delete process.env.ALLOW_IN_MEMORY_FALLBACK; else process.env.ALLOW_IN_MEMORY_FALLBACK = prevFallback;
      if (prevReqDb === undefined) delete process.env.REQUIRE_DATABASE; else process.env.REQUIRE_DATABASE = prevReqDb;
    }
  });
});