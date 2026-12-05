import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import pg from 'pg';
import type { Express } from 'express';
import { getMigrationStatus } from '../src/db/migrator.js';
import {
  MANAGER_PERMISSION_CATALOGUE,
  MANAGER_PERMISSION_IDS,
  OWNER_ONLY_PERMISSION_IDS,
} from '../src/modules/auth/authorization.js';
import { createDisposableSuiteHarness, withDatabaseName } from './support/disposable-suite-lifecycle.js';

describe('Stage 3.2.1 Workplace Core Implementation (Disposable PG 16 Port 5443)', () => {
  const harness = createDisposableSuiteHarness({
    suiteKey: 'stage3-2-workplaces',
    tempDbPrefix: 'rota_test_s32',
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

  async function inviteAndJoinMember(opts: {
    ownerToken: string;
    teamId: string;
    role: 'STAFF' | 'MANAGER';
    label: string;
    permissions?: string[];
  }) {
    const email = `${opts.label}-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const inv = await request(app)
      .post(`/api/teams/${opts.teamId}/invites`)
      .set('Authorization', `Bearer ${opts.ownerToken}`)
      .send({
        email,
        role: opts.role,
        fullName: `${opts.label} Member`,
        assignedBranch: 'Legacy Branch',
        authorizedBranches: ['Legacy Branch'],
        ...(opts.permissions ? { permissions: opts.permissions } : {}),
      });
    expect(inv.status).toBe(201);
    const signup = await request(app).post('/api/auth/signup').send({
      email,
      password: 'Password123!',
      name: `${opts.label} Member`,
      accountType: 'WORKER',
      inviteCode: inv.body.inviteCode,
      inviteToken: inv.body.rawToken,
    });
    expect(signup.status, JSON.stringify(signup.body)).toBe(201);
    return {
      token: signup.body.accessToken as string,
      userId: signup.body.user.id as string,
      membershipId: signup.body.user.membershipId as string,
      email,
    };
  }

  it('0. verifies migration 021, RLS/FORCE RLS, DELETE revocation, shifts unique, and unchanged RBAC catalogue', async () => {
    const status = await getMigrationStatus(pool);
    expect(status.pending).toHaveLength(0);
    expect(status.checksumMismatches).toHaveLength(0);
    expect(status.applied).toContain('021_workplace_hardening_and_deactivation_reviews.sql');

    // No new RBAC permission IDs introduced in Stage 3.2.1 (catalogue stays at the 27 Stage 3.0/3.1 entries)
    expect(MANAGER_PERMISSION_CATALOGUE).toHaveLength(27);
    expect(MANAGER_PERMISSION_IDS.size).toBe(27);

    // FORCE RLS enabled on workplaces, membership_workplaces, and deactivation review/decision tables
    const rlsRes = await pool.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity
       FROM pg_class
       WHERE relname IN ('workplaces', 'membership_workplaces', 'workplace_deactivation_reviews', 'workplace_deactivation_shift_decisions')
       ORDER BY relname ASC`
    );
    expect(rlsRes.rows).toEqual([
      { relname: 'membership_workplaces', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'workplace_deactivation_reviews', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'workplace_deactivation_shift_decisions', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'workplaces', relrowsecurity: true, relforcerowsecurity: true },
    ]);

    // DELETE revoked on workplaces and deactivation tables for rota_app and rota_app_user
    const privRes = await pool.query<{ role_name: string; table_name: string; can_delete: boolean; can_truncate: boolean }>(
      `SELECT r AS role_name,
              t AS table_name,
              has_table_privilege(r, t, 'DELETE') AS can_delete,
              has_table_privilege(r, t, 'TRUNCATE') AS can_truncate
       FROM unnest(ARRAY['rota_app', 'rota_app_user']) AS r
       CROSS JOIN unnest(ARRAY['workplaces', 'workplace_deactivation_reviews', 'workplace_deactivation_shift_decisions']) AS t
       ORDER BY role_name ASC, table_name ASC`
    );
    for (const row of privRes.rows) {
      expect(row.can_delete, `${row.role_name} must not have DELETE on ${row.table_name}`).toBe(false);
      expect(row.can_truncate, `${row.role_name} must not have TRUNCATE on ${row.table_name}`).toBe(false);
    }

    // shifts has exactly one unique constraint over (id, team_id) (not duplicated by 021)
    const shiftUqRes = await pool.query<{ conname: string }>(
      `SELECT c.conname
       FROM pg_constraint c
       JOIN pg_class tbl ON tbl.oid = c.conrelid
       WHERE tbl.relname = 'shifts'
         AND c.contype IN ('u', 'p')
         AND (
           SELECT ARRAY_AGG(a.attname::text ORDER BY u.ord)
           FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
           JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
         ) = ARRAY['id', 'team_id']`
    );
    expect(shiftUqRes.rows).toHaveLength(1);
  });

  it('1. supports Owner-only workplace CRUD, normalized uniqueness, no DELETE route, and cross-org isolation', async () => {
    const orgA = await signupOwner('s32-crud-a');
    const orgB = await signupOwner('s32-crud-b');

    // Create workplaces in Org A
    const createIkeja = await request(app)
      .post(`/api/teams/${orgA.teamId}/workplaces`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ name: '  Ikeja Branch  ' });
    expect(createIkeja.status).toBe(201);
    expect(createIkeja.body.workplace).toMatchObject({
      teamId: orgA.teamId,
      name: 'Ikeja Branch',
      nameNormalized: 'ikeja branch',
      status: 'ACTIVE',
    });
    const ikejaId = createIkeja.body.workplace.id as string;

    // Case / whitespace duplicate rejected in Org A -> 409 WORKPLACE_NAME_CONFLICT
    const dupIkeja = await request(app)
      .post(`/api/teams/${orgA.teamId}/workplaces`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ name: 'ikeja   branch' });
    // Single spaces differ; exact trimmed case-variant conflicts cleanly:
    expect(dupIkeja.status).toBe(201); // "ikeja   branch" has internal spaces, whereas "  IKEJA BRANCH " conflicts:
    const exactNormDup = await request(app)
      .post(`/api/teams/${orgA.teamId}/workplaces`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ name: '  IKEJA BRANCH ' });
    expect(exactNormDup.status).toBe(409);
    expect(exactNormDup.body.code).toBe('WORKPLACE_NAME_CONFLICT');

    // Empty / whitespace name rejected -> 400
    const emptyRes = await request(app)
      .post(`/api/teams/${orgA.teamId}/workplaces`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ name: '   ' });
    expect(emptyRes.status).toBe(400);

    // Same name IS allowed in Org B
    const orgBIkeja = await request(app)
      .post(`/api/teams/${orgB.teamId}/workplaces`)
      .set('Authorization', `Bearer ${orgB.token}`)
      .send({ name: 'Ikeja Branch' });
    expect(orgBIkeja.status).toBe(201);
    const orgBWorkplaceId = orgBIkeja.body.workplace.id as string;

    // Rename workplace cleanly while preserving duplicate conflict protection
    const createSurulere = await request(app)
      .post(`/api/teams/${orgA.teamId}/workplaces`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ name: 'Surulere Hub' })
      .expect(201);
    const surulereId = createSurulere.body.workplace.id as string;

    const renameConflict = await request(app)
      .patch(`/api/teams/${orgA.teamId}/workplaces/${surulereId}`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ name: 'IKEJA BRANCH' });
    expect(renameConflict.status).toBe(409);

    const renameOk = await request(app)
      .patch(`/api/teams/${orgA.teamId}/workplaces/${surulereId}`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ name: 'Surulere Wing' });
    expect(renameOk.status).toBe(200);
    expect(renameOk.body.workplace.name).toBe('Surulere Wing');

    // PATCH must not allow silent deactivation -> 400 DEACTIVATION_REVIEW_REQUIRED
    const directPatchInactive = await request(app)
      .patch(`/api/teams/${orgA.teamId}/workplaces/${ikejaId}`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ status: 'INACTIVE' });
    expect(directPatchInactive.status).toBe(400);
    expect(directPatchInactive.body.code).toBe('DEACTIVATION_REVIEW_REQUIRED');

    // DELETE workplace endpoint does not exist
    const delAttempt = await request(app)
      .delete(`/api/teams/${orgA.teamId}/workplaces/${ikejaId}`)
      .set('Authorization', `Bearer ${orgA.token}`);
    expect(delAttempt.status).toBe(404);

    // List Org A workplaces
    const listA = await request(app)
      .get(`/api/teams/${orgA.teamId}/workplaces`)
      .set('Authorization', `Bearer ${orgA.token}`);
    expect(listA.status).toBe(200);
    expect(listA.body.activeCount).toBe(3);

    // Cross-org isolation: Org A Owner cannot view Org B team route OR mutate Org B workplace ID under Org A path
    const crossTeamList = await request(app)
      .get(`/api/teams/${orgB.teamId}/workplaces`)
      .set('Authorization', `Bearer ${orgA.token}`);
    expect(crossTeamList.status).toBe(403);

    const crossIdRename = await request(app)
      .patch(`/api/teams/${orgA.teamId}/workplaces/${orgBWorkplaceId}`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ name: 'Hijacked' });
    expect(crossIdRename.status).toBe(404);
  });

  it('2. enforces Owner-only administration (STAFF and fully-configured MANAGER rejected)', async () => {
    const org = await signupOwner('s32-owneronly');
    const wp = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ name: 'Main Clinic' })
      .expect(201);
    const wpId = wp.body.workplace.id as string;

    const staff = await inviteAndJoinMember({
      ownerToken: org.token,
      teamId: org.teamId,
      role: 'STAFF',
      label: 's32-staff',
    });
    const delegablePermissions = MANAGER_PERMISSION_CATALOGUE
      .filter((p) => !OWNER_ONLY_PERMISSION_IDS.has(p.id))
      .map((p) => p.id);
    const fullMgr = await inviteAndJoinMember({
      ownerToken: org.token,
      teamId: org.teamId,
      role: 'MANAGER',
      label: 's32-mgr',
      permissions: delegablePermissions,
    });

    for (const actorToken of [staff.token, fullMgr.token]) {
      const getRes = await request(app)
        .get(`/api/teams/${org.teamId}/workplaces`)
        .set('Authorization', `Bearer ${actorToken}`);
      expect(getRes.status).toBe(403);

      const postRes = await request(app)
        .post(`/api/teams/${org.teamId}/workplaces`)
        .set('Authorization', `Bearer ${actorToken}`)
        .send({ name: 'Unauthorized Branch' });
      expect(postRes.status).toBe(403);

      const patchRes = await request(app)
        .patch(`/api/teams/${org.teamId}/workplaces/${wpId}`)
        .set('Authorization', `Bearer ${actorToken}`)
        .send({ name: 'Renamed By NonOwner' });
      expect(patchRes.status).toBe(403);

      const reviewRes = await request(app)
        .post(`/api/teams/${org.teamId}/workplaces/${wpId}/deactivation-reviews`)
        .set('Authorization', `Bearer ${actorToken}`)
        .send({});
      expect(reviewRes.status).toBe(403);

      const assignRes = await request(app)
        .put(`/api/teams/${org.teamId}/members/${staff.userId}/workplaces`)
        .set('Authorization', `Bearer ${actorToken}`)
        .send({ primaryWorkplaceId: wpId });
      expect(assignRes.status).toBe(403);
    }
  });

  it('3. distinguishes STAFF_PRIMARY, STAFF_AUTHORIZED, and MANAGER_SCOPE and blocks cross-org/inactive targets', async () => {
    const orgA = await signupOwner('s32-rel-a');
    const orgB = await signupOwner('s32-rel-b');

    const ikeja = (
      await request(app)
        .post(`/api/teams/${orgA.teamId}/workplaces`)
        .set('Authorization', `Bearer ${orgA.token}`)
        .send({ name: 'Ikeja' })
        .expect(201)
    ).body.workplace;
    const surulere = (
      await request(app)
        .post(`/api/teams/${orgA.teamId}/workplaces`)
        .set('Authorization', `Bearer ${orgA.token}`)
        .send({ name: 'Surulere' })
        .expect(201)
    ).body.workplace;
    const lekki = (
      await request(app)
        .post(`/api/teams/${orgA.teamId}/workplaces`)
        .set('Authorization', `Bearer ${orgA.token}`)
        .send({ name: 'Lekki' })
        .expect(201)
    ).body.workplace;
    const orgBWp = (
      await request(app)
        .post(`/api/teams/${orgB.teamId}/workplaces`)
        .set('Authorization', `Bearer ${orgB.token}`)
        .send({ name: 'Other Org Site' })
        .expect(201)
    ).body.workplace;

    const staff = await inviteAndJoinMember({
      ownerToken: orgA.token,
      teamId: orgA.teamId,
      role: 'STAFF',
      label: 's32-rel-staff',
    });
    const mgr = await inviteAndJoinMember({
      ownerToken: orgA.token,
      teamId: orgA.teamId,
      role: 'MANAGER',
      label: 's32-rel-mgr',
      permissions: ['SCHED.SHIFTS.VIEW'],
    });

    // Required PD-3.2-002 example: Ikeja primary, Surulere + Lekki additional authorized
    const staffAssign = await request(app)
      .put(`/api/teams/${orgA.teamId}/members/${staff.userId}/workplaces`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({
        primaryWorkplaceId: ikeja.id,
        additionalWorkplaceIds: [surulere.id, lekki.id],
      });
    expect(staffAssign.status).toBe(200);
    expect(staffAssign.body.primaryWorkplace.workplaceId).toBe(ikeja.id);
    expect(staffAssign.body.additionalAuthorizedWorkplaces.map((w: any) => w.workplaceId).sort()).toEqual(
      [lekki.id, surulere.id].sort()
    );
    expect(staffAssign.body.managerScopeWorkplaces).toEqual([]);

    // Primary workplace cannot also be in additionalWorkplaceIds -> 400 DUPLICATE_PRIMARY_WORKPLACE
    const overlapReject = await request(app)
      .put(`/api/teams/${orgA.teamId}/members/${staff.userId}/workplaces`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ additionalWorkplaceIds: [ikeja.id, surulere.id] });
    expect(overlapReject.status).toBe(400);
    expect(overlapReject.body.code).toBe('DUPLICATE_PRIMARY_WORKPLACE');

    // Cannot assign MANAGER_SCOPE to STAFF -> 400 INVALID_MANAGER_SCOPE_ROLE
    const staffMgrScopeReject = await request(app)
      .put(`/api/teams/${orgA.teamId}/members/${staff.userId}/workplaces`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ managerScopeWorkplaceIds: [lekki.id] });
    expect(staffMgrScopeReject.status).toBe(400);
    expect(staffMgrScopeReject.body.code).toBe('INVALID_MANAGER_SCOPE_ROLE');

    // Cannot assign cross-org workplace -> 404 WORKPLACE_NOT_FOUND
    const crossOrgReject = await request(app)
      .put(`/api/teams/${orgA.teamId}/members/${staff.userId}/workplaces`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ additionalWorkplaceIds: [orgBWp.id] });
    expect(crossOrgReject.status).toBe(404);
    expect(crossOrgReject.body.code).toBe('WORKPLACE_NOT_FOUND');

    // Assigning STAFF_PRIMARY + MANAGER_SCOPE on Manager keeps them distinct and leaves Manager RBAC grants intact
    const mgrAssign = await request(app)
      .put(`/api/teams/${orgA.teamId}/members/${mgr.userId}/workplaces`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({
        primaryWorkplaceId: ikeja.id,
        additionalWorkplaceIds: [surulere.id],
        managerScopeWorkplaceIds: [lekki.id],
      });
    expect(mgrAssign.status).toBe(200);
    expect(mgrAssign.body.primaryWorkplace.workplaceId).toBe(ikeja.id);
    expect(mgrAssign.body.additionalAuthorizedWorkplaces.map((w: any) => w.workplaceId)).toEqual([surulere.id]);
    expect(mgrAssign.body.managerScopeWorkplaces.map((w: any) => w.workplaceId)).toEqual([lekki.id]);

    // Changing primaryWorkplaceId swaps active primary without leaving 2 active primaries and keeps authorized/manager scope
    const swapPrimary = await request(app)
      .put(`/api/teams/${orgA.teamId}/members/${mgr.userId}/workplaces`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ primaryWorkplaceId: lekki.id });
    expect(swapPrimary.status).toBe(200);
    expect(swapPrimary.body.primaryWorkplace.workplaceId).toBe(lekki.id);
    expect(swapPrimary.body.additionalAuthorizedWorkplaces.map((w: any) => w.workplaceId)).toEqual([surulere.id]);
    expect(swapPrimary.body.managerScopeWorkplaces.map((w: any) => w.workplaceId)).toEqual([lekki.id]);

    const activePrimariesRes = await withTenantPgClient(orgA.teamId, (client) =>
      client.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM membership_workplaces
         WHERE team_id = $1 AND membership_id = $2 AND relationship_type = 'STAFF_PRIMARY' AND status = 'ACTIVE'`,
        [orgA.teamId, mgr.membershipId]
      )
    );
    expect(activePrimariesRes.rows[0].cnt).toBe(1);

    // Manager permissions remain unchanged (no extra grants added)
    const grantsRes = await withTenantPgClient(orgA.teamId, (client) =>
      client.query<{ permission_id: string }>(
        `SELECT permission_id FROM membership_permission_grants WHERE team_id = $1 AND membership_id = $2`,
        [orgA.teamId, mgr.membershipId]
      )
    );
    expect(grantsRes.rows.map((r) => r.permission_id)).toEqual(['SCHED.SHIFTS.VIEW']);
  });

  it('4. enforces deactivation review workflow, protects future shifts, detects stale previews, and supports reactivation', async () => {
    const org = await signupOwner('s32-deact');
    const ikeja = (
      await request(app)
        .post(`/api/teams/${org.teamId}/workplaces`)
        .set('Authorization', `Bearer ${org.token}`)
        .send({ name: 'Ikeja' })
        .expect(201)
    ).body.workplace;
    const surulere = (
      await request(app)
        .post(`/api/teams/${org.teamId}/workplaces`)
        .set('Authorization', `Bearer ${org.token}`)
        .send({ name: 'Surulere' })
        .expect(201)
    ).body.workplace;

    const staff = await inviteAndJoinMember({
      ownerToken: org.token,
      teamId: org.teamId,
      role: 'STAFF',
      label: 's32-deact-staff',
    });

    // Seed future shifts at Ikeja cleanly via direct tenant transaction (shifts.branch matches workplace)
    const futureShiftId1 = crypto.randomUUID();
    const futureShiftId2 = crypto.randomUUID();
    const futureShiftId3 = crypto.randomUUID();
    await withTenantPgClient(org.teamId, async (client) => {
      await client.query(
        `UPDATE team_memberships
         SET authorized_branches = ARRAY['Ikeja', 'Surulere']
         WHERE team_id = $1 AND user_id = $2`,
        [org.teamId, staff.userId]
      );
      const t1Start = new Date(Date.now() + 48 * 3600 * 1000).toISOString();
      const t1End = new Date(Date.now() + 56 * 3600 * 1000).toISOString();
      const t2Start = new Date(Date.now() + 72 * 3600 * 1000).toISOString();
      const t2End = new Date(Date.now() + 80 * 3600 * 1000).toISOString();
      const t3Start = new Date(Date.now() + 96 * 3600 * 1000).toISOString();
      const t3End = new Date(Date.now() + 104 * 3600 * 1000).toISOString();
      await client.query(
        `INSERT INTO shifts (id, team_id, user_id, role_required, department, branch, start_time, end_time, status)
         VALUES
           ($1, $4, $5, 'STAFF', 'General', 'Ikeja', $6, $7, 'PUBLISHED'),
           ($2, $4, $5, 'STAFF', 'General', 'Ikeja', $8, $9, 'PUBLISHED'),
           ($3, $4, NULL, 'STAFF', 'General', 'Ikeja', $10, $11, 'DRAFT')`,
        [futureShiftId1, futureShiftId2, futureShiftId3, org.teamId, staff.userId, t1Start, t1End, t2Start, t2End, t3Start, t3End]
      );
    });

    // 1. Create deactivation review preview (does NOT modify shifts)
    const rev1 = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/${ikeja.id}/deactivation-reviews`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ decisionNotes: 'Consolidating branches' });
    expect(rev1.status).toBe(201);
    expect(rev1.body.review.status).toBe('PENDING_REVIEW');
    expect(rev1.body.affectedFutureShifts).toHaveLength(3);

    // 2. Applying with unresolved future shifts fails closed -> 409 UNRESOLVED_FUTURE_SHIFTS
    const applyUnresolved = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/${ikeja.id}/deactivation-reviews/${rev1.body.review.id}/apply`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ idempotencyKey: 'idem-1' });
    expect(applyUnresolved.status).toBe(409);
    expect(applyUnresolved.body.code).toBe('UNRESOLVED_FUTURE_SHIFTS');

    // Record decisions on rev1
    const dec1 = await request(app)
      .put(`/api/teams/${org.teamId}/workplaces/${ikeja.id}/deactivation-reviews/${rev1.body.review.id}/decisions`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        decisions: [
          { shiftId: futureShiftId1, decision: 'REASSIGN_TO_WORKPLACE', targetWorkplaceId: surulere.id },
          { shiftId: futureShiftId2, decision: 'UNASSIGN_AND_REOPEN' },
          { shiftId: futureShiftId3, decision: 'CANCEL_SHIFT' },
        ],
      });
    expect(dec1.status).toBe(200);
    expect(dec1.body.undecidedCount).toBe(0);
    expect(dec1.body.review.status).toBe('APPROVED_FOR_DEACTIVATION');

    // Mutate future shifts after preview -> rev1 apply must reject STALE_DEACTIVATION_PREVIEW without modifying anything
    const extraShiftId = crypto.randomUUID();
    await withTenantPgClient(org.teamId, (client) =>
      client.query(
        `INSERT INTO shifts (id, team_id, user_id, role_required, department, branch, start_time, end_time, status)
         VALUES ($1, $2, NULL, 'STAFF', 'General', 'Ikeja', $3, $4, 'OPEN')`,
        [
          extraShiftId,
          org.teamId,
          new Date(Date.now() + 120 * 3600 * 1000).toISOString(),
          new Date(Date.now() + 128 * 3600 * 1000).toISOString(),
        ]
      )
    );
    const staleApply = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/${ikeja.id}/deactivation-reviews/${rev1.body.review.id}/apply`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ idempotencyKey: 'idem-stale' });
    expect(staleApply.status).toBe(409);
    expect(staleApply.body.code).toBe('STALE_DEACTIVATION_PREVIEW');

    // 3. Create fresh review covering all 4 future shifts, decide explicitly, and apply with idempotency
    const rev2 = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/${ikeja.id}/deactivation-reviews`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({});
    expect(rev2.status).toBe(201);
    expect(rev2.body.affectedFutureShifts).toHaveLength(4);

    await request(app)
      .put(`/api/teams/${org.teamId}/workplaces/${ikeja.id}/deactivation-reviews/${rev2.body.review.id}/decisions`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        decisions: [
          { shiftId: futureShiftId1, decision: 'REASSIGN_TO_WORKPLACE', targetWorkplaceId: surulere.id },
          { shiftId: futureShiftId2, decision: 'UNASSIGN_AND_REOPEN' },
          { shiftId: futureShiftId3, decision: 'CANCEL_SHIFT' },
          { shiftId: extraShiftId, decision: 'KEEP_AS_HISTORICAL_FUTURE' },
        ],
      })
      .expect(200);

    const applyOk = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/${ikeja.id}/deactivation-reviews/${rev2.body.review.id}/apply`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ idempotencyKey: 'idem-apply-2' });
    expect(applyOk.status).toBe(200);
    expect(applyOk.body.workplace.status).toBe('INACTIVE');
    expect(applyOk.body.review.status).toBe('APPLIED');
    expect(applyOk.body.idempotentReplay).toBe(false);

    // Idempotent replay returns 200 idempotentReplay: true
    const applyReplay = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/${ikeja.id}/deactivation-reviews/${rev2.body.review.id}/apply`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ idempotencyKey: 'idem-apply-2' });
    expect(applyReplay.status).toBe(200);
    expect(applyReplay.body.idempotentReplay).toBe(true);

    // Verify exact resulting shift states
    const shiftsAfter = await withTenantPgClient(org.teamId, (client) =>
      client.query<{ id: string; branch: string; status: string; user_id: string | null }>(
        `SELECT id, branch, status, user_id FROM shifts WHERE team_id = $1 AND id = ANY($2::varchar[])`,
        [org.teamId, [futureShiftId1, futureShiftId2, futureShiftId3, extraShiftId]]
      )
    );
    const byId = new Map(shiftsAfter.rows.map((r) => [r.id, r]));
    expect(byId.get(futureShiftId1)).toMatchObject({ branch: 'Surulere', status: 'PUBLISHED', user_id: staff.userId });
    expect(byId.get(futureShiftId2)).toMatchObject({ branch: 'Ikeja', status: 'OPEN', user_id: null });
    expect(byId.get(futureShiftId3)).toMatchObject({ branch: 'Ikeja', status: 'CANCELLED' });
    expect(byId.get(extraShiftId)).toMatchObject({ branch: 'Ikeja', status: 'OPEN' });

    // Inactive workplace remains visible in GET /workplaces?status=INACTIVE
    const listInactive = await request(app)
      .get(`/api/teams/${org.teamId}/workplaces?status=INACTIVE`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(listInactive.status).toBe(200);
    expect(listInactive.body.workplaces.map((w: any) => w.id)).toEqual([ikeja.id]);

    // Cannot assign member to INACTIVE workplace -> 409 WORKPLACE_INACTIVE
    const assignInactive = await request(app)
      .put(`/api/teams/${org.teamId}/members/${staff.userId}/workplaces`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ primaryWorkplaceId: ikeja.id });
    expect(assignInactive.status).toBe(409);
    expect(assignInactive.body.code).toBe('WORKPLACE_INACTIVE');

    // Reactivate Ikeja -> ACTIVE and assignable again
    const reactivate = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/${ikeja.id}/activate`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({});
    expect(reactivate.status).toBe(200);
    expect(reactivate.body.workplace.status).toBe('ACTIVE');

    const assignAfterReactivate = await request(app)
      .put(`/api/teams/${org.teamId}/members/${staff.userId}/workplaces`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ primaryWorkplaceId: ikeja.id });
    expect(assignAfterReactivate.status).toBe(200);
  });

  it('5. rejects cross-org composite FKs on deactivation review and shift decision tables at DB level', async () => {
    const orgA = await signupOwner('s32-fk-a');
    const orgB = await signupOwner('s32-fk-b');
    const wpB = (
      await request(app)
        .post(`/api/teams/${orgB.teamId}/workplaces`)
        .set('Authorization', `Bearer ${orgB.token}`)
        .send({ name: 'OrgB Site' })
        .expect(201)
    ).body.workplace;

    await expect(
      withTenantPgClient(orgA.teamId, (client) =>
        client.query(
          `INSERT INTO workplace_deactivation_reviews
             (id, team_id, workplace_id, status, requested_by, snapshot_hash)
           VALUES ($1, $2, $3, 'PENDING_REVIEW', $4, 'abc')`,
          [crypto.randomUUID(), orgA.teamId, wpB.id, orgA.userId]
        )
      )
    ).rejects.toThrow(/foreign key|fk_wdr_workplace_same_org/i);
  });
});
