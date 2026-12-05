import { describe, it, expect, vi } from 'vitest';
import crypto from 'node:crypto';
import {
  normalizeBranchList,
  isOrgWideWorkplaceScope,
  canAccessBranch,
  toWorkplaceScope,
  assertBranchAccess,
  constrainBranchFilter,
  authorizeActiveOrgMembership,
  resolveOrgMembership,
  type OrgMembershipRecord,
} from '../src/modules/auth/authorization.js';
import request from 'supertest';
import app from '../src/index.js';
import { checkDatabaseHealth, primaryPool, withTenantPgClient } from '../src/config/db.js';

function mockPool(result: { rows?: any[]; throwErr?: any }) {
  return {
    query: vi.fn(async () => {
      if (result.throwErr) throw result.throwErr;
      return { rows: result.rows ?? [], rowCount: (result.rows ?? []).length };
    }),
  } as any;
}

const baseMembership: OrgMembershipRecord = {
  teamId: 'team-a',
  userId: 'user-a',
  membershipId: 'm1',
  role: 'STAFF',
  membershipStatus: 'ACTIVE',
  assignedBranch: 'Branch A',
  authorizedBranches: ['Branch A'],
};

describe('authorization foundation (unit)', () => {
  it('normalizes branches with dedupe and assigned branch included', () => {
    expect(normalizeBranchList('A', ['a', 'B', 'A', ''])).toEqual(['a', 'B']);
  });

  it('treats OWNER with no configured branches as org-wide; MANAGER missing/ambiguous/empty scope is NEVER org-wide (PD-3.0-007/011)', () => {
    expect(isOrgWideWorkplaceScope('OWNER', [], { assignedBranch: null, authorizedBranches: null })).toBe(true);
    expect(isOrgWideWorkplaceScope('MANAGER', [], { assignedBranch: null, authorizedBranches: null })).toBe(false);
    expect(isOrgWideWorkplaceScope('MANAGER', [], { assignedBranch: null, authorizedBranches: [] })).toBe(false);
    expect(isOrgWideWorkplaceScope('MANAGER', [], { assignedBranch: '', authorizedBranches: [] })).toBe(false);
    expect(isOrgWideWorkplaceScope('STAFF', [], { assignedBranch: null, authorizedBranches: null })).toBe(false);
    expect(isOrgWideWorkplaceScope('MANAGER', ['A'], { assignedBranch: 'A', authorizedBranches: ['A'] })).toBe(false);
  });

  it('MANAGER with missing/ambiguous workplace scope fails closed; explicitly assigned workplaces are scoped', async () => {
    const missing = mockPool({ rows: [{ id: 'm1', team_id: 'team-a', user_id: 'user-a', role: 'MANAGER', membership_status: 'ACTIVE', assigned_branch: null, authorized_branches: [], manager_permissions_configured: false }] });
    const missingRes = await authorizeActiveOrgMembership(missing, 'team-a', 'user-a');
    expect(missingRes.ok).toBe(true);
    if (missingRes.ok) {
      expect(missingRes.value.isOrgWide).toBe(false);
      expect(missingRes.value.managerPermissionsConfigured).toBe(false);
      expect(canAccessBranch(missingRes.value, 'Branch A')).toBe(false);
      expect(canAccessBranch(missingRes.value, '')).toBe(false);
    }

    const scoped = mockPool({ rows: [{ id: 'm1', team_id: 'team-a', user_id: 'user-a', role: 'MANAGER', membership_status: 'ACTIVE', assigned_branch: 'A', authorized_branches: ['A'], manager_permissions_configured: true }] });
    const scopedRes = await authorizeActiveOrgMembership(scoped, 'team-a', 'user-a');
    expect(scopedRes.ok).toBe(true);
    if (scopedRes.ok) {
      expect(scopedRes.value.isOrgWide).toBe(false);
      expect(canAccessBranch(scopedRes.value, 'A')).toBe(true);
      expect(canAccessBranch(scopedRes.value, 'B')).toBe(false);
    }
  });

  it('fails closed on unknown/blank branch for workplace-scoped actor', () => {
    const scope = toWorkplaceScope(baseMembership);
    expect(canAccessBranch(scope, 'Branch A')).toBe(true);
    expect(canAccessBranch(scope, 'Branch B')).toBe(false);
    expect(canAccessBranch(scope, '')).toBe(false);
    expect(canAccessBranch(scope, null)).toBe(false);
  });

  it('allows org-wide actor for any branch', () => {
    const scope = toWorkplaceScope({ ...baseMembership, role: 'OWNER', assignedBranch: null, authorizedBranches: [] });
    expect(scope.isOrgWide).toBe(true);
    expect(canAccessBranch(scope, 'Any')).toBe(true);
    expect(canAccessBranch(scope, '')).toBe(true);
  });

  it('assertBranchAccess returns WORKPLACE_FORBIDDEN for different branch', () => {
    const scope = toWorkplaceScope(baseMembership);
    const denied = assertBranchAccess(scope, 'Branch B', { resourceLabel: 'shift' });
    expect(denied?.ok).toBe(false);
    expect(denied?.code).toBe('WORKPLACE_FORBIDDEN');
  });

  it('constrainBranchFilter denies unauthorized requested filter', () => {
    const scope = toWorkplaceScope(baseMembership);
    const res = constrainBranchFilter(scope, 'Branch B');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('WORKPLACE_FORBIDDEN');
  });

  it('resolveOrgMembership fails closed on DB error', async () => {
    const pool = mockPool({ throwErr: new Error('db down') });
    const res = await resolveOrgMembership(pool, 'team-a', 'user-a');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(503);
      expect(res.code).toBe('DB_UNAVAILABLE');
    }
  });

  it('resolveOrgMembership denies missing membership', async () => {
    const pool = mockPool({ rows: [] });
    const res = await resolveOrgMembership(pool, 'team-a', 'user-a');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('MEMBERSHIP_NOT_FOUND');
  });

  it('authorizeActiveOrgMembership denies PENDING/REJECTED', async () => {
    for (const status of ['PENDING', 'REJECTED']) {
      const pool = mockPool({ rows: [{ id: 'm1', team_id: 'team-a', user_id: 'user-a', role: 'STAFF', membership_status: status, assigned_branch: 'A', authorized_branches: ['A'] }] });
      const res = await authorizeActiveOrgMembership(pool, 'team-a', 'user-a');
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('MEMBERSHIP_INACTIVE');
    }
  });

  it('authorizeActiveOrgMembership returns fail-closed scope for missing/unknown workplace scope (no silent org-wide)', async () => {
    const pool = mockPool({ rows: [{ id: 'm1', team_id: 'team-a', user_id: 'user-a', role: 'STAFF', membership_status: 'ACTIVE', assigned_branch: null, authorized_branches: [] }] });
    const res = await authorizeActiveOrgMembership(pool, 'team-a', 'user-a');
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.isOrgWide).toBe(false);
      expect(res.value.authorizedBranches).toEqual([]);
      expect(canAccessBranch(res.value, 'Any')).toBe(false);
      expect(canAccessBranch(res.value, '')).toBe(false);
    }
  });

  it('authorizeActiveOrgMembership enforces allowedRoles using authoritative DB role', async () => {
    const pool = mockPool({ rows: [{ id: 'm1', team_id: 'team-a', user_id: 'user-a', role: 'STAFF', membership_status: 'ACTIVE', assigned_branch: 'A', authorized_branches: ['A'] }] });
    const res = await authorizeActiveOrgMembership(pool, 'team-a', 'user-a', { allowedRoles: ['OWNER', 'MANAGER'] });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('ROLE_FORBIDDEN');
  });

  it('authorizeActiveOrgMembership allows legitimate active scoped access for configured manager', async () => {
    const pool = mockPool({ rows: [{ id: 'm1', team_id: 'team-a', user_id: 'user-a', role: 'MANAGER', membership_status: 'ACTIVE', assigned_branch: 'A', authorized_branches: ['A'], manager_permissions_configured: true }] });
    const res = await authorizeActiveOrgMembership(pool, 'team-a', 'user-a', { allowedRoles: ['MANAGER'] });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.isOrgWide).toBe(false);
      expect(canAccessBranch(res.value, 'A')).toBe(true);
      expect(canAccessBranch(res.value, 'B')).toBe(false);
    }
  });
});

