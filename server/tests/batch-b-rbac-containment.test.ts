import { describe, it, expect } from 'vitest';
import request from 'supertest';
import app from '../src/index.js';
import { checkDatabaseHealth, primaryPool, withTenantPgClient } from '../src/config/db.js';

async function signupCompany(suffix: string) {
  const ts = Date.now();
  const res = await request(app).post('/api/auth/signup').send({
    email: `bb-${suffix}-${ts}-${Math.random().toString(16).slice(2)}@example.com`,
    password: 'Password123!',
    name: `Owner ${suffix}`,
    accountType: 'COMPANY',
    teamName: `BB ${suffix} ${ts}`,
  });
  expect(res.status).toBe(201);
  const token = res.body.accessToken as string;
  await request(app)
    .post('/api/auth/verification/verify')
    .set('Authorization', `Bearer ${token}`)
    .send({ code: res.body.devVerificationCode });
  return {
    token,
    teamId: res.body.user.teamId as string,
    userId: res.body.user.id as string,
  };
}

async function inviteAndSignup(teamId: string, ownerToken: string, role: 'MANAGER' | 'STAFF', suffix: string, branch: string | null) {
  const email = `bb-${suffix}-${Date.now()}-${Math.random().toString(16).slice(2)}@example.com`;
  const inviteRes = await request(app)
    .post(`/api/teams/${teamId}/invites`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({
      email,
      role,
      fullName: `${role} ${suffix}`,
      ...(branch ? { assignedBranch: branch, authorizedBranches: [branch] } : {}),
    });
  expect(inviteRes.status).toBe(201);
  const signupRes = await request(app).post('/api/auth/signup').send({
    email,
    password: 'Password123!',
    name: `${role} ${suffix}`,
    accountType: 'WORKER',
    inviteCode: inviteRes.body.inviteCode,
    inviteToken: inviteRes.body.rawToken,
  });
  expect(signupRes.status).toBe(201);
  const membership = await primaryPool.query(
    `SELECT id FROM team_memberships WHERE team_id = $1 AND user_id = $2 LIMIT 1`,
    [teamId, signupRes.body.user.id]
  );
  return {
    token: signupRes.body.accessToken as string,
    userId: signupRes.body.user.id as string,
    membershipId: membership.rows[0]?.id as string,
    email,
  };
}

async function setManagerConfigured(teamId: string, membershipId: string, configured: boolean) {
  await primaryPool.query(
    `UPDATE team_memberships
     SET manager_permissions_configured = $1,
         manager_permissions_configured_at = CASE WHEN $1 THEN NOW() ELSE NULL END,
         manager_permissions_configured_by = NULL,
         updated_at = NOW()
     WHERE team_id = $2 AND id = $3`,
    [configured, teamId, membershipId]
  );
}

async function grantManagerPermissions(teamId: string, membershipId: string, permissionIds: string[]) {
  await withTenantPgClient(teamId, async (client) => {
    await client.query(`DELETE FROM membership_permission_grants WHERE team_id = $1 AND membership_id = $2`, [teamId, membershipId]);
    for (const pid of permissionIds) {
      await client.query(
        `INSERT INTO membership_permission_grants (id, team_id, membership_id, permission_id, created_at)
         VALUES ($1, $2, $3, $4, NOW())`,
        [`g-${Date.now()}-${Math.random().toString(16).slice(2)}`, teamId, membershipId, pid]
      );
    }
  });
}

async function setMembershipStatus(teamId: string, userId: string, status: string) {
  await primaryPool.query(
    `UPDATE team_memberships SET membership_status = $1, updated_at = NOW() WHERE team_id = $2 AND user_id = $3`,
    [status, teamId, userId]
  );
}

describe('Batch B RBAC containment (DB-backed)', () => {
  it('enforces DB-authoritative authz on scoped Batch B endpoints', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ownerA = await signupCompany('a');
    const ownerB = await signupCompany('b');

    const manager = await inviteAndSignup(ownerA.teamId, ownerA.token, 'MANAGER', 'mgr', 'Branch A');
    const managerUnconfigured = await inviteAndSignup(ownerA.teamId, ownerA.token, 'MANAGER', 'mgru', 'Branch A');
    const targetA = await inviteAndSignup(ownerA.teamId, ownerA.token, 'STAFF', 'tga', 'Branch A');
    const targetBBranch = await inviteAndSignup(ownerA.teamId, ownerA.token, 'STAFF', 'tgb', 'Branch B');

    await setManagerConfigured(ownerA.teamId, manager.membershipId, true);
    await grantManagerPermissions(ownerA.teamId, manager.membershipId, []);
    await setManagerConfigured(ownerA.teamId, managerUnconfigured.membershipId, false);

    // Owner-only endpoints: manager/stale role denied
    let res = await request(app)
      .patch(`/api/teams/${ownerA.teamId}/industry`)
      .set('Authorization', `Bearer ${manager.token}`)
      .send({ industry: 'OTHER' });
    expect(res.status).toBe(403);

    res = await request(app)
      .patch(`/api/teams/${ownerA.teamId}/country`)
      .set('Authorization', `Bearer ${manager.token}`)
      .send({ countryCode: 'GB' });
    expect(res.status).toBe(403);

    res = await request(app)
      .patch(`/api/teams/${ownerA.teamId}/members/${targetA.userId}/workplace`)
      .set('Authorization', `Bearer ${manager.token}`)
      .send({ assignedBranch: 'Branch A', authorizedBranches: ['Branch A'] });
    expect(res.status).toBe(403);

    // Cross-org access
    res = await request(app)
      .patch(`/api/teams/${ownerA.teamId}/industry`)
      .set('Authorization', `Bearer ${ownerB.token}`)
      .send({ industry: 'OTHER' });
    expect(res.status).toBe(403);

    res = await request(app)
      .post(`/api/teams/${ownerA.teamId}/departments`)
      .set('Authorization', `Bearer ${ownerB.token}`)
      .send({ name: 'X', category: 'Departments' });
    expect(res.status).toBe(403);

    // Inactive membership
    await setMembershipStatus(ownerA.teamId, manager.userId, 'REJECTED');
    res = await request(app)
      .patch(`/api/teams/${ownerA.teamId}/members/${targetA.userId}/identity`)
      .set('Authorization', `Bearer ${manager.token}`)
      .send({ companyStaffId: 'EMP-1' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MEMBERSHIP_INACTIVE');

    await setMembershipStatus(ownerA.teamId, manager.userId, 'ACTIVE');

    // Unconfigured manager
    res = await request(app)
      .patch(`/api/teams/${ownerA.teamId}/members/${targetA.userId}/identity`)
      .set('Authorization', `Bearer ${managerUnconfigured.token}`)
      .send({ companyStaffId: 'EMP-2' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('MANAGER_NOT_CONFIGURED');

    // Missing permission
    res = await request(app)
      .patch(`/api/teams/${ownerA.teamId}/members/${targetA.userId}/identity`)
      .set('Authorization', `Bearer ${manager.token}`)
      .send({ companyStaffId: 'EMP-3' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_REQUIRED');

    // Unauthorized workplace access for configured manager with permission
    await grantManagerPermissions(ownerA.teamId, manager.membershipId, ['ORG.MEMBERS.MANAGE_PROFILES']);
    res = await request(app)
      .patch(`/api/teams/${ownerA.teamId}/members/${targetBBranch.userId}/identity`)
      .set('Authorization', `Bearer ${manager.token}`)
      .send({ companyStaffId: 'EMP-4' });
    expect(res.status).toBe(403);
    expect(['WORKPLACE_FORBIDDEN', 'WORKPLACE_SCOPE_UNVERIFIABLE']).toContain(res.body.code);

    // Authorized workplace access
    res = await request(app)
      .patch(`/api/teams/${ownerA.teamId}/members/${targetA.userId}/identity`)
      .set('Authorization', `Bearer ${manager.token}`)
      .send({ companyStaffId: 'EMP-A1' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    // Owner allowed on Owner-only endpoints
    res = await request(app)
      .patch(`/api/teams/${ownerA.teamId}/industry`)
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({ industry: 'OTHER', customIndustry: 'Test' });
    expect(res.status).toBe(200);

    res = await request(app)
      .patch(`/api/teams/${ownerA.teamId}/country`)
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({ countryCode: 'GB' });
    expect(res.status).toBe(200);

    res = await request(app)
      .patch(`/api/teams/${ownerA.teamId}/members/${targetA.userId}/workplace`)
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({ assignedBranch: 'Branch A', authorizedBranches: ['Branch A'] });
    expect(res.status).toBe(200);

    // Departments - Owner-only
    res = await request(app)
      .post(`/api/teams/${ownerA.teamId}/departments`)
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({ name: 'Dept A', category: 'Departments' });
    expect(res.status).toBe(201);
    const deptId = res.body.department?.id;
    expect(deptId).toBeTruthy();

    res = await request(app)
      .post(`/api/teams/${ownerA.teamId}/departments`)
      .set('Authorization', `Bearer ${manager.token}`)
      .send({ name: 'Dept B', category: 'Departments' });
    expect(res.status).toBe(403);

    res = await request(app)
      .patch(`/api/teams/${ownerA.teamId}/departments/${deptId}`)
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({ name: 'Dept A2' });
    expect(res.status).toBe(200);

    res = await request(app)
      .delete(`/api/teams/${ownerA.teamId}/departments/${deptId}`)
      .set('Authorization', `Bearer ${ownerA.token}`);
    expect(res.status).toBe(200);

    // Batch create also Owner-only
    res = await request(app)
      .post(`/api/teams/${ownerA.teamId}/departments/batch`)
      .set('Authorization', `Bearer ${manager.token}`)
      .send({ departments: [{ name: 'Batch X' }] });
    expect(res.status).toBe(403);
  });
});
