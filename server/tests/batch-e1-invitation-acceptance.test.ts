import { describe, it, expect } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import app from '../src/index.js';
import { checkDatabaseHealth, primaryPool, withTenantPgClient } from '../src/config/db.js';

function uid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function signupCompany(prefix: string) {
  const email = `${uid(prefix)}@example.com`;
  const res = await request(app).post('/api/auth/signup').send({
    email,
    password: 'Password123!',
    name: `${prefix} Owner`,
    accountType: 'COMPANY',
    teamName: `${prefix} Org`,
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
    teamId: res.body.user.teamId as string,
    userId: res.body.user.id as string,
    email,
    inviteCode: res.body.team?.inviteCode as string,
  };
}

async function createInvite(
  teamId: string,
  ownerToken: string,
  email: string,
  extra: Record<string, unknown> = {}
) {
  const res = await request(app)
    .post(`/api/teams/${teamId}/invites`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({
      email,
      role: 'STAFF',
      fullName: email.split('@')[0],
      ...extra,
    });
  expect(res.status).toBe(201);
  return res.body as {
    inviteId: string;
    inviteCode: string;
    rawToken: string;
    companyStaffId: string | null;
  };
}

async function signupWithInvite(invite: { inviteCode: string; rawToken: string }, email: string, name: string) {
  return request(app).post('/api/auth/signup').send({
    email,
    password: 'Password123!',
    name,
    accountType: 'WORKER',
    inviteCode: invite.inviteCode,
    inviteToken: invite.rawToken,
  });
}

async function joinWithInvite(token: string | null, invite: { inviteCode: string; rawToken?: string }, extra: Record<string, unknown> = {}) {
  const req = request(app).post('/api/teams/join');
  if (token) req.set('Authorization', `Bearer ${token}`);
  return req.send({ inviteCode: invite.inviteCode, ...(invite.rawToken ? { inviteToken: invite.rawToken } : {}), ...extra });
}

async function readInvite(teamId: string, inviteId: string) {
  const res = await withTenantPgClient(teamId, (client) =>
    client.query(
      `SELECT id, status, expires_at FROM team_invitations WHERE team_id = $1 AND id = $2 LIMIT 1`,
      [teamId, inviteId]
    )
  );
  return res.rows[0];
}

async function readMembership(teamId: string, userId: string) {
  const res = await withTenantPgClient(teamId, (client) =>
    client.query(
      `SELECT id, user_id, role, membership_status, assigned_branch, authorized_branches, company_staff_id
       FROM team_memberships WHERE team_id = $1 AND user_id = $2 LIMIT 1`,
      [teamId, userId]
    )
  );
  return res.rows[0];
}

async function insertInvitedShift(teamId: string, email: string, branch: string, status: string) {
  const shiftId = crypto.randomUUID();
  await withTenantPgClient(teamId, (client) =>
    client.query(
      `INSERT INTO shifts
         (id, team_id, user_id, invited_email, role_required, department, branch,
          start_time, end_time, status, created_at, updated_at)
       VALUES ($1, $2, NULL, $3, 'STAFF', 'Ops', $4,
               NOW() + INTERVAL '1 day', NOW() + INTERVAL '2 days', $5, NOW(), NOW())`,
      [shiftId, teamId, email, branch, status]
    )
  );
  return shiftId;
}

describe('Batch E1-S invitation acceptance security (DB-backed)', () => {
  it('accepts a valid token for a verified identity and binds workspace-scoped preassigned shifts', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const orgA = await signupCompany('e1-ok-a');
    const orgB = await signupCompany('e1-ok-b');
    const email = `${uid('e1-ok-staff')}@example.com`;

    const inviteA = await createInvite(orgA.teamId, orgA.token, email, {
      assignedBranch: 'Alpha',
      authorizedBranches: ['Alpha'],
    });
    const signup = await signupWithInvite(inviteA, email, 'E1 Ok Staff');
    expect(signup.status).toBe(201);
    expect(signup.body.user.emailVerified).toBe(true);
    expect(signup.body.user.membershipStatus).toBe('ACTIVE');

    const verified = await primaryPool.query(
      `SELECT email_verified FROM users WHERE id = $1`,
      [signup.body.user.id]
    );
    expect(verified.rows[0]?.email_verified).toBe(true);
    expect((await readInvite(orgA.teamId, inviteA.inviteId)).status).toBe('ACCEPTED');

    const inviteB = await createInvite(orgB.teamId, orgB.token, email, {
      assignedBranch: 'Alpha',
      authorizedBranches: ['Alpha'],
    });
    const shiftId = await insertInvitedShift(orgB.teamId, email, 'Alpha', 'PUBLISHED');
    const join = await joinWithInvite(signup.body.accessToken, inviteB);
    expect(join.status).toBe(200);
    expect(join.body.team.membershipStatus).toBe('ACTIVE');

    const membershipB = await readMembership(orgB.teamId, signup.body.user.id);
    expect(membershipB.membership_status).toBe('ACTIVE');
    expect(membershipB.assigned_branch).toBe('Alpha');
    expect(membershipB.authorized_branches).toEqual(['Alpha']);
    expect((await readInvite(orgB.teamId, inviteB.inviteId)).status).toBe('ACCEPTED');

    const shift = await withTenantPgClient(orgB.teamId, (client) =>
      client.query(`SELECT user_id FROM shifts WHERE id = $1`, [shiftId])
    );
    expect(shift.rows[0]?.user_id).toBe(signup.body.user.id);
  });

  it('rejects a different verified identity attempting to accept another person’s invitation', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const org = await signupCompany('e1-wrong-id');
    const attackerEmail = `${uid('e1-attacker')}@example.com`;
    const inviteeEmail = `${uid('e1-invitee')}@example.com`;
    const attackerInvite = await createInvite(org.teamId, org.token, attackerEmail);
    const attacker = await signupWithInvite(attackerInvite, attackerEmail, 'Attacker');
    expect(attacker.status).toBe(201);

    const victimInvite = await createInvite(org.teamId, org.token, inviteeEmail);
    const join = await joinWithInvite(attacker.body.accessToken, victimInvite);
    expect(join.status).toBe(403);
    expect(join.body.code).toBe('INVITE_IDENTITY_MISMATCH');
    expect((await readInvite(org.teamId, victimInvite.inviteId)).status).toBe('PENDING');

    const victimUser = await primaryPool.query(`SELECT id FROM users WHERE LOWER(email) = LOWER($1)`, [inviteeEmail]);
    expect(victimUser.rows.length).toBe(0);
  });

  it('rejects missing or invalid bearer identity and ignores body-supplied userId/email', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const org = await signupCompany('e1-bearer');
    const email = `${uid('e1-bearer-staff')}@example.com`;
    const spoofEmail = `${uid('e1-spoof')}@example.com`;
    const invite = await createInvite(org.teamId, org.token, email);
    const worker = await signupWithInvite(invite, email, 'Bearer Staff');
    expect(worker.status).toBe(201);

    const spoofUser = await signupWithInvite(await createInvite(org.teamId, org.token, spoofEmail), spoofEmail, 'Spoof');
    expect(spoofUser.status).toBe(201);

    const noBearer = await joinWithInvite(null, invite);
    expect(noBearer.status).toBe(401);
    const badBearer = await request(app)
      .post('/api/teams/join')
      .set('Authorization', 'Bearer invalid.token.value')
      .send({ inviteCode: invite.inviteCode, inviteToken: invite.rawToken });
    expect(badBearer.status).toBe(401);

    const secondInvite = await createInvite(org.teamId, org.token, email);
    const spoofedJoin = await joinWithInvite(worker.body.accessToken, secondInvite, {
      userId: spoofUser.body.user.id,
      email: spoofEmail,
    });
    expect(spoofedJoin.status).toBe(200);
    const membership = await readMembership(org.teamId, worker.body.user.id);
    expect(membership).toBeTruthy();
    const spoofMembership = await readMembership(org.teamId, spoofUser.body.user.id);
    expect(spoofMembership.id).not.toBe(membership.id);
    expect((await readInvite(org.teamId, secondInvite.inviteId)).status).toBe('ACCEPTED');
  });

  it('rejects missing, invalid, expired, cancelled and already accepted token proof', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const org = await signupCompany('e1-bad-tokens');
    const email = `${uid('e1-token-staff')}@example.com`;
    const baseInvite = await createInvite(org.teamId, org.token, email);
    const worker = await signupWithInvite(baseInvite, email, 'Token Staff');
    expect(worker.status).toBe(201);

    const acceptedAgain = await joinWithInvite(worker.body.accessToken, baseInvite);
    expect(acceptedAgain.status).toBe(400);
    expect(acceptedAgain.body.code).toBe('INVITE_TOKEN_INVALID');

    const invalid = await joinWithInvite(worker.body.accessToken, {
      inviteCode: org.inviteCode,
      rawToken: crypto.randomBytes(32).toString('hex'),
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('INVITE_TOKEN_INVALID');

    const codeOnlyOrg = await signupCompany('e1-codeonly-a');
    const missing = await joinWithInvite(worker.body.accessToken, { inviteCode: codeOnlyOrg.inviteCode });
    expect(missing.status).toBe(200);
    expect(missing.body.team.membershipStatus).toBe('PENDING');
    expect(missing.body.message).toContain('Pending team approval');

    const expired = await createInvite(org.teamId, org.token, email);
    await withTenantPgClient(org.teamId, (client) =>
      client.query(`UPDATE team_invitations SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1 AND team_id = $2`, [
        expired.inviteId,
        org.teamId,
      ])
    );
    const expiredRes = await joinWithInvite(worker.body.accessToken, expired);
    expect(expiredRes.status).toBe(400);
    expect(expiredRes.body.code).toBe('INVITE_TOKEN_INVALID');
    expect((await readInvite(org.teamId, expired.inviteId)).status).toBe('PENDING');

    const cancelled = await createInvite(org.teamId, org.token, email);
    await withTenantPgClient(org.teamId, (client) =>
      client.query(`UPDATE team_invitations SET status = 'CANCELLED' WHERE id = $1 AND team_id = $2`, [
        cancelled.inviteId,
        org.teamId,
      ])
    );
    const cancelledRes = await joinWithInvite(worker.body.accessToken, cancelled);
    expect(cancelledRes.status).toBe(400);
    expect(cancelledRes.body.code).toBe('INVITE_TOKEN_INVALID');
  });

  it('creates only PENDING join requests for public-code-only flows and never consumes invitations', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const org = await signupCompany('e1-code-only');
    const email = `${uid('e1-code-staff')}@example.com`;
    const invite = await createInvite(org.teamId, org.token, email);
    const worker = await signupWithInvite(invite, email, 'Code Staff');
    expect(worker.status).toBe(201);

    const codeOnlyOrg = await signupCompany('e1-codeonly-b');
    const secondInvite = await createInvite(org.teamId, org.token, email);
    const codeOnlyJoin = await joinWithInvite(worker.body.accessToken, { inviteCode: codeOnlyOrg.inviteCode });
    expect(codeOnlyJoin.status).toBe(200);
    expect(codeOnlyJoin.body.team.membershipStatus).toBe('PENDING');
    expect((await readInvite(org.teamId, secondInvite.inviteId)).status).toBe('PENDING');

    const signupEmail = `${uid('e1-code-signup')}@example.com`;
    const signupInvite = await createInvite(org.teamId, org.token, signupEmail);
    const codeOnlySignup = await request(app).post('/api/auth/signup').send({
      email: signupEmail,
      password: 'Password123!',
      name: 'Code Only Signup',
      accountType: 'WORKER',
      inviteCode: org.inviteCode,
    });
    expect(codeOnlySignup.status).toBe(201);
    expect(codeOnlySignup.body.user.membershipStatus).toBe('PENDING');
    expect(codeOnlySignup.body.user.emailVerified).toBe(false);
    expect((await readInvite(org.teamId, signupInvite.inviteId)).status).toBe('PENDING');
    expect(await readMembership(org.teamId, codeOnlySignup.body.user.id)).toBeTruthy();
  });

  it('does not let signup consume another person’s invitation by supplying a different email', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const org = await signupCompany('e1-signup-mismatch');
    const inviteeEmail = `${uid('e1-signup-invitee')}@example.com`;
    const attackerEmail = `${uid('e1-signup-attacker')}@example.com`;
    const invite = await createInvite(org.teamId, org.token, inviteeEmail);

    const res = await signupWithInvite(invite, attackerEmail, 'Attacker');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INVITE_IDENTITY_MISMATCH');
    expect((await readInvite(org.teamId, invite.inviteId)).status).toBe('PENDING');
    const attacker = await primaryPool.query(`SELECT id FROM users WHERE LOWER(email) = LOWER($1)`, [attackerEmail]);
    expect(attacker.rows.length).toBe(0);
  });

  it('allows exactly one of two concurrent acceptances and keeps a single invitation consumption', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const org = await signupCompany('e1-concurrent');
    const email = `${uid('e1-concurrent-staff')}@example.com`;
    const firstInvite = await createInvite(org.teamId, org.token, email);
    const worker = await signupWithInvite(firstInvite, email, 'Concurrent Staff');
    expect(worker.status).toBe(201);

    const raceInvite = await createInvite(org.teamId, org.token, email);
    const results = await Promise.all([
      joinWithInvite(worker.body.accessToken, raceInvite),
      joinWithInvite(worker.body.accessToken, raceInvite),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.find((s) => s >= 400)).toBeGreaterThanOrEqual(400);
    expect((await readInvite(org.teamId, raceInvite.inviteId)).status).toBe('ACCEPTED');
  });

  it('keeps cancellation-versus-acceptance race state consistent', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const orgA = await signupCompany('e1-race-a');
    const orgB = await signupCompany('e1-race-b');
    const email = `${uid('e1-race-staff')}@example.com`;
    const baseInvite = await createInvite(orgA.teamId, orgA.token, email);
    const worker = await signupWithInvite(baseInvite, email, 'Race Staff');
    expect(worker.status).toBe(201);

    const raceInvite = await createInvite(orgB.teamId, orgB.token, email);
    const [cancelRes, joinRes] = await Promise.all([
      request(app)
        .post(`/api/teams/${orgB.teamId}/invites/${raceInvite.inviteId}/cancel`)
        .set('Authorization', `Bearer ${orgB.token}`),
      joinWithInvite(worker.body.accessToken, raceInvite),
    ]);

    const inviteState = (await readInvite(orgB.teamId, raceInvite.inviteId)).status;
    expect(['ACCEPTED', 'CANCELLED']).toContain(inviteState);
    if (inviteState === 'ACCEPTED') {
      expect(joinRes.status).toBe(200);
      expect(await readMembership(orgB.teamId, worker.body.user.id)).toBeTruthy();
    } else {
      expect(joinRes.status).toBeGreaterThanOrEqual(400);
      expect(await readMembership(orgB.teamId, worker.body.user.id)).toBeFalsy();
    }
    expect([cancelRes.status, joinRes.status]).toContain(200);
  });

  it('rolls back invitation, membership and shift state when a DB operation fails', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const orgA = await signupCompany('e1-rollback-a');
    const orgB = await signupCompany('e1-rollback-b');
    const email = `${uid('e1-rollback-staff')}@example.com`;
    const baseInvite = await createInvite(orgA.teamId, orgA.token, email);
    const worker = await signupWithInvite(baseInvite, email, 'Rollback Staff');
    expect(worker.status).toBe(201);

    const failingInvite = await createInvite(orgB.teamId, orgB.token, email, {
      assignedBranch: 'Alpha',
      authorizedBranches: ['Alpha'],
    });
    const unauthorizedShiftId = await insertInvitedShift(orgB.teamId, email, 'Beta', 'PUBLISHED');
    const join = await joinWithInvite(worker.body.accessToken, failingInvite);
    expect(join.status).toBe(503);
    expect(join.body.code).toBe('INVITE_ACCEPTANCE_DB_ERROR');

    expect((await readInvite(orgB.teamId, failingInvite.inviteId)).status).toBe('PENDING');
    expect(await readMembership(orgB.teamId, worker.body.user.id)).toBeFalsy();
    const shift = await withTenantPgClient(orgB.teamId, (client) =>
      client.query(`SELECT user_id FROM shifts WHERE id = $1`, [unauthorizedShiftId])
    );
    expect(shift.rows[0]?.user_id).toBeNull();
  });

  it('does not accept cross-organisation tokens and preserves Active-only switching enforcement', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const orgA = await signupCompany('e1-cross-a');
    const orgB = await signupCompany('e1-cross-b');
    const email = `${uid('e1-cross-staff')}@example.com`;
    const inviteA = await createInvite(orgA.teamId, orgA.token, email);
    const worker = await signupWithInvite(inviteA, email, 'Cross Staff');
    expect(worker.status).toBe(201);

    const pendingInviteA = await createInvite(orgA.teamId, orgA.token, email);
    const inviteB = await createInvite(orgB.teamId, orgB.token, email);
    const crossOrg = await joinWithInvite(worker.body.accessToken, {
      inviteCode: inviteB.inviteCode,
      rawToken: pendingInviteA.rawToken,
    });
    expect(crossOrg.status).toBe(403);
    expect(crossOrg.body.code).toBe('INVITE_ORG_MISMATCH');
    expect((await readInvite(orgA.teamId, pendingInviteA.inviteId)).status).toBe('PENDING');
    expect((await readInvite(orgB.teamId, inviteB.inviteId)).status).toBe('PENDING');
    expect(await readMembership(orgB.teamId, worker.body.user.id)).toBeFalsy();

    await withTenantPgClient(orgA.teamId, (client) =>
      client.query(
        `UPDATE team_memberships SET membership_status = 'REJECTED', updated_at = NOW()
         WHERE team_id = $1 AND user_id = $2`,
        [orgA.teamId, worker.body.user.id]
      )
    );
    const protectedRes = await request(app)
      .get(`/api/teams/${orgA.teamId}/departments`)
      .set('Authorization', `Bearer ${worker.body.accessToken}`);
    expect(protectedRes.status).toBe(403);
    expect(protectedRes.body.code).toBe('MEMBERSHIP_INACTIVE');
  });

  it('preserves workplace-scope enforcement for memberships created by token acceptance', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const org = await signupCompany('e1-scope');
    const email = `${uid('e1-scope-staff')}@example.com`;
    const invite = await createInvite(org.teamId, org.token, email, {
      assignedBranch: 'Alpha',
      authorizedBranches: ['Alpha'],
    });
    const worker = await signupWithInvite(invite, email, 'Scope Staff');
    expect(worker.status).toBe(201);

    const outsideShiftId = await insertInvitedShift(org.teamId, email, 'Beta', 'OPEN');
    const claim = await request(app)
      .post(`/api/me/shifts/${outsideShiftId}/claim`)
      .set('Authorization', `Bearer ${worker.body.accessToken}`)
      .send({ teamId: org.teamId, staffName: 'Scope Staff' });
    expect(claim.status).toBe(403);

    const membership = await readMembership(org.teamId, worker.body.user.id);
    expect(membership.assigned_branch).toBe('Alpha');
    expect(membership.authorized_branches).toEqual(['Alpha']);
  });

  it('does not consume an invitation during magic-link verification', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const org = await signupCompany('e1-magic');
    const email = `${uid('e1-magic-staff')}@example.com`;
    const invite = await createInvite(org.teamId, org.token, email);

    const requestMagic = await request(app).post('/api/auth/magic-link').send({ email });
    expect(requestMagic.status).toBe(200);
    const verify = await request(app).post('/api/auth/magic-link/verify').send({
      email,
      code: requestMagic.body.devOtpCode,
    });
    expect(verify.status).toBe(200);
    expect(verify.body.user.emailVerified).toBe(true);
    expect((await readInvite(org.teamId, invite.inviteId)).status).toBe('PENDING');

    const user = await primaryPool.query(`SELECT id, team_id FROM users WHERE LOWER(email) = LOWER($1)`, [email]);
    expect(user.rows.length).toBe(0);
    expect(verify.body.user.emailVerified).toBe(true);
    expect(await readMembership(org.teamId, verify.body.user.id)).toBeFalsy();
  });
});
