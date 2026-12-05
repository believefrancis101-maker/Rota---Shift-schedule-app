import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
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

    const mgrWithoutWorkplacesView = await inviteAndJoinMember({
      ownerToken: org.token,
      teamId: org.teamId,
      role: 'MANAGER',
      label: 's32-mgr-noview',
      permissions: delegablePermissions.filter((p) => p !== 'ORG.WORKPLACES.VIEW'),
    });

    // Manager without ORG.WORKPLACES.VIEW is rejected on GET /workplaces
    const noViewRes = await request(app)
      .get(`/api/teams/${org.teamId}/workplaces`)
      .set('Authorization', `Bearer ${mgrWithoutWorkplacesView.token}`);
    expect(noViewRes.status).toBe(403);
    expect(noViewRes.body.code).toBe('PERMISSION_REQUIRED');

    for (const actorToken of [staff.token, fullMgr.token]) {
      // Stage 3.2 Phase 2 §9: scoped GET /workplaces returns only explicit assignments ([] when none, NEVER org-wide)
      const getRes = await request(app)
        .get(`/api/teams/${org.teamId}/workplaces`)
        .set('Authorization', `Bearer ${actorToken}`);
      expect(getRes.status).toBe(200);
      expect(getRes.body.workplaces).toEqual([]);
      expect(getRes.body.activeCount).toBe(0);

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

  it('6. verifies migration 025 Phase 1 schema prerequisites, cross-org FKs, WSR uniqueness, and LEGACY_BRANCH defaults', async () => {
    const status = await getMigrationStatus(pool);
    expect(status.pending).toHaveLength(0);
    expect(status.checksumMismatches).toHaveLength(0);
    expect(status.applied).toContain('025_stage3_2_workplace_id_prerequisites.sql');

    const orgA = await signupOwner('s32p1-a');
    const orgB = await signupOwner('s32p1-b');

    // Existing organisations remain in LEGACY_BRANCH mode with NULL cutover metadata
    const teamRow = await pool.query<{
      workplace_authz_mode: string;
      workplace_cutover_at: Date | null;
      workplace_cutover_by: string | null;
    }>(
      `SELECT workplace_authz_mode, workplace_cutover_at, workplace_cutover_by FROM teams WHERE id = $1`,
      [orgA.teamId]
    );
    expect(teamRow.rows[0]).toEqual({
      workplace_authz_mode: 'LEGACY_BRANCH',
      workplace_cutover_at: null,
      workplace_cutover_by: null,
    });

    // Invalid workplace_authz_mode rejected by CHECK constraint
    await expect(
      pool.query(`UPDATE teams SET workplace_authz_mode = 'INVALID_MODE' WHERE id = $1`, [orgA.teamId])
    ).rejects.toMatchObject({ code: '23514' });

    const wpA1 = (
      await request(app)
        .post(`/api/teams/${orgA.teamId}/workplaces`)
        .set('Authorization', `Bearer ${orgA.token}`)
        .send({ name: 'Ikeja HQ' })
        .expect(201)
    ).body.workplace;
    const wpA2 = (
      await request(app)
        .post(`/api/teams/${orgA.teamId}/workplaces`)
        .set('Authorization', `Bearer ${orgA.token}`)
        .send({ name: 'Lekki Annex' })
        .expect(201)
    ).body.workplace;
    const wpB1 = (
      await request(app)
        .post(`/api/teams/${orgB.teamId}/workplaces`)
        .set('Authorization', `Bearer ${orgB.token}`)
        .send({ name: 'OrgB Branch' })
        .expect(201)
    ).body.workplace;

    // A) Shifts: preserves legacy branch with NULL workplace_id (no backfill), allows same-org workplace_id, blocks cross-org
    const legacyShiftId = crypto.randomUUID();
    const wpShiftId = crypto.randomUUID();
    const startIso = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    const endIso = new Date(Date.now() + 32 * 3600 * 1000).toISOString();
    await withTenantPgClient(orgA.teamId, async (client) => {
      await client.query(
        `INSERT INTO shifts (id, team_id, role_required, department, branch, start_time, end_time, status)
         VALUES ($1, $2, 'Cashier', 'Sales', 'Legacy Text Branch', $3, $4, 'OPEN')`,
        [legacyShiftId, orgA.teamId, startIso, endIso]
      );
      await client.query(
        `INSERT INTO shifts (id, team_id, role_required, department, branch, workplace_id, start_time, end_time, status)
         VALUES ($1, $2, 'Cashier', 'Sales', 'Ikeja HQ', $3, $4, $5, 'OPEN')`,
        [wpShiftId, orgA.teamId, wpA1.id, startIso, endIso]
      );
    });
    const shiftCheck = await withTenantPgClient(orgA.teamId, (client) =>
      client.query(`SELECT id, branch, workplace_id FROM shifts WHERE id = ANY($1::varchar[])`, [
        [legacyShiftId, wpShiftId],
      ])
    );
    const byShiftId = new Map(shiftCheck.rows.map((r: any) => [r.id, r]));
    expect(byShiftId.get(legacyShiftId)).toEqual({
      id: legacyShiftId,
      branch: 'Legacy Text Branch',
      workplace_id: null,
    });
    expect(byShiftId.get(wpShiftId)).toEqual({
      id: wpShiftId,
      branch: 'Ikeja HQ',
      workplace_id: wpA1.id,
    });

    // Cross-org shifts.workplace_id rejected by fk_shifts_workplace_same_org
    await expect(
      withTenantPgClient(orgA.teamId, (client) =>
        client.query(
          `INSERT INTO shifts (id, team_id, role_required, department, workplace_id, start_time, end_time, status)
           VALUES ($1, $2, 'Cashier', 'Sales', $3, $4, $5, 'OPEN')`,
          [crypto.randomUUID(), orgA.teamId, wpB1.id, startIso, endIso]
        )
      )
    ).rejects.toMatchObject({ code: '23503' });

    // B) Weekly staffing requirements: org-default (NULL) + multiple workplace-specific rows coexist, duplicates rejected, cross-org rejected
    const weekStart = '2027-03-01';
    await withTenantPgClient(orgA.teamId, async (client) => {
      await client.query(
        `INSERT INTO weekly_staffing_requirements (id, team_id, week_start, day_of_week, shift_window, required_count, department, branch, workplace_id)
         VALUES ($1, $2, $3::date, 0, 'MORNING', 2, 'ALL', 'Legacy WSR Branch', NULL)`,
        [crypto.randomUUID(), orgA.teamId, weekStart]
      );
      await client.query(
        `INSERT INTO weekly_staffing_requirements (id, team_id, week_start, day_of_week, shift_window, required_count, department, branch, workplace_id)
         VALUES ($1, $2, $3::date, 0, 'MORNING', 3, 'ALL', 'Ikeja HQ', $4)`,
        [crypto.randomUUID(), orgA.teamId, weekStart, wpA1.id]
      );
      await client.query(
        `INSERT INTO weekly_staffing_requirements (id, team_id, week_start, day_of_week, shift_window, required_count, department, branch, workplace_id)
         VALUES ($1, $2, $3::date, 0, 'MORNING', 4, 'ALL', 'Lekki Annex', $4)`,
        [crypto.randomUUID(), orgA.teamId, weekStart, wpA2.id]
      );
    });

    // Duplicate org-level (workplace_id IS NULL) rejected
    await expect(
      withTenantPgClient(orgA.teamId, (client) =>
        client.query(
          `INSERT INTO weekly_staffing_requirements (id, team_id, week_start, day_of_week, shift_window, required_count, department, workplace_id)
           VALUES ($1, $2, $3::date, 0, 'MORNING', 5, 'ALL', NULL)`,
          [crypto.randomUUID(), orgA.teamId, weekStart]
        )
      )
    ).rejects.toMatchObject({ code: '23505' });

    // Duplicate workplace-level (same workplace_id) rejected
    await expect(
      withTenantPgClient(orgA.teamId, (client) =>
        client.query(
          `INSERT INTO weekly_staffing_requirements (id, team_id, week_start, day_of_week, shift_window, required_count, department, workplace_id)
           VALUES ($1, $2, $3::date, 0, 'MORNING', 5, 'ALL', $4)`,
          [crypto.randomUUID(), orgA.teamId, weekStart, wpA1.id]
        )
      )
    ).rejects.toMatchObject({ code: '23505' });

    // Cross-org workplace_id on WSR rejected
    await expect(
      withTenantPgClient(orgA.teamId, (client) =>
        client.query(
          `INSERT INTO weekly_staffing_requirements (id, team_id, week_start, day_of_week, shift_window, required_count, department, workplace_id)
           VALUES ($1, $2, $3::date, 1, 'MORNING', 2, 'ALL', $4)`,
          [crypto.randomUUID(), orgA.teamId, weekStart, wpB1.id]
        )
      )
    ).rejects.toMatchObject({ code: '23503' });

    // Existing PUT /schedule-builder/requirements upsert continues to work without runtime change
    const wsrPut = await request(app)
      .put(`/api/teams/${orgA.teamId}/schedule-builder/requirements`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({
        weekStart,
        requirements: [{ dayIndex: 0, shiftWindow: 'MORNING', requiredCount: 6, department: 'ALL' }],
      });
    expect(wsrPut.status).toBe(200);
  });

  it('7. enforces membership_workplaces & invitation_workplaces integrity triggers, FORCE RLS, and least-privilege grants (no TRUNCATE/DELETE/PUBLIC)', async () => {
    const orgA = await signupOwner('s32p1-sec-a');
    const orgB = await signupOwner('s32p1-sec-b');

    const wpA1 = (
      await request(app)
        .post(`/api/teams/${orgA.teamId}/workplaces`)
        .set('Authorization', `Bearer ${orgA.token}`)
        .send({ name: 'Main Site' })
        .expect(201)
    ).body.workplace;
    const wpA2 = (
      await request(app)
        .post(`/api/teams/${orgA.teamId}/workplaces`)
        .set('Authorization', `Bearer ${orgA.token}`)
        .send({ name: 'Second Site' })
        .expect(201)
    ).body.workplace;
    const wpB1 = (
      await request(app)
        .post(`/api/teams/${orgB.teamId}/workplaces`)
        .set('Authorization', `Bearer ${orgB.token}`)
        .send({ name: 'OrgB Site' })
        .expect(201)
    ).body.workplace;

    const staff = await inviteAndJoinMember({
      ownerToken: orgA.token,
      teamId: orgA.teamId,
      role: 'STAFF',
      label: 's32p1-staff',
    });
    const mgr = await inviteAndJoinMember({
      ownerToken: orgA.token,
      teamId: orgA.teamId,
      role: 'MANAGER',
      label: 's32p1-mgr',
    });

    // E1) Conflicting active STAFF_PRIMARY + STAFF_AUTHORIZED for same (membership_id, workplace_id) rejected at DB level
    await withTenantPgClient(orgA.teamId, (client) =>
      client.query(
        `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type, status)
         VALUES ($1, $2, $3, $4, 'STAFF_PRIMARY', 'ACTIVE')`,
        [crypto.randomUUID(), orgA.teamId, staff.membershipId, wpA1.id]
      )
    );
    await expect(
      withTenantPgClient(orgA.teamId, (client) =>
        client.query(
          `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type, status)
           VALUES ($1, $2, $3, $4, 'STAFF_AUTHORIZED', 'ACTIVE')`,
          [crypto.randomUUID(), orgA.teamId, staff.membershipId, wpA1.id]
        )
      )
    ).rejects.toMatchObject({ code: '23514' });

    // E2) Active MANAGER_SCOPE rejected for non-MANAGER (STAFF), allowed for MANAGER
    await expect(
      withTenantPgClient(orgA.teamId, (client) =>
        client.query(
          `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type, status)
           VALUES ($1, $2, $3, $4, 'MANAGER_SCOPE', 'ACTIVE')`,
          [crypto.randomUUID(), orgA.teamId, staff.membershipId, wpA2.id]
        )
      )
    ).rejects.toMatchObject({ code: '23514' });

    await expect(
      withTenantPgClient(orgA.teamId, (client) =>
        client.query(
          `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type, status)
           VALUES ($1, $2, $3, $4, 'MANAGER_SCOPE', 'ACTIVE')`,
          [crypto.randomUUID(), orgA.teamId, mgr.membershipId, wpA2.id]
        )
      )
    ).resolves.toBeDefined();

    // C) invitation_workplaces: same-org FKs, conflict & role triggers, FORCE RLS, and least-privilege grants
    const staffInv = await request(app)
      .post(`/api/teams/${orgA.teamId}/invites`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({
        email: `s32p1-inv-staff-${crypto.randomUUID().slice(0, 8)}@example.com`,
        role: 'STAFF',
        assignedBranch: 'Main Site',
      })
      .expect(201);
    const mgrInv = await request(app)
      .post(`/api/teams/${orgA.teamId}/invites`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({
        email: `s32p1-inv-mgr-${crypto.randomUUID().slice(0, 8)}@example.com`,
        role: 'MANAGER',
        assignedBranch: 'Main Site',
      })
      .expect(201);

    // Stage 3.2 Phase 2 dual-write automatically populated (staffInv, wpA1, STAFF_PRIMARY) from assignedBranch: 'Main Site'
    const autoInvWp = await withTenantPgClient(orgA.teamId, (client) =>
      client.query<{ id: string }>(
        `SELECT id FROM invitation_workplaces
         WHERE team_id = $1 AND invitation_id = $2 AND workplace_id = $3 AND relationship_type = 'STAFF_PRIMARY' AND status = 'ACTIVE'`,
        [orgA.teamId, staffInv.body.inviteId, wpA1.id]
      )
    );
    expect(autoInvWp.rows).toHaveLength(1);
    const invWpId = autoInvWp.rows[0].id;

    // Conflicting active STAFF_PRIMARY + STAFF_AUTHORIZED on invitation_workplaces rejected
    await expect(
      withTenantPgClient(orgA.teamId, (client) =>
        client.query(
          `INSERT INTO invitation_workplaces (id, team_id, invitation_id, workplace_id, relationship_type, status)
           VALUES ($1, $2, $3, $4, 'STAFF_AUTHORIZED', 'ACTIVE')`,
          [crypto.randomUUID(), orgA.teamId, staffInv.body.inviteId, wpA1.id]
        )
      )
    ).rejects.toMatchObject({ code: '23514' });

    // MANAGER_SCOPE on STAFF invitation rejected; allowed on MANAGER invitation
    await expect(
      withTenantPgClient(orgA.teamId, (client) =>
        client.query(
          `INSERT INTO invitation_workplaces (id, team_id, invitation_id, workplace_id, relationship_type, status)
           VALUES ($1, $2, $3, $4, 'MANAGER_SCOPE', 'ACTIVE')`,
          [crypto.randomUUID(), orgA.teamId, staffInv.body.inviteId, wpA2.id]
        )
      )
    ).rejects.toMatchObject({ code: '23514' });

    await expect(
      withTenantPgClient(orgA.teamId, (client) =>
        client.query(
          `INSERT INTO invitation_workplaces (id, team_id, invitation_id, workplace_id, relationship_type, status)
           VALUES ($1, $2, $3, $4, 'MANAGER_SCOPE', 'ACTIVE')`,
          [crypto.randomUUID(), orgA.teamId, mgrInv.body.inviteId, wpA2.id]
        )
      )
    ).resolves.toBeDefined();

    // Cross-org workplace_id on invitation_workplaces rejected
    await expect(
      withTenantPgClient(orgA.teamId, (client) =>
        client.query(
          `INSERT INTO invitation_workplaces (id, team_id, invitation_id, workplace_id, relationship_type, status)
           VALUES ($1, $2, $3, $4, 'STAFF_AUTHORIZED', 'ACTIVE')`,
          [crypto.randomUUID(), orgA.teamId, staffInv.body.inviteId, wpB1.id]
        )
      )
    ).rejects.toMatchObject({ code: '23503' });

    // FORCE RLS check on invitation_workplaces
    const rlsRes = await pool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'invitation_workplaces'`
    );
    expect(rlsRes.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

    // Runtime role rota_app_user: fail-closed RLS, cross-tenant blocked, DELETE & TRUNCATE forbidden
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL ROLE rota_app_user`);
      // No tenant -> 0 rows
      const noTenant = await c.query(`SELECT id FROM invitation_workplaces`);
      expect(noTenant.rows).toHaveLength(0);

      // Org B tenant -> cannot see Org A rows
      await c.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [orgB.teamId]);
      const crossTenant = await c.query(`SELECT id FROM invitation_workplaces`);
      expect(crossTenant.rows).toHaveLength(0);

      // Org A tenant -> sees Org A rows, cannot DELETE or TRUNCATE invitation_workplaces or membership_workplaces
      await c.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [orgA.teamId]);
      const sameTenant = await c.query(`SELECT id FROM invitation_workplaces WHERE id = $1`, [invWpId]);
      expect(sameTenant.rows).toHaveLength(1);
      await c.query('COMMIT');

      for (const tbl of ['invitation_workplaces', 'membership_workplaces']) {
        await c.query('BEGIN');
        await c.query(`SET LOCAL ROLE rota_app_user`);
        await c.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [orgA.teamId]);
        await expect(c.query(`DELETE FROM ${tbl}`)).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK');

        await c.query('BEGIN');
        await c.query(`SET LOCAL ROLE rota_app_user`);
        await expect(c.query(`TRUNCATE TABLE ${tbl}`)).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK');
      }
    } finally {
      c.release();
    }

    // Verify PUBLIC has zero grants on invitation_workplaces and membership_workplaces
    const pubGrants = await pool.query(
      `SELECT table_name, privilege_type
       FROM information_schema.role_table_grants
       WHERE grantee = 'PUBLIC' AND table_name IN ('invitation_workplaces', 'membership_workplaces')`
    );
    expect(pubGrants.rows).toHaveLength(0);
  });

  it('8. verifies fresh-install init.sql executes cleanly and matches migration 025 schema parity', async () => {
    const freshDbName = `rota_test_init025_${crypto.randomUUID().slice(0, 8)}`;
    const initSqlPath = path.resolve(process.cwd(), 'src/db/init.sql');
    const initSql = await fs.readFile(initSqlPath, 'utf8');

    const adminPool = new pg.Pool({ connectionString: harness.getBaseUrl(), max: 1 });
    let freshPool: pg.Pool | null = null;
    try {
      await adminPool.query(`CREATE DATABASE "${freshDbName}"`);
      freshPool = new pg.Pool({
        connectionString: withDatabaseName(harness.getBaseUrl(), freshDbName),
        max: 2,
      });
      await freshPool.query(initSql);

      const shiftsCol = await freshPool.query(
        `SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'shifts' AND column_name = 'workplace_id'`
      );
      expect(shiftsCol.rows[0]).toEqual({ column_name: 'workplace_id', is_nullable: 'YES' });

      const wsrCol = await freshPool.query(
        `SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'weekly_staffing_requirements' AND column_name = 'workplace_id'`
      );
      expect(wsrCol.rows[0]).toEqual({ column_name: 'workplace_id', is_nullable: 'YES' });

      const teamsCols = await freshPool.query(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'teams' AND column_name IN ('workplace_authz_mode', 'workplace_cutover_at', 'workplace_cutover_by')`
      );
      expect(teamsCols.rows.map((r: any) => r.column_name).sort()).toEqual([
        'workplace_authz_mode',
        'workplace_cutover_at',
        'workplace_cutover_by',
      ]);

      const invWpRls = await freshPool.query(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'invitation_workplaces'`
      );
      expect(invWpRls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

      const triggers = await freshPool.query(
        `SELECT tgname FROM pg_trigger WHERE tgname IN ('trg_membership_workplaces_integrity', 'trg_invitation_workplaces_integrity')`
      );
      expect(triggers.rows.map((r: any) => r.tgname).sort()).toEqual([
        'trg_invitation_workplaces_integrity',
        'trg_membership_workplaces_integrity',
      ]);

      const wsrIdx = await freshPool.query(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'weekly_staffing_requirements' AND indexname IN ('uq_wsr_team_week_day_win_dept_org_default', 'uq_wsr_team_wp_week_day_win_dept', 'idx_wsr_team_workplace_week')`
      );
      expect(wsrIdx.rows.map((r: any) => r.indexname).sort()).toEqual([
        'idx_wsr_team_workplace_week',
        'uq_wsr_team_week_day_win_dept_org_default',
        'uq_wsr_team_wp_week_day_win_dept',
      ]);
    } finally {
      await freshPool?.end().catch(() => {});
      await adminPool.query(`DROP DATABASE IF EXISTS "${freshDbName}" WITH (FORCE)`).catch(() => {});
      await adminPool.end().catch(() => {});
    }
  });

  it('9. Stage 3.2 Phase 2: dual-writes membership_workplaces <-> legacy branch columns, protects OWNER scope, and audits grants/revocations', async () => {
    const org = await signupOwner('s32-p2-mem');
    const ikeja = (
      await request(app)
        .post(`/api/teams/${org.teamId}/workplaces`)
        .set('Authorization', `Bearer ${org.token}`)
        .send({ name: 'Ikeja Clinic' })
        .expect(201)
    ).body.workplace;
    const lekki = (
      await request(app)
        .post(`/api/teams/${org.teamId}/workplaces`)
        .set('Authorization', `Bearer ${org.token}`)
        .send({ name: 'Lekki Clinic' })
        .expect(201)
    ).body.workplace;
    const surulere = (
      await request(app)
        .post(`/api/teams/${org.teamId}/workplaces`)
        .set('Authorization', `Bearer ${org.token}`)
        .send({ name: 'Surulere Clinic' })
        .expect(201)
    ).body.workplace;

    const staff = await inviteAndJoinMember({
      ownerToken: org.token,
      teamId: org.teamId,
      role: 'STAFF',
      label: 's32-p2-staff',
    });
    const mgr = await inviteAndJoinMember({
      ownerToken: org.token,
      teamId: org.teamId,
      role: 'MANAGER',
      label: 's32-p2-mgr',
      permissions: ['ORG.WORKPLACES.VIEW', 'SCHED.SHIFTS.VIEW'],
    });

    // 1) PUT /members/:id/workplaces for STAFF dual-writes team_memberships legacy columns + audit events
    await request(app)
      .put(`/api/teams/${org.teamId}/members/${staff.userId}/workplaces`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ primaryWorkplaceId: ikeja.id, additionalWorkplaceIds: [lekki.id] })
      .expect(200);

    const staffRow1 = await pool.query(
      `SELECT assigned_branch, authorized_branches FROM team_memberships WHERE team_id = $1 AND user_id = $2`,
      [org.teamId, staff.userId]
    );
    expect(staffRow1.rows[0].assigned_branch).toBe('Ikeja Clinic');
    expect(staffRow1.rows[0].authorized_branches).toEqual(['Ikeja Clinic', 'Lekki Clinic']);

    // 2) Legacy PATCH /members/:id/workplace dual-writes membership_workplaces + revokes old access
    await request(app)
      .patch(`/api/teams/${org.teamId}/members/${staff.userId}/workplace`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ assignedBranch: 'Surulere Clinic', authorizedBranches: ['Surulere Clinic'] })
      .expect(200);

    const staffWpsAfterPatch = await request(app)
      .get(`/api/teams/${org.teamId}/members/${staff.userId}/workplaces`)
      .set('Authorization', `Bearer ${org.token}`)
      .expect(200);
    expect(staffWpsAfterPatch.body.primaryWorkplace?.workplaceId).toBe(surulere.id);
    expect(staffWpsAfterPatch.body.additionalAuthorizedWorkplaces).toHaveLength(0);

    // 3) Manager STAFF_PRIMARY/STAFF_AUTHORIZED NEVER leaks into Manager's legacy branch authority!
    await request(app)
      .put(`/api/teams/${org.teamId}/members/${mgr.userId}/workplaces`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        primaryWorkplaceId: ikeja.id,
        additionalWorkplaceIds: [surulere.id],
        managerScopeWorkplaceIds: [lekki.id],
      })
      .expect(200);

    const mgrRow = await pool.query(
      `SELECT assigned_branch, authorized_branches FROM team_memberships WHERE team_id = $1 AND user_id = $2`,
      [org.teamId, mgr.userId]
    );
    expect(mgrRow.rows[0].assigned_branch).toBe('Lekki Clinic');
    expect(mgrRow.rows[0].authorized_branches).toEqual(['Lekki Clinic']);

    // 4) Owner org-wide authority is NEVER narrowed by workplace updates
    await request(app)
      .put(`/api/teams/${org.teamId}/members/${org.userId}/workplaces`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ primaryWorkplaceId: ikeja.id })
      .expect(200);
    const ownerRow = await pool.query(
      `SELECT assigned_branch, authorized_branches FROM team_memberships WHERE team_id = $1 AND user_id = $2`,
      [org.teamId, org.userId]
    );
    expect(ownerRow.rows[0].assigned_branch).toBeNull();
    expect(ownerRow.rows[0].authorized_branches).toBeNull();

    // 5) Join request review (PD-3.0-014) dual-writes membership_workplaces & legacy fields
    const joinerEmail = `s32-joiner-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const joinSignup = await request(app)
      .post('/api/auth/signup')
      .send({
        email: joinerEmail,
        password: 'Password123!',
        name: 'Pending Joiner',
        accountType: 'WORKER',
        inviteCode: org.inviteCode,
      })
      .expect(201);
    const joinerUserId = joinSignup.body.user.id as string;

    await request(app)
      .post(`/api/teams/${org.teamId}/members/${joinerUserId}/review`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        decision: 'APPROVE',
        relationshipConfirmed: true,
        primaryWorkplaceId: ikeja.id,
        additionalWorkplaceIds: [lekki.id],
        department: 'Nursing',
        role: 'STAFF',
        position: 'RN',
      })
      .expect(200);

    const joinerWps = await request(app)
      .get(`/api/teams/${org.teamId}/members/${joinerUserId}/workplaces`)
      .set('Authorization', `Bearer ${org.token}`)
      .expect(200);
    expect(joinerWps.body.primaryWorkplace?.workplaceId).toBe(ikeja.id);
    expect(joinerWps.body.additionalAuthorizedWorkplaces.map((w: any) => w.workplaceId)).toEqual([lekki.id]);

    // 6) Verify canonical WORKPLACE_ACCESS_GRANTED and WORKPLACE_ACCESS_REVOKED audit events
    const auditEvents = await withTenantPgClient(org.teamId, (client) =>
      client.query(
        `SELECT event_type, subject_user_id, workplace_id, workplace_name
         FROM audit_events
         WHERE team_id = $1 AND event_type IN ('WORKPLACE_ACCESS_GRANTED', 'WORKPLACE_ACCESS_REVOKED')`,
        [org.teamId]
      )
    );
    const grantedTypes = auditEvents.rows.filter((r: any) => r.event_type === 'WORKPLACE_ACCESS_GRANTED');
    const revokedTypes = auditEvents.rows.filter((r: any) => r.event_type === 'WORKPLACE_ACCESS_REVOKED');
    expect(grantedTypes.length).toBeGreaterThanOrEqual(5);
    expect(revokedTypes.some((r: any) => r.subject_user_id === staff.userId && r.workplace_id === ikeja.id)).toBe(true);
    expect(revokedTypes.some((r: any) => r.subject_user_id === staff.userId && r.workplace_id === lekki.id)).toBe(true);
  });

  it('10. Stage 3.2 Phase 2: enforces role-scoped GET /workplaces visibility (Owner all, Manager MANAGER_SCOPE only, Staff STAFF_* only)', async () => {
    const org = await signupOwner('s32-p2-scope');
    const wpA = (
      await request(app).post(`/api/teams/${org.teamId}/workplaces`).set('Authorization', `Bearer ${org.token}`).send({ name: 'Alpha Site' }).expect(201)
    ).body.workplace;
    const wpB = (
      await request(app).post(`/api/teams/${org.teamId}/workplaces`).set('Authorization', `Bearer ${org.token}`).send({ name: 'Beta Site' }).expect(201)
    ).body.workplace;
    const wpC = (
      await request(app).post(`/api/teams/${org.teamId}/workplaces`).set('Authorization', `Bearer ${org.token}`).send({ name: 'Gamma Site' }).expect(201)
    ).body.workplace;

    const staff = await inviteAndJoinMember({ ownerToken: org.token, teamId: org.teamId, role: 'STAFF', label: 'p2-vis-staff' });
    const mgrWithView = await inviteAndJoinMember({
      ownerToken: org.token,
      teamId: org.teamId,
      role: 'MANAGER',
      label: 'p2-vis-mgr',
      permissions: ['ORG.WORKPLACES.VIEW'],
    });
    const mgrNoView = await inviteAndJoinMember({
      ownerToken: org.token,
      teamId: org.teamId,
      role: 'MANAGER',
      label: 'p2-vis-mgr-noview',
      permissions: ['SCHED.SHIFTS.VIEW'],
    });

    // Staff has STAFF_PRIMARY(wpA) + STAFF_AUTHORIZED(wpB)
    await request(app)
      .put(`/api/teams/${org.teamId}/members/${staff.userId}/workplaces`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ primaryWorkplaceId: wpA.id, additionalWorkplaceIds: [wpB.id] })
      .expect(200);

    // Manager has STAFF_PRIMARY(wpA) and MANAGER_SCOPE(wpC) -> GET /workplaces MUST show ONLY wpC!
    await request(app)
      .put(`/api/teams/${org.teamId}/members/${mgrWithView.userId}/workplaces`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ primaryWorkplaceId: wpA.id, managerScopeWorkplaceIds: [wpC.id] })
      .expect(200);
    await request(app)
      .put(`/api/teams/${org.teamId}/members/${mgrNoView.userId}/workplaces`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ managerScopeWorkplaceIds: [wpC.id] })
      .expect(200);

    // Owner sees all 3 workplaces
    const ownerRes = await request(app).get(`/api/teams/${org.teamId}/workplaces`).set('Authorization', `Bearer ${org.token}`).expect(200);
    expect(ownerRes.body.workplaces.map((w: any) => w.id).sort()).toEqual([wpA.id, wpB.id, wpC.id].sort());

    // Manager with ORG.WORKPLACES.VIEW sees ONLY MANAGER_SCOPE (wpC), NOT wpA (their STAFF_PRIMARY) or wpB
    const mgrRes = await request(app).get(`/api/teams/${org.teamId}/workplaces`).set('Authorization', `Bearer ${mgrWithView.token}`).expect(200);
    expect(mgrRes.body.workplaces.map((w: any) => w.id)).toEqual([wpC.id]);

    // Manager without ORG.WORKPLACES.VIEW -> 403 PERMISSION_REQUIRED
    const mgrDenied = await request(app).get(`/api/teams/${org.teamId}/workplaces`).set('Authorization', `Bearer ${mgrNoView.token}`);
    expect(mgrDenied.status).toBe(403);
    expect(mgrDenied.body.code).toBe('PERMISSION_REQUIRED');

    // Staff sees ONLY STAFF_PRIMARY + STAFF_AUTHORIZED (wpA, wpB), NOT wpC
    const staffRes = await request(app).get(`/api/teams/${org.teamId}/workplaces`).set('Authorization', `Bearer ${staff.token}`).expect(200);
    expect(staffRes.body.workplaces.map((w: any) => w.id).sort()).toEqual([wpA.id, wpB.id].sort());
  });

  it('11. Stage 3.2 Phase 2: dual-writes invitation_workplaces on create & atomically copies to membership_workplaces on acceptance', async () => {
    const orgA = await signupOwner('s32-p2-inv-a');
    const orgB = await signupOwner('s32-p2-inv-b');

    const wpNorth = (
      await request(app).post(`/api/teams/${orgA.teamId}/workplaces`).set('Authorization', `Bearer ${orgA.token}`).send({ name: 'Ikeja North' }).expect(201)
    ).body.workplace;
    const wpSouth = (
      await request(app).post(`/api/teams/${orgA.teamId}/workplaces`).set('Authorization', `Bearer ${orgA.token}`).send({ name: 'Ikeja South' }).expect(201)
    ).body.workplace;
    const wpRetiring = (
      await request(app).post(`/api/teams/${orgA.teamId}/workplaces`).set('Authorization', `Bearer ${orgA.token}`).send({ name: 'Retiring Wing' }).expect(201)
    ).body.workplace;
    const wpB = (
      await request(app).post(`/api/teams/${orgB.teamId}/workplaces`).set('Authorization', `Bearer ${orgB.token}`).send({ name: 'OrgB Site' }).expect(201)
    ).body.workplace;

    // Ambiguous legacy branch "Ikeja" matching both Ikeja North & Ikeja South -> 409 WORKPLACE_AMBIGUOUS
    const ambigInv = await request(app)
      .post(`/api/teams/${orgA.teamId}/invites`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ email: 'ambig@example.com', role: 'STAFF', assignedBranch: 'Ikeja' });
    expect(ambigInv.status).toBe(409);
    expect(ambigInv.body.code).toBe('WORKPLACE_AMBIGUOUS');

    // Cross-org workplace ID -> 404 WORKPLACE_NOT_FOUND
    const crossInv = await request(app)
      .post(`/api/teams/${orgA.teamId}/invites`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ email: 'cross@example.com', role: 'STAFF', primaryWorkplaceId: wpB.id });
    expect(crossInv.status).toBe(404);
    expect(crossInv.body.code).toBe('WORKPLACE_NOT_FOUND');

    // STAFF invite with managerScopeWorkplaceIds -> 400 INVALID_MANAGER_SCOPE_ROLE
    const badRoleInv = await request(app)
      .post(`/api/teams/${orgA.teamId}/invites`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ email: 'badrole@example.com', role: 'STAFF', managerScopeWorkplaceIds: [wpNorth.id] });
    expect(badRoleInv.status).toBe(400);
    expect(badRoleInv.body.code).toBe('INVALID_MANAGER_SCOPE_ROLE');

    // Create STAFF invite via canonical IDs -> writes invitation_workplaces + legacy columns
    const staffEmail = `p2-inv-staff-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const staffInv = await request(app)
      .post(`/api/teams/${orgA.teamId}/invites`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({
        email: staffEmail,
        role: 'STAFF',
        fullName: 'Invited Staff',
        primaryWorkplaceId: wpNorth.id,
        additionalWorkplaceIds: [wpSouth.id],
      })
      .expect(201);
    expect(staffInv.body.assignedBranch).toBe('Ikeja North');
    expect(staffInv.body.authorizedBranches).toEqual(['Ikeja North', 'Ikeja South']);

    const invWpRows = await withTenantPgClient(orgA.teamId, (client) =>
      client.query(
        `SELECT workplace_id, relationship_type FROM invitation_workplaces WHERE team_id = $1 AND invitation_id = $2 ORDER BY relationship_type ASC`,
        [orgA.teamId, staffInv.body.inviteId]
      )
    );
    expect(invWpRows.rows).toEqual([
      { workplace_id: wpSouth.id, relationship_type: 'STAFF_AUTHORIZED' },
      { workplace_id: wpNorth.id, relationship_type: 'STAFF_PRIMARY' },
    ]);

    // Accept invite -> atomically copies to membership_workplaces + legacy sync + audit events
    const acceptRes = await request(app)
      .post('/api/auth/signup')
      .send({
        email: staffEmail,
        password: 'Password123!',
        name: 'Invited Staff',
        accountType: 'WORKER',
        inviteCode: staffInv.body.inviteCode,
        inviteToken: staffInv.body.rawToken,
      })
      .expect(201);
    const acceptedUserId = acceptRes.body.user.id as string;

    const acceptedWps = await request(app)
      .get(`/api/teams/${orgA.teamId}/members/${acceptedUserId}/workplaces`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .expect(200);
    expect(acceptedWps.body.primaryWorkplace?.workplaceId).toBe(wpNorth.id);
    expect(acceptedWps.body.additionalAuthorizedWorkplaces.map((w: any) => w.workplaceId)).toEqual([wpSouth.id]);

    // Create invite for wpRetiring, then deactivate wpRetiring BEFORE acceptance -> acceptance rejected (409 WORKPLACE_INACTIVE)
    const retiringEmail = `p2-inv-retiring-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const retiringInv = await request(app)
      .post(`/api/teams/${orgA.teamId}/invites`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ email: retiringEmail, role: 'STAFF', primaryWorkplaceId: wpRetiring.id })
      .expect(201);

    const rev = await request(app)
      .post(`/api/teams/${orgA.teamId}/workplaces/${wpRetiring.id}/deactivation-reviews`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({})
      .expect(201);
    await request(app)
      .post(`/api/teams/${orgA.teamId}/workplaces/${wpRetiring.id}/deactivation-reviews/${rev.body.review.id}/apply`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ idempotencyKey: `deact-retiring-${crypto.randomUUID()}` })
      .expect(200);

    // New invite to inactive workplace rejected
    const inactiveInv = await request(app)
      .post(`/api/teams/${orgA.teamId}/invites`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ email: 'inactive-target@example.com', role: 'STAFF', primaryWorkplaceId: wpRetiring.id });
    expect(inactiveInv.status).toBe(409);
    expect(inactiveInv.body.code).toBe('WORKPLACE_INACTIVE');

    // Accepting previously created invite whose workplace is now INACTIVE -> rejected atomically
    const acceptInactive = await request(app).post('/api/auth/signup').send({
      email: retiringEmail,
      password: 'Password123!',
      name: 'Late Accepter',
      accountType: 'WORKER',
      inviteCode: retiringInv.body.inviteCode,
      inviteToken: retiringInv.body.rawToken,
    });
    expect(acceptInactive.status).toBe(409);
    expect(acceptInactive.body.code).toBe('WORKPLACE_INACTIVE');
  });

  it('12. Stage 3.2 Phase 2: dual-writes shifts (create, edit, copy, claim), rejects inactive/ambiguous/cross-org, and preserves rename history', async () => {
    const orgA = await signupOwner('s32-p2-sh-a');
    const orgB = await signupOwner('s32-p2-sh-b');

    const wpMain = (
      await request(app).post(`/api/teams/${orgA.teamId}/workplaces`).set('Authorization', `Bearer ${orgA.token}`).send({ name: 'Main Ward' }).expect(201)
    ).body.workplace;
    const wpEast = (
      await request(app).post(`/api/teams/${orgA.teamId}/workplaces`).set('Authorization', `Bearer ${orgA.token}`).send({ name: 'East Ward' }).expect(201)
    ).body.workplace;
    const wpEastTwo = (
      await request(app).post(`/api/teams/${orgA.teamId}/workplaces`).set('Authorization', `Bearer ${orgA.token}`).send({ name: 'East Wing' }).expect(201)
    ).body.workplace;
    expect(wpEastTwo.id).toBeTruthy();
    const wpB = (
      await request(app).post(`/api/teams/${orgB.teamId}/workplaces`).set('Authorization', `Bearer ${orgB.token}`).send({ name: 'Other Org Ward' }).expect(201)
    ).body.workplace;

    const staff = await inviteAndJoinMember({ ownerToken: orgA.token, teamId: orgA.teamId, role: 'STAFF', label: 'p2-sh-staff' });
    await request(app)
      .put(`/api/teams/${orgA.teamId}/members/${staff.userId}/workplaces`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ primaryWorkplaceId: wpMain.id, additionalWorkplaceIds: [wpEast.id] })
      .expect(200);

    const start1 = '2026-09-07T08:00:00.000Z';
    const end1 = '2026-09-07T16:00:00.000Z';

    // Reject cross-org workplaceId
    const crossShift = await request(app)
      .post(`/api/teams/${orgA.teamId}/shifts`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ roleRequired: 'Nurse', department: 'ER', workplaceId: wpB.id, startTime: start1, endTime: end1, status: 'OPEN' });
    expect(crossShift.status).toBe(404);

    // Reject ambiguous legacy branch "East" (matches East Ward & East Wing)
    const ambigShift = await request(app)
      .post(`/api/teams/${orgA.teamId}/shifts`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ roleRequired: 'Nurse', department: 'ER', branch: 'East', startTime: start1, endTime: end1, status: 'OPEN' });
    expect(ambigShift.status).toBe(409);
    expect(ambigShift.body.code).toBe('WORKPLACE_AMBIGUOUS');

    // Reject branch/workplaceId mismatch
    const mismatchShift = await request(app)
      .post(`/api/teams/${orgA.teamId}/shifts`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ roleRequired: 'Nurse', department: 'ER', workplaceId: wpMain.id, branch: 'East Ward', startTime: start1, endTime: end1, status: 'OPEN' });
    expect(mismatchShift.status).toBe(400);
    expect(mismatchShift.body.code).toBe('WORKPLACE_BRANCH_MISMATCH');

    // Create shift via canonical workplaceId -> sets both workplace_id & branch + audits both
    const createById = await request(app)
      .post(`/api/teams/${orgA.teamId}/shifts`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ roleRequired: 'Nurse', department: 'ER', workplaceId: wpMain.id, startTime: start1, endTime: end1, status: 'OPEN' })
      .expect(201);
    const shift1Id = createById.body.shift.id as string;
    expect(createById.body.shift.workplaceId).toBe(wpMain.id);
    expect(createById.body.shift.branch).toBe('Main Ward');

    // Create shift via unambiguous legacy branch -> resolves and sets workplace_id too!
    const createByBranch = await request(app)
      .post(`/api/teams/${orgA.teamId}/shifts`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({
        roleRequired: 'Nurse',
        department: 'ER',
        branch: 'East Ward',
        startTime: '2026-09-08T08:00:00.000Z',
        endTime: '2026-09-08T16:00:00.000Z',
        status: 'OPEN',
      })
      .expect(201);
    const shift2Id = createByBranch.body.shift.id as string;
    expect(createByBranch.body.shift.workplaceId).toBe(wpEast.id);

    // Edit non-workplace field preserves workplace_id & branch
    await request(app)
      .patch(`/api/teams/${orgA.teamId}/shifts/${shift2Id}`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ notes: 'Updated notes only' })
      .expect(200);
    const afterNotesRow = await withTenantPgClient(orgA.teamId, (client) =>
      client.query(`SELECT workplace_id, branch FROM shifts WHERE id = $1`, [shift2Id])
    );
    expect(afterNotesRow.rows[0]).toEqual({ workplace_id: wpEast.id, branch: 'East Ward' });

    // Edit workplace via workplaceId dual-writes both workplace_id & branch
    await request(app)
      .patch(`/api/teams/${orgA.teamId}/shifts/${shift2Id}`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ workplaceId: wpMain.id })
      .expect(200);
    const afterMoveRow = await withTenantPgClient(orgA.teamId, (client) =>
      client.query(`SELECT workplace_id, branch FROM shifts WHERE id = $1`, [shift2Id])
    );
    expect(afterMoveRow.rows[0]).toEqual({ workplace_id: wpMain.id, branch: 'Main Ward' });

    // Copy previous week carries workplace_id forward
    const copyRes = await request(app)
      .post(`/api/teams/${orgA.teamId}/schedule-builder/copy-previous`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ sourceWeekStart: '2026-09-07', targetWeekStart: '2026-09-14' })
      .expect(201);
    expect(copyRes.body.copiedCount).toBe(2);
    expect(copyRes.body.shifts.every((s: any) => s.workplaceId === wpMain.id)).toBe(true);

    // Rename wpMain -> historical shift still references wpMain.id & historical audit_events keep "Main Ward" snapshot!
    await request(app)
      .patch(`/api/teams/${orgA.teamId}/workplaces/${wpMain.id}`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ name: 'Central Ward' })
      .expect(200);

    const histAudit = await withTenantPgClient(orgA.teamId, (client) =>
      client.query(`SELECT workplace_id, workplace_name FROM audit_events WHERE team_id = $1 AND shift_id = $2 AND event_type = 'SHIFT_CREATED'`, [
        orgA.teamId,
        shift1Id,
      ])
    );
    expect(histAudit.rows[0]).toEqual({ workplace_id: wpMain.id, workplace_name: 'Main Ward' });

    // Staff's legacy assigned_branch stayed aligned with the renamed workplace so LEGACY_BRANCH claim still works for new shifts at Central Ward
    const postRenameShift = await request(app)
      .post(`/api/teams/${orgA.teamId}/shifts`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({
        roleRequired: 'Nurse',
        department: 'ER',
        workplaceId: wpMain.id,
        startTime: '2026-09-21T08:00:00.000Z',
        endTime: '2026-09-21T16:00:00.000Z',
        status: 'OPEN',
      })
      .expect(201);
    expect(postRenameShift.body.shift.branch).toBe('Central Ward');

    const claimRes = await request(app)
      .post(`/api/me/shifts/${postRenameShift.body.shift.id}/claim`)
      .set('Authorization', `Bearer ${staff.token}`)
      .send({ teamId: orgA.teamId })
      .expect(200);
    expect(claimRes.body.success).toBe(true);

    const claimAudit = await withTenantPgClient(orgA.teamId, (client) =>
      client.query(`SELECT workplace_id, workplace_name FROM audit_events WHERE team_id = $1 AND shift_id = $2 AND event_type = 'SHIFT_CLAIMED'`, [
        orgA.teamId,
        postRenameShift.body.shift.id,
      ])
    );
    expect(claimAudit.rows[0]).toEqual({ workplace_id: wpMain.id, workplace_name: 'Central Ward' });
  });

  it('13. Stage 3.2 Phase 2: dual-writes workplace-scoped & org-default WSRs while keeping Owner-only writes and auditing updates', async () => {
    const org = await signupOwner('s32-p2-wsr');
    const wpA = (
      await request(app).post(`/api/teams/${org.teamId}/workplaces`).set('Authorization', `Bearer ${org.token}`).send({ name: 'WSR Clinic A' }).expect(201)
    ).body.workplace;
    const wpB = (
      await request(app).post(`/api/teams/${org.teamId}/workplaces`).set('Authorization', `Bearer ${org.token}`).send({ name: 'WSR Clinic B' }).expect(201)
    ).body.workplace;

    const mgr = await inviteAndJoinMember({
      ownerToken: org.token,
      teamId: org.teamId,
      role: 'MANAGER',
      label: 'p2-wsr-mgr',
      permissions: ['SCHED.SHIFTS.EDIT', 'SCHED.SHIFTS.VIEW'],
    });
    await request(app)
      .put(`/api/teams/${org.teamId}/members/${mgr.userId}/workplaces`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ managerScopeWorkplaceIds: [wpA.id] })
      .expect(200);

    const weekStart = '2026-10-05';

    // Manager remains blocked from changing WSRs (Owner-only)
    const mgrWsrRes = await request(app)
      .put(`/api/teams/${org.teamId}/schedule-builder/requirements`)
      .set('Authorization', `Bearer ${mgr.token}`)
      .send({
        weekStart,
        requirements: [{ dayIndex: 0, shiftWindow: 'MORNING', requiredCount: 2, department: 'ER', workplaceId: wpA.id }],
      });
    expect(mgrWsrRes.status).toBe(403);
    expect(mgrWsrRes.body.code).toBe('OWNER_ONLY');

    // Owner saves org-default (null), wpA (by ID), and wpB (by legacy branch) concurrently in same slot
    await request(app)
      .put(`/api/teams/${org.teamId}/schedule-builder/requirements`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        weekStart,
        requirements: [
          { dayIndex: 0, shiftWindow: 'MORNING', requiredCount: 2, department: 'ER' },
          { dayIndex: 0, shiftWindow: 'MORNING', requiredCount: 5, department: 'ER', workplaceId: wpA.id },
          { dayIndex: 0, shiftWindow: 'MORNING', requiredCount: 3, department: 'ER', branch: 'WSR Clinic B' },
        ],
      })
      .expect(200);

    // Update wpA in place via conflict index without overwriting org-default or wpB
    await request(app)
      .put(`/api/teams/${org.teamId}/schedule-builder/requirements`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        weekStart,
        requirements: [{ dayIndex: 0, shiftWindow: 'MORNING', requiredCount: 7, department: 'ER', workplaceId: wpA.id }],
      })
      .expect(200);

    const wsrRows = await withTenantPgClient(org.teamId, (client) =>
      client.query(
        `SELECT workplace_id, branch, required_count
         FROM weekly_staffing_requirements
         WHERE team_id = $1 AND week_start = $2::date
         ORDER BY required_count ASC`,
        [org.teamId, weekStart]
      )
    );
    expect(wsrRows.rows).toEqual([
      { workplace_id: null, branch: null, required_count: 2 },
      { workplace_id: wpB.id, branch: 'WSR Clinic B', required_count: 3 },
      { workplace_id: wpA.id, branch: 'WSR Clinic A', required_count: 7 },
    ]);

    const wsrAudit = await withTenantPgClient(org.teamId, (client) =>
      client.query(
        `SELECT workplace_id, workplace_name FROM audit_events WHERE team_id = $1 AND event_type = 'STAFFING_REQUIREMENT_UPDATED'`,
        [org.teamId]
      )
    );
    expect(wsrAudit.rows.length).toBe(4);
    expect(wsrAudit.rows.some((r: any) => r.workplace_id === wpA.id && r.workplace_name === 'WSR Clinic A')).toBe(true);
    expect(wsrAudit.rows.some((r: any) => r.workplace_id === wpB.id && r.workplace_name === 'WSR Clinic B')).toBe(true);
  });

  it('14. Stage 3.2 Phase 2: deactivation review matches renamed workplace by workplace_id, reports WSRs, reassigns both ID & branch, and audits decisions', async () => {
    const org = await signupOwner('s32-p2-deact');
    const wpOld = (
      await request(app).post(`/api/teams/${org.teamId}/workplaces`).set('Authorization', `Bearer ${org.token}`).send({ name: 'Old Annex' }).expect(201)
    ).body.workplace;
    const wpDest = (
      await request(app).post(`/api/teams/${org.teamId}/workplaces`).set('Authorization', `Bearer ${org.token}`).send({ name: 'New Flagship' }).expect(201)
    ).body.workplace;

    const futureStart = new Date(Date.now() + 7 * 86400_000).toISOString();
    const futureEnd = new Date(Date.now() + 7 * 86400_000 + 8 * 3600_000).toISOString();
    const futureWeekStart = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10);

    const shiftRes = await request(app)
      .post(`/api/teams/${org.teamId}/shifts`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ roleRequired: 'Nurse', department: 'ICU', workplaceId: wpOld.id, startTime: futureStart, endTime: futureEnd, status: 'OPEN' })
      .expect(201);
    const shiftId = shiftRes.body.shift.id as string;

    await request(app)
      .put(`/api/teams/${org.teamId}/schedule-builder/requirements`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        weekStart: futureWeekStart,
        requirements: [{ dayIndex: 1, shiftWindow: 'MORNING', requiredCount: 4, department: 'ICU', workplaceId: wpOld.id }],
      })
      .expect(200);

    // Rename wpOld AFTER shift creation (so shifts.branch is still "Old Annex" while wpOld.name is "Renamed Annex")
    await request(app)
      .patch(`/api/teams/${org.teamId}/workplaces/${wpOld.id}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ name: 'Renamed Annex' })
      .expect(200);

    // Create deactivation review -> MUST still match shiftId via workplace_id AND include affected WSR!
    const revRes = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/${wpOld.id}/deactivation-reviews`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({})
      .expect(201);
    expect(revRes.body.affectedFutureShifts.map((s: any) => s.shiftId)).toEqual([shiftId]);
    expect(revRes.body.affectedFutureShifts[0].workplaceId).toBe(wpOld.id);
    expect(revRes.body.affectedStaffingRequirements).toHaveLength(1);
    expect(revRes.body.affectedStaffingRequirements[0].workplaceId).toBe(wpOld.id);
    expect(revRes.body.review.summary.affectedStaffingRequirementsCount).toBe(1);

    // Decide REASSIGN_TO_WORKPLACE -> wpDest, then apply
    await request(app)
      .put(`/api/teams/${org.teamId}/workplaces/${wpOld.id}/deactivation-reviews/${revRes.body.review.id}/decisions`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        decisions: [{ shiftId, decision: 'REASSIGN_TO_WORKPLACE', targetWorkplaceId: wpDest.id, reason: 'Annex consolidated' }],
      })
      .expect(200);

    await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/${wpOld.id}/deactivation-reviews/${revRes.body.review.id}/apply`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ idempotencyKey: `p2-deact-${crypto.randomUUID()}` })
      .expect(200);

    // Verify BOTH shifts.workplace_id AND shifts.branch updated to wpDest!
    const movedShift = await withTenantPgClient(org.teamId, (client) =>
      client.query(`SELECT workplace_id, branch FROM shifts WHERE id = $1`, [shiftId])
    );
    expect(movedShift.rows[0]).toEqual({ workplace_id: wpDest.id, branch: 'New Flagship' });

    // Verify WORKPLACE_DEACTIVATION_DECISION_APPLIED audit event recorded atomically
    const decisionAudit = await withTenantPgClient(org.teamId, (client) =>
      client.query(
        `SELECT event_type, shift_id, workplace_id, workplace_name, reason_code
         FROM audit_events
         WHERE team_id = $1 AND event_type = 'WORKPLACE_DEACTIVATION_DECISION_APPLIED'`,
        [org.teamId]
      )
    );
    expect(decisionAudit.rows).toHaveLength(1);
    expect(decisionAudit.rows[0]).toMatchObject({
      event_type: 'WORKPLACE_DEACTIVATION_DECISION_APPLIED',
      shift_id: shiftId,
      workplace_id: wpDest.id,
      workplace_name: 'New Flagship',
      reason_code: 'REASSIGN_TO_WORKPLACE',
    });
  });

  it('15. Stage 3.2 Phase 2: verifies transactional rollback atomicity, LEGACY_BRANCH mode preservation, and pure-legacy compatibility', async () => {
    // 1) Pure-legacy org with ZERO workplaces rows continues working seamlessly
    const legacyOrg = await signupOwner('s32-p2-legacy');
    const legacyStaff = await inviteAndJoinMember({
      ownerToken: legacyOrg.token,
      teamId: legacyOrg.teamId,
      role: 'STAFF',
      label: 'p2-legacy-staff',
    });
    const legacyShift = await request(app)
      .post(`/api/teams/${legacyOrg.teamId}/shifts`)
      .set('Authorization', `Bearer ${legacyOrg.token}`)
      .send({
        roleRequired: 'Clerk',
        department: 'Ops',
        branch: 'Legacy Branch',
        assignedUserId: legacyStaff.userId,
        startTime: '2026-11-02T09:00:00.000Z',
        endTime: '2026-11-02T17:00:00.000Z',
        status: 'PUBLISHED',
      })
      .expect(201);
    expect(legacyShift.body.shift.workplaceId).toBeNull();
    expect(legacyShift.body.shift.branch).toBe('Legacy Branch');

    // 2) Confirm ALL organisations remain in LEGACY_BRANCH mode (Phase 2 must NOT activate WORKPLACE_ID)
    const modeRes = await pool.query<{ workplace_authz_mode: string }>(
      `SELECT DISTINCT workplace_authz_mode FROM teams`
    );
    expect(modeRes.rows.map((r) => r.workplace_authz_mode)).toEqual(['LEGACY_BRANCH']);

    // 3) Transactional rollback test: force audit_events insert failure -> BOTH membership_workplaces AND team_memberships roll back atomically!
    const org = await signupOwner('s32-p2-tx');
    const wpA = (
      await request(app).post(`/api/teams/${org.teamId}/workplaces`).set('Authorization', `Bearer ${org.token}`).send({ name: 'Tx Branch A' }).expect(201)
    ).body.workplace;
    const wpB = (
      await request(app).post(`/api/teams/${org.teamId}/workplaces`).set('Authorization', `Bearer ${org.token}`).send({ name: 'Tx Branch B' }).expect(201)
    ).body.workplace;
    const staff = await inviteAndJoinMember({ ownerToken: org.token, teamId: org.teamId, role: 'STAFF', label: 'p2-tx-staff' });
    await request(app)
      .put(`/api/teams/${org.teamId}/members/${staff.userId}/workplaces`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ primaryWorkplaceId: wpA.id })
      .expect(200);

    // Inject temporary trigger on audit_events to simulate DB failure during dual-write audit commit
    await pool.query(`
      CREATE OR REPLACE FUNCTION fail_test_audit_insert() RETURNS TRIGGER AS $$
      BEGIN
        IF NEW.event_type = 'WORKPLACE_ACCESS_GRANTED' AND NEW.workplace_id = '${wpB.id}' THEN
          RAISE EXCEPTION 'Simulated audit failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_test_fail_audit BEFORE INSERT ON audit_events
      FOR EACH ROW EXECUTE FUNCTION fail_test_audit_insert();
    `);
    try {
      const failRes = await request(app)
        .put(`/api/teams/${org.teamId}/members/${staff.userId}/workplaces`)
        .set('Authorization', `Bearer ${org.token}`)
        .send({ primaryWorkplaceId: wpB.id });
      expect(failRes.status).toBe(503);

      // Verify NEITHER membership_workplaces NOR team_memberships changed (still wpA / 'Tx Branch A')
      const memAfter = await pool.query(
        `SELECT assigned_branch, authorized_branches FROM team_memberships WHERE team_id = $1 AND user_id = $2`,
        [org.teamId, staff.userId]
      );
      expect(memAfter.rows[0].assigned_branch).toBe('Tx Branch A');
      expect(memAfter.rows[0].authorized_branches).toEqual(['Tx Branch A']);

      const wpAfter = await request(app)
        .get(`/api/teams/${org.teamId}/members/${staff.userId}/workplaces`)
        .set('Authorization', `Bearer ${org.token}`)
        .expect(200);
      expect(wpAfter.body.primaryWorkplace?.workplaceId).toBe(wpA.id);
    } finally {
      await pool.query(`
        DROP TRIGGER IF EXISTS trg_test_fail_audit ON audit_events;
        DROP FUNCTION IF EXISTS fail_test_audit_insert();
      `);
    }
  });
});