describe('authorization foundation (DB-backed integration)', () => {
  it('enforces active membership, stale role claims, cross-org and cross-workplace isolation on modified routes', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ts = Date.now();
    // Org A owner
    const ownerA = await request(app).post('/api/auth/signup').send({
      email: `s31-a-owner-${ts}@example.com`, password: 'Password123!', name: 'Owner A', accountType: 'COMPANY', teamName: `S31 A ${ts}`,
    });
    expect(ownerA.status).toBe(201);
    const tokenA = ownerA.body.accessToken as string;
    const teamA = ownerA.body.user.teamId as string;
    await request(app).post('/api/auth/verification/verify').set('Authorization', `Bearer ${tokenA}`).send({ code: ownerA.body.devVerificationCode });

    // Org B owner
    const ownerB = await request(app).post('/api/auth/signup').send({
      email: `s31-b-owner-${ts}@example.com`, password: 'Password123!', name: 'Owner B', accountType: 'COMPANY', teamName: `S31 B ${ts}`,
    });
    expect(ownerB.status).toBe(201);
    const tokenB = ownerB.body.accessToken as string;
    const teamB = ownerB.body.user.teamId as string;
    await request(app).post('/api/auth/verification/verify').set('Authorization', `Bearer ${tokenB}`).send({ code: ownerB.body.devVerificationCode });

    // Invite manager and staff into Org A with workplace scopes
    const mgrInvite = await request(app).post(`/api/teams/${teamA}/invites`).set('Authorization', `Bearer ${tokenA}`).send({
      email: `s31-a-mgr-${ts}@example.com`, role: 'MANAGER', fullName: 'Mgr A', assignedBranch: 'Branch A', authorizedBranches: ['Branch A'],
    });
    expect(mgrInvite.status).toBe(201);
    const mgrSignup = await request(app).post('/api/auth/signup').send({ email: `s31-a-mgr-${ts}@example.com`, password: 'Password123!', name: 'Mgr A', accountType: 'WORKER', inviteCode: mgrInvite.body.inviteCode, inviteToken: mgrInvite.body.rawToken });
    expect(mgrSignup.status).toBe(201);
    const mgrToken = mgrSignup.body.accessToken as string;
    const mgrId = mgrSignup.body.user.id as string;

    const staffInvite = await request(app).post(`/api/teams/${teamA}/invites`).set('Authorization', `Bearer ${tokenA}`).send({
      email: `s31-a-staff-${ts}@example.com`, role: 'STAFF', fullName: 'Staff A', assignedBranch: 'Branch B', authorizedBranches: ['Branch B'],
    });
    expect(staffInvite.status).toBe(201);
    const staffSignup = await request(app).post('/api/auth/signup').send({ email: `s31-a-staff-${ts}@example.com`, password: 'Password123!', name: 'Staff A', accountType: 'WORKER', inviteCode: staffInvite.body.inviteCode, inviteToken: staffInvite.body.rawToken });
    expect(staffSignup.status).toBe(201);
    const staffToken = staffSignup.body.accessToken as string;
    const staffId = staffSignup.body.user.id as string;

    // Legitimate owner can list members
    const membersRes = await request(app).get(`/api/teams/${teamA}/members`).set('Authorization', `Bearer ${tokenA}`);
    expect(membersRes.status).toBe(200);
    expect(Array.isArray(membersRes.body.members)).toBe(true);

    // Cross-org: owner B token cannot access team A
    const crossOrg = await request(app).get(`/api/teams/${teamA}/members`).set('Authorization', `Bearer ${tokenB}`);
    expect(crossOrg.status).toBe(403);

    // Stale/forged role claim: demote manager to STAFF in DB, manager token should not get manager access
    await primaryPool.query(`UPDATE team_memberships SET role='STAFF' WHERE team_id=$1 AND user_id=$2`, [teamA, mgrId]);
    const staleRole = await request(app).get(`/api/teams/${teamA}/members`).set('Authorization', `Bearer ${mgrToken}`);
    expect(staleRole.status).toBe(403);

    // Restore manager role but set membership PENDING -> denied
    await primaryPool.query(`UPDATE team_memberships SET role='MANAGER', membership_status='PENDING' WHERE team_id=$1 AND user_id=$2`, [teamA, mgrId]);
    const pendingDenied = await request(app).get(`/api/teams/${teamA}/members`).set('Authorization', `Bearer ${mgrToken}`);
    expect(pendingDenied.status).toBe(403);

    // Set REJECTED -> denied
    await primaryPool.query(`UPDATE team_memberships SET membership_status='REJECTED' WHERE team_id=$1 AND user_id=$2`, [teamA, mgrId]);
    const rejectedDenied = await request(app).get(`/api/teams/${teamA}/members`).set('Authorization', `Bearer ${mgrToken}`);
    expect(rejectedDenied.status).toBe(403);

    // Restore active manager for workplace tests
    await primaryPool.query(`UPDATE team_memberships SET role='MANAGER', membership_status='ACTIVE', assigned_branch='Branch A', authorized_branches=ARRAY['Branch A']::text[] WHERE team_id=$1 AND user_id=$2`, [teamA, mgrId]);

    // Create shift in Branch B by owner
    const shiftB = await request(app).post(`/api/teams/${teamA}/shifts`).set('Authorization', `Bearer ${tokenA}`).send({
      startTime: new Date(Date.now()+86400000).toISOString(), endTime: new Date(Date.now()+90000000).toISOString(),
      roleRequired: 'STAFF', branch: 'Branch B', department: 'Ops',
    });
    expect([200,201]).toContain(shiftB.status);
    const shiftBId = shiftB.body.id || shiftB.body.shift?.id;

    // Manager scoped to Branch A cannot modify Branch B shift (cross-workplace write)
    if (shiftBId) {
      const crossWpWrite = await request(app).patch(`/api/teams/${teamA}/shifts/${shiftBId}`).set('Authorization', `Bearer ${mgrToken}`).send({ notes: 'x' });
      expect([403,404]).toContain(crossWpWrite.status);
    }

    // Manager scoped to Branch A requests shifts - should not see Branch B shift
    const shiftsRead = await request(app).get(`/api/teams/${teamA}/shifts`).set('Authorization', `Bearer ${mgrToken}`);
    expect(shiftsRead.status).toBe(200);
    const visible = (shiftsRead.body.shifts || []);
    expect(visible.some((s: any) => String(s.branch) === 'Branch B')).toBe(false);

    // Unknown/missing workplace scope fails closed
    await primaryPool.query(`UPDATE team_memberships SET assigned_branch=NULL, authorized_branches=NULL WHERE team_id=$1 AND user_id=$2`, [teamA, staffId]);
    const unknownScope = await request(app).get(`/api/teams/${teamA}/shifts`).set('Authorization', `Bearer ${staffToken}`);
    expect([403,503]).toContain(unknownScope.status);

    // Cross-org resource access attempt with valid A token on B team
    const crossOrgRes = await request(app).get(`/api/teams/${teamB}/shifts`).set('Authorization', `Bearer ${tokenA}`);
    expect(crossOrgRes.status).toBe(403);
  });
});


