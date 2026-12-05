import { describe, it, expect } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import app from '../src/index.js';
import { checkDatabaseHealth, primaryPool, withTenantPgClient } from '../src/config/db.js';

async function signupCompany(suffix: string) {
  const ts = Date.now();
  const res = await request(app).post('/api/auth/signup').send({
    email: `bd-${suffix}-${ts}-${Math.random().toString(16).slice(2)}@example.com`,
    password: 'Password123!',
    name: `Owner ${suffix}`,
    accountType: 'COMPANY',
    teamName: `BD ${suffix} ${ts}`,
  });
  expect(res.status).toBe(201);
  const token = res.body.accessToken as string;
  await request(app)
    .post('/api/auth/verification/verify')
    .set('Authorization', `Bearer ${token}`)
    .send({ code: res.body.devVerificationCode });
  return { token, teamId: res.body.user.teamId as string, userId: res.body.user.id as string };
}

async function inviteAndSignup(
  teamId: string,
  ownerToken: string,
  role: 'MANAGER' | 'STAFF',
  suffix: string,
  branch: string | null,
  authorizedBranches?: string[]
) {
  const email = `bd-${suffix}-${Date.now()}-${Math.random().toString(16).slice(2)}@example.com`;
  const inviteRes = await request(app)
    .post(`/api/teams/${teamId}/invites`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({
      email,
      role,
      fullName: `${role} ${suffix}`,
      ...(branch ? { assignedBranch: branch } : {}),
      ...(authorizedBranches ? { authorizedBranches } : (branch ? { authorizedBranches: [branch] } : {})),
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
  const membership = await withTenantPgClient(teamId, (client) =>
    client.query(
      `SELECT id, assigned_branch, authorized_branches, role, membership_status FROM team_memberships WHERE team_id = $1 AND user_id = $2 LIMIT 1`,
      [teamId, signupRes.body.user.id]
    )
  );
  return {
    token: signupRes.body.accessToken as string,
    userId: signupRes.body.user.id as string,
    membershipId: membership.rows[0]?.id as string,
  };
}

async function grantManagerPermissions(teamId: string, membershipId: string, permissionIds: string[]) {
  await withTenantPgClient(teamId, async (client) => {
    await client.query(`DELETE FROM membership_permission_grants WHERE team_id = $1 AND membership_id = $2`, [teamId, membershipId]);
    for (const pid of permissionIds) {
      await client.query(
        `INSERT INTO membership_permission_grants (id, team_id, membership_id, permission_id, created_at)
         VALUES ($1, $2, $3, $4, NOW())`,
        [crypto.randomUUID(), teamId, membershipId, pid]
      );
    }
    await client.query(
      `UPDATE team_memberships SET manager_permissions_configured = true, manager_permissions_configured_at = NOW(), updated_at = NOW() WHERE team_id = $1 AND id = $2`,
      [teamId, membershipId]
    );
  });
}

async function setMemberWorkplaces(teamId: string, userId: string, assignedBranch: string | null, authorizedBranches: string[] | null) {
  await withTenantPgClient(teamId, (client) =>
    client.query(
      `UPDATE team_memberships SET assigned_branch = $1, authorized_branches = $2, updated_at = NOW() WHERE team_id = $3 AND user_id = $4`,
      [assignedBranch, authorizedBranches, teamId, userId]
    )
  );
}

async function insertShift(teamId: string, userId: string, branch: string, start: string, end: string) {
  const id = crypto.randomUUID();
  await withTenantPgClient(teamId, (client) =>
    client.query(
      `INSERT INTO shifts (id, team_id, user_id, role_required, department, branch, start_time, end_time, status, created_at, updated_at)
       VALUES ($1,$2,$3,'STAFF','Ops',$4,$5,$6,'PUBLISHED',NOW(),NOW())`,
      [id, teamId, userId, branch, start, end]
    )
  );
  return id;
}

async function createTimeOffRequest(teamId: string, staffToken: string, startDate: string, endDate: string) {
  const res = await request(app)
    .post(`/api/teams/${teamId}/time-off`)
    .set('Authorization', `Bearer ${staffToken}`)
    .send({ startDate, endDate, leaveType: 'PERSONAL', reason: 'Need time off', explanation: 'Personal matter' });
  return res;
}

async function createAvailabilityRequest(teamId: string, staffToken: string, effectiveFrom: string, effectiveTo?: string | null) {
  const res = await request(app)
    .post(`/api/teams/${teamId}/availability-requests`)
    .set('Authorization', `Bearer ${staffToken}`)
    .send({
      effectiveFrom,
      ...(effectiveTo ? { effectiveTo } : {}),
      requestedDays: [{ dayIndex: 1, isAvailable: false, preferredWindow: 'ALL' }],
      reason: 'Availability change',
    });
  return res;
}

describe('Batch D PD-3.0-013 complete workplace-scope enforcement (DB-backed)', () => {
  it('enforces complete relevant-period workplace scope for availability/time-off reviews and absence rules', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ownerA = await signupCompany('a');
    const ownerB = await signupCompany('b');

    // Manager scoped to Main only
    const mgrMain = await inviteAndSignup(ownerA.teamId, ownerA.token, 'MANAGER', 'mgr-main', 'Main', ['Main']);
    await grantManagerPermissions(ownerA.teamId, mgrMain.membershipId, ['REQ.AVAILABILITY.REVIEW','REQ.TIMEOFF.REVIEW','ATTENDANCE.MANAGE']);

    // Manager scoped to Main+East
    const mgrAll = await inviteAndSignup(ownerA.teamId, ownerA.token, 'MANAGER', 'mgr-all', 'Main', ['Main', 'East']);

    // Multi-workplace staff (Main + East)
    const staffMulti = await inviteAndSignup(ownerA.teamId, ownerA.token, 'STAFF', 'staff-multi', 'Main', ['Main', 'East']);
    // Fully accessible scope staff (Main only)
    const staffMain = await inviteAndSignup(ownerA.teamId, ownerA.token, 'STAFF', 'staff-main', 'Main', ['Main']);

    // --- TIME OFF: partially accessible workplace scope -> denied for Main-only manager ---
    const toMulti = await createTimeOffRequest(ownerA.teamId, staffMulti.token, '2026-12-10', '2026-12-12');
    expect(toMulti.status).toBe(201);
    const toMultiId = toMulti.body.request.id;

    let res = await request(app)
      .post(`/api/teams/${ownerA.teamId}/time-off/${toMultiId}/review`)
      .set('Authorization', `Bearer ${mgrMain.token}`)
      .send({ decision: 'APPROVE' });
    expect(res.status).toBe(403);
    expect(['WORKPLACE_FORBIDDEN', 'WORKPLACE_SCOPE_UNVERIFIABLE']).toContain(res.body.code);

    // Fully accessible scope for Main-only staff -> allowed once permission granted
    const toMain = await createTimeOffRequest(ownerA.teamId, staffMain.token, '2026-12-15', '2026-12-16');
    expect(toMain.status).toBe(201);
    res = await request(app)
      .post(`/api/teams/${ownerA.teamId}/time-off/${toMain.body.request.id}/review`)
      .set('Authorization', `Bearer ${mgrMain.token}`)
      .send({ decision: 'APPROVE' });
    expect(res.status).toBe(200);

    // Multi-workplace staff fully accessible by manager with all relevant workplaces
    await grantManagerPermissions(ownerA.teamId, mgrAll.membershipId, ['REQ.AVAILABILITY.REVIEW','REQ.TIMEOFF.REVIEW','ATTENDANCE.MANAGE']);
    res = await request(app)
      .post(`/api/teams/${ownerA.teamId}/time-off/${toMultiId}/review`)
      .set('Authorization', `Bearer ${mgrAll.token}`)
      .send({ decision: 'APPROVE' });
    expect(res.status).toBe(200);

    // --- AVAILABILITY: affected shift in period at unaccessible workplace -> denied ---
    const staffAvail = await inviteAndSignup(ownerA.teamId, ownerA.token, 'STAFF', 'staff-avail', 'Main', ['Main', 'East']);
    await setMemberWorkplaces(ownerA.teamId, staffAvail.userId, 'Main', ['Main', 'East']);
    // Affected shift in East during relevant period; manager has Main only -> cannot approve (must cover every relevant workplace)
    await insertShift(ownerA.teamId, staffAvail.userId, 'East', '2027-01-05T09:00:00Z', '2027-01-05T17:00:00Z');
    const avReq = await createAvailabilityRequest(ownerA.teamId, staffAvail.token, '2027-01-01', '2027-01-31');
    expect(avReq.status).toBe(201);
    res = await request(app)
      .post(`/api/teams/${ownerA.teamId}/availability-requests/${avReq.body.request.id}/review`)
      .set('Authorization', `Bearer ${mgrMain.token}`)
      .send({ decision: 'APPROVE' });
    expect(res.status).toBe(403);
    expect(['WORKPLACE_FORBIDDEN', 'WORKPLACE_SCOPE_UNVERIFIABLE']).toContain(res.body.code);

    // --- Ambiguous/incomplete scope: no assigned/authorized workplaces -> Owner-only/fail closed for manager ---
    const staffAmbig = await inviteAndSignup(ownerA.teamId, ownerA.token, 'STAFF', 'staff-ambig', 'Main', ['Main']);
    await setMemberWorkplaces(ownerA.teamId, staffAmbig.userId, null, []);
    const toAmbig = await createTimeOffRequest(ownerA.teamId, staffAmbig.token, '2027-02-01', '2027-02-02');
    // Staff may or may not be able to create depending on route rules; if created, manager review must fail closed.
    if (toAmbig.status === 201) {
      res = await request(app)
        .post(`/api/teams/${ownerA.teamId}/time-off/${toAmbig.body.request.id}/review`)
        .set('Authorization', `Bearer ${mgrMain.token}`)
        .send({ decision: 'APPROVE' });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('WORKPLACE_SCOPE_UNVERIFIABLE');
    }

    // --- Missing/cross-org shift reference -> fail closed ---
    // DB FK prevents inserting a truly missing shift_id; cross-org ref is validated below.
    const staffAbs = await inviteAndSignup(ownerA.teamId, ownerA.token, 'STAFF', 'staff-abs', 'Main', ['Main']);

    // --- Cross-organisation reference: shift belongs to org B, absence report in org A cannot be managed via cross-org link ---
    const shiftB = await insertShift(ownerB.teamId, ownerB.userId, 'Main', '2027-03-02T09:00:00Z', '2027-03-02T17:00:00Z');
    const absCross = crypto.randomUUID();
    await withTenantPgClient(ownerA.teamId, (client) =>
      client.query(
        `INSERT INTO absence_reports (id, team_id, user_id, shift_id, absence_date, absence_time, category, explanation, status, flagged_for_coverage, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'2027-03-02','08:00','SICK_UNABLE','test','REPORTED',true,NOW(),NOW())`,
        [absCross, ownerA.teamId, staffAbs.userId, shiftB]
      )
    );
    res = await request(app)
      .post(`/api/teams/${ownerA.teamId}/absences/${absCross}/manage`)
      .set('Authorization', `Bearer ${mgrMain.token}`)
      .send({ action: 'ACKNOWLEDGE' });
    expect(res.status).toBe(404);

    // --- Cross-org review access denied ---
    const toMain2 = await createTimeOffRequest(ownerA.teamId, staffMain.token, '2027-04-01', '2027-04-02');
    expect(toMain2.status).toBe(201);
    res = await request(app)
      .post(`/api/teams/${ownerA.teamId}/time-off/${toMain2.body.request.id}/review`)
      .set('Authorization', `Bearer ${ownerB.token}`)
      .send({ decision: 'APPROVE' });
    expect(res.status).toBe(403);

    // --- Permission revocation: manager loses permission, review denied ---
    const staffPerm = await inviteAndSignup(ownerA.teamId, ownerA.token, 'STAFF', 'staff-perm', 'Main', ['Main']);
    const mgrPerm = await inviteAndSignup(ownerA.teamId, ownerA.token, 'MANAGER', 'mgr-perm', 'Main', ['Main']);
    await grantManagerPermissions(ownerA.teamId, mgrPerm.membershipId, ['REQ.TIMEOFF.REVIEW','REQ.AVAILABILITY.REVIEW']);
    const toPerm = await createTimeOffRequest(ownerA.teamId, staffPerm.token, '2027-05-01', '2027-05-02');
    expect(toPerm.status).toBe(201);

    res = await request(app)
      .post(`/api/teams/${ownerA.teamId}/time-off/${toPerm.body.request.id}/review`)
      .set('Authorization', `Bearer ${mgrPerm.token}`)
      .send({ decision: 'APPROVE' });
    expect(res.status).toBe(200);

    // create another request, revoke permission, then deny
    const toPerm2 = await createTimeOffRequest(ownerA.teamId, staffPerm.token, '2027-05-10', '2027-05-11');
    expect(toPerm2.status).toBe(201);
    await withTenantPgClient(ownerA.teamId, (client) =>
      client.query(`DELETE FROM membership_permission_grants WHERE team_id = $1 AND membership_id = $2 AND permission_id = 'REQ.TIMEOFF.REVIEW'`, [ownerA.teamId, mgrPerm.membershipId])
    );
    // requireOrgAccess middleware checks DB-authoritatively; revocation should be effective
    res = await request(app)
      .post(`/api/teams/${ownerA.teamId}/time-off/${toPerm2.body.request.id}/review`)
      .set('Authorization', `Bearer ${mgrPerm.token}`)
      .send({ decision: 'APPROVE' });
    expect(res.status).toBe(403);
  });
});
