import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import pg from 'pg';
import type { Express } from 'express';
import { getMigrationStatus } from '../src/db/migrator.js';
import { createDisposableSuiteHarness, withDatabaseName } from './support/disposable-suite-lifecycle.js';

describe('Stage 3.1 Authorization & Invitation Hardening (Disposable PG 16 Port 5442)', () => {
  const harness = createDisposableSuiteHarness({
    suiteKey: 'stage3-1-hardening',
    tempDbPrefix: 'rota_test_s31',
  });

  let pool!: pg.Pool;
  let app!: Express;
  let primaryPool!: pg.Pool;
  let replicaPool!: pg.Pool;
  let withTenantPgClient!: typeof import('../src/config/db.js').withTenantPgClient;

  beforeAll(async () => {
    await harness.setup(expect.getState().testPath);
    pool = harness.requireDb();
    const tempDbUrl = withDatabaseName(harness.getBaseUrl(), harness.tempDb);
    process.env.DATABASE_PRIMARY_URL = tempDbUrl;
    process.env.DATABASE_APP_URL = tempDbUrl;
    process.env.DATABASE_REPLICA_URL = tempDbUrl;
    process.env.DATABASE_APP_REPLICA_URL = tempDbUrl;
    process.env.REQUIRE_DATABASE = 'true';
    process.env.ALLOW_IN_MEMORY_FALLBACK = 'false';

    const [appMod, dbMod] = await Promise.all([
      import('../src/index.js'),
      import('../src/config/db.js'),
    ]);
    app = appMod.default;
    primaryPool = dbMod.primaryPool;
    replicaPool = dbMod.replicaPool;
    withTenantPgClient = dbMod.withTenantPgClient;
  }, 180000);

  afterAll(async () => {
    await primaryPool?.end().catch(() => {});
    await replicaPool?.end().catch(() => {});
    await harness.teardown();
  }, 120000);

  async function signupOwner(label: string) {
    const email = `${label}-owner-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const res = await request(app).post('/api/auth/signup').send({
      email,
      password: 'Password123!',
      name: `${label} Owner`,
      accountType: 'COMPANY',
      teamName: `${label} Org ${crypto.randomUUID().slice(0, 6)}`,
    });
    expect(res.status).toBe(201);
    const token = res.body.accessToken as string;
    const verify = await request(app)
      .post('/api/auth/verification/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: res.body.devVerificationCode });
    expect(verify.status).toBe(200);
    return {
      token,
      userId: res.body.user.id as string,
      teamId: res.body.user.teamId as string,
      inviteCode: res.body.team.inviteCode as string,
      email,
    };
  }

  async function createVerifiedStaffViaInvite(opts: {
    ownerToken: string;
    teamId: string;
    label: string;
    assignedBranch?: string;
    authorizedBranches?: string[];
  }) {
    const email = `${opts.label}-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const inv = await request(app)
      .post(`/api/teams/${opts.teamId}/invites`)
      .set('Authorization', `Bearer ${opts.ownerToken}`)
      .send({
        email,
        role: 'STAFF',
        fullName: `${opts.label} Staff`,
        ...(opts.assignedBranch ? { assignedBranch: opts.assignedBranch } : {}),
        ...(opts.authorizedBranches ? { authorizedBranches: opts.authorizedBranches } : {}),
      });
    expect(inv.status).toBe(201);
    const signup = await request(app).post('/api/auth/signup').send({
      email,
      password: 'Password123!',
      name: `${opts.label} Staff`,
      accountType: 'WORKER',
      inviteCode: inv.body.inviteCode,
      inviteToken: inv.body.rawToken,
    });
    expect(signup.status, JSON.stringify(signup.body)).toBe(201);
    return {
      token: signup.body.accessToken as string,
      userId: signup.body.user.id as string,
      email,
    };
  }

  it('0. verifies migrations 019 and 020 applied cleanly with RLS/grants on invitation_permission_grants', async () => {
    const status = await getMigrationStatus(pool);
    expect(status.pending).toHaveLength(0);
    expect(status.checksumMismatches).toHaveLength(0);
    expect(status.applied).toContain('019_stage3_1_authorization_and_invitation_hardening.sql');
    expect(status.applied).toContain('020_secure_invitation_lookup_rls.sql');

    const rlsRes = await pool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relrowsecurity, relforcerowsecurity
       FROM pg_class WHERE relname = 'invitation_permission_grants'`
    );
    expect(rlsRes.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE rota_app');
      const rows = await c.query(`SELECT id FROM invitation_permission_grants`);
      expect(rows.rows).toHaveLength(0);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      c.release();
    }
  });

  it('1. enforces ORG.MEMBERS.VIEW and workplace-scope filtering on GET /api/teams/:teamId/members', async () => {
    const org = await signupOwner('s31-mem');
    const staffA = await createVerifiedStaffViaInvite({
      ownerToken: org.token,
      teamId: org.teamId,
      label: 'branch-a',
      assignedBranch: 'Branch A',
      authorizedBranches: ['Branch A'],
    });
    const staffB = await createVerifiedStaffViaInvite({
      ownerToken: org.token,
      teamId: org.teamId,
      label: 'branch-b',
      assignedBranch: 'Branch B',
      authorizedBranches: ['Branch B'],
    });
    const pendingJoinEmail = `pending-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const pendingSignup = await request(app).post('/api/auth/signup').send({
      email: pendingJoinEmail,
      password: 'Password123!',
      name: 'Pending Joiner',
      accountType: 'WORKER',
      inviteCode: org.inviteCode,
    });
    expect(pendingSignup.status).toBe(201);
    const pendingId = pendingSignup.body.user.id as string;

    // Invite Manager WITH ORG.MEMBERS.VIEW omitted initially (unconfigured)
    const mgrEmail = `mgr-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const mgrInv = await request(app)
      .post(`/api/teams/${org.teamId}/invites`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        email: mgrEmail,
        role: 'MANAGER',
        fullName: 'Mgr A',
        assignedBranch: 'Branch A',
        authorizedBranches: ['Branch A'],
      });
    expect(mgrInv.status).toBe(201);
    const mgrSignup = await request(app).post('/api/auth/signup').send({
      email: mgrEmail,
      password: 'Password123!',
      name: 'Mgr A',
      accountType: 'WORKER',
      inviteCode: mgrInv.body.inviteCode,
      inviteToken: mgrInv.body.rawToken,
    });
    expect(mgrSignup.status).toBe(201);
    const mgrToken = mgrSignup.body.accessToken as string;
    const mgrId = mgrSignup.body.user.id as string;

    // Unconfigured Manager -> 403 MANAGER_NOT_CONFIGURED
    const unconfRes = await request(app)
      .get(`/api/teams/${org.teamId}/members`)
      .set('Authorization', `Bearer ${mgrToken}`);
    expect(unconfRes.status).toBe(403);
    expect(unconfRes.body.code).toBe('MANAGER_NOT_CONFIGURED');

    // Configured Manager WITHOUT ORG.MEMBERS.VIEW -> 403 PERMISSION_REQUIRED
    await request(app)
      .put(`/api/teams/${org.teamId}/members/${mgrId}/manager-permissions`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ permissions: ['SCHED.SHIFTS.VIEW'] })
      .expect(200);
    const noPermRes = await request(app)
      .get(`/api/teams/${org.teamId}/members`)
      .set('Authorization', `Bearer ${mgrToken}`);
    expect(noPermRes.status).toBe(403);
    expect(noPermRes.body.code).toBe('PERMISSION_REQUIRED');

    // Configured Manager WITH ORG.MEMBERS.VIEW (Branch A) -> sees Branch A, hides Branch B & unassigned PENDING
    await request(app)
      .put(`/api/teams/${org.teamId}/members/${mgrId}/manager-permissions`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ permissions: ['ORG.MEMBERS.VIEW'] })
      .expect(200);
    const scopedView = await request(app)
      .get(`/api/teams/${org.teamId}/members`)
      .set('Authorization', `Bearer ${mgrToken}`);
    expect(scopedView.status).toBe(200);
    const idsViewOnly = scopedView.body.members.map((m: any) => m.userId);
    expect(idsViewOnly).toContain(staffA.userId);
    expect(idsViewOnly).toContain(mgrId);
    expect(idsViewOnly).not.toContain(staffB.userId);
    expect(idsViewOnly).not.toContain(pendingId);

    // Granting ORG.MEMBERS.REVIEW_JOIN_REQUESTS too lets Manager see unassigned PENDING joiners, still hides Branch B
    await request(app)
      .put(`/api/teams/${org.teamId}/members/${mgrId}/manager-permissions`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ permissions: ['ORG.MEMBERS.VIEW', 'ORG.MEMBERS.REVIEW_JOIN_REQUESTS'] })
      .expect(200);
    const reviewView = await request(app)
      .get(`/api/teams/${org.teamId}/members`)
      .set('Authorization', `Bearer ${mgrToken}`);
    expect(reviewView.status).toBe(200);
    const idsReview = reviewView.body.members.map((m: any) => m.userId);
    expect(idsReview).toContain(staffA.userId);
    expect(idsReview).toContain(pendingId);
    expect(idsReview).not.toContain(staffB.userId);

    // Manager with empty/unverifiable workplace scope fails closed -> 403 WORKPLACE_SCOPE_UNVERIFIABLE
    await pool.query(
      `UPDATE team_memberships SET assigned_branch = NULL, authorized_branches = NULL WHERE team_id = $1 AND user_id = $2`,
      [org.teamId, mgrId]
    );
    const emptyScope = await request(app)
      .get(`/api/teams/${org.teamId}/members`)
      .set('Authorization', `Bearer ${mgrToken}`);
    expect(emptyScope.status).toBe(403);
    expect(emptyScope.body.code).toBe('WORKPLACE_SCOPE_UNVERIFIABLE');

    // Owner still sees everyone
    const ownerRes = await request(app)
      .get(`/api/teams/${org.teamId}/members`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.body.members.map((m: any) => m.userId)).toEqual(
      expect.arrayContaining([org.userId, staffA.userId, staffB.userId, pendingId, mgrId])
    );
  });

  it('2. enforces explicit permission and workplace-scope checks on GET /api/teams/:teamId/activity', async () => {
    const org = await signupOwner('s31-act');
    const staffA = await createVerifiedStaffViaInvite({
      ownerToken: org.token,
      teamId: org.teamId,
      label: 'act-staff-a',
      assignedBranch: 'Branch A',
      authorizedBranches: ['Branch A'],
    });
    const mgrEmail = `act-mgr-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const mgrInv = await request(app)
      .post(`/api/teams/${org.teamId}/invites`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        email: mgrEmail,
        role: 'MANAGER',
        fullName: 'Act Mgr',
        assignedBranch: 'Branch A',
        authorizedBranches: ['Branch A'],
      });
    const mgrSignup = await request(app).post('/api/auth/signup').send({
      email: mgrEmail,
      password: 'Password123!',
      name: 'Act Mgr',
      accountType: 'WORKER',
      inviteCode: mgrInv.body.inviteCode,
      inviteToken: mgrInv.body.rawToken,
    });
    const mgrToken = mgrSignup.body.accessToken as string;
    const mgrId = mgrSignup.body.user.id as string;

    await withTenantPgClient(org.teamId, async (client) => {
      await client.query(
        `INSERT INTO activity_feed (id, team_id, actor_id, type, details, visibility, target_user_id) VALUES
         ($1, $2, $3, 'SHIFT_PUBLISHED', '{"branch":"Branch A"}'::jsonb, 'ALL', NULL),
         ($4, $2, $3, 'SHIFT_PUBLISHED', '{"branch":"Branch B"}'::jsonb, 'ALL', NULL),
         ($5, $2, $6, 'OTHER_UNBRANCHED', '{}'::jsonb, 'ALL', NULL)`,
        [crypto.randomUUID(), org.teamId, org.userId, crypto.randomUUID(), crypto.randomUUID(), staffA.userId]
      );
    });

    // Unconfigured Manager denied
    const unconf = await request(app)
      .get(`/api/teams/${org.teamId}/activity`)
      .set('Authorization', `Bearer ${mgrToken}`);
    expect(unconf.status).toBe(403);
    expect(unconf.body.code).toBe('MANAGER_NOT_CONFIGURED');

    // Configured Manager with non-view permission (ORG.MEMBERS.INVITE) denied
    await request(app)
      .put(`/api/teams/${org.teamId}/members/${mgrId}/manager-permissions`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ permissions: ['ORG.MEMBERS.INVITE'] })
      .expect(200);
    const wrongPerm = await request(app)
      .get(`/api/teams/${org.teamId}/activity`)
      .set('Authorization', `Bearer ${mgrToken}`);
    expect(wrongPerm.status).toBe(403);
    expect(wrongPerm.body.code).toBe('PERMISSION_REQUIRED');

    // Configured Manager with SCHED.SHIFTS.VIEW sees Branch A only (excludes Branch B and other users' unbranched events)
    await request(app)
      .put(`/api/teams/${org.teamId}/members/${mgrId}/manager-permissions`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ permissions: ['SCHED.SHIFTS.VIEW'] })
      .expect(200);
    const okMgrFeed = await request(app)
      .get(`/api/teams/${org.teamId}/activity`)
      .set('Authorization', `Bearer ${mgrToken}`);
    expect(okMgrFeed.status).toBe(200);
    expect(okMgrFeed.body.items.some((i: any) => i.details?.branch === 'Branch A')).toBe(true);
    expect(okMgrFeed.body.items.some((i: any) => i.details?.branch === 'Branch B')).toBe(false);
    expect(okMgrFeed.body.items.some((i: any) => i.type === 'OTHER_UNBRANCHED')).toBe(false);

    // Staff in Branch A still succeeds for Branch A + own unbranched events
    const okStaffFeed = await request(app)
      .get(`/api/teams/${org.teamId}/activity`)
      .set('Authorization', `Bearer ${staffA.token}`);
    expect(okStaffFeed.status).toBe(200);
    expect(okStaffFeed.body.items.some((i: any) => i.details?.branch === 'Branch B')).toBe(false);
  });

  it('3. enforces PD-3.0-014 approval requirements and fails closed on missing metadata or out-of-scope workplaces', async () => {
    const org = await signupOwner('s31-pd3014');

    // Branch A Manager with ORG.MEMBERS.REVIEW_JOIN_REQUESTS
    const mgrEmail = `rev-mgr-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const mgrInv = await request(app)
      .post(`/api/teams/${org.teamId}/invites`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        email: mgrEmail,
        role: 'MANAGER',
        fullName: 'Rev Mgr',
        assignedBranch: 'Branch A',
        authorizedBranches: ['Branch A'],
        permissions: ['ORG.MEMBERS.REVIEW_JOIN_REQUESTS'],
      });
    expect(mgrInv.status).toBe(201);
    const mgrSignup = await request(app).post('/api/auth/signup').send({
      email: mgrEmail,
      password: 'Password123!',
      name: 'Rev Mgr',
      accountType: 'WORKER',
      inviteCode: mgrInv.body.inviteCode,
      inviteToken: mgrInv.body.rawToken,
    });
    const mgrToken = mgrSignup.body.accessToken as string;

    // Worker joins via universal organisation code -> PENDING only
    const joinerEmail = `joiner-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const joinSignup = await request(app).post('/api/auth/signup').send({
      email: joinerEmail,
      password: 'Password123!',
      name: 'Code Joiner',
      accountType: 'WORKER',
      inviteCode: org.inviteCode,
    });
    expect(joinSignup.status).toBe(201);
    const joinerId = joinSignup.body.user.id as string;
    const joinerToken = joinSignup.body.accessToken as string;

    // Pending user denied operational access
    const blockedShifts = await request(app)
      .get(`/api/teams/${org.teamId}/shifts`)
      .set('Authorization', `Bearer ${joinerToken}`);
    expect(blockedShifts.status).toBe(403);
    expect(blockedShifts.body.code).toBe('MEMBERSHIP_INACTIVE');

    // Bare APPROVE fails closed with PD3014_APPROVAL_FIELDS_REQUIRED
    const bareApprove = await request(app)
      .post(`/api/teams/${org.teamId}/members/${joinerId}/review`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ decision: 'APPROVE' });
    expect(bareApprove.status).toBe(400);
    expect(bareApprove.body.code).toBe('PD3014_APPROVAL_FIELDS_REQUIRED');
    expect(bareApprove.body.missingFields).toEqual(
      expect.arrayContaining(['relationshipConfirmed', 'primaryWorkplace', 'department', 'role', 'position'])
    );

    // Branch A Manager cannot approve into Branch B -> 403 WORKPLACE_FORBIDDEN
    const outOfScope = await request(app)
      .post(`/api/teams/${org.teamId}/members/${joinerId}/review`)
      .set('Authorization', `Bearer ${mgrToken}`)
      .send({
        decision: 'APPROVE',
        relationshipConfirmed: true,
        relationshipType: 'EMPLOYEE',
        primaryWorkplace: 'Branch A',
        additionalWorkplaces: ['Branch B'],
        department: 'Operations',
        role: 'STAFF',
        position: 'Nurse',
      });
    expect(outOfScope.status).toBe(403);
    expect(outOfScope.body.code).toBe('WORKPLACE_FORBIDDEN');

    // Branch A Manager cannot escalate someone into MANAGER or OWNER role -> 403 ROLE_FORBIDDEN
    const mgrEscalate = await request(app)
      .post(`/api/teams/${org.teamId}/members/${joinerId}/review`)
      .set('Authorization', `Bearer ${mgrToken}`)
      .send({
        decision: 'APPROVE',
        relationshipConfirmed: true,
        primaryWorkplace: 'Branch A',
        department: 'Operations',
        role: 'MANAGER',
        position: 'Floor Lead',
      });
    expect(mgrEscalate.status).toBe(403);
    expect(mgrEscalate.body.code).toBe('ROLE_FORBIDDEN');

    // Owner completes full PD-3.0-014 approval
    const fullApprove = await request(app)
      .post(`/api/teams/${org.teamId}/members/${joinerId}/review`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        decision: 'APPROVE',
        relationshipConfirmed: true,
        relationshipType: 'EMPLOYEE',
        primaryWorkplace: 'Branch A',
        additionalWorkplaces: ['Branch C'],
        department: 'Clinical',
        role: 'STAFF',
        position: 'Registered Nurse',
      });
    expect(fullApprove.status).toBe(200);
    expect(fullApprove.body.membershipStatus).toBe('ACTIVE');

    const memRow = await pool.query(
      `SELECT membership_status, role, assigned_branch, authorized_branches,
              department, position, relationship_verified, relationship_type
       FROM team_memberships WHERE team_id = $1 AND user_id = $2`,
      [org.teamId, joinerId]
    );
    expect(memRow.rows[0]).toMatchObject({
      membership_status: 'ACTIVE',
      role: 'STAFF',
      assigned_branch: 'Branch A',
      authorized_branches: expect.arrayContaining(['Branch A', 'Branch C']),
      department: 'Clinical',
      position: 'Registered Nurse',
      relationship_verified: true,
      relationship_type: 'EMPLOYEE',
    });
    expect(memRow.rows[0].authorized_branches).toHaveLength(2);

    // Re-approving non-pending membership fails closed -> 409
    const reApprove = await request(app)
      .post(`/api/teams/${org.teamId}/members/${joinerId}/review`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        decision: 'APPROVE',
        relationshipConfirmed: true,
        primaryWorkplace: 'Branch A',
        department: 'Clinical',
        role: 'STAFF',
        position: 'Registered Nurse',
      });
    expect(reApprove.status).toBe(409);
    expect(reApprove.body.code).toBe('MEMBERSHIP_NOT_PENDING');
  });

  it('4. hardens GET /api/invites/lookup against unauthenticated enumeration and cross-email inspection (AF-03)', async () => {
    const org = await signupOwner('s31-lookup');
    const targetEmail = `target-${crypto.randomUUID().slice(0, 8)}@example.com`;
    await request(app)
      .post(`/api/teams/${org.teamId}/invites`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        email: targetEmail,
        role: 'STAFF',
        fullName: 'Target Staff',
        skillArea: 'Ward A',
        mobile: '+15550001234',
        assignedBranch: 'Branch A',
        authorizedBranches: ['Branch A'],
        companyStaffId: 'CS-991',
      })
      .expect(201);

    // Unauthenticated lookup blocked -> 401
    const unauth = await request(app).get(`/api/invites/lookup?email=${encodeURIComponent(targetEmail)}`);
    expect(unauth.status).toBe(401);

    // Unverified worker with same email blocked -> 403 EMAIL_VERIFICATION_REQUIRED
    const unverifiedSignup = await request(app).post('/api/auth/signup').send({
      email: targetEmail,
      password: 'Password123!',
      name: 'Target Staff',
      accountType: 'WORKER',
    });
    expect(unverifiedSignup.status).toBe(201);
    const targetToken = unverifiedSignup.body.accessToken as string;

    const unverifiedLookup = await request(app)
      .get('/api/invites/lookup')
      .set('Authorization', `Bearer ${targetToken}`);
    expect(unverifiedLookup.status).toBe(403);
    expect(unverifiedLookup.body.code).toBe('EMAIL_VERIFICATION_REQUIRED');

    // Another verified user querying targetEmail blocked -> 403 INVITE_LOOKUP_FORBIDDEN
    const crossLookup = await request(app)
      .get(`/api/invites/lookup?email=${encodeURIComponent(targetEmail)}`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(crossLookup.status).toBe(403);
    expect(crossLookup.body.code).toBe('INVITE_LOOKUP_FORBIDDEN');

    // Verified target user checks own pending invites -> 200 with minimized fields (no inviteCode/PII)
    await request(app)
      .post('/api/auth/verification/verify')
      .set('Authorization', `Bearer ${targetToken}`)
      .send({ code: unverifiedSignup.body.devVerificationCode })
      .expect(200);

    const verifiedLookup = await request(app)
      .get('/api/invites/lookup')
      .set('Authorization', `Bearer ${targetToken}`);
    expect(verifiedLookup.status).toBe(200);
    expect(verifiedLookup.body.found).toBe(true);
    expect(verifiedLookup.body.invites).toHaveLength(1);
    expect(verifiedLookup.body.invites[0]).toMatchObject({
      teamId: org.teamId,
      role: 'STAFF',
      skillArea: 'Ward A',
    });
    expect(verifiedLookup.body.invites[0].inviteCode).toBeUndefined();
    expect(verifiedLookup.body.invites[0].mobile).toBeUndefined();
    expect(verifiedLookup.body.invites[0].companyStaffId).toBeUndefined();
    expect(verifiedLookup.body.invites[0].assignedBranch).toBeUndefined();
  });

  it('5. captures and persists configured Manager permissions on invitation creation and token acceptance without escalation (PD-3.0-007)', async () => {
    const org = await signupOwner('s31-mgr-inv');

    // Delegated inviter Manager cannot invite another MANAGER -> 403
    const delegInvEmail = `deleg-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const delegInv = await request(app)
      .post(`/api/teams/${org.teamId}/invites`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        email: delegInvEmail,
        role: 'MANAGER',
        fullName: 'Deleg Inviter',
        assignedBranch: 'Branch A',
        authorizedBranches: ['Branch A'],
        permissions: ['ORG.MEMBERS.INVITE'],
      });
    expect(delegInv.status).toBe(201);
    const delegSignup = await request(app).post('/api/auth/signup').send({
      email: delegInvEmail,
      password: 'Password123!',
      name: 'Deleg Inviter',
      accountType: 'WORKER',
      inviteCode: delegInv.body.inviteCode,
      inviteToken: delegInv.body.rawToken,
    });
    expect(delegSignup.status, JSON.stringify(delegSignup.body)).toBe(201);
    const delegToken = delegSignup.body.accessToken as string;

    const mgrInvitingMgr = await request(app)
      .post(`/api/teams/${org.teamId}/invites`)
      .set('Authorization', `Bearer ${delegToken}`)
      .send({
        email: `escalate-${crypto.randomUUID().slice(0, 8)}@example.com`,
        role: 'MANAGER',
        assignedBranch: 'Branch A',
        authorizedBranches: ['Branch A'],
        permissions: ['ORG.MEMBERS.VIEW'],
      });
    expect(mgrInvitingMgr.status).toBe(403);

    // Owner cannot attach Owner-only or unknown permissions or attach permissions to STAFF
    const ownerOnlyReject = await request(app)
      .post(`/api/teams/${org.teamId}/invites`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        email: `bad-perm-${crypto.randomUUID().slice(0, 8)}@example.com`,
        role: 'MANAGER',
        assignedBranch: 'Branch A',
        authorizedBranches: ['Branch A'],
        permissions: ['ORG.OWNERSHIP.MANAGE'],
      });
    expect(ownerOnlyReject.status).toBe(403);

    const staffPermReject = await request(app)
      .post(`/api/teams/${org.teamId}/invites`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        email: `staff-perm-${crypto.randomUUID().slice(0, 8)}@example.com`,
        role: 'STAFF',
        permissions: ['SCHED.SHIFTS.VIEW'],
      });
    expect(staffPermReject.status).toBe(400);

    // Owner configures explicit permissions on MANAGER invitation
    const targetMgrEmail = `cfg-mgr-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const cfgInv = await request(app)
      .post(`/api/teams/${org.teamId}/invites`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        email: targetMgrEmail,
        role: 'MANAGER',
        fullName: 'Configured Mgr',
        assignedBranch: 'Branch A',
        authorizedBranches: ['Branch A'],
        permissions: ['SCHED.SHIFTS.VIEW', 'ORG.MEMBERS.VIEW'],
      });
    expect(cfgInv.status).toBe(201);
    expect(cfgInv.body.managerPermissionsConfigured).toBe(true);
    expect(cfgInv.body.requestedManagerPermissions).toEqual(['SCHED.SHIFTS.VIEW', 'ORG.MEMBERS.VIEW']);

    const invGrants = await withTenantPgClient(org.teamId, (client) =>
      client.query<{ permission_id: string }>(
        `SELECT permission_id FROM invitation_permission_grants
         WHERE team_id = $1 AND invitation_id = $2 ORDER BY permission_id ASC`,
        [org.teamId, cfgInv.body.inviteId]
      )
    );
    expect(invGrants.rows.map((r) => r.permission_id)).toEqual(['ORG.MEMBERS.VIEW', 'SCHED.SHIFTS.VIEW']);

    // Accept invitation -> permissions persist into membership_permission_grants immediately without extra grants
    const acceptRes = await request(app).post('/api/auth/signup').send({
      email: targetMgrEmail,
      password: 'Password123!',
      name: 'Configured Mgr',
      accountType: 'WORKER',
      inviteCode: cfgInv.body.inviteCode,
      inviteToken: cfgInv.body.rawToken,
    });
    expect(acceptRes.status).toBe(201);
    const mgrToken = acceptRes.body.accessToken as string;
    const mgrMembershipId = acceptRes.body.user.membershipId as string;

    const memGrants = await withTenantPgClient(org.teamId, (client) =>
      client.query<{ permission_id: string }>(
        `SELECT permission_id FROM membership_permission_grants
         WHERE team_id = $1 AND membership_id = $2 ORDER BY permission_id ASC`,
        [org.teamId, mgrMembershipId]
      )
    );
    expect(memGrants.rows.map((r) => r.permission_id)).toEqual(['ORG.MEMBERS.VIEW', 'SCHED.SHIFTS.VIEW']);

    await request(app)
      .get(`/api/teams/${org.teamId}/members`)
      .set('Authorization', `Bearer ${mgrToken}`)
      .expect(200);
    await request(app)
      .get(`/api/teams/${org.teamId}/shifts`)
      .set('Authorization', `Bearer ${mgrToken}`)
      .expect(200);
    // Ungranted permission still denied -> 403 PERMISSION_REQUIRED
    const ungranted = await request(app)
      .post(`/api/teams/${org.teamId}/shifts`)
      .set('Authorization', `Bearer ${mgrToken}`)
      .send({
        startTime: new Date(Date.now() + 86400000).toISOString(),
        endTime: new Date(Date.now() + 90000000).toISOString(),
        roleRequired: 'STAFF',
        branch: 'Branch A',
        department: 'Ops',
      });
    expect(ungranted.status).toBe(403);
    expect(ungranted.body.code).toBe('PERMISSION_REQUIRED');
  });

  it('6. uses org-scoped team_memberships as authoritative over global users.membership_status (AF-05)', async () => {
    const orgA = await signupOwner('s31-af05-a');
    const orgB = await signupOwner('s31-af05-b');

    const workerEmail = `multi-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const signup = await request(app).post('/api/auth/signup').send({
      email: workerEmail,
      password: 'Password123!',
      name: 'Multi Worker',
      accountType: 'WORKER',
      inviteCode: orgA.inviteCode,
    });
    expect(signup.status, JSON.stringify(signup.body)).toBe(201);
    const workerId = signup.body.user.id as string;
    const workerToken = signup.body.accessToken as string;

    // Approve worker in Org A via PD-3.0-014
    const approve = await request(app)
      .post(`/api/teams/${orgA.teamId}/members/${workerId}/review`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({
        decision: 'APPROVE',
        relationshipConfirmed: true,
        primaryWorkplace: 'Branch A',
        department: 'Care',
        role: 'STAFF',
        position: 'Nurse',
      });
    expect(approve.status, JSON.stringify(approve.body)).toBe(200);

    // users.membership_status remained 'PENDING' while team_memberships became 'ACTIVE'
    const userGlobal = await pool.query(`SELECT membership_status FROM users WHERE id = $1`, [workerId]);
    expect(userGlobal.rows[0].membership_status).toBe('PENDING');

    // Login uses authoritative team_memberships ('ACTIVE'), not stale global users.membership_status ('PENDING')
    const loginRes = await request(app).post('/api/auth/login').send({
      email: workerEmail,
      password: 'Password123!',
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.user.teamId).toBe(orgA.teamId);
    expect(loginRes.body.user.membershipStatus).toBe('ACTIVE');

    // Join Org B via code (PENDING in Org B), then reject in Org B -> Org A stays ACTIVE
    const joinB = await request(app)
      .post('/api/teams/join')
      .set('Authorization', `Bearer ${workerToken}`)
      .send({ inviteCode: orgB.inviteCode });
    expect(joinB.status).toBe(200);
    expect(joinB.body.team.membershipStatus).toBe('PENDING');

    const switchPendingB = await request(app)
      .post('/api/auth/switch-organization')
      .set('Authorization', `Bearer ${loginRes.body.accessToken}`)
      .send({ teamId: orgB.teamId });
    expect(switchPendingB.status).toBe(403);
    expect(switchPendingB.body.code).toBe('MEMBERSHIP_INACTIVE');

    await request(app)
      .post(`/api/teams/${orgB.teamId}/members/${workerId}/review`)
      .set('Authorization', `Bearer ${orgB.token}`)
      .send({ decision: 'REJECT' })
      .expect(200);

    // Org A access still works seamlessly
    const orgAShifts = await request(app)
      .get(`/api/teams/${orgA.teamId}/shifts`)
      .set('Authorization', `Bearer ${loginRes.body.accessToken}`);
    expect(orgAShifts.status).toBe(200);
  });

  it('7. secures custom-GUC RLS policies and SECURITY DEFINER ownership for rota_app and rota_app_user (020)', async () => {
    // 1. Inspect role attributes for migration owner and definer/app roles
    const roleRows = await pool.query<{
      rolname: string;
      rolcanlogin: boolean;
      rolsuper: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
       FROM pg_roles
       WHERE rolname IN ('rota_invite_lookup_definer', 'rota_app', 'rota_app_user', 'rota_test_user')
       ORDER BY rolname ASC`
    );
    expect(roleRows.rows).toEqual([
      {
        rolname: 'rota_app',
        rolcanlogin: false,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolbypassrls: false,
      },
      {
        rolname: 'rota_app_user',
        rolcanlogin: true,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolbypassrls: false,
      },
      {
        rolname: 'rota_invite_lookup_definer',
        rolcanlogin: false,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolbypassrls: false,
      },
      {
        rolname: 'rota_test_user',
        rolcanlogin: true,
        rolsuper: false,
        rolcreatedb: true,
        rolcreaterole: true,
        rolbypassrls: false,
      },
    ]);

    // 2. Zero roles hold membership, INHERIT/USAGE, or SET authority on rota_invite_lookup_definer after cleanup
    const membershipRows = await pool.query<{
      member_name: string;
      grantor_name: string;
      admin_option: boolean;
      inherit_option: boolean;
      set_option: boolean;
    }>(
      `SELECT m.rolname AS member_name,
              g.rolname AS grantor_name,
              am.admin_option,
              am.inherit_option,
              am.set_option
       FROM pg_auth_members am
       JOIN pg_roles r ON r.oid = am.roleid
       JOIN pg_roles m ON m.oid = am.member
       JOIN pg_roles g ON g.oid = am.grantor
       WHERE r.rolname = 'rota_invite_lookup_definer'`
    );
    expect(membershipRows.rows).toHaveLength(0);

    const hasRoleChecks = await pool.query<{
      role_name: string;
      is_member: boolean;
      can_inherit: boolean;
      can_set: boolean;
    }>(
      `SELECT r AS role_name,
              pg_has_role(r, 'rota_invite_lookup_definer', 'MEMBER') AS is_member,
              pg_has_role(r, 'rota_invite_lookup_definer', 'USAGE') AS can_inherit,
              pg_has_role(r, 'rota_invite_lookup_definer', 'SET') AS can_set
       FROM unnest(ARRAY['rota_test_user', 'rota_app', 'rota_app_user']) AS r`
    );
    expect(hasRoleChecks.rows).toEqual([
      { role_name: 'rota_test_user', is_member: false, can_inherit: false, can_set: false },
      { role_name: 'rota_app', is_member: false, can_inherit: false, can_set: false },
      { role_name: 'rota_app_user', is_member: false, can_inherit: false, can_set: false },
    ]);

    // 3. Definer role holds SELECT only on team_invitations and teams
    const definerPrivs = await pool.query<{ table_name: string; privilege_type: string }>(
      `SELECT table_name, privilege_type
       FROM information_schema.table_privileges
       WHERE grantee = 'rota_invite_lookup_definer'
         AND table_schema = 'public'
       ORDER BY table_name ASC, privilege_type ASC`
    );
    expect(definerPrivs.rows).toEqual([
      { table_name: 'team_invitations', privilege_type: 'SELECT' },
      { table_name: 'teams', privilege_type: 'SELECT' },
    ]);
    const definerSchemaPrivs = await pool.query<{ can_usage: boolean; can_create: boolean }>(
      `SELECT has_schema_privilege('rota_invite_lookup_definer', 'public', 'USAGE') AS can_usage,
              has_schema_privilege('rota_invite_lookup_definer', 'public', 'CREATE') AS can_create`
    );
    expect(definerSchemaPrivs.rows[0]).toEqual({ can_usage: true, can_create: false });

    // 4. Both functions are SECURITY DEFINER, owned by rota_invite_lookup_definer, with safe search_path & EXECUTE grants
    const procRows = await pool.query<{
      proname: string;
      owner_name: string;
      prosecdef: boolean;
      proconfig: string[] | null;
      public_exec: boolean;
      app_exec: boolean;
      app_user_exec: boolean;
    }>(
      `SELECT p.proname,
              pg_get_userbyid(p.proowner) AS owner_name,
              p.prosecdef,
              p.proconfig,
              has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
              has_function_privilege('rota_app', p.oid, 'EXECUTE') AS app_exec,
              has_function_privilege('rota_app_user', p.oid, 'EXECUTE') AS app_user_exec
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN ('resolve_pending_invite_by_token', 'find_pending_invites_by_email')
       ORDER BY p.proname ASC`
    );
    expect(procRows.rows).toEqual([
      {
        proname: 'find_pending_invites_by_email',
        owner_name: 'rota_invite_lookup_definer',
        prosecdef: true,
        proconfig: ['search_path=public, pg_temp'],
        public_exec: false,
        app_exec: true,
        app_user_exec: true,
      },
      {
        proname: 'resolve_pending_invite_by_token',
        owner_name: 'rota_invite_lookup_definer',
        prosecdef: true,
        proconfig: ['search_path=public, pg_temp'],
        public_exec: false,
        app_exec: true,
        app_user_exec: true,
      },
    ]);

    const policyRows = await pool.query<{ policyname: string; cmd: string; qual: string }>(
      `SELECT policyname, cmd, qual
       FROM pg_policies
       WHERE schemaname = 'public'
         AND tablename = 'team_invitations'
         AND policyname IN ('rota_invite_email_lookup', 'rota_invite_token_lookup')
       ORDER BY policyname ASC`
    );
    expect(policyRows.rows).toHaveLength(2);
    for (const row of policyRows.rows) {
      expect(row.cmd).toBe('SELECT');
      expect(row.qual).toContain('rota_invite_lookup_definer');
      expect(row.qual).toContain('PENDING');
    }

    // 5. Seed pending, expired, accepted, and cross-tenant invitations
    const orgA = await signupOwner('s31-rls-a');
    const orgB = await signupOwner('s31-rls-b');

    const pendingEmailA = `pending-a-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const expiredEmailA = `expired-a-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const acceptedEmailA = `accepted-a-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const pendingEmailB = `pending-b-${crypto.randomUUID().slice(0, 8)}@example.com`;

    const invPendingA = await request(app)
      .post(`/api/teams/${orgA.teamId}/invites`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ email: pendingEmailA, role: 'STAFF', fullName: 'Pending A', assignedBranch: 'Branch A' })
      .expect(201);
    const invExpiredA = await request(app)
      .post(`/api/teams/${orgA.teamId}/invites`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ email: expiredEmailA, role: 'STAFF', fullName: 'Expired A', assignedBranch: 'Branch A' })
      .expect(201);
    const invAcceptedA = await request(app)
      .post(`/api/teams/${orgA.teamId}/invites`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ email: acceptedEmailA, role: 'STAFF', fullName: 'Accepted A', assignedBranch: 'Branch A' })
      .expect(201);
    const invPendingB = await request(app)
      .post(`/api/teams/${orgB.teamId}/invites`)
      .set('Authorization', `Bearer ${orgB.token}`)
      .send({ email: pendingEmailB, role: 'STAFF', fullName: 'Pending B', assignedBranch: 'Branch B' })
      .expect(201);

    await withTenantPgClient(orgA.teamId, (client) =>
      client.query(
        `UPDATE team_invitations SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
        [invExpiredA.body.inviteId]
      )
    );
    await request(app)
      .post('/api/auth/signup')
      .send({
        email: acceptedEmailA,
        password: 'Password123!',
        name: 'Accepted A',
        accountType: 'WORKER',
        inviteCode: invAcceptedA.body.inviteCode,
        inviteToken: invAcceptedA.body.rawToken,
      })
      .expect(201);

    const hashToken = (raw: string) => crypto.createHash('sha256').update(raw.trim()).digest('hex');
    const pendingTokenHashA = hashToken(invPendingA.body.rawToken);
    const expiredTokenHashA = hashToken(invExpiredA.body.rawToken);
    const acceptedTokenHashA = hashToken(invAcceptedA.body.rawToken);
    const invalidTokenHash = hashToken('non-existent-token-' + crypto.randomUUID());

    // Direct migration owner (rota_test_user, NOSUPERUSER NOBYPASSRLS) cannot bypass FORCE RLS either
    const ownerDirectCount = await pool.query(`SELECT id FROM team_invitations`);
    expect(ownerDirectCount.rows).toHaveLength(0);

    // 6. Test directly as rota_test_user, rota_app_user, and rota_app:
    //    none can SET ROLE, grant membership, or grant ADMIN/SET/INHERIT on rota_invite_lookup_definer
    const assertBlockedSql = async (client: pg.PoolClient, spName: string, sql: string, label: string) => {
      await client.query(`SAVEPOINT ${spName}`);
      let blocked = false;
      try {
        await client.query(sql);
      } catch (err: any) {
        blocked = err?.code === '42501';
        await client.query(`ROLLBACK TO SAVEPOINT ${spName}`);
      }
      await client.query(`RELEASE SAVEPOINT ${spName}`);
      expect(blocked, label).toBe(true);
    };

    const migrationRunnerClient = await pool.connect();
    try {
      await migrationRunnerClient.query('BEGIN');
      await assertBlockedSql(
        migrationRunnerClient,
        'sp_mig_set',
        'SET LOCAL ROLE rota_invite_lookup_definer',
        'rota_test_user must not be able to SET ROLE rota_invite_lookup_definer'
      );
      await assertBlockedSql(
        migrationRunnerClient,
        'sp_mig_grant_mem',
        'GRANT rota_invite_lookup_definer TO rota_app_user',
        'rota_test_user must not be able to GRANT membership in rota_invite_lookup_definer'
      );
      await assertBlockedSql(
        migrationRunnerClient,
        'sp_mig_grant_adm',
        'GRANT rota_invite_lookup_definer TO rota_app WITH ADMIN TRUE',
        'rota_test_user must not be able to GRANT ADMIN on rota_invite_lookup_definer'
      );
      await assertBlockedSql(
        migrationRunnerClient,
        'sp_mig_grant_set',
        'GRANT rota_invite_lookup_definer TO rota_test_user WITH SET TRUE',
        'rota_test_user must not be able to GRANT SET on rota_invite_lookup_definer'
      );
      await assertBlockedSql(
        migrationRunnerClient,
        'sp_mig_grant_inh',
        'GRANT rota_invite_lookup_definer TO rota_test_user WITH INHERIT TRUE',
        'rota_test_user must not be able to GRANT INHERIT on rota_invite_lookup_definer'
      );
    } finally {
      await migrationRunnerClient.query('ROLLBACK').catch(() => {});
      migrationRunnerClient.release();
    }

    const appUserUrl = new URL(withDatabaseName(harness.getBaseUrl(), harness.tempDb));
    appUserUrl.username = 'rota_app_user';
    appUserUrl.password = 'rota_app_password';
    const appUserPool = new pg.Pool({ connectionString: appUserUrl.toString() });

    try {
      for (const roleCase of ['rota_app_user', 'rota_app'] as const) {
        const client = await appUserPool.connect();
        try {
          await client.query('BEGIN');
          if (roleCase === 'rota_app') {
            await client.query('SET LOCAL ROLE rota_app');
          }

          await assertBlockedSql(
            client,
            'sp_set_role',
            'SET LOCAL ROLE rota_invite_lookup_definer',
            `${roleCase} must not be allowed to SET ROLE rota_invite_lookup_definer`
          );
          await assertBlockedSql(
            client,
            'sp_grant_mem',
            'GRANT rota_invite_lookup_definer TO rota_app_user',
            `${roleCase} must not be allowed to GRANT membership in rota_invite_lookup_definer`
          );
          await assertBlockedSql(
            client,
            'sp_grant_adm',
            'GRANT rota_invite_lookup_definer TO rota_app WITH ADMIN TRUE',
            `${roleCase} must not be allowed to GRANT ADMIN on rota_invite_lookup_definer`
          );
          await assertBlockedSql(
            client,
            'sp_grant_set',
            'GRANT rota_invite_lookup_definer TO rota_app_user WITH SET TRUE',
            `${roleCase} must not be allowed to GRANT SET on rota_invite_lookup_definer`
          );
          await assertBlockedSql(
            client,
            'sp_grant_inh',
            'GRANT rota_invite_lookup_definer TO rota_app_user WITH INHERIT TRUE',
            `${roleCase} must not be allowed to GRANT INHERIT on rota_invite_lookup_definer`
          );

          // Direct SELECT on team_invitations fails closed even after manually setting both custom GUCs
          await client.query(`SELECT set_config('app.invite_token_hash', $1, true)`, [pendingTokenHashA]);
          await client.query(`SELECT set_config('app.invite_lookup_email', $1, true)`, [pendingEmailA]);
          const spoofedDirectRows = await client.query(`SELECT id, invite_code, token_hash FROM team_invitations`);
          expect(spoofedDirectRows.rows).toHaveLength(0);

          // Cross-tenant isolation: scoped to orgB cannot see orgA invitations even with GUCs set to orgA
          await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [orgB.teamId]);
          const crossTenantRows = await client.query(`SELECT id, team_id, email FROM team_invitations`);
          expect(crossTenantRows.rows.every((r) => r.team_id === orgB.teamId)).toBe(true);
          expect(crossTenantRows.rows.some((r) => r.email === pendingEmailA)).toBe(false);
          await client.query(`SELECT set_config('app.current_tenant_id', '', true)`);

          // Functions still succeed via SECURITY DEFINER path for valid PENDING non-expired invitation
          const byToken = await client.query(
            `SELECT id, team_id, email FROM resolve_pending_invite_by_token($1)`,
            [pendingTokenHashA]
          );
          expect(byToken.rows).toHaveLength(1);
          expect(byToken.rows[0]).toMatchObject({
            id: invPendingA.body.inviteId,
            team_id: orgA.teamId,
            email: pendingEmailA,
          });

          const byEmail = await client.query(
            `SELECT id, team_id, email FROM find_pending_invites_by_email($1)`,
            [`  ${pendingEmailA.toUpperCase()}  `]
          );
          expect(byEmail.rows).toHaveLength(1);
          expect(byEmail.rows[0]).toMatchObject({
            id: invPendingA.body.inviteId,
            team_id: orgA.teamId,
            email: pendingEmailA,
          });

          // Both functions reset their GUCs immediately upon return
          const gucCheck = await client.query<{ th: string | null; em: string | null }>(
            `SELECT NULLIF(current_setting('app.invite_token_hash', true), '') AS th,
                    NULLIF(current_setting('app.invite_lookup_email', true), '') AS em`
          );
          expect(gucCheck.rows[0]).toEqual({ th: null, em: null });

          // Invalid, expired, and accepted invitations are inaccessible
          for (const badHash of [invalidTokenHash, expiredTokenHashA, acceptedTokenHashA]) {
            const r = await client.query(`SELECT id FROM resolve_pending_invite_by_token($1)`, [badHash]);
            expect(r.rows).toHaveLength(0);
          }
          for (const badEmail of ['nobody@example.com', expiredEmailA, acceptedEmailA]) {
            const r = await client.query(`SELECT id FROM find_pending_invites_by_email($1)`, [badEmail]);
            expect(r.rows).toHaveLength(0);
          }
        } finally {
          await client.query('ROLLBACK').catch(() => {});
          client.release();
        }
      }
    } finally {
      await appUserPool.end();
    }

    // Verify public resolve endpoint (personal token flow) still works
    const resolveRes = await request(app)
      .get(`/api/invites/resolve?token=${encodeURIComponent(invPendingA.body.rawToken)}`)
      .expect(200);
    expect(resolveRes.body.valid).toBe(true);
    expect(resolveRes.body.teamId).toBe(orgA.teamId);
  });

  it('8. verifies Docker SUPERUSER migration-owner implications: 020 removes SUPERUSER RLS bypass from lookup functions', async () => {
    // Models docker-compose.yml (POSTGRES_USER: rota_user as SUPERUSER) safely inside an ephemeral DB
    // on the disposable container only, proving 019 alone left functions SUPERUSER-owned while 020 moves
    // them onto unprivileged rota_invite_lookup_definer.
    const simDb = `rota_docker_sim_${crypto.randomBytes(4).toString('hex')}`;
    const container = harness.config.container;
    const bootstrapUser = harness.config.bootstrapUser;
    const dbDir = path.resolve(process.cwd(), 'src/db');
    const initSql = fs.readFileSync(path.join(dbDir, 'init.sql'), 'utf8');
    const migFiles = fs
      .readdirSync(path.join(dbDir, 'migrations'))
      .filter((f) => f.endsWith('.sql'))
      .sort((a, b) => a.localeCompare(b));

    async function runPsql(dbName: string, sqlInput: string): Promise<string> {
      return new Promise((resolve, reject) => {
        const child = spawn(
          'docker',
          ['exec', '-i', container, 'psql', '-U', bootstrapUser, '-d', dbName, '-v', 'ON_ERROR_STOP=1', '-At', '-F', '|'],
          { shell: false, stdio: ['pipe', 'pipe', 'pipe'] }
        );
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) resolve(stdout);
          else reject(new Error(`psql failed (${code}): ${stderr || stdout}`));
        });
        child.stdin.end(sqlInput);
      });
    }

    await runPsql(
      'postgres',
      `CREATE ROLE rota_docker_super_sim LOGIN SUPERUSER PASSWORD 'sim_pass';\nCREATE DATABASE ${simDb} OWNER rota_docker_super_sim;`
    );

    try {
      await runPsql(
        simDb,
        `SET ROLE rota_docker_super_sim;\nCREATE TABLE IF NOT EXISTS schema_migrations (version VARCHAR(255) PRIMARY KEY, checksum VARCHAR(64) NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP);\n${initSql}`
      );
      const upTo019 = migFiles.filter((f) => f < '020_');
      for (const file of upTo019) {
        const sql = fs.readFileSync(path.join(dbDir, 'migrations', file), 'utf8');
        await runPsql(simDb, `SET ROLE rota_docker_super_sim;\nBEGIN;\n${sql}\nCOMMIT;`);
      }

      // After 019 run by SUPERUSER (mirrors docker-compose rota_user), functions are SUPERUSER-owned!
      const pre020Owners = await runPsql(
        simDb,
        `SELECT p.proname, pg_get_userbyid(p.proowner), r.rolsuper
         FROM pg_proc p
         JOIN pg_roles r ON r.oid = p.proowner
         WHERE p.proname IN ('resolve_pending_invite_by_token', 'find_pending_invites_by_email')
         ORDER BY p.proname;`
      );
      expect(pre020Owners.trim().split(/\r?\n/)).toEqual([
        'find_pending_invites_by_email|rota_docker_super_sim|t',
        'resolve_pending_invite_by_token|rota_docker_super_sim|t',
      ]);

      // Apply 020 as SUPERUSER (also verifies idempotency by running twice)
      const mig020Sql = fs.readFileSync(path.join(dbDir, 'migrations', '020_secure_invitation_lookup_rls.sql'), 'utf8');
      await runPsql(simDb, `SET ROLE rota_docker_super_sim;\nBEGIN;\n${mig020Sql}\nCOMMIT;`);
      await runPsql(simDb, `SET ROLE rota_docker_super_sim;\nBEGIN;\n${mig020Sql}\nCOMMIT;`);

      // After 020, even though SUPERUSER ran migration, functions are owned by unprivileged rota_invite_lookup_definer
      const post020Owners = await runPsql(
        simDb,
        `SELECT p.proname, pg_get_userbyid(p.proowner), r.rolsuper, r.rolbypassrls, r.rolcanlogin
         FROM pg_proc p
         JOIN pg_roles r ON r.oid = p.proowner
         WHERE p.proname IN ('resolve_pending_invite_by_token', 'find_pending_invites_by_email')
         ORDER BY p.proname;`
      );
      expect(post020Owners.trim().split(/\r?\n/)).toEqual([
        'find_pending_invites_by_email|rota_invite_lookup_definer|f|f|f',
        'resolve_pending_invite_by_token|rota_invite_lookup_definer|f|f|f',
      ]);

      const superAuthMembers = await runPsql(
        simDb,
        `SELECT 'members=' || COUNT(*)::int
         FROM pg_auth_members am
         JOIN pg_roles r ON r.oid = am.roleid
         WHERE r.rolname = 'rota_invite_lookup_definer';`
      );
      expect(superAuthMembers.trim().split(/\r?\n/).pop()).toBe('members=0');

      // Seed a row and prove rota_app_user cannot spoof GUCs in that simulated Docker DB either
      const simToken = crypto.randomBytes(16).toString('hex');
      const simTokenHash = crypto.createHash('sha256').update(simToken).digest('hex');
      const verifyResult = await runPsql(
        simDb,
        `INSERT INTO teams (id, name, invite_code, trial_starts_at, trial_ends_at)
         VALUES ('t-sim', 'Sim Org', 'ROTA-SIM001', NOW(), NOW() + INTERVAL '14 days');
         INSERT INTO team_invitations (id, team_id, email, invite_code, role, token_hash, status, expires_at)
         VALUES ('inv-sim', 't-sim', 'victim-sim@example.com', 'ROTA-SIM001', 'STAFF', '${simTokenHash}', 'PENDING', NOW() + INTERVAL '1 day');
         BEGIN;
         SET LOCAL ROLE rota_app_user;
         SELECT set_config('app.invite_token_hash', '${simTokenHash}', true);
         SELECT set_config('app.invite_lookup_email', 'victim-sim@example.com', true);
         SELECT 'direct=' || COUNT(*)::int FROM team_invitations;
         SELECT 'email_fn=' || COUNT(*)::int FROM find_pending_invites_by_email('victim-sim@example.com');
         SELECT 'token_fn=' || COUNT(*)::int FROM resolve_pending_invite_by_token('${simTokenHash}');
         ROLLBACK;`
      );
      const countLines = verifyResult
        .trim()
        .split(/\r?\n/)
        .filter((l) => l.startsWith('direct=') || l.startsWith('email_fn=') || l.startsWith('token_fn='));
      expect(countLines).toEqual(['direct=0', 'email_fn=1', 'token_fn=1']);
    } finally {
      await runPsql('postgres', `DROP DATABASE IF EXISTS ${simDb};`).catch(() => {});
      await runPsql('postgres', `DROP ROLE IF EXISTS rota_docker_super_sim;`).catch(() => {});
    }
  });
});