describe('RBAC v1 foundation (PD-3.0-008..012)', () => {
  it('denies protected manager operation when manager is not configured (PD-3.0-011)', async () => {
    const pool = mockPool({ rows: [{ id: 'm1', team_id: 't1', user_id: 'u1', role: 'MANAGER', membership_status: 'ACTIVE', assigned_branch: 'A', authorized_branches: ['A'], manager_permissions_configured: false }] });
    const res = await authorizeActiveOrgMembership(pool, 't1', 'u1', { allowedRoles: ['OWNER','MANAGER'], requiredPermissions: ['SCHED.SHIFTS.CREATE'] });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('MANAGER_NOT_CONFIGURED');
  });

  it('denies manager without required permission and allows when granted (DB-authoritative)', async () => {
    // First query: membership, second: grants
    const calls: any[] = [];
    const pool = {
      query: async (sql: string) => {
        calls.push(sql);
        if (sql.includes('FROM team_memberships')) return { rows: [{ id: 'm1', team_id: 't1', user_id: 'u1', role: 'MANAGER', membership_status: 'ACTIVE', assigned_branch: 'A', authorized_branches: ['A'], manager_permissions_configured: true }], rowCount: 1 };
        if (sql.includes('FROM membership_permission_grants')) return { rows: [{ permission_id: 'SCHED.SHIFTS.VIEW' }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }
    } as any;
    const denied = await authorizeActiveOrgMembership(pool, 't1', 'u1', { allowedRoles: ['OWNER','MANAGER'], requiredPermissions: ['SCHED.SHIFTS.CREATE'] });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe('PERMISSION_REQUIRED');

    const pool2 = {
      query: async (sql: string) => {
        if (sql.includes('FROM team_memberships')) return { rows: [{ id: 'm1', team_id: 't1', user_id: 'u1', role: 'MANAGER', membership_status: 'ACTIVE', assigned_branch: 'A', authorized_branches: ['A'], manager_permissions_configured: true }], rowCount: 1 };
        if (sql.includes('FROM membership_permission_grants')) return { rows: [{ permission_id: 'SCHED.SHIFTS.CREATE' }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }
    } as any;
    const allowed = await authorizeActiveOrgMembership(pool2, 't1', 'u1', { allowedRoles: ['OWNER','MANAGER'], requiredPermissions: ['SCHED.SHIFTS.CREATE'] });
    expect(allowed.ok).toBe(true);
  });

  it('OWNER bypasses manager permission grants but remains org-scoped (PD-3.0-007)', async () => {
    const pool = mockPool({ rows: [{ id: 'o1', team_id: 't1', user_id: 'u1', role: 'OWNER', membership_status: 'ACTIVE', assigned_branch: null, authorized_branches: null, manager_permissions_configured: false }] });
    const res = await authorizeActiveOrgMembership(pool, 't1', 'u1', { allowedRoles: ['OWNER','MANAGER'], requiredPermissions: ['SCHED.SHIFTS.CREATE'] });
    expect(res.ok).toBe(true);
  });
});


describe('RBAC v1 DB-backed (PD-3.0-008..012)', () => {
  it('owner can assign/revoke manager permissions; revocation takes effect on next request; cross-org isolation; self-escalation denied', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;
    const ts = Date.now();

    const ownerA = await request(app).post('/api/auth/signup').send({ email: `rbac-a-owner-${ts}@example.com`, password: 'Password123!', name: 'Owner A', accountType: 'COMPANY', teamName: `RBAC A ${ts}` });
    expect(ownerA.status).toBe(201);
    const tokenA = ownerA.body.accessToken; const teamA = ownerA.body.user.teamId;
    await request(app).post('/api/auth/verification/verify').set('Authorization', `Bearer ${tokenA}`).send({ code: ownerA.body.devVerificationCode });

    const ownerB = await request(app).post('/api/auth/signup').send({ email: `rbac-b-owner-${ts}@example.com`, password: 'Password123!', name: 'Owner B', accountType: 'COMPANY', teamName: `RBAC B ${ts}` });
    expect(ownerB.status).toBe(201);
    const tokenB = ownerB.body.accessToken; const teamB = ownerB.body.user.teamId;
    await request(app).post('/api/auth/verification/verify').set('Authorization', `Bearer ${tokenB}`).send({ code: ownerB.body.devVerificationCode });

    const mgrInvite = await request(app).post(`/api/teams/${teamA}/invites`).set('Authorization', `Bearer ${tokenA}`).send({ email: `rbac-mgr-${ts}@example.com`, role: 'MANAGER', fullName: 'Mgr', assignedBranch: 'Branch A', authorizedBranches: ['Branch A'] });
    expect(mgrInvite.status).toBe(201);
    const mgrSignup = await request(app).post('/api/auth/signup').send({ email: `rbac-mgr-${ts}@example.com`, password: 'Password123!', name: 'Mgr', accountType: 'WORKER', inviteCode: mgrInvite.body.inviteCode, inviteToken: mgrInvite.body.rawToken });
    expect(mgrSignup.status).toBe(201);
    const mgrToken = mgrSignup.body.accessToken; const mgrId = mgrSignup.body.user.id;

    // Unconfigured manager denied protected op (create shift)
    const deniedUnconfigured = await request(app).post(`/api/teams/${teamA}/shifts`).set('Authorization', `Bearer ${mgrToken}`).send({ startTime: new Date(Date.now()+86400000).toISOString(), endTime: new Date(Date.now()+90000000).toISOString(), roleRequired: 'STAFF', branch: 'Branch A', department: 'Ops' });
    expect(deniedUnconfigured.status).toBe(403);

    // Owner reads catalogue
    const cat = await request(app).get(`/api/teams/${teamA}/permissions/catalogue`).set('Authorization', `Bearer ${tokenA}`);
    expect(cat.status).toBe(200);
    expect(Array.isArray(cat.body.catalogue)).toBe(true);
    expect(cat.body.catalogue.some((p: any) => p.id === 'SCHED.SHIFTS.CREATE')).toBe(true);

    // Owner grants SCHED.SHIFTS.CREATE
    const grant = await request(app).put(`/api/teams/${teamA}/members/${mgrId}/manager-permissions`).set('Authorization', `Bearer ${tokenA}`).send({ permissions: ['SCHED.SHIFTS.CREATE', 'SCHED.SHIFTS.VIEW'] });
    expect(grant.status).toBe(200);
    expect(grant.body.managerPermissionsConfigured).toBe(true);

    // Same session now allowed to create shift in authorized branch
    const createOk = await request(app).post(`/api/teams/${teamA}/shifts`).set('Authorization', `Bearer ${mgrToken}`).send({ startTime: new Date(Date.now()+86400000).toISOString(), endTime: new Date(Date.now()+90000000).toISOString(), roleRequired: 'STAFF', branch: 'Branch A', department: 'Ops' });
    expect([200,201]).toContain(createOk.status);

    // No workplace access => denied even with permission
    const deniedWp = await request(app).post(`/api/teams/${teamA}/shifts`).set('Authorization', `Bearer ${mgrToken}`).send({ startTime: new Date(Date.now()+96400000).toISOString(), endTime: new Date(Date.now()+100000000).toISOString(), roleRequired: 'STAFF', branch: 'Branch B', department: 'Ops' });
    expect(deniedWp.status).toBe(403);

    // Revoke permission - next request with same session denied
    const revoke = await request(app).put(`/api/teams/${teamA}/members/${mgrId}/manager-permissions`).set('Authorization', `Bearer ${tokenA}`).send({ permissions: ['SCHED.SHIFTS.VIEW'] });
    expect(revoke.status).toBe(200);
    const afterRevoke = await request(app).post(`/api/teams/${teamA}/shifts`).set('Authorization', `Bearer ${mgrToken}`).send({ startTime: new Date(Date.now()+106400000).toISOString(), endTime: new Date(Date.now()+110000000).toISOString(), roleRequired: 'STAFF', branch: 'Branch A', department: 'Ops' });
    expect(afterRevoke.status).toBe(403);

    // Manager cannot self-assign permissions
    const selfAssign = await request(app).put(`/api/teams/${teamA}/members/${mgrId}/manager-permissions`).set('Authorization', `Bearer ${mgrToken}`).send({ permissions: ['SCHED.SHIFTS.CREATE'] });
    expect([403,401]).toContain(selfAssign.status);

    // Cross-org permission read/write denied
    const crossRead = await request(app).get(`/api/teams/${teamA}/members/${mgrId}/manager-permissions`).set('Authorization', `Bearer ${tokenB}`);
    expect(crossRead.status).toBe(403);
    const crossWrite = await request(app).put(`/api/teams/${teamA}/members/${mgrId}/manager-permissions`).set('Authorization', `Bearer ${tokenB}`).send({ permissions: ['SCHED.SHIFTS.CREATE'] });
    expect(crossWrite.status).toBe(403);

    // Unknown permission rejected
    const unknown = await request(app).put(`/api/teams/${teamA}/members/${mgrId}/manager-permissions`).set('Authorization', `Bearer ${tokenA}`).send({ permissions: ['NOT.A.REAL.PERMISSION'] });
    expect(unknown.status).toBe(400);

    // Owner-only permission cannot be granted as manager permission
    const ownerOnly = await request(app).put(`/api/teams/${teamA}/members/${mgrId}/manager-permissions`).set('Authorization', `Bearer ${tokenA}`).send({ permissions: ['ORG.OWNERSHIP.MANAGE'] });
    expect([400,403]).toContain(ownerOnly.status);
  });
});

describe('Stage 3.1 Step 1 - absence management resource authorization (PD-3.0-013)', () => {
  it('enforces linked-shift workplace scope, null-shift owner-only, and fail-closed resource checks', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ts = Date.now();
    const ownerA = await request(app).post('/api/auth/signup').send({
      email: `abs-a-owner-${ts}@example.com`, password: 'Password123!', name: 'Owner A', accountType: 'COMPANY', teamName: `ABS A ${ts}`,
    });
    expect(ownerA.status).toBe(201);
    const tokenA = ownerA.body.accessToken as string;
    const teamA = ownerA.body.user.teamId as string;
    await request(app).post('/api/auth/verification/verify').set('Authorization', `Bearer ${tokenA}`).send({ code: ownerA.body.devVerificationCode });

    const ownerB = await request(app).post('/api/auth/signup').send({
      email: `abs-b-owner-${ts}@example.com`, password: 'Password123!', name: 'Owner B', accountType: 'COMPANY', teamName: `ABS B ${ts}`,
    });
    expect(ownerB.status).toBe(201);
    const tokenB = ownerB.body.accessToken as string;
    const teamB = ownerB.body.user.teamId as string;
    await request(app).post('/api/auth/verification/verify').set('Authorization', `Bearer ${tokenB}`).send({ code: ownerB.body.devVerificationCode });

    const mgrInvite = await request(app).post(`/api/teams/${teamA}/invites`).set('Authorization', `Bearer ${tokenA}`).send({
      email: `abs-mgr-${ts}@example.com`, role: 'MANAGER', fullName: 'Mgr Ikeja', assignedBranch: 'Ikeja', authorizedBranches: ['Ikeja'],
    });
    expect(mgrInvite.status).toBe(201);
    const mgrSignup = await request(app).post('/api/auth/signup').send({
      email: `abs-mgr-${ts}@example.com`, password: 'Password123!', name: 'Mgr Ikeja', accountType: 'WORKER', inviteCode: mgrInvite.body.inviteCode, inviteToken: mgrInvite.body.rawToken,
    });
    expect(mgrSignup.status).toBe(201);
    const mgrToken = mgrSignup.body.accessToken as string;
    const mgrId = mgrSignup.body.user.id as string;

    const staffInvite = await request(app).post(`/api/teams/${teamA}/invites`).set('Authorization', `Bearer ${tokenA}`).send({
      email: `abs-staff-${ts}@example.com`, role: 'STAFF', fullName: 'Staff Multi', assignedBranch: 'Ikeja', authorizedBranches: ['Ikeja', 'Surulere'],
    });
    expect(staffInvite.status).toBe(201);
    const staffSignup = await request(app).post('/api/auth/signup').send({
      email: `abs-staff-${ts}@example.com`, password: 'Password123!', name: 'Staff Multi', accountType: 'WORKER', inviteCode: staffInvite.body.inviteCode, inviteToken: staffInvite.body.rawToken,
    });
    expect(staffSignup.status).toBe(201);
    const staffId = staffSignup.body.user.id as string;

    const grant = await request(app).put(`/api/teams/${teamA}/members/${mgrId}/manager-permissions`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ permissions: ['ATTENDANCE.MANAGE'] });
    expect(grant.status).toBe(200);

    const now = Date.now();
    const ikejaShiftRes = await request(app).post(`/api/teams/${teamA}/shifts`).set('Authorization', `Bearer ${tokenA}`).send({
      startTime: new Date(now + 86400000).toISOString(),
      endTime: new Date(now + 90000000).toISOString(),
      roleRequired: 'STAFF', branch: 'Ikeja', department: 'Ops', assignedUserId: staffId,
    });
    expect([200, 201]).toContain(ikejaShiftRes.status);
    const ikejaShiftId = ikejaShiftRes.body?.shift?.id || ikejaShiftRes.body?.id;
    expect(ikejaShiftId).toBeTruthy();

    const surulereShiftRes = await request(app).post(`/api/teams/${teamA}/shifts`).set('Authorization', `Bearer ${tokenA}`).send({
      startTime: new Date(now + 96400000).toISOString(),
      endTime: new Date(now + 100000000).toISOString(),
      roleRequired: 'STAFF', branch: 'Surulere', department: 'Ops', assignedUserId: staffId,
    });
    expect([200, 201]).toContain(surulereShiftRes.status);
    const surulereShiftId = surulereShiftRes.body?.shift?.id || surulereShiftRes.body?.id;
    expect(surulereShiftId).toBeTruthy();

    const insertAbsence = async (args: { teamId: string; userId: string; shiftId: string | null; date?: string }) => {
      const id = crypto.randomUUID();
      await withTenantPgClient(args.teamId, (client) =>
        client.query(
          `INSERT INTO absence_reports (id, team_id, user_id, shift_id, absence_date, absence_time, category, explanation, status, flagged_for_coverage, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'REPORTED',true,NOW(),NOW())`,
          [id, args.teamId, args.userId, args.shiftId, args.date || '2026-12-20', '08:00', 'SICKNESS', 'test']
        )
      );
      return id;
    };

    const absIkeja = await insertAbsence({ teamId: teamA, userId: staffId, shiftId: ikejaShiftId, date: '2026-12-20' });
    const okIkeja = await request(app)
      .post(`/api/teams/${teamA}/absences/${absIkeja}/manage`)
      .set('Authorization', `Bearer ${mgrToken}`)
      .send({ action: 'ACKNOWLEDGE', managerNotes: 'ok' });
    expect(okIkeja.status).toBe(200);

    const absSurulere = await insertAbsence({ teamId: teamA, userId: staffId, shiftId: surulereShiftId, date: '2026-12-21' });
    const deniedSurulere = await request(app)
      .post(`/api/teams/${teamA}/absences/${absSurulere}/manage`)
      .set('Authorization', `Bearer ${mgrToken}`)
      .send({ action: 'ACKNOWLEDGE' });
    expect(deniedSurulere.status).toBe(403);
    expect(['WORKPLACE_FORBIDDEN', 'WORKPLACE_SCOPE_UNVERIFIABLE']).toContain(deniedSurulere.body?.code);

    await withTenantPgClient(teamA, (client) =>
      client.query(
        `DELETE FROM membership_permission_grants WHERE team_id=$1 AND membership_id IN (SELECT id FROM team_memberships WHERE team_id=$1 AND user_id=$2)`,
        [teamA, mgrId]
      )
    );
    await primaryPool.query(`UPDATE team_memberships SET manager_permissions_configured=true WHERE team_id=$1 AND user_id=$2`, [teamA, mgrId]);
    const absIkeja2 = await insertAbsence({ teamId: teamA, userId: staffId, shiftId: ikejaShiftId, date: '2026-12-22' });
    const deniedNoPerm = await request(app)
      .post(`/api/teams/${teamA}/absences/${absIkeja2}/manage`)
      .set('Authorization', `Bearer ${mgrToken}`)
      .send({ action: 'ACKNOWLEDGE' });
    expect(deniedNoPerm.status).toBe(403);

    await request(app).put(`/api/teams/${teamA}/members/${mgrId}/manager-permissions`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ permissions: ['ATTENDANCE.MANAGE'] });

    await primaryPool.query(`UPDATE team_memberships SET manager_permissions_configured=false WHERE team_id=$1 AND user_id=$2`, [teamA, mgrId]);
    await withTenantPgClient(teamA, (client) =>
      client.query(
        `DELETE FROM membership_permission_grants WHERE team_id=$1 AND membership_id IN (SELECT id FROM team_memberships WHERE team_id=$1 AND user_id=$2)`,
        [teamA, mgrId]
      )
    );
    const absIkeja3 = await insertAbsence({ teamId: teamA, userId: staffId, shiftId: ikejaShiftId, date: '2026-12-23' });
    const deniedUnconfigured = await request(app)
      .post(`/api/teams/${teamA}/absences/${absIkeja3}/manage`)
      .set('Authorization', `Bearer ${mgrToken}`)
      .send({ action: 'ACKNOWLEDGE' });
    expect(deniedUnconfigured.status).toBe(403);

    await request(app).put(`/api/teams/${teamA}/members/${mgrId}/manager-permissions`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ permissions: ['ATTENDANCE.MANAGE'] });

    const absIkeja4 = await insertAbsence({ teamId: teamA, userId: staffId, shiftId: ikejaShiftId, date: '2026-12-24' });
    await primaryPool.query(`UPDATE team_memberships SET membership_status='SUSPENDED' WHERE team_id=$1 AND user_id=$2`, [teamA, staffId]);
    const deniedInactive = await request(app)
      .post(`/api/teams/${teamA}/absences/${absIkeja4}/manage`)
      .set('Authorization', `Bearer ${mgrToken}`)
      .send({ action: 'ACKNOWLEDGE' });
    expect([403, 404]).toContain(deniedInactive.status);
    await primaryPool.query(`UPDATE team_memberships SET membership_status='ACTIVE' WHERE team_id=$1 AND user_id=$2`, [teamA, staffId]);

    const absNoShift = await insertAbsence({ teamId: teamA, userId: staffId, shiftId: null, date: '2026-12-25' });
    const deniedNoShiftMgr = await request(app)
      .post(`/api/teams/${teamA}/absences/${absNoShift}/manage`)
      .set('Authorization', `Bearer ${mgrToken}`)
      .send({ action: 'ACKNOWLEDGE' });
    expect(deniedNoShiftMgr.status).toBe(403);

    const absNoShiftOwner = await insertAbsence({ teamId: teamA, userId: staffId, shiftId: null, date: '2026-12-26' });
    const ownerNoShift = await request(app)
      .post(`/api/teams/${teamA}/absences/${absNoShiftOwner}/manage`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ action: 'ACKNOWLEDGE' });
    expect(ownerNoShift.status).toBe(200);

    const shiftBRes = await request(app).post(`/api/teams/${teamB}/shifts`).set('Authorization', `Bearer ${tokenB}`).send({
      startTime: new Date(now + 106400000).toISOString(),
      endTime: new Date(now + 110000000).toISOString(),
      roleRequired: 'STAFF', branch: 'Main', department: 'Ops',
    });
    expect([200, 201]).toContain(shiftBRes.status);
    const shiftBId = shiftBRes.body?.shift?.id || shiftBRes.body?.id;
    const absCrossOrg = await insertAbsence({ teamId: teamA, userId: staffId, shiftId: shiftBId, date: '2026-12-27' });
    const crossOrgDenied = await request(app)
      .post(`/api/teams/${teamA}/absences/${absCrossOrg}/manage`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ action: 'ACKNOWLEDGE' });
    expect([403, 404]).toContain(crossOrgDenied.status);

    const nullBranchShiftId = crypto.randomUUID();
    await withTenantPgClient(teamA, (client) =>
      client.query(
        `INSERT INTO shifts (id, team_id, user_id, role_required, department, branch, start_time, end_time, status, created_at, updated_at)
         VALUES ($1,$2,$3,'STAFF','Ops',NULL,$4,$5,'PUBLISHED',NOW(),NOW())`,
        [nullBranchShiftId, teamA, staffId, new Date(now + 116400000).toISOString(), new Date(now + 120000000).toISOString()]
      )
    );
    const absNullBranch = await insertAbsence({ teamId: teamA, userId: staffId, shiftId: nullBranchShiftId, date: '2026-12-28' });
    const deniedNullBranch = await request(app)
      .post(`/api/teams/${teamA}/absences/${absNullBranch}/manage`)
      .set('Authorization', `Bearer ${mgrToken}`)
      .send({ action: 'ACKNOWLEDGE' });
    expect(deniedNullBranch.status).toBe(403);
    expect(deniedNullBranch.body?.code).toBe('WORKPLACE_SCOPE_UNVERIFIABLE');
  });

  it('revalidates manager ATTENDANCE.MANAGE in-transaction and keeps owner no-shift behavior', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ts = Date.now();
    const owner = await request(app).post('/api/auth/signup').send({
      email: `abs2-owner-${ts}@example.com`, password: 'Password123!', name: 'Owner', accountType: 'COMPANY', teamName: `ABS2 ${ts}`,
    });
    expect(owner.status).toBe(201);
    const ownerToken = owner.body.accessToken as string;
    const teamId = owner.body.user.teamId as string;
    await request(app).post('/api/auth/verification/verify').set('Authorization', `Bearer ${ownerToken}`).send({ code: owner.body.devVerificationCode });

    const mgrInvite = await request(app).post(`/api/teams/${teamId}/invites`).set('Authorization', `Bearer ${ownerToken}`).send({
      email: `abs2-mgr-${ts}@example.com`, role: 'MANAGER', fullName: 'Mgr', assignedBranch: 'Ikeja', authorizedBranches: ['Ikeja'],
    });
    expect(mgrInvite.status).toBe(201);
    const mgrSignup = await request(app).post('/api/auth/signup').send({
      email: `abs2-mgr-${ts}@example.com`, password: 'Password123!', name: 'Mgr', accountType: 'WORKER', inviteCode: mgrInvite.body.inviteCode, inviteToken: mgrInvite.body.rawToken,
    });
    expect(mgrSignup.status).toBe(201);
    const mgrToken = mgrSignup.body.accessToken as string;
    const mgrId = mgrSignup.body.user.id as string;

    const staffInvite = await request(app).post(`/api/teams/${teamId}/invites`).set('Authorization', `Bearer ${ownerToken}`).send({
      email: `abs2-staff-${ts}@example.com`, role: 'STAFF', fullName: 'Staff', assignedBranch: 'Ikeja', authorizedBranches: ['Ikeja'],
    });
    expect(staffInvite.status).toBe(201);
    const staffSignup = await request(app).post('/api/auth/signup').send({
      email: `abs2-staff-${ts}@example.com`, password: 'Password123!', name: 'Staff', accountType: 'WORKER', inviteCode: staffInvite.body.inviteCode, inviteToken: staffInvite.body.rawToken,
    });
    expect(staffSignup.status).toBe(201);
    const staffId = staffSignup.body.user.id as string;

    const now = Date.now();
    const shiftRes = await request(app).post(`/api/teams/${teamId}/shifts`).set('Authorization', `Bearer ${ownerToken}`).send({
      startTime: new Date(now + 86400000).toISOString(),
      endTime: new Date(now + 90000000).toISOString(),
      roleRequired: 'STAFF', branch: 'Ikeja', department: 'Ops', assignedUserId: staffId,
    });
    expect([200, 201]).toContain(shiftRes.status);
    const shiftId = shiftRes.body?.shift?.id || shiftRes.body?.id;

    const insertAbsence = async (date: string) => {
      const id = crypto.randomUUID();
      await withTenantPgClient(teamId, (client) =>
        client.query(
          `INSERT INTO absence_reports (id, team_id, user_id, shift_id, absence_date, absence_time, category, explanation, status, flagged_for_coverage, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,'08:00','SICKNESS','test','REPORTED',true,NOW(),NOW())`,
          [id, teamId, staffId, shiftId, date]
        )
      );
      return id;
    };

    // Grant then revoke - transactional revalidation should deny after revoke.
    const grant = await request(app).put(`/api/teams/${teamId}/members/${mgrId}/manager-permissions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ permissions: ['ATTENDANCE.MANAGE'] });
    expect(grant.status).toBe(200);

    const absOk = await insertAbsence('2026-12-20');
    const ok = await request(app).post(`/api/teams/${teamId}/absences/${absOk}/manage`)
      .set('Authorization', `Bearer ${mgrToken}`).send({ action: 'ACKNOWLEDGE' });
    expect(ok.status).toBe(200);

    const revoke = await request(app).put(`/api/teams/${teamId}/members/${mgrId}/manager-permissions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ permissions: [] });
    expect(revoke.status).toBe(200);

    const absDenied = await insertAbsence('2026-12-21');
    const denied = await request(app).post(`/api/teams/${teamId}/absences/${absDenied}/manage`)
      .set('Authorization', `Bearer ${mgrToken}`).send({ action: 'ACKNOWLEDGE' });
    expect(denied.status).toBe(403);
    expect(['PERMISSION_REQUIRED', 'MANAGER_NOT_CONFIGURED']).toContain(denied.body?.code);

    // Owner can still manage no-shift absence (org-wide owner authority preserved).
    const noShiftId = crypto.randomUUID();
    await withTenantPgClient(teamId, (client) =>
      client.query(
        `INSERT INTO absence_reports (id, team_id, user_id, shift_id, absence_date, absence_time, category, explanation, status, flagged_for_coverage, created_at, updated_at)
         VALUES ($1,$2,$3,NULL,$4,'08:00','SICKNESS','test','REPORTED',true,NOW(),NOW())`,
        [noShiftId, teamId, staffId, '2026-12-22']
      )
    );
    const ownerRes = await request(app).post(`/api/teams/${teamId}/absences/${noShiftId}/manage`)
      .set('Authorization', `Bearer ${ownerToken}`).send({ action: 'ACKNOWLEDGE' });
    expect(ownerRes.status).toBe(200);
  });
});
