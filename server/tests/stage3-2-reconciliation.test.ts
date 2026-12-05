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

describe('Stage 3.2.2 Legacy Reconciliation & Remediation (Disposable PG 16 Port 5444)', () => {
  const harness = createDisposableSuiteHarness({
    suiteKey: 'stage3-2-reconciliation',
    tempDbPrefix: 'rota_test_s32r',
  });

  let pool!: pg.Pool;
  let app!: Express;
  let primaryPool!: pg.Pool;
  let replicaPool!: pg.Pool;
  let withTenantPgClient!: typeof import('../src/config/db.js').withTenantPgClient;
  let runLegacyWorkplaceScan!: typeof import('../src/modules/workplaces/reconciliationService.js').runLegacyWorkplaceScan;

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

    const [appMod, dbMod, recMod] = await Promise.all([
      import('../src/index.js'),
      import('../src/config/db.js'),
      import('../src/modules/workplaces/reconciliationService.js'),
    ]);
    app = appMod.default;
    primaryPool = dbMod.primaryPool;
    replicaPool = dbMod.replicaPool;
    withTenantPgClient = dbMod.withTenantPgClient;
    runLegacyWorkplaceScan = recMod.runLegacyWorkplaceScan;
  }, 180000);

  afterAll(async () => {
    await primaryPool?.end().catch(() => { });
    await replicaPool?.end().catch(() => { });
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
    await request(app)
      .post('/api/auth/verification/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: res.body.devVerificationCode })
      .expect(200);
    return {
      token,
      userId: res.body.user.id as string,
      teamId: res.body.user.teamId as string,
      email,
    };
  }

  async function inviteAndJoinMember(opts: {
    ownerToken: string;
    teamId: string;
    role: 'STAFF' | 'MANAGER';
    label: string;
    assignedBranch?: string;
    authorizedBranches?: string[];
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
        ...(opts.assignedBranch ? { assignedBranch: opts.assignedBranch } : {}),
        ...(opts.authorizedBranches ? { authorizedBranches: opts.authorizedBranches } : {}),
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

  it('0. verifies required Stage 3.2 migrations (015, 021) are applied cleanly and RBAC catalogue is unchanged', async () => {
    const status = await getMigrationStatus(pool);
    expect(status.pending).toHaveLength(0);
    expect(status.checksumMismatches).toHaveLength(0);
    expect(status.applied).toContain('015_workplace_legacy_reconciliation_m2b.sql');
    expect(status.applied).toContain('021_workplace_hardening_and_deactivation_reviews.sql');
    expect(MANAGER_PERMISSION_CATALOGUE).toHaveLength(27);
    expect(MANAGER_PERMISSION_IDS.size).toBe(27);
  });

  it('1. scans all legacy sources, generates candidates/quarantine for all reason codes, and records atomic audit', async () => {
    const org = await signupOwner('s32r-scan');

    // Create 1 ACTIVE workplace ('Ikeja') and 1 INACTIVE workplace ('Old Clinic')
    const ikeja = (
      await request(app)
        .post(`/api/teams/${org.teamId}/workplaces`)
        .set('Authorization', `Bearer ${org.token}`)
        .send({ name: 'Ikeja' })
        .expect(201)
    ).body.workplace;
    const oldClinic = (
      await request(app)
        .post(`/api/teams/${org.teamId}/workplaces`)
        .set('Authorization', `Bearer ${org.token}`)
        .send({ name: 'Old Clinic' })
        .expect(201)
    ).body.workplace;
    // Seed a pending invitation pointing at Old Clinic BEFORE it is deactivated (realistic stale pre-hardening state)
    const staleInvite = await request(app)
      .post(`/api/teams/${org.teamId}/invites`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        email: `pend-${crypto.randomUUID().slice(0, 8)}@example.com`,
        role: 'STAFF',
        assignedBranch: 'Old Clinic',
        authorizedBranches: ['Old Clinic'],
      })
      .expect(201);

    const rev = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/${oldClinic.id}/deactivation-reviews`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({})
      .expect(201);
    await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/${oldClinic.id}/deactivation-reviews/${rev.body.review.id}/apply`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ idempotencyKey: 'deact-old-clinic' })
      .expect(200);

    // 1) Staff with exact match ('Ikeja') + duplicate normalized ('Ikeja', 'ikeja' in pre-hardening DB state)
    const dupStaff = await inviteAndJoinMember({
      ownerToken: org.token,
      teamId: org.teamId,
      role: 'STAFF',
      label: 's32r-dup',
      assignedBranch: 'Ikeja',
      authorizedBranches: ['Ikeja'],
    });
    await withTenantPgClient(org.teamId, (client) =>
      client.query(
        `UPDATE team_memberships
         SET authorized_branches = ARRAY['Ikeja', 'ikeja']
         WHERE team_id = $1 AND user_id = $2`,
        [org.teamId, dupStaff.userId]
      )
    );

    // 2) Staff with legacy INCONSISTENT_ASSIGNED_AUTHORIZED (direct pre-hardening DB state)
    const inconsStaff = await inviteAndJoinMember({
      ownerToken: org.token,
      teamId: org.teamId,
      role: 'STAFF',
      label: 's32r-incons',
      assignedBranch: 'Ikeja',
      authorizedBranches: ['Ikeja'],
    });
    await withTenantPgClient(org.teamId, (client) =>
      client.query(
        `UPDATE team_memberships
         SET assigned_branch = 'Ikeja', authorized_branches = ARRAY['Unmapped Branch']
         WHERE team_id = $1 AND user_id = $2`,
        [org.teamId, inconsStaff.userId]
      )
    );

    // 3) Pending invitation with STALE_INACTIVE_TARGET and INVALID_LEGACY_VALUE (direct pre-hardening blank value)
    await withTenantPgClient(org.teamId, (client) =>
      client.query(
        `UPDATE team_invitations
         SET authorized_branches = ARRAY['Old Clinic', '   ']
         WHERE team_id = $1 AND id = $2`,
        [org.teamId, staleInvite.body.inviteId]
      )
    );

    // 4) Shifts (unmapped + missing scope + invalid blank branch) and weekly_staffing_requirements (missing scope)
    const shiftUnmappedId = crypto.randomUUID();
    const shiftNullId = crypto.randomUUID();
    const shiftBlankId = crypto.randomUUID();
    const reqNullId = crypto.randomUUID();
    await withTenantPgClient(org.teamId, async (client) => {
      await client.query(
        `INSERT INTO shifts (id, team_id, role_required, department, branch, start_time, end_time, status)
         VALUES
           ($1, $4, 'STAFF', 'General', 'Mystery Branch', $5, $6, 'OPEN'),
           ($2, $4, 'STAFF', 'General', NULL, $5, $6, 'OPEN'),
           ($3, $4, 'STAFF', 'General', '   ', $5, $6, 'OPEN')`,
        [
          shiftUnmappedId,
          shiftNullId,
          shiftBlankId,
          org.teamId,
          new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
          new Date(Date.now() + 56 * 3600 * 1000).toISOString(),
        ]
      );
      await client.query(
        `INSERT INTO weekly_staffing_requirements (id, team_id, week_start, day_of_week, shift_window, required_count, department, branch)
         VALUES ($1, $2, '2026-12-07', 0, 'MORNING', 2, 'ALL', NULL)`,
        [reqNullId, org.teamId]
      );
    });

    // Run scan
    const scan1 = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/scans`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({});
    expect(scan1.status).toBe(201);
    expect(scan1.body.reused).toBe(false);
    expect(scan1.body.scanRun.status).toBe('COMPLETED');
    expect(scan1.body.scanRun.quarantineCount).toBeGreaterThan(0);

    // Second immediate scan without changes reuses COMPLETED scan (200 reused: true)
    const scan2 = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/scans`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({});
    expect(scan2.status).toBe(200);
    expect(scan2.body.reused).toBe(true);
    expect(scan2.body.scanRun.id).toBe(scan1.body.scanRun.id);

    // Verify quarantine reason codes detected
    const qList = await request(app)
      .get(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/quarantine`)
      .set('Authorization', `Bearer ${org.token}`)
      .expect(200);
    const reasons = new Set(qList.body.quarantineItems.map((q: any) => q.quarantineReasonCode));
    expect(reasons.has('UNMAPPED')).toBe(true);
    expect(reasons.has('STALE_INACTIVE_TARGET')).toBe(true);
    expect(reasons.has('INCONSISTENT_ASSIGNED_AUTHORIZED')).toBe(true);
    expect(reasons.has('MISSING_REQUIRED_SCOPE')).toBe(true);
    expect(reasons.has('INVALID_LEGACY_VALUE')).toBe(true);
    expect(reasons.has('DUPLICATE_NORMALIZED_CONFLICT')).toBe(true);

    // Verify PROPOSED exact match exists for Ikeja
    const cList = await request(app)
      .get(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/candidates?status=PROPOSED`)
      .set('Authorization', `Bearer ${org.token}`)
      .expect(200);
    expect(cList.body.candidates.some((c: any) => c.candidateWorkplaceId === ikeja.id)).toBe(true);

    // Verify audit rows exist and append-only triggers reject UPDATE/DELETE
    const auditRes = await request(app)
      .get(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/audit`)
      .set('Authorization', `Bearer ${org.token}`)
      .expect(200);
    expect(auditRes.body.audit.length).toBeGreaterThan(0);
    const auditId = auditRes.body.audit[0].id as string;

    // Application role (rota_app) lacks UPDATE/DELETE privileges entirely
    await expect(
      withTenantPgClient(org.teamId, (client) =>
        client.query(`UPDATE workplace_legacy_remediation_audit SET reason = 'tampered' WHERE id = $1`, [auditId])
      )
    ).rejects.toThrow(/permission denied/i);
    await expect(
      withTenantPgClient(org.teamId, (client) =>
        client.query(`DELETE FROM workplace_legacy_remediation_audit WHERE id = $1`, [auditId])
      )
    ).rejects.toThrow(/permission denied/i);

    // Even the table owner (rota_test_user) with tenant context is blocked by the append-only trigger
    const ownerClient = await pool.connect();
    try {
      await ownerClient.query('BEGIN');
      await ownerClient.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [org.teamId]);
      await expect(
        ownerClient.query(`UPDATE workplace_legacy_remediation_audit SET reason = 'tampered' WHERE id = $1`, [auditId])
      ).rejects.toThrow(/append-only/i);
      await ownerClient.query('ROLLBACK');

      await ownerClient.query('BEGIN');
      await ownerClient.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [org.teamId]);
      await expect(
        ownerClient.query(`DELETE FROM workplace_legacy_remediation_audit WHERE id = $1`, [auditId])
      ).rejects.toThrow(/append-only/i);
      await ownerClient.query('ROLLBACK');
    } finally {
      ownerClient.release();
    }

    // Source-row deletion compatibility (Condition D): deleting scanned shift returns 409 instead of 503/deleting evidence
    const delShift = await request(app)
      .delete(`/api/teams/${org.teamId}/shifts/${shiftUnmappedId}`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(delShift.status).toBe(409);
    expect(delShift.body.code).toBe('SHIFT_REFERENCED_BY_AUDIT_OR_RECONCILIATION');
  });

  it('2. supports re-scan preservation vs. superseding when legacy value or workplace registry changes', async () => {
    const org = await signupOwner('s32r-rescan');
    const shiftId = crypto.randomUUID();
    await withTenantPgClient(org.teamId, (client) =>
      client.query(
        `INSERT INTO shifts (id, team_id, role_required, department, branch, start_time, end_time, status)
         VALUES ($1, $2, 'STAFF', 'General', 'Victoria Island', $3, $4, 'OPEN')`,
        [
          shiftId,
          org.teamId,
          new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
          new Date(Date.now() + 56 * 3600 * 1000).toISOString(),
        ]
      )
    );

    // Scan 1: Victoria Island is UNMAPPED -> QUARANTINED
    await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/scans`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({})
      .expect(201);

    const beforeCands = await request(app)
      .get(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/candidates?sourceTable=shifts`)
      .set('Authorization', `Bearer ${org.token}`)
      .expect(200);
    const oldCandId = beforeCands.body.candidates[0].id as string;
    expect(beforeCands.body.candidates[0].status).toBe('QUARANTINED');

    // Owner creates 'Victoria Island' workplace -> force/new scan supersedes old QUARANTINED and proposes new PROPOSED
    const viWp = (
      await request(app)
        .post(`/api/teams/${org.teamId}/workplaces`)
        .set('Authorization', `Bearer ${org.token}`)
        .send({ name: 'Victoria Island' })
        .expect(201)
    ).body.workplace;

    const scan2 = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/scans`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({})
      .expect(201);
    expect(scan2.body.reused).toBe(false);

    const afterCands = await request(app)
      .get(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/candidates?sourceTable=shifts`)
      .set('Authorization', `Bearer ${org.token}`)
      .expect(200);
    const oldCand = afterCands.body.candidates.find((c: any) => c.id === oldCandId);
    const newCand = afterCands.body.candidates.find((c: any) => c.id !== oldCandId);
    expect(oldCand.status).toBe('SUPERSEDED');
    expect(newCand.status).toBe('PROPOSED');
    expect(newCand.candidateWorkplaceId).toBe(viWp.id);

    // Subsequent forced scan with no changes preserves newCand.id untouched
    await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/scans`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ force: true })
      .expect(201);
    const preserved = await request(app)
      .get(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/candidates?sourceTable=shifts&status=PROPOSED`)
      .set('Authorization', `Bearer ${org.token}`)
      .expect(200);
    expect(preserved.body.candidates).toHaveLength(1);
    expect(preserved.body.candidates[0].id).toBe(newCand.id);
  });

  it('3. enforces concurrent scan protection, failed-scan rollback + FAILED recovery, and Owner-only/cross-org isolation', async () => {
    const orgA = await signupOwner('s32r-sec-a');
    const orgB = await signupOwner('s32r-sec-b');

    const wpA = (
      await request(app)
        .post(`/api/teams/${orgA.teamId}/workplaces`)
        .set('Authorization', `Bearer ${orgA.token}`)
        .send({ name: 'Active Site A' })
        .expect(201)
    ).body.workplace;
    const wpB = (
      await request(app)
        .post(`/api/teams/${orgB.teamId}/workplaces`)
        .set('Authorization', `Bearer ${orgB.token}`)
        .send({ name: 'Active Site B' })
        .expect(201)
    ).body.workplace;

    const shiftAId = crypto.randomUUID();
    await withTenantPgClient(orgA.teamId, (client) =>
      client.query(
        `INSERT INTO shifts (id, team_id, role_required, department, branch, start_time, end_time, status)
         VALUES ($1, $2, 'STAFF', 'General', 'Unmapped Shift', $3, $4, 'OPEN')`,
        [
          shiftAId,
          orgA.teamId,
          new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
          new Date(Date.now() + 56 * 3600 * 1000).toISOString(),
        ]
      )
    );

    // 1) Simulate mid-scan failure -> Tx 2 rolls back partial candidates/quarantine/audit AND Tx 3 persists FAILED
    await expect(
      runLegacyWorkplaceScan(orgA.teamId, orgA.userId, {
        onBeforeCompleteScan: () => {
          throw new Error('simulated_mid_scan_failure');
        },
      })
    ).rejects.toThrow(/simulated_mid_scan_failure/);

    const scansAfterFail = await request(app)
      .get(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/scans`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .expect(200);
    expect(scansAfterFail.body.scans[0].status).toBe('FAILED');
    expect(scansAfterFail.body.scans[0].notes).toContain('simulated_mid_scan_failure');

    const candsAfterFail = await request(app)
      .get(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/candidates`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .expect(200);
    expect(candsAfterFail.body.candidates).toHaveLength(0);

    // 2) Concurrent RUNNING scan returns 409 SCAN_ALREADY_RUNNING
    const runningId = crypto.randomUUID();
    await withTenantPgClient(orgA.teamId, (client) =>
      client.query(
        `INSERT INTO workplace_legacy_scan_runs (id, team_id, status, started_by, inventory_hash)
         VALUES ($1, $2, 'RUNNING', $3, 'manual-lock')`,
        [runningId, orgA.teamId, orgA.userId]
      )
    );
    const concurrentRes = await request(app)
      .post(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/scans`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ force: true });
    expect(concurrentRes.status).toBe(409);
    expect(concurrentRes.body.code).toBe('SCAN_ALREADY_RUNNING');

    await withTenantPgClient(orgA.teamId, (client) =>
      client.query(`UPDATE workplace_legacy_scan_runs SET status = 'FAILED', completed_at = NOW() WHERE id = $1`, [
        runningId,
      ])
    );

    // Successful scan now succeeds cleanly
    await request(app)
      .post(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/scans`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({})
      .expect(201);

    const candRes = await request(app)
      .get(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/candidates?sourceTable=shifts`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .expect(200);
    const candAId = candRes.body.candidates[0].id as string;

    const qRes = await request(app)
      .get(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/quarantine?sourceTable=shifts`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .expect(200);
    const qAId = qRes.body.quarantineItems[0].id as string;

    // 3) Owner review, manual assignment, unsupported M2b transition rejection, and cross-org rejection
    const unsupportedCand = await request(app)
      .patch(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/candidates/${candAId}`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ action: 'OWNER_APPROVED' });
    expect(unsupportedCand.status).toBe(400);
    expect(unsupportedCand.body.code).toBe('UNSUPPORTED_M2B_TRANSITION');

    const crossWpManual = await request(app)
      .patch(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/candidates/${candAId}`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ action: 'PROPOSE_WORKPLACE', workplaceId: wpB.id });
    expect(crossWpManual.status).toBe(404);

    const reviewQ = await request(app)
      .patch(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/quarantine/${qAId}`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ action: 'REVIEW', reviewNote: 'Inspecting shift location' });
    expect(reviewQ.status).toBe(200);
    expect(reviewQ.body.quarantineItem.status).toBe('IN_REVIEW');

    const manualProp = await request(app)
      .patch(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/candidates/${candAId}`)
      .set('Authorization', `Bearer ${orgA.token}`)
      .send({ action: 'PROPOSE_WORKPLACE', workplaceId: wpA.id, reviewNote: 'Mapped to Active Site A' });
    expect(manualProp.status).toBe(200);
    expect(manualProp.body.candidate.status).toBe('PROPOSED');
    expect(manualProp.body.candidate.candidateMatchType).toBe('OWNER_MANUAL');
    expect(manualProp.body.candidate.candidateWorkplaceId).toBe(wpA.id);
    expect(manualProp.body.candidate.isBlocking).toBe(true);

    // 4) STAFF and fully-configured MANAGER denied 403 on all 7 endpoints; Org B Owner denied 403/404
    const staff = await inviteAndJoinMember({
      ownerToken: orgA.token,
      teamId: orgA.teamId,
      role: 'STAFF',
      label: 's32r-staff',
      assignedBranch: 'Active Site A',
      authorizedBranches: ['Active Site A'],
    });
    const delegablePerms = MANAGER_PERMISSION_CATALOGUE
      .filter((p) => !OWNER_ONLY_PERMISSION_IDS.has(p.id))
      .map((p) => p.id);
    const mgr = await inviteAndJoinMember({
      ownerToken: orgA.token,
      teamId: orgA.teamId,
      role: 'MANAGER',
      label: 's32r-mgr',
      assignedBranch: 'Active Site A',
      authorizedBranches: ['Active Site A'],
      permissions: delegablePerms,
    });

    for (const actorToken of [staff.token, mgr.token, orgB.token]) {
      expect(
        (
          await request(app)
            .post(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/scans`)
            .set('Authorization', `Bearer ${actorToken}`)
            .send({})
        ).status
      ).toBe(403);
      expect(
        (
          await request(app)
            .get(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/scans`)
            .set('Authorization', `Bearer ${actorToken}`)
        ).status
      ).toBe(403);
      expect(
        (
          await request(app)
            .get(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/candidates`)
            .set('Authorization', `Bearer ${actorToken}`)
        ).status
      ).toBe(403);
      expect(
        (
          await request(app)
            .patch(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/candidates/${candAId}`)
            .set('Authorization', `Bearer ${actorToken}`)
            .send({ action: 'REVIEW' })
        ).status
      ).toBe(403);
      expect(
        (
          await request(app)
            .get(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/quarantine`)
            .set('Authorization', `Bearer ${actorToken}`)
        ).status
      ).toBe(403);
      expect(
        (
          await request(app)
            .patch(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/quarantine/${qAId}`)
            .set('Authorization', `Bearer ${actorToken}`)
            .send({ action: 'REVIEW' })
        ).status
      ).toBe(403);
      expect(
        (
          await request(app)
            .get(`/api/teams/${orgA.teamId}/workplaces/legacy-reconciliation/audit`)
            .set('Authorization', `Bearer ${actorToken}`)
        ).status
      ).toBe(403);
    }

    // Org B Owner querying own route with Org A's candidate/quarantine ID gets 404
    const crossCand = await request(app)
      .patch(`/api/teams/${orgB.teamId}/workplaces/legacy-reconciliation/candidates/${candAId}`)
      .set('Authorization', `Bearer ${orgB.token}`)
      .send({ action: 'REVIEW' });
    expect(crossCand.status).toBe(404);

    const crossQuar = await request(app)
      .patch(`/api/teams/${orgB.teamId}/workplaces/legacy-reconciliation/quarantine/${qAId}`)
      .set('Authorization', `Bearer ${orgB.token}`)
      .send({ action: 'REVIEW' });
    expect(crossQuar.status).toBe(404);
  });

  it('4. recovers stale (>5m) RUNNING scans, protects active Tx2 locks, and blocks recovered scans from completing', async () => {
    const org = await signupOwner('s32r-crash');

    // 1) Stale (>5m) orphaned RUNNING row with no active Tx2 lock is recovered to FAILED without changing started_by
    const staleRunId = crypto.randomUUID();
    await withTenantPgClient(org.teamId, (client) =>
      client.query(
        `INSERT INTO workplace_legacy_scan_runs (id, team_id, status, started_by, started_at, inventory_hash)
         VALUES ($1, $2, 'RUNNING', $3, NOW() - INTERVAL '6 minutes', 'stale-hash')`,
        [staleRunId, org.teamId, org.userId]
      )
    );

    const recoveryRes = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/scans`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({});
    expect(recoveryRes.status).toBe(201);
    expect(recoveryRes.body.scanRun.status).toBe('COMPLETED');

    const scansAfterRecovery = await request(app)
      .get(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/scans`)
      .set('Authorization', `Bearer ${org.token}`)
      .expect(200);
    const recoveredRow = scansAfterRecovery.body.scans.find((s: any) => s.id === staleRunId);
    expect(recoveredRow.status).toBe('FAILED');
    expect(recoveredRow.startedBy).toBe(org.userId);
    expect(recoveredRow.completedBy).toBe(org.userId);
    expect(recoveredRow.notes).toContain('Recovered stale RUNNING scan');

    // 2) Active Tx2 FOR UPDATE lock triggers 55P03 -> 409 SCAN_ALREADY_RUNNING and is NOT recovered/failed
    let releaseLock!: () => void;
    let enteredLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      enteredLock = resolve;
    });
    const waitToRelease = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    const safetyTimer = setTimeout(() => releaseLock?.(), 8000);
    const activeScanPromise = runLegacyWorkplaceScan(org.teamId, org.userId, {
      force: true,
      onBeforeCompleteScan: async () => {
        enteredLock();
        await waitToRelease;
      },
    });
    let blockedRes: request.Response;
    try {
      await Promise.race([
        lockHeld,
        activeScanPromise.then(
          () => {
            throw new Error('activeScanPromise completed without entering onBeforeCompleteScan');
          },
          (err) => {
            throw err;
          }
        ),
      ]);
      blockedRes = await request(app)
        .post(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/scans`)
        .set('Authorization', `Bearer ${org.token}`)
        .send({ force: true });
    } finally {
      clearTimeout(safetyTimer);
      releaseLock?.();
    }
    expect(blockedRes.status).toBe(409);
    expect(blockedRes.body.code).toBe('SCAN_ALREADY_RUNNING');

    const activeDone = await activeScanPromise;
    expect(activeDone.scanRun.status).toBe('COMPLETED');

    // 3) Old scan cannot complete if it was recovered/failed before Tx2 completes
    let interceptedId = '';
    await expect(
      runLegacyWorkplaceScan(org.teamId, org.userId, {
        force: true,
        onAfterTx1Commit: async (scanRunId) => {
          interceptedId = scanRunId;
          await withTenantPgClient(org.teamId, (client) =>
            client.query(
              `UPDATE workplace_legacy_scan_runs
               SET status = 'FAILED', completed_at = NOW(), completed_by = $2, notes = 'Recovered externally'
               WHERE id = $1 AND team_id = $3`,
              [scanRunId, org.userId, org.teamId]
            )
          );
        },
      })
    ).rejects.toMatchObject({ code: 'SCAN_RUN_NOT_RUNNING', status: 409 });

    const scansAfterAbort = await request(app)
      .get(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/scans`)
      .set('Authorization', `Bearer ${org.token}`)
      .expect(200);
    const abortedRow = scansAfterAbort.body.scans.find((s: any) => s.id === interceptedId);
    expect(abortedRow.status).toBe('FAILED');
  });

  it('5. handles true concurrent POST /scans requests and enforces REPEATABLE READ snapshot consistency', async () => {
    const org = await signupOwner('s32r-conc');
    const shiftId = crypto.randomUUID();
    await withTenantPgClient(org.teamId, (client) =>
      client.query(
        `INSERT INTO shifts (id, team_id, role_required, department, branch, start_time, end_time, status)
         VALUES ($1, $2, 'STAFF', 'General', 'Initial Branch', $3, $4, 'OPEN')`,
        [
          shiftId,
          org.teamId,
          new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
          new Date(Date.now() + 56 * 3600 * 1000).toISOString(),
        ]
      )
    );

    // 1) True concurrent HTTP POST /scans requests
    const [r1, r2] = await Promise.all([
      request(app)
        .post(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/scans`)
        .set('Authorization', `Bearer ${org.token}`)
        .send({ force: true }),
      request(app)
        .post(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/scans`)
        .set('Authorization', `Bearer ${org.token}`)
        .send({ force: true }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);
    const conflictBody = r1.status === 409 ? r1.body : r2.body;
    expect(conflictBody.code).toBe('SCAN_ALREADY_RUNNING');

    // 2) Concurrent snapshot drift between Tx1 and Tx2 aborts cleanly to FAILED rather than committing mismatched metadata
    await expect(
      runLegacyWorkplaceScan(org.teamId, org.userId, {
        force: true,
        onAfterTx1Commit: async () => {
          await withTenantPgClient(org.teamId, (client) =>
            client.query(`UPDATE shifts SET branch = 'Drifted Branch' WHERE id = $1 AND team_id = $2`, [
              shiftId,
              org.teamId,
            ])
          );
        },
      })
    ).rejects.toMatchObject({ code: 'SCAN_SNAPSHOT_CHANGED', status: 409 });

    const scansAfterDrift = await request(app)
      .get(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/scans`)
      .set('Authorization', `Bearer ${org.token}`)
      .expect(200);
    expect(scansAfterDrift.body.scans[0].status).toBe('FAILED');
    expect(scansAfterDrift.body.scans[0].notes).toContain('Legacy inventory changed during scan startup');

    // Clean retry succeeds with consistent snapshot
    const cleanRetry = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/scans`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({})
      .expect(201);
    expect(cleanRetry.body.scanRun.status).toBe('COMPLETED');
  });

  it('6. supersedes changed source values & quarantine items and enforces remaining review/invalidation/filter branches', async () => {
    const org = await signupOwner('s32r-branches');

    const activeWp = (
      await request(app)
        .post(`/api/teams/${org.teamId}/workplaces`)
        .set('Authorization', `Bearer ${org.token}`)
        .send({ name: 'Lekki Hub' })
        .expect(201)
    ).body.workplace;
    const inactiveWp = (
      await request(app)
        .post(`/api/teams/${org.teamId}/workplaces`)
        .set('Authorization', `Bearer ${org.token}`)
        .send({ name: 'Closed Hub' })
        .expect(201)
    ).body.workplace;
    const rev = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/${inactiveWp.id}/deactivation-reviews`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({})
      .expect(201);
    await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/${inactiveWp.id}/deactivation-reviews/${rev.body.review.id}/apply`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ idempotencyKey: 'deact-closed-hub' })
      .expect(200);

    const shift1Id = crypto.randomUUID();
    const shift2Id = crypto.randomUUID();
    await withTenantPgClient(org.teamId, (client) =>
      client.query(
        `INSERT INTO shifts (id, team_id, role_required, department, branch, start_time, end_time, status)
         VALUES
           ($1, $3, 'STAFF', 'General', 'Unknown A', $4, $5, 'OPEN'),
           ($2, $3, 'STAFF', 'General', 'Unknown B', $4, $5, 'OPEN')`,
        [
          shift1Id,
          shift2Id,
          org.teamId,
          new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
          new Date(Date.now() + 56 * 3600 * 1000).toISOString(),
        ]
      )
    );

    const scan1 = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/scans`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({})
      .expect(201);
    const scan1Id = scan1.body.scanRun.id as string;

    const cands1 = await request(app)
      .get(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/candidates?confidence=NONE&scanRunId=${scan1Id}&sourceTable=shifts`)
      .set('Authorization', `Bearer ${org.token}`)
      .expect(200);
    expect(cands1.body.candidates).toHaveLength(2);
    const cand1 = cands1.body.candidates.find((c: any) => c.sourceShiftId === shift1Id);
    const cand2 = cands1.body.candidates.find((c: any) => c.sourceShiftId === shift2Id);

    const quars1 = await request(app)
      .get(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/quarantine?status=OPEN&reasonCode=UNMAPPED&sourceTable=shifts`)
      .set('Authorization', `Bearer ${org.token}`)
      .expect(200);
    expect(quars1.body.quarantineItems).toHaveLength(2);
    const quar1 = quars1.body.quarantineItems.find((q: any) => q.sourceShiftId === shift1Id);
    const quar2 = quars1.body.quarantineItems.find((q: any) => q.sourceShiftId === shift2Id);

    // 1) Changed source value supersedes BOTH candidate and quarantine item
    await withTenantPgClient(org.teamId, (client) =>
      client.query(`UPDATE shifts SET branch = 'Lekki Hub' WHERE id = $1 AND team_id = $2`, [shift1Id, org.teamId])
    );
    await request(app)
      .post(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/scans`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({})
      .expect(201);

    const candsAfter = await request(app)
      .get(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/candidates?sourceTable=shifts`)
      .set('Authorization', `Bearer ${org.token}`)
      .expect(200);
    expect(candsAfter.body.candidates.find((c: any) => c.id === cand1.id).status).toBe('SUPERSEDED');
    expect(
      candsAfter.body.candidates.find((c: any) => c.sourceShiftId === shift1Id && c.status === 'PROPOSED')
        .candidateWorkplaceId
    ).toBe(activeWp.id);

    const quarsAfter = await request(app)
      .get(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/quarantine?status=SUPERSEDED`)
      .set('Authorization', `Bearer ${org.token}`)
      .expect(200);
    expect(quarsAfter.body.quarantineItems.some((q: any) => q.id === quar1.id)).toBe(true);

    // 2) Candidate REVIEW & INACTIVE workplace rejection
    const revCand = await request(app)
      .patch(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/candidates/${cand2.id}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ action: 'REVIEW', reviewNote: 'Reviewing Unknown B' });
    expect(revCand.status).toBe(200);
    expect(revCand.body.candidate.status).toBe('IN_REVIEW');

    const inactiveManual = await request(app)
      .patch(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/candidates/${cand2.id}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ action: 'PROPOSE_WORKPLACE', workplaceId: inactiveWp.id });
    expect(inactiveManual.status).toBe(409);
    expect(inactiveManual.body.code).toBe('WORKPLACE_INACTIVE');

    // 3) Quarantine M2b rejections + INVALIDATE, followed by candidate INVALIDATE
    for (const badBody of [
      { action: 'RESOLVED' },
      { action: 'DISMISSED_INVALID' },
      { action: 'REVIEW', blocksCutover: false },
      { action: 'REVIEW', blocksManagerAuthority: false },
    ]) {
      const badRes = await request(app)
        .patch(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/quarantine/${quar2.id}`)
        .set('Authorization', `Bearer ${org.token}`)
        .send(badBody);
      expect(badRes.status).toBe(400);
      expect(badRes.body.code).toBe('UNSUPPORTED_M2B_TRANSITION');
    }

    const invQuar = await request(app)
      .patch(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/quarantine/${quar2.id}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ action: 'INVALIDATE', invalidationReason: 'Quarantine invalidated' });
    expect(invQuar.status).toBe(200);
    expect(invQuar.body.quarantineItem.status).toBe('INVALIDATED');

    const invCand = await request(app)
      .patch(`/api/teams/${org.teamId}/workplaces/legacy-reconciliation/candidates/${cand2.id}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ action: 'INVALIDATE', invalidationReason: 'No longer applicable' });
    expect(invCand.status).toBe(200);
    expect(invCand.body.candidate.status).toBe('INVALIDATED');
  });
});
