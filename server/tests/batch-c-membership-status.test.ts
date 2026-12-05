import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import app from '../src/index.js';
import { checkDatabaseHealth, primaryPool } from '../src/config/db.js';
import { authorizeActiveOrgMembership } from '../src/modules/auth/authorization.js';

async function signupCompany(suffix: string) {
  const ts = Date.now();
  const res = await request(app).post('/api/auth/signup').send({
    email: `bc-${suffix}-${ts}-${Math.random().toString(16).slice(2)}@example.com`,
    password: 'Password123!',
    name: `Owner ${suffix}`,
    accountType: 'COMPANY',
    teamName: `BC ${suffix} ${ts}`,
  });
  expect(res.status).toBe(201);
  const token = res.body.accessToken as string;
  await request(app)
    .post('/api/auth/verification/verify')
    .set('Authorization', `Bearer ${token}`)
    .send({ code: res.body.devVerificationCode });
  return { token, teamId: res.body.user.teamId as string, userId: res.body.user.id as string };
}

async function inviteAndSignup(teamId: string, ownerToken: string, role: 'MANAGER' | 'STAFF', suffix: string) {
  const email = `bc-${suffix}-${Date.now()}-${Math.random().toString(16).slice(2)}@example.com`;
  const inviteRes = await request(app)
    .post(`/api/teams/${teamId}/invites`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ email, role, fullName: `${role} ${suffix}` });
  expect(inviteRes.status).toBe(201);
  const signupRes = await request(app).post('/api/auth/signup').send({
    email, password: 'Password123!', name: `${role} ${suffix}`, accountType: 'WORKER', inviteCode: inviteRes.body.inviteCode, inviteToken: inviteRes.body.rawToken,
  });
  expect(signupRes.status).toBe(201);
  return { token: signupRes.body.accessToken as string, userId: signupRes.body.user.id as string };
}

async function setMembershipStatus(teamId: string, userId: string, status: string) {
  await primaryPool.query(
    `UPDATE team_memberships SET membership_status = $1, updated_at = NOW() WHERE team_id = $2 AND user_id = $3`,
    [status, teamId, userId]
  );
}

describe('Batch C membership-status enforcement (DB-backed)', () => {
  it('hardens protected org routes with DB-authoritative ACTIVE membership checks', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ownerA = await signupCompany('a');
    const ownerB = await signupCompany('b');
    const staffA = await inviteAndSignup(ownerA.teamId, ownerA.token, 'STAFF', 'staff');

    // Valid active membership can access protected org read route
    let res = await request(app)
      .get(`/api/teams/${ownerA.teamId}/departments`)
      .set('Authorization', `Bearer ${staffA.token}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.departments)).toBe(true);

    // Cross-org access denied
    res = await request(app)
      .get(`/api/teams/${ownerA.teamId}/departments`)
      .set('Authorization', `Bearer ${ownerB.token}`);
    expect(res.status).toBe(403);

    // Inactive membership denied
    await setMembershipStatus(ownerA.teamId, staffA.userId, 'REJECTED');
    res = await request(app)
      .get(`/api/teams/${ownerA.teamId}/departments`)
      .set('Authorization', `Bearer ${staffA.token}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');

    await setMembershipStatus(ownerA.teamId, staffA.userId, 'PENDING');
    res = await request(app)
      .get(`/api/teams/${ownerA.teamId}/departments`)
      .set('Authorization', `Bearer ${staffA.token}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');

    await setMembershipStatus(ownerA.teamId, staffA.userId, 'ACTIVE');

    // Stale JWT role claim cannot override DB membership status/role checks on protected route
    await primaryPool.query(`UPDATE team_memberships SET role='STAFF', membership_status='ACTIVE' WHERE team_id=$1 AND user_id=$2`, [ownerA.teamId, ownerA.userId]);
    // ownerA token still has OWNER role claim; make ownerA actually STAFF in DB to confirm DB authoritative on OWNER/MANAGER-only route
    res = await request(app)
      .get(`/api/teams/${ownerA.teamId}/shard-info`)
      .set('Authorization', `Bearer ${ownerA.token}`);
    expect(res.status).toBe(403);
    // restore ownerA
    await primaryPool.query(`UPDATE team_memberships SET role='OWNER', membership_status='ACTIVE' WHERE team_id=$1 AND user_id=$2`, [ownerA.teamId, ownerA.userId]);

    // switch-organization hardened: requires ACTIVE DB membership and fails closed
    res = await request(app)
      .post('/api/auth/switch-organization')
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({ teamId: ownerA.teamId });
    expect(res.status).toBe(200);
    expect(res.body.teamId).toBe(ownerA.teamId);

    await setMembershipStatus(ownerA.teamId, staffA.userId, 'PENDING');
    res = await request(app)
      .post('/api/auth/switch-organization')
      .set('Authorization', `Bearer ${staffA.token}`)
      .send({ teamId: ownerA.teamId });
    expect(res.status).toBe(403);

    await setMembershipStatus(ownerA.teamId, staffA.userId, 'REJECTED');
    res = await request(app)
      .post('/api/auth/switch-organization')
      .set('Authorization', `Bearer ${staffA.token}`)
      .send({ teamId: ownerA.teamId });
    expect(res.status).toBe(403);
  });
});

describe('Batch C DB-failure fail-closed (unit)', () => {
  it('authorizeActiveOrgMembership fails closed with 503 on DB unavailable', async () => {
    const pool = { query: vi.fn(async () => { throw new Error('db down'); }) } as any;
    const res = await authorizeActiveOrgMembership(pool, 'team-a', 'user-a');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(503);
      expect(res.code).toBe('DB_UNAVAILABLE');
    }
  });
});
