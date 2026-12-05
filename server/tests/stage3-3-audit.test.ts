import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import pg from 'pg';
import type { Express } from 'express';
import { getMigrationStatus, runMigrationsForPool } from '../src/db/migrator.js';
import {
  recordAuditCorrection,
  recordAuditEvent,
  sanitizeAuditPayload,
} from '../src/modules/audit/auditService.js';
import { createDisposableSuiteHarness, withDatabaseName } from './support/disposable-suite-lifecycle.js';

describe('Stage 3.3 Immutable Audit Event Store & History APIs (Disposable PG 16 Port 5445)', () => {
  const harness = createDisposableSuiteHarness({
    suiteKey: 'stage3-3-audit',
    tempDbPrefix: 'rota_test_s33',
  });

  let pool!: pg.Pool;
  let app!: Express;
  let primaryPool!: pg.Pool;
  let replicaPool!: pg.Pool;
  let withTenantPgClient!: typeof import('../src/config/db.js').withTenantPgClient;
  let createAuditExportJob!: typeof import('../src/modules/audit/auditExportService.js').createAuditExportJob;
  let processNextAuditExportJob!: typeof import('../src/modules/audit/auditExportService.js').processNextAuditExportJob;
  let cleanupExpiredAuditExports!: typeof import('../src/modules/audit/auditExportService.js').cleanupExpiredAuditExports;
  let exportStorageDir!: string;

  beforeAll(async () => {
    await harness.setup(expect.getState().testPath);
    pool = harness.requireDb();
    exportStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rota-s33-exports-'));
    const tempDbUrl = withDatabaseName(harness.getBaseUrl(), harness.tempDb);
    process.env.DATABASE_PRIMARY_URL = tempDbUrl;
    process.env.DATABASE_APP_URL = tempDbUrl;
    process.env.DATABASE_REPLICA_URL = tempDbUrl;
    process.env.DATABASE_APP_REPLICA_URL = tempDbUrl;
    process.env.REQUIRE_DATABASE = 'true';
    process.env.ALLOW_IN_MEMORY_FALLBACK = 'false';
    process.env.AUDIT_EXPORT_DIR = exportStorageDir;

    const [appMod, dbMod, exportMod] = await Promise.all([
      import('../src/index.js'),
      import('../src/config/db.js'),
      import('../src/modules/audit/auditExportService.js'),
    ]);
    app = appMod.default;
    primaryPool = dbMod.primaryPool;
    replicaPool = dbMod.replicaPool;
    withTenantPgClient = dbMod.withTenantPgClient;
    createAuditExportJob = exportMod.createAuditExportJob;
    processNextAuditExportJob = exportMod.processNextAuditExportJob;
    cleanupExpiredAuditExports = exportMod.cleanupExpiredAuditExports;
  }, 180000);

  afterAll(async () => {
    await primaryPool?.end().catch(() => {});
    await replicaPool?.end().catch(() => {});
    if (exportStorageDir) {
      await fs.rm(exportStorageDir, { recursive: true, force: true }).catch(() => {});
    }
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
      userId: res.body.user.id as string,
      teamId: res.body.team.id as string,
      email,
      token,
    };
  }

  async function inviteAndSignupMember(
    owner: { teamId: string; token: string },
    opts: {
      label: string;
      role: 'STAFF' | 'MANAGER';
      branch: string;
      managerPermissions?: string[];
    }
  ) {
    const email = `${opts.label}-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const inviteBody: Record<string, unknown> = {
      email,
      role: opts.role,
      fullName: `${opts.label} Member`,
      assignedBranch: opts.branch,
      authorizedBranches: [opts.branch],
    };
    if (opts.role === 'MANAGER' && opts.managerPermissions) {
      inviteBody.managerPermissions = opts.managerPermissions;
      inviteBody.confirmManagerPermissionsSummary = true;
    }
    const invRes = await request(app)
      .post(`/api/teams/${owner.teamId}/invites`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send(inviteBody);
    expect(invRes.status).toBe(201);

    const signupRes = await request(app).post('/api/auth/signup').send({
      email,
      password: 'Password123!',
      name: `${opts.label} Member`,
      accountType: 'WORKER',
      inviteCode: invRes.body.inviteCode,
      inviteToken: invRes.body.rawToken,
    });
    expect(signupRes.status).toBe(201);
    const userId = signupRes.body.user.id as string;

    if (opts.role === 'MANAGER' && opts.managerPermissions) {
      const cfgRes = await request(app)
        .put(`/api/teams/${owner.teamId}/members/${userId}/manager-permissions`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ permissions: opts.managerPermissions });
      expect(cfgRes.status).toBe(200);
    }

    return {
      userId,
      token: signupRes.body.accessToken as string,
      email,
    };
  }

  it('1. applies migration 022 idempotently, enforces FORCE RLS, and restricts runtime privileges to SELECT/INSERT', async () => {
    const status = await getMigrationStatus(pool);
    expect(status.pending).toEqual([]);
    expect(status.checksumMismatches).toEqual([]);
    expect(status.applied).toContain('022_stage3_3_immutable_audit_events.sql');

    const rerun = await runMigrationsForPool(pool);
    expect(rerun.applied).toEqual([]);
    expect(rerun.skipped).toContain('022_stage3_3_immutable_audit_events.sql');

    const rlsRes = await pool.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'audit_events'`
    );
    expect(rlsRes.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

    for (const roleName of ['rota_app', 'rota_app_user']) {
      const privRes = await pool.query(
        `SELECT
           has_table_privilege($1, 'public.audit_events', 'SELECT') AS can_select,
           has_table_privilege($1, 'public.audit_events', 'INSERT') AS can_insert,
           has_table_privilege($1, 'public.audit_events', 'UPDATE') AS can_update,
           has_table_privilege($1, 'public.audit_events', 'DELETE') AS can_delete,
           has_table_privilege($1, 'public.audit_events', 'TRUNCATE') AS can_truncate`,
        [roleName]
      );
      expect(privRes.rows[0]).toEqual({
        can_select: true,
        can_insert: true,
        can_update: false,
        can_delete: false,
        can_truncate: false,
      });
    }
  });

  it('2. enforces append-only immutability (UPDATE/DELETE/TRUNCATE forbidden), team RESTRICT, and fail-closed cross-tenant RLS', async () => {
    const orgA = await signupOwner('s33-imm-a');
    const orgB = await signupOwner('s33-imm-b');

    const createdA = await withTenantPgClient(orgA.teamId, async (client) => {
      return recordAuditEvent(client, {
        teamId: orgA.teamId,
        eventType: 'SHIFT_ASSIGNED',
        visibility: 'PERSONAL_AND_ADMIN',
        actorUserId: orgA.userId,
        actorRole: 'OWNER',
        subjectUserId: orgA.userId,
        outcome: 'SUCCESS',
        metadata: { note: 'initial assignment', password: 'secret-value', refreshToken: 'tok-123' },
      });
    });

    // Sanitization stripped secret keys before DB persistence
    expect(createdA.event.metadata).toEqual({ note: 'initial assignment' });
    expect(sanitizeAuditPayload({ nested: { apiKey: 'x', ok: 1 }, passwordHash: 'h' })).toEqual({
      nested: { ok: 1 },
    });

    // Even table owner (rota_test_user) is blocked by append-only triggers on UPDATE, DELETE, TRUNCATE
    await expect(
      withTenantPgClient(orgA.teamId, (client) =>
        client.query(`UPDATE audit_events SET reason_text = 'tampered' WHERE id = $1`, [createdA.event.id])
      )
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      withTenantPgClient(orgA.teamId, (client) =>
        client.query(`DELETE FROM audit_events WHERE id = $1`, [createdA.event.id])
      )
    ).rejects.toMatchObject({ code: '42501' });

    await expect(pool.query(`TRUNCATE TABLE audit_events`)).rejects.toMatchObject({ code: '42501' });

    // Team deletion is blocked by ON DELETE RESTRICT so audit evidence cannot be cascade-deleted
    await expect(pool.query(`DELETE FROM teams WHERE id = $1`, [orgA.teamId])).rejects.toMatchObject({
      code: '23503',
    });

    // Fail-closed RLS under rota_app_user: missing tenant sees 0 rows, Org B sees 0 Org A rows and cannot insert into Org A
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE rota_app_user');
      const noCtx = await c.query(`SELECT id FROM audit_events`);
      expect(noCtx.rowCount).toBe(0);
      await c.query('ROLLBACK');

      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE rota_app_user');
      await c.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [orgB.teamId]);
      const crossRead = await c.query(`SELECT id FROM audit_events WHERE id = $1`, [createdA.event.id]);
      expect(crossRead.rowCount).toBe(0);
      await expect(
        c.query(
          `INSERT INTO audit_events (id, team_id, event_type, outcome) VALUES ($1, $2, 'SHIFT_ASSIGNED', 'SUCCESS')`,
          [crypto.randomUUID(), orgA.teamId]
        )
      ).rejects.toMatchObject({ code: '42501' });
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
  });

  it('3. supports append-only corrections via corrects_event_id and blocks cross-org/self corrections', async () => {
    const orgA = await signupOwner('s33-corr-a');
    const orgB = await signupOwner('s33-corr-b');

    const orig = await withTenantPgClient(orgA.teamId, (client) =>
      recordAuditEvent(client, {
        teamId: orgA.teamId,
        eventType: 'SHIFT_ASSIGNED',
        visibility: 'PERSONAL_AND_ADMIN',
        actorUserId: orgA.userId,
        actorRole: 'OWNER',
        subjectUserId: orgA.userId,
        outcome: 'SUCCESS',
        idempotencyKey: 'corr-idem-1',
        after: { status: 'PUBLISHED' },
      })
    );
    expect(orig.idempotentReplay).toBe(false);

    // Idempotent replay returns original event without creating duplicate
    const replay = await withTenantPgClient(orgA.teamId, (client) =>
      recordAuditEvent(client, {
        teamId: orgA.teamId,
        eventType: 'SHIFT_ASSIGNED',
        visibility: 'PERSONAL_AND_ADMIN',
        actorUserId: orgA.userId,
        actorRole: 'OWNER',
        subjectUserId: orgA.userId,
        outcome: 'SUCCESS',
        idempotencyKey: 'corr-idem-1',
      })
    );
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.event.id).toBe(orig.event.id);

    // Append correction in Org A
    const correction = await withTenantPgClient(orgA.teamId, (client) =>
      recordAuditCorrection(client, {
        teamId: orgA.teamId,
        correctsEventId: orig.event.id,
        eventType: 'AUDIT_EVENT_CORRECTED',
        actorUserId: orgA.userId,
        actorRole: 'OWNER',
        reasonCode: 'MANUAL_CORRECTION',
        reasonText: 'Corrected shift metadata note',
        after: { status: 'PUBLISHED', corrected: true },
      })
    );
    expect(correction.event.correctsEventId).toBe(orig.event.id);
    expect(correction.event.id).not.toBe(orig.event.id);

    // Cross-org correction target is rejected (404 under tenant RLS)
    await expect(
      withTenantPgClient(orgB.teamId, (client) =>
        recordAuditCorrection(client, {
          teamId: orgB.teamId,
          correctsEventId: orig.event.id,
          eventType: 'AUDIT_EVENT_CORRECTED',
          actorUserId: orgB.userId,
          actorRole: 'OWNER',
        })
      )
    ).rejects.toMatchObject({ status: 404, code: 'AUDIT_EVENT_NOT_FOUND' });
  });

  it('4. enforces personal vs admin projections, deliberate SCHEDULE_ACKNOWLEDGED, workplace-scoped Manager retrieval, and automatic retrieval audit logging', async () => {
    const org = await signupOwner('s33-api');
    const staffIkeja = await inviteAndSignupMember(org, {
      label: 's33-staff-ikj',
      role: 'STAFF',
      branch: 'Ikeja',
    });
    const staffLekki = await inviteAndSignupMember(org, {
      label: 's33-staff-lek',
      role: 'STAFF',
      branch: 'Lekki',
    });
    const mgrIkeja = await inviteAndSignupMember(org, {
      label: 's33-mgr-ikj',
      role: 'MANAGER',
      branch: 'Ikeja',
      managerPermissions: ['ORG.MEMBERS.VIEW', 'REPORTS.VIEW'],
    });

    // Staff submits deliberate SCHEDULE_ACKNOWLEDGED action (idempotent)
    const ack1 = await request(app)
      .post(`/api/teams/${org.teamId}/schedules/acknowledge`)
      .set('Authorization', `Bearer ${staffIkeja.token}`)
      .send({
        weekStart: '2026-12-07',
        scheduleVersion: 'v1',
        workplaceName: 'Ikeja',
        idempotencyKey: 'ack-ikj-2026-12-07',
      });
    expect(ack1.status).toBe(201);
    expect(ack1.body.event.eventType).toBe('SCHEDULE_ACKNOWLEDGED');
    expect(ack1.body.event.visibility).toBe('PERSONAL_AND_ADMIN');
    expect(ack1.body.idempotentReplay).toBe(false);

    const ack2 = await request(app)
      .post(`/api/teams/${org.teamId}/schedules/acknowledge`)
      .set('Authorization', `Bearer ${staffIkeja.token}`)
      .send({
        weekStart: '2026-12-07',
        scheduleVersion: 'v1',
        workplaceName: 'Ikeja',
        idempotencyKey: 'ack-ikj-2026-12-07',
      });
    expect(ack2.status).toBe(200);
    expect(ack2.body.idempotentReplay).toBe(true);
    expect(ack2.body.event.id).toBe(ack1.body.event.id);

    // Different user reusing the same raw idempotencyKey must NOT collide with or read Staff Ikeja's event
    const ackLekki = await request(app)
      .post(`/api/teams/${org.teamId}/schedules/acknowledge`)
      .set('Authorization', `Bearer ${staffLekki.token}`)
      .send({
        weekStart: '2026-12-07',
        scheduleVersion: 'v1',
        workplaceName: 'Lekki',
        idempotencyKey: 'ack-ikj-2026-12-07',
      });
    expect(ackLekki.status).toBe(201);
    expect(ackLekki.body.idempotentReplay).toBe(false);
    expect(ackLekki.body.event.id).not.toBe(ack1.body.event.id);
    expect(ackLekki.body.event.subjectUserId).toBe(staffLekki.userId);

    // Staff cannot fabricate an acknowledgement for an out-of-scope workplace
    const ackOutOfScope = await request(app)
      .post(`/api/teams/${org.teamId}/schedules/acknowledge`)
      .set('Authorization', `Bearer ${staffIkeja.token}`)
      .send({
        weekStart: '2026-12-07',
        workplaceName: 'Lekki',
      });
    expect(ackOutOfScope.status).toBe(403);
    expect(ackOutOfScope.body.code).toBe('WORKPLACE_FORBIDDEN');

    // Seed a PERSONAL_AND_ADMIN event where mgrIkeja acted on staffIkeja;
    // mgrIkeja's own /api/me/activity-history must NOT expose another subject's personal event
    await withTenantPgClient(org.teamId, (client) =>
      recordAuditEvent(client, {
        teamId: org.teamId,
        eventType: 'SHIFT_ASSIGNED',
        visibility: 'PERSONAL_AND_ADMIN',
        actorUserId: mgrIkeja.userId,
        actorRole: 'MANAGER',
        subjectUserId: staffIkeja.userId,
        workplaceName: 'Ikeja',
        outcome: 'SUCCESS',
      })
    );
    const mgrPersonalRes = await request(app)
      .get('/api/me/activity-history')
      .set('Authorization', `Bearer ${mgrIkeja.token}`);
    expect(mgrPersonalRes.status).toBe(200);
    expect((mgrPersonalRes.body.events as any[]).every((e) => e.subjectUserId === mgrIkeja.userId || e.subjectUserId === null)).toBe(true);

    // Manager passing an out-of-scope workplaceName filter fails closed with 403 WORKPLACE_FORBIDDEN
    const mgrFilterDenied = await request(app)
      .get(`/api/teams/${org.teamId}/audit-events?workplaceName=Lekki`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`);
    expect(mgrFilterDenied.status).toBe(403);
    expect(mgrFilterDenied.body.code).toBe('WORKPLACE_FORBIDDEN');

    // Seed an ADMIN_ONLY event for Ikeja staff; personal history MUST NOT expose ADMIN_ONLY
    await withTenantPgClient(org.teamId, (client) =>
      recordAuditEvent(client, {
        teamId: org.teamId,
        eventType: 'INVITATION_CREATED',
        visibility: 'ADMIN_ONLY',
        actorUserId: org.userId,
        actorRole: 'OWNER',
        subjectUserId: staffIkeja.userId,
        workplaceName: 'Ikeja',
        outcome: 'SUCCESS',
      })
    );

    const personalRes = await request(app)
      .get('/api/me/activity-history')
      .set('Authorization', `Bearer ${staffIkeja.token}`);
    expect(personalRes.status).toBe(200);
    const personalTypes = (personalRes.body.events as any[]).map((e) => e.eventType);
    expect(personalTypes).toContain('SCHEDULE_ACKNOWLEDGED');
    expect(personalTypes).not.toContain('INVITATION_CREATED');

    // STAFF is forbidden from reading another member's history or org audit-events
    const staffDenied = await request(app)
      .get(`/api/teams/${org.teamId}/members/${staffLekki.userId}/activity-history`)
      .set('Authorization', `Bearer ${staffIkeja.token}`);
    expect(staffDenied.status).toBe(403);

    const staffAdminDenied = await request(app)
      .get(`/api/teams/${org.teamId}/audit-events`)
      .set('Authorization', `Bearer ${staffIkeja.token}`);
    expect(staffAdminDenied.status).toBe(403);

    // Ikeja Manager CAN retrieve Ikeja staff history and it atomically records MEMBER_ACTIVITY_HISTORY_RETRIEVED
    const mgrOk = await request(app)
      .get(`/api/teams/${org.teamId}/members/${staffIkeja.userId}/activity-history?types=SCHEDULE_ACKNOWLEDGED`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`);
    expect(mgrOk.status).toBe(200);
    expect(mgrOk.body.events).toHaveLength(1);
    expect(mgrOk.body.events[0].eventType).toBe('SCHEDULE_ACKNOWLEDGED');
    expect(mgrOk.body.retrievalAuditEventId).toBeTruthy();

    // Ikeja Manager CANNOT retrieve Lekki staff history (cross-workplace 403 WORKPLACE_FORBIDDEN)
    const mgrCrossWp = await request(app)
      .get(`/api/teams/${org.teamId}/members/${staffLekki.userId}/activity-history`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`);
    expect(mgrCrossWp.status).toBe(403);
    expect(mgrCrossWp.body.code).toBe('WORKPLACE_FORBIDDEN');

    // Owner sees MEMBER_ACTIVITY_HISTORY_RETRIEVED in admin audit-events stream
    const adminRes = await request(app)
      .get(`/api/teams/${org.teamId}/audit-events?types=MEMBER_ACTIVITY_HISTORY_RETRIEVED`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.events.some((e: any) => e.id === mgrOk.body.retrievalAuditEventId)).toBe(true);
  });

  it('5. emits transactional immutable audit events for Manager permission updates and workplace lifecycle changes', async () => {
    const org = await signupOwner('s33-gov');
    const mgr = await inviteAndSignupMember(org, {
      label: 's33-gov-mgr',
      role: 'MANAGER',
      branch: 'Main',
      managerPermissions: ['ORG.MEMBERS.VIEW'],
    });

    // Update Manager permissions -> records MANAGER_PERMISSIONS_UPDATED with before/after diff
    const permRes = await request(app)
      .put(`/api/teams/${org.teamId}/members/${mgr.userId}/manager-permissions`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ permissions: ['ORG.MEMBERS.VIEW', 'SCHED.SHIFTS.VIEW'] });
    expect(permRes.status).toBe(200);

    // Create & rename workplace -> records WORKPLACE_CREATED and WORKPLACE_RENAMED
    const createWp = await request(app)
      .post(`/api/teams/${org.teamId}/workplaces`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ name: 'Victoria Island' });
    expect(createWp.status).toBe(201);
    const wpId = createWp.body.workplace.id as string;

    const renameWp = await request(app)
      .patch(`/api/teams/${org.teamId}/workplaces/${wpId}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ name: 'VI Hub' });
    expect(renameWp.status).toBe(200);

    const auditRes = await request(app)
      .get(`/api/teams/${org.teamId}/audit-events`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(auditRes.status).toBe(200);
    const events = auditRes.body.events as any[];

    const permEvent = events.find((e) => e.eventType === 'MANAGER_PERMISSIONS_UPDATED');
    expect(permEvent).toBeDefined();
    expect(permEvent.subjectUserId).toBe(mgr.userId);
    expect(permEvent.before).toEqual({
      managerPermissionsConfigured: true,
      permissions: ['ORG.MEMBERS.VIEW'],
    });
    expect(permEvent.after).toEqual({
      managerPermissionsConfigured: true,
      permissions: ['ORG.MEMBERS.VIEW', 'SCHED.SHIFTS.VIEW'],
    });

    const wpCreateEvent = events.find((e) => e.eventType === 'WORKPLACE_CREATED' && e.workplaceId === wpId);
    expect(wpCreateEvent).toBeDefined();
    const wpRenameEvent = events.find((e) => e.eventType === 'WORKPLACE_RENAMED' && e.workplaceId === wpId);
    expect(wpRenameEvent).toBeDefined();
    expect(wpRenameEvent.before).toEqual({ name: 'Victoria Island' });
    expect(wpRenameEvent.after).toEqual({ name: 'VI Hub' });
  });

  it('6. records transactional audit events for invitations, shifts, reassignments, claims, and shift deletion', async () => {
    const org = await signupOwner('s332-shifts');
    const staffA = await inviteAndSignupMember(org, {
      label: 's332-staff-a',
      role: 'STAFF',
      branch: 'Ikeja',
    });
    const staffB = await inviteAndSignupMember(org, {
      label: 's332-staff-b',
      role: 'STAFF',
      branch: 'Ikeja',
    });

    // Create + cancel an invitation -> INVITATION_CREATED (no rawToken) + INVITATION_CANCELLED
    const cancelInv = await request(app)
      .post(`/api/teams/${org.teamId}/invites`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        email: `cancel-${crypto.randomUUID().slice(0, 8)}@example.com`,
        role: 'STAFF',
        assignedBranch: 'Ikeja',
        authorizedBranches: ['Ikeja'],
      });
    expect(cancelInv.status).toBe(201);
    const cancelRes = await request(app)
      .post(`/api/teams/${org.teamId}/invites/${cancelInv.body.inviteId}/cancel`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(cancelRes.status).toBe(200);

    // Create unassigned open shift -> SHIFT_CREATED
    const openShiftRes = await request(app)
      .post(`/api/teams/${org.teamId}/shifts`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        roleRequired: 'Cashier',
        department: 'Sales',
        branch: 'Ikeja',
        startTime: '2026-08-10T08:00:00.000Z',
        endTime: '2026-08-10T16:00:00.000Z',
        status: 'OPEN',
      });
    expect(openShiftRes.status).toBe(201);
    const openShiftId = openShiftRes.body.shift.id as string;

    // Staff claims open shift -> SHIFT_CLAIMED
    const claimRes = await request(app)
      .post(`/api/me/shifts/${openShiftId}/claim`)
      .set('Authorization', `Bearer ${staffA.token}`)
      .send({ teamId: org.teamId, staffName: 'Staff A' });
    expect(claimRes.status).toBe(200);

    // Reassign shift from staffA -> staffB -> SHIFT_REASSIGNED
    const reassignRes = await request(app)
      .patch(`/api/teams/${org.teamId}/shifts/${openShiftId}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ assignedUserId: staffB.userId });
    expect(reassignRes.status).toBe(200);

    // Edit shift role without changing assignee -> SHIFT_EDITED
    const editRes = await request(app)
      .patch(`/api/teams/${org.teamId}/shifts/${openShiftId}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ roleRequired: 'Senior Cashier' });
    expect(editRes.status).toBe(200);

    // Unassign shift (status -> OPEN) -> SHIFT_UNASSIGNED
    const unassignRes = await request(app)
      .patch(`/api/teams/${org.teamId}/shifts/${openShiftId}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ status: 'OPEN' });
    expect(unassignRes.status).toBe(200);

    // Re-assign from open -> staffA -> SHIFT_ASSIGNED
    const assignRes = await request(app)
      .patch(`/api/teams/${org.teamId}/shifts/${openShiftId}`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ assignedUserId: staffA.userId, status: 'PUBLISHED' });
    expect(assignRes.status).toBe(200);

    // Delete shift -> SHIFT_DELETED
    const delRes = await request(app)
      .delete(`/api/teams/${org.teamId}/shifts/${openShiftId}`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(delRes.status).toBe(200);

    const auditRes = await request(app)
      .get(`/api/teams/${org.teamId}/audit-events?limit=100`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(auditRes.status).toBe(200);
    const events = auditRes.body.events as any[];

    const invCreated = events.find(
      (e) => e.eventType === 'INVITATION_CREATED' && e.resourceId === cancelInv.body.inviteId
    );
    expect(invCreated).toBeDefined();
    expect(JSON.stringify(invCreated)).not.toContain(cancelInv.body.rawToken);

    const invAccepted = events.find(
      (e) => e.eventType === 'INVITATION_ACCEPTED' && e.subjectUserId === staffA.userId
    );
    expect(invAccepted).toBeDefined();

    const invCancelled = events.find(
      (e) => e.eventType === 'INVITATION_CANCELLED' && e.resourceId === cancelInv.body.inviteId
    );
    expect(invCancelled).toBeDefined();
    expect(invCancelled.before).toMatchObject({ status: 'PENDING' });
    expect(invCancelled.after).toMatchObject({ status: 'CANCELLED' });

    const shiftEvents = events.filter((e) => e.shiftId === openShiftId);
    const types = shiftEvents.map((e) => e.eventType);
    expect(types).toContain('SHIFT_CREATED');
    expect(types).toContain('SHIFT_CLAIMED');
    expect(types).toContain('SHIFT_REASSIGNED');
    expect(types).toContain('SHIFT_EDITED');
    expect(types).toContain('SHIFT_UNASSIGNED');
    expect(types).toContain('SHIFT_ASSIGNED');
    expect(types).toContain('SHIFT_DELETED');

    const reassigned = shiftEvents.find((e) => e.eventType === 'SHIFT_REASSIGNED');
    expect(reassigned.before.userId).toBe(staffA.userId);
    expect(reassigned.after.userId).toBe(staffB.userId);

    const deleted = shiftEvents.find((e) => e.eventType === 'SHIFT_DELETED');
    expect(deleted.before.userId).toBe(staffA.userId);
    expect(deleted.after).toBeNull();
  });

  it('7. records transactional audit events for availability, time-off, swaps, and disputes with idempotency & scope boundaries', async () => {
    const org = await signupOwner('s332-workflow');
    const mgrIkeja = await inviteAndSignupMember(org, {
      label: 's332-mgr-ikeja',
      role: 'MANAGER',
      branch: 'Ikeja',
      managerPermissions: ['REQ.AVAILABILITY.REVIEW', 'REQ.TIMEOFF.REVIEW', 'REQ.SWAP.REVIEW', 'DISPUTES.REVIEW', 'REPORTS.VIEW'],
    });
    const staffIkeja = await inviteAndSignupMember(org, {
      label: 's332-staff-ikeja',
      role: 'STAFF',
      branch: 'Ikeja',
    });
    const staffIkeja2 = await inviteAndSignupMember(org, {
      label: 's332-staff-ikeja2',
      role: 'STAFF',
      branch: 'Ikeja',
    });
    const staffLekki = await inviteAndSignupMember(org, {
      label: 's332-staff-lekki',
      role: 'STAFF',
      branch: 'Lekki',
    });

    // --- Availability: submit + withdraw, then submit + clarify + approve + idempotent retry ---
    const availW = await request(app)
      .post(`/api/teams/${org.teamId}/availability-requests`)
      .set('Authorization', `Bearer ${staffIkeja.token}`)
      .send({
        effectiveFrom: '2027-01-10',
        reason: 'Evening classes',
        requestedDays: [{ dayIndex: 1, isAvailable: false }],
      });
    expect(availW.status).toBe(201);
    const withdrawAvail = await request(app)
      .post(`/api/teams/${org.teamId}/availability-requests/${availW.body.request.id}/withdraw`)
      .set('Authorization', `Bearer ${staffIkeja.token}`);
    expect(withdrawAvail.status).toBe(200);

    const availRev = await request(app)
      .post(`/api/teams/${org.teamId}/availability-requests`)
      .set('Authorization', `Bearer ${staffIkeja.token}`)
      .send({
        effectiveFrom: '2027-01-18',
        reason: 'Morning availability update',
        requestedDays: [{ dayIndex: 2, isAvailable: true, startTime: '09:00', endTime: '17:00' }],
      });
    expect(availRev.status).toBe(201);
    const availRevId = availRev.body.request.id as string;

    const clarifyAvail = await request(app)
      .post(`/api/teams/${org.teamId}/availability-requests/${availRevId}/review`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`)
      .send({ decision: 'REQUEST_CLARIFICATION', clarificationPrompt: 'Confirm start date please.' });
    expect(clarifyAvail.status).toBe(200);

    const approveAvail = await request(app)
      .post(`/api/teams/${org.teamId}/availability-requests/${availRevId}/review`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`)
      .send({ decision: 'APPROVE', managerComment: 'Approved' });
    expect(approveAvail.status).toBe(200);

    // Retry approve -> idempotent, must NOT create a duplicate REQUEST_APPROVED event
    const retryApproveAvail = await request(app)
      .post(`/api/teams/${org.teamId}/availability-requests/${availRevId}/review`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`)
      .send({ decision: 'APPROVE', managerComment: 'Approved' });
    expect(retryApproveAvail.status).toBe(200);

    // --- Time Off: submit + withdraw, then submit + approve + request cancellation + approve cancellation ---
    const toW = await request(app)
      .post(`/api/teams/${org.teamId}/time-off`)
      .set('Authorization', `Bearer ${staffIkeja.token}`)
      .send({
        startDate: '2027-02-01',
        endDate: '2027-02-02',
        leaveType: 'ANNUAL',
        reason: 'Short trip',
      });
    expect(toW.status).toBe(201);
    const withdrawTo = await request(app)
      .post(`/api/teams/${org.teamId}/time-off/${toW.body.request.id}/withdraw`)
      .set('Authorization', `Bearer ${staffIkeja.token}`);
    expect(withdrawTo.status).toBe(200);

    const toMain = await request(app)
      .post(`/api/teams/${org.teamId}/time-off`)
      .set('Authorization', `Bearer ${staffIkeja.token}`)
      .send({
        startDate: '2027-02-10',
        endDate: '2027-02-12',
        leaveType: 'ANNUAL',
        reason: 'Family holiday',
      });
    expect(toMain.status).toBe(201);
    const toMainId = toMain.body.request.id as string;

    const approveTo = await request(app)
      .post(`/api/teams/${org.teamId}/time-off/${toMainId}/review`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`)
      .send({ decision: 'APPROVE', managerComment: 'Enjoy' });
    expect(approveTo.status).toBe(200);

    const cancelReqTo = await request(app)
      .post(`/api/teams/${org.teamId}/time-off/${toMainId}/request-cancellation`)
      .set('Authorization', `Bearer ${staffIkeja.token}`)
      .send({ reason: 'Trip rescheduled' });
    expect(cancelReqTo.status).toBe(200);

    const approveCancelTo = await request(app)
      .post(`/api/teams/${org.teamId}/time-off/${toMainId}/review`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`)
      .send({ decision: 'APPROVE_CANCELLATION', managerComment: 'Cancelled as requested' });
    expect(approveCancelTo.status).toBe(200);

    // --- Swaps & Disputes (including cross-workplace boundary) ---
    const ikejaShiftRes = await request(app)
      .post(`/api/teams/${org.teamId}/shifts`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        roleRequired: 'Cashier',
        department: 'Sales',
        branch: 'Ikeja',
        startTime: '2026-11-05T09:00:00.000Z',
        endTime: '2026-11-05T17:00:00.000Z',
        status: 'PUBLISHED',
        assignedUserId: staffIkeja.userId,
      });
    expect(ikejaShiftRes.status).toBe(201);
    const ikejaShiftId = ikejaShiftRes.body.shift.id as string;

    const lekkiShiftRes = await request(app)
      .post(`/api/teams/${org.teamId}/shifts`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        roleRequired: 'Cashier',
        department: 'Sales',
        branch: 'Lekki',
        startTime: '2026-11-06T09:00:00.000Z',
        endTime: '2026-11-06T17:00:00.000Z',
        status: 'PUBLISHED',
        assignedUserId: staffLekki.userId,
      });
    expect(lekkiShiftRes.status).toBe(201);
    const lekkiShiftId = lekkiShiftRes.body.shift.id as string;

    const swapCreate = await request(app)
      .post(`/api/teams/${org.teamId}/swaps`)
      .set('Authorization', `Bearer ${staffIkeja.token}`)
      .send({ shiftId: ikejaShiftId, targetUserId: staffIkeja2.userId });
    expect(swapCreate.status).toBe(201);

    const swapApprove = await request(app)
      .post(`/api/teams/${org.teamId}/swaps/review`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`)
      .send({ shiftId: ikejaShiftId, decision: 'APPROVE', targetUserId: staffIkeja2.userId });
    expect(swapApprove.status).toBe(200);

    // Ikeja manager cannot review a Lekki shift swap -> 403
    const crossWpSwap = await request(app)
      .post(`/api/teams/${org.teamId}/swaps/review`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`)
      .send({ shiftId: lekkiShiftId, decision: 'REJECT' });
    expect(crossWpSwap.status).toBe(403);

    // Disputes: Ikeja dispute approved by Ikeja Manager; Lekki dispute blocked for Ikeja Manager
    const dispIkeja = await request(app)
      .post(`/api/teams/${org.teamId}/disputes`)
      .set('Authorization', `Bearer ${staffIkeja.token}`)
      .send({ shiftId: ikejaShiftId, category: 'HOURS_ERROR', reason: 'Clock-out time was off by 30 minutes' });
    expect(dispIkeja.status).toBe(201);

    const dispLekki = await request(app)
      .post(`/api/teams/${org.teamId}/disputes`)
      .set('Authorization', `Bearer ${staffLekki.token}`)
      .send({ shiftId: lekkiShiftId, category: 'CONFLICT', reason: 'Double booked on Lekki shift' });
    expect(dispLekki.status).toBe(201);

    const dispCrossWp = await request(app)
      .post(`/api/teams/${org.teamId}/disputes/${dispLekki.body.dispute.id}/review`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`)
      .send({ decision: 'RESOLVED', adminNotes: 'Should be forbidden' });
    expect(dispCrossWp.status).toBe(403);

    const dispReview = await request(app)
      .post(`/api/teams/${org.teamId}/disputes/${dispIkeja.body.dispute.id}/review`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`)
      .send({ decision: 'RESOLVED', adminNotes: 'Hours corrected' });
    expect(dispReview.status).toBe(200);

    const auditRes = await request(app)
      .get(`/api/teams/${org.teamId}/audit-events?limit=100`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(auditRes.status).toBe(200);
    const events = auditRes.body.events as any[];

    expect(events.filter((e) => e.eventType === 'AVAILABILITY_SUBMITTED')).toHaveLength(2);
    expect(events.filter((e) => e.eventType === 'REQUEST_WITHDRAWN')).toHaveLength(2);
    expect(events.filter((e) => e.eventType === 'REQUEST_CLARIFICATION_REQUESTED' && e.resourceId === availRevId)).toHaveLength(1);
    // Repeated approve produced exactly 1 REQUEST_APPROVED event
    expect(events.filter((e) => e.eventType === 'REQUEST_APPROVED' && e.resourceId === availRevId)).toHaveLength(1);
    expect(events.filter((e) => e.eventType === 'TIME_OFF_REQUESTED')).toHaveLength(2);
    expect(events.filter((e) => e.eventType === 'REQUEST_APPROVED' && e.resourceId === toMainId)).toHaveLength(1);
    expect(events.filter((e) => e.eventType === 'TIME_OFF_CANCELLATION_REQUESTED' && e.resourceId === toMainId)).toHaveLength(1);
    expect(events.filter((e) => e.eventType === 'TIME_OFF_CANCELLATION_APPROVED' && e.resourceId === toMainId)).toHaveLength(1);
    expect(events.filter((e) => e.eventType === 'SWAP_REQUESTED' && e.shiftId === ikejaShiftId)).toHaveLength(1);
    expect(events.filter((e) => e.eventType === 'SWAP_ACCEPTED' && e.shiftId === ikejaShiftId)).toHaveLength(1);
    expect(events.filter((e) => e.eventType === 'DISPUTE_CREATED' && e.resourceId === dispIkeja.body.dispute.id)).toHaveLength(1);
    expect(events.filter((e) => e.eventType === 'DISPUTE_REVIEWED' && e.resourceId === dispIkeja.body.dispute.id)).toHaveLength(1);
    expect(events.filter((e) => e.eventType === 'DISPUTE_REVIEWED' && e.resourceId === dispLekki.body.dispute.id)).toHaveLength(0);
  });

  it('8. atomically rolls back domain mutation when transactional audit_events write fails', async () => {
    const org = await signupOwner('s332-atomic');
    const sentinelDept = `AtomicFail-${crypto.randomUUID().slice(0, 6)}`;

    // Inject a deterministic failure ONLY for this test org's shift audit inserts
    await pool.query(`
      CREATE OR REPLACE FUNCTION test_fail_audit_for_atomic_check()
      RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.team_id = '${org.teamId}' AND NEW.resource_type = 'shift' THEN
          RAISE EXCEPTION 'Simulated audit_events write failure';
        END IF;
        RETURN NEW;
      END;
      $$;
      DROP TRIGGER IF EXISTS trg_test_fail_audit_atomic ON audit_events;
      CREATE TRIGGER trg_test_fail_audit_atomic
        BEFORE INSERT ON audit_events
        FOR EACH ROW EXECUTE FUNCTION test_fail_audit_for_atomic_check();
    `);

    try {
      const failedShift = await request(app)
        .post(`/api/teams/${org.teamId}/shifts`)
        .set('Authorization', `Bearer ${org.token}`)
        .send({
          roleRequired: 'Cashier',
          department: sentinelDept,
          branch: 'Main',
          startTime: '2026-12-01T08:00:00.000Z',
          endTime: '2026-12-01T16:00:00.000Z',
          status: 'OPEN',
        });
      expect(failedShift.status).toBe(503);

      // Verify the shift row was rolled back atomically and does NOT exist in shifts
      const countRes = await withTenantPgClient(org.teamId, (client) =>
        client.query(`SELECT COUNT(*)::int AS cnt FROM shifts WHERE team_id = $1 AND department = $2`, [
          org.teamId,
          sentinelDept,
        ])
      );
      expect(countRes.rows[0].cnt).toBe(0);
    } finally {
      await pool.query(`
        DROP TRIGGER IF EXISTS trg_test_fail_audit_atomic ON audit_events;
        DROP FUNCTION IF EXISTS test_fail_audit_for_atomic_check();
      `);
    }

    // Once healthy again, creating the shift commits both shift + audit event
    const okShift = await request(app)
      .post(`/api/teams/${org.teamId}/shifts`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        roleRequired: 'Cashier',
        department: sentinelDept,
        branch: 'Main',
        startTime: '2026-12-01T08:00:00.000Z',
        endTime: '2026-12-01T16:00:00.000Z',
        status: 'OPEN',
      });
    expect(okShift.status).toBe(201);
  });

  it('9. verifies migration 024 FORCE RLS, immutability, no-delete protection, and init.sql parity for audit export tables', async () => {
    const status = await getMigrationStatus(pool);
    expect(status.applied).toContain('024_stage3_3_audit_exports_and_outbox.sql');
    expect(status.pending).toEqual([]);

    const rlsRes = await pool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'audit_export_jobs'`
    );
    expect(rlsRes.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

    const orgA = await signupOwner('s332-rls-a');
    const orgB = await signupOwner('s332-rls-b');

    const created = await createAuditExportJob(
      {
        teamId: orgA.teamId,
        actorUserId: orgA.userId,
        exportScope: 'ADMIN_AUDIT',
        format: 'CSV',
      },
      primaryPool
    );

    // Org B tenant context sees 0 of Org A's export jobs
    const crossRead = await withTenantPgClient(
      orgB.teamId,
      (client) => client.query(`SELECT id FROM audit_export_jobs WHERE id = $1`, [created.job.id]),
      primaryPool
    );
    expect(crossRead.rowCount).toBe(0);

    // DELETE and immutable identity tampering on audit_export_jobs are blocked at DB level
    await expect(
      withTenantPgClient(
        orgA.teamId,
        (client) => client.query(`DELETE FROM audit_export_jobs WHERE id = $1`, [created.job.id]),
        primaryPool
      )
    ).rejects.toThrow();

    await expect(
      withTenantPgClient(
        orgA.teamId,
        (client) =>
          client.query(`UPDATE audit_export_jobs SET format = 'PDF' WHERE id = $1`, [created.job.id]),
        primaryPool
      )
    ).rejects.toThrow(/Immutable audit_export_jobs/i);

    // Verify init.sql contains matching definitions for fresh installations
    const initSql = await fs.readFile(path.resolve(process.cwd(), 'src/db/init.sql'), 'utf8');
    expect(initSql).toContain('CREATE TABLE IF NOT EXISTS audit_export_jobs');
    expect(initSql).toContain('CREATE TABLE IF NOT EXISTS audit_export_dispatch_queue');
    expect(initSql).toContain('ALTER TABLE audit_export_jobs FORCE ROW LEVEL SECURITY');
    expect(initSql).toContain('trg_audit_export_jobs_integrity');
  });

  it('10. enforces export authz/scope/validation, generates scoped CSV & PDF asynchronously, and emits lifecycle audit events', async () => {
    const org = await signupOwner('s332-exp');
    const orgOther = await signupOwner('s332-exp-other');
    const mgrIkeja = await inviteAndSignupMember(org, {
      label: 's332-exp-mgr-ikeja',
      role: 'MANAGER',
      branch: 'Ikeja',
      managerPermissions: ['REPORTS.VIEW', 'REPORTS.EXPORT', 'ORG.MEMBERS.VIEW'],
    });
    const mgrNoExport = await inviteAndSignupMember(org, {
      label: 's332-exp-mgr-noexp',
      role: 'MANAGER',
      branch: 'Ikeja',
      managerPermissions: ['REPORTS.VIEW'],
    });
    const staffIkeja = await inviteAndSignupMember(org, {
      label: 's332-exp-staff-ikeja',
      role: 'STAFF',
      branch: 'Ikeja',
    });
    const staffLekki = await inviteAndSignupMember(org, {
      label: 's332-exp-staff-lekki',
      role: 'STAFF',
      branch: 'Lekki',
    });

    // Seed scoped shifts in Ikeja and Lekki
    const ikejaShift = await request(app)
      .post(`/api/teams/${org.teamId}/shifts`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        roleRequired: 'Cashier',
        department: 'Sales',
        branch: 'Ikeja',
        startTime: '2026-12-10T09:00:00.000Z',
        endTime: '2026-12-10T17:00:00.000Z',
        status: 'PUBLISHED',
        assignedUserId: staffIkeja.userId,
      });
    expect(ikejaShift.status).toBe(201);

    const lekkiShift = await request(app)
      .post(`/api/teams/${org.teamId}/shifts`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        roleRequired: 'Supervisor',
        department: 'Ops',
        branch: 'Lekki',
        startTime: '2026-12-11T09:00:00.000Z',
        endTime: '2026-12-11T17:00:00.000Z',
        status: 'PUBLISHED',
        assignedUserId: staffLekki.userId,
      });
    expect(lekkiShift.status).toBe(201);

    // Authorization rejections
    const staffDenied = await request(app)
      .post(`/api/teams/${org.teamId}/history-exports`)
      .set('Authorization', `Bearer ${staffIkeja.token}`)
      .send({ format: 'CSV', exportScope: 'ADMIN_AUDIT' });
    expect(staffDenied.status).toBe(403);

    const mgrNoPermDenied = await request(app)
      .post(`/api/teams/${org.teamId}/history-exports`)
      .set('Authorization', `Bearer ${mgrNoExport.token}`)
      .send({ format: 'CSV', exportScope: 'ADMIN_AUDIT' });
    expect(mgrNoPermDenied.status).toBe(403);

    const mgrCrossWpFilter = await request(app)
      .post(`/api/teams/${org.teamId}/history-exports`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`)
      .send({ format: 'CSV', exportScope: 'ADMIN_AUDIT', filters: { workplaceName: 'Lekki' } });
    expect(mgrCrossWpFilter.status).toBe(403);

    const mgrCrossWpMember = await request(app)
      .post(`/api/teams/${org.teamId}/history-exports`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`)
      .send({ format: 'PDF', exportScope: 'MEMBER_HISTORY', targetUserId: staffLekki.userId });
    expect(mgrCrossWpMember.status).toBe(403);

    // Validation rejections
    const badFormat = await request(app)
      .post(`/api/teams/${org.teamId}/history-exports`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ format: 'XLSX', exportScope: 'ADMIN_AUDIT' });
    expect(badFormat.status).toBe(400);
    expect(badFormat.body.code).toBe('INVALID_EXPORT_FORMAT');

    const badDateRange = await request(app)
      .post(`/api/teams/${org.teamId}/history-exports`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        format: 'CSV',
        exportScope: 'ADMIN_AUDIT',
        filters: { from: '2026-12-10T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' },
      });
    expect(badDateRange.status).toBe(400);
    expect(badDateRange.body.code).toBe('INVALID_DATE_RANGE');

    // Owner requests org-wide CSV export (202 Accepted) + idempotent replay (200)
    const ownerCsvReq = await request(app)
      .post(`/api/teams/${org.teamId}/history-exports`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        format: 'CSV',
        exportScope: 'ADMIN_AUDIT',
        idempotencyKey: 'owner-csv-01',
      });
    expect(ownerCsvReq.status).toBe(202);
    const ownerJobId = ownerCsvReq.body.exportJob.id as string;
    expect(ownerCsvReq.body.exportJob.status).toBe('PENDING');
    expect(ownerCsvReq.body.exportJob.storagePath).toBeUndefined();

    const ownerReplay = await request(app)
      .post(`/api/teams/${org.teamId}/history-exports`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        format: 'CSV',
        exportScope: 'ADMIN_AUDIT',
        idempotencyKey: 'owner-csv-01',
      });
    expect(ownerReplay.status).toBe(200);
    expect(ownerReplay.body.idempotentReplay).toBe(true);
    expect(ownerReplay.body.exportJob.id).toBe(ownerJobId);

    const ownerConflict = await request(app)
      .post(`/api/teams/${org.teamId}/history-exports`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({
        format: 'PDF',
        exportScope: 'ADMIN_AUDIT',
        idempotencyKey: 'owner-csv-01',
      });
    expect(ownerConflict.status).toBe(409);

    // Download before worker runs -> 409 EXPORT_NOT_READY
    const notReady = await request(app)
      .get(`/api/teams/${org.teamId}/history-exports/${ownerJobId}/download`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(notReady.status).toBe(409);
    expect(notReady.body.code).toBe('EXPORT_NOT_READY');

    // Ikeja Manager requests scoped PDF export (202 Accepted)
    const mgrPdfReq = await request(app)
      .post(`/api/teams/${org.teamId}/history-exports`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`)
      .send({
        format: 'PDF',
        exportScope: 'ADMIN_AUDIT',
      });
    expect(mgrPdfReq.status).toBe(202);
    const mgrJobId = mgrPdfReq.body.exportJob.id as string;

    // Cross-user isolation: Ikeja Manager CANNOT read or download Owner's export job
    const crossUserStatus = await request(app)
      .get(`/api/teams/${org.teamId}/history-exports/${ownerJobId}`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`);
    expect(crossUserStatus.status).toBe(403);
    expect(crossUserStatus.body.code).toBe('EXPORT_ACCESS_FORBIDDEN');

    const crossTenantDownload = await request(app)
      .get(`/api/teams/${org.teamId}/history-exports/${ownerJobId}/download`)
      .set('Authorization', `Bearer ${orgOther.token}`);
    expect(crossTenantDownload.status).toBe(403);

    // Drain worker queue until our two jobs complete (other test orgs' queued jobs may also exist)
    for (let i = 0; i < 10; i += 1) {
      const r = await processNextAuditExportJob(primaryPool, { storageDir: exportStorageDir });
      if (!r.processed) break;
    }

    // Verify Owner CSV status & download
    const ownerStatus = await request(app)
      .get(`/api/teams/${org.teamId}/history-exports/${ownerJobId}`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(ownerStatus.status).toBe(200);
    expect(ownerStatus.body.exportJob.status).toBe('COMPLETED');
    expect(ownerStatus.body.exportJob.rowCount).toBeGreaterThan(0);

    const ownerDl = await request(app)
      .get(`/api/teams/${org.teamId}/history-exports/${ownerJobId}/download`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(ownerDl.status).toBe(200);
    expect(ownerDl.headers['content-type']).toContain('text/csv');
    expect(ownerDl.headers['content-disposition']).toContain('attachment; filename=');
    expect(ownerDl.headers['x-content-type-options']).toBe('nosniff');
    expect(ownerDl.headers['cache-control']).toBe('no-store');
    expect(ownerDl.text).toContain(ikejaShift.body.shift.id);
    expect(ownerDl.text).toContain(lekkiShift.body.shift.id);

    // Verify Manager PDF contains Ikeja events and ZERO Lekki events
    const mgrDl = await request(app)
      .get(`/api/teams/${org.teamId}/history-exports/${mgrJobId}/download`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(mgrDl.status).toBe(200);
    expect(mgrDl.headers['content-type']).toContain('application/pdf');
    const pdfBuf = mgrDl.body as Buffer;
    const pdfText = pdfBuf.toString('latin1');
    expect(pdfText.startsWith('%PDF-1.4')).toBe(true);
    expect(pdfText.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(pdfText).toContain(ikejaShift.body.shift.id);
    expect(pdfText).not.toContain(lekkiShift.body.shift.id);
    expect(crypto.createHash('sha256').update(pdfBuf).digest('hex')).toBe(mgrDl.headers['x-export-sha256']);

    // Verify lifecycle audit events (REQUESTED + EXPORTED) emitted exactly once without leaking file paths
    const auditEvents = await request(app)
      .get(`/api/teams/${org.teamId}/audit-events?types=ACTIVITY_HISTORY_EXPORT_REQUESTED,ACTIVITY_HISTORY_EXPORTED`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(auditEvents.status).toBe(200);
    const evs = auditEvents.body.events as any[];
    expect(evs.filter((e) => e.eventType === 'ACTIVITY_HISTORY_EXPORT_REQUESTED' && e.resourceId === ownerJobId)).toHaveLength(1);
    const exportedEv = evs.find((e) => e.eventType === 'ACTIVITY_HISTORY_EXPORTED' && e.resourceId === ownerJobId);
    expect(exportedEv).toBeDefined();
    expect(exportedEv.metadata.fileSha256).toBe(ownerDl.headers['x-export-sha256']);
    expect(JSON.stringify(exportedEv)).not.toContain(exportStorageDir);

    // Manager list shows ONLY Manager's own jobs; Owner list shows both
    const mgrList = await request(app)
      .get(`/api/teams/${org.teamId}/history-exports`)
      .set('Authorization', `Bearer ${mgrIkeja.token}`);
    expect(mgrList.status).toBe(200);
    expect(mgrList.body.exports.every((j: any) => j.requestedByUserId === mgrIkeja.userId)).toBe(true);

    const ownerList = await request(app)
      .get(`/api/teams/${org.teamId}/history-exports`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(ownerList.status).toBe(200);
    expect(ownerList.body.exports.length).toBeGreaterThanOrEqual(2);
  });

  it('11. handles concurrent worker claims safely, retries recoverable errors, and fails permanently on revoked auth without emitting EXPORTED', async () => {
    const org = await signupOwner('s332-worker');
    const mgr = await inviteAndSignupMember(org, {
      label: 's332-worker-mgr',
      role: 'MANAGER',
      branch: 'Ikeja',
      managerPermissions: ['REPORTS.VIEW', 'REPORTS.EXPORT'],
    });

    // Drain any stray pending jobs from earlier tests first
    for (let i = 0; i < 10; i += 1) {
      const r = await processNextAuditExportJob(primaryPool, { storageDir: exportStorageDir });
      if (!r.processed) break;
    }

    // 11a) Concurrent claiming of a single job -> exactly 1 worker claims & completes
    const j1 = await createAuditExportJob(
      { teamId: org.teamId, actorUserId: org.userId, exportScope: 'ADMIN_AUDIT', format: 'CSV' },
      primaryPool
    );
    const [r1, r2] = await Promise.all([
      processNextAuditExportJob(primaryPool, { storageDir: exportStorageDir, workerId: 'w-a' }),
      processNextAuditExportJob(primaryPool, { storageDir: exportStorageDir, workerId: 'w-b' }),
    ]);
    expect([r1.processed, r2.processed].filter(Boolean)).toHaveLength(1);
    expect((r1.processed ? r1 : r2).status).toBe('COMPLETED');

    // Duplicate dispatch re-execution guard: resetting dispatch row to PENDING must NOT duplicate ACTIVITY_HISTORY_EXPORTED
    await primaryPool.query(
      `UPDATE audit_export_dispatch_queue SET status = 'PENDING', next_attempt_at = NOW() WHERE job_id = $1`,
      [j1.job.id]
    );
    const dupRun = await processNextAuditExportJob(primaryPool, { storageDir: exportStorageDir });
    expect(dupRun.duplicateSkipped).toBe(true);

    // 11b) Recoverable storage failure on attempt 1 -> retry -> attempt 2 succeeds
    const jRetry = await createAuditExportJob(
      { teamId: org.teamId, actorUserId: org.userId, exportScope: 'ADMIN_AUDIT', format: 'CSV', maxAttempts: 3 },
      primaryPool
    );
    let failOnce = true;
    const firstTry = await processNextAuditExportJob(primaryPool, {
      storageDir: exportStorageDir,
      retryDelayMs: 0,
      writeFileImpl: async () => {
        if (failOnce) {
          failOnce = false;
          throw Object.assign(new Error('Transient disk IO error'), { code: 'EIO' });
        }
      },
    });
    expect(firstTry.status).toBe('PENDING');
    expect(firstTry.retrying).toBe(true);

    const secondTry = await processNextAuditExportJob(primaryPool, { storageDir: exportStorageDir, retryDelayMs: 0 });
    expect(secondTry.status).toBe('COMPLETED');
    expect(secondTry.jobId).toBe(jRetry.job.id);

    // 11c) Revoked permission between request and execution -> permanent FAILED, ZERO ACTIVITY_HISTORY_EXPORTED
    const jRevoked = await createAuditExportJob(
      { teamId: org.teamId, actorUserId: mgr.userId, exportScope: 'ADMIN_AUDIT', format: 'PDF' },
      primaryPool
    );
    const revokeRes = await request(app)
      .put(`/api/teams/${org.teamId}/members/${mgr.userId}/manager-permissions`)
      .set('Authorization', `Bearer ${org.token}`)
      .send({ permissions: ['REPORTS.VIEW'] });
    expect(revokeRes.status).toBe(200);

    const revokedRun = await processNextAuditExportJob(primaryPool, { storageDir: exportStorageDir });
    expect(revokedRun.jobId).toBe(jRevoked.job.id);
    expect(revokedRun.status).toBe('FAILED');
    expect(revokedRun.errorCode).toBe('AUTHORIZATION_REVOKED');

    const failedDl = await request(app)
      .get(`/api/teams/${org.teamId}/history-exports/${jRevoked.job.id}/download`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(failedDl.status).toBe(409);
    expect(failedDl.body.code).toBe('EXPORT_FAILED');

    // 11d) Exhausted retries -> terminal FAILED, ZERO ACTIVITY_HISTORY_EXPORTED
    const jExhaust = await createAuditExportJob(
      { teamId: org.teamId, actorUserId: org.userId, exportScope: 'ADMIN_AUDIT', format: 'CSV', maxAttempts: 2 },
      primaryPool
    );
    const alwaysFail = async () => {
      throw Object.assign(new Error('Persistent storage outage'), { code: 'ENOSPC' });
    };
    const t1 = await processNextAuditExportJob(primaryPool, { storageDir: exportStorageDir, retryDelayMs: 0, writeFileImpl: alwaysFail });
    expect(t1.status).toBe('PENDING');
    const t2 = await processNextAuditExportJob(primaryPool, { storageDir: exportStorageDir, retryDelayMs: 0, writeFileImpl: alwaysFail });
    expect(t2.status).toBe('FAILED');
    expect(t2.jobId).toBe(jExhaust.job.id);

    // Verify ACTIVITY_HISTORY_EXPORTED exists ONCE for j1 & jRetry and NEVER for jRevoked or jExhaust
    const exportedAudit = await request(app)
      .get(`/api/teams/${org.teamId}/audit-events?types=ACTIVITY_HISTORY_EXPORTED`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(exportedAudit.status).toBe(200);
    const exportedIds = (exportedAudit.body.events as any[]).map((e) => e.resourceId);
    expect(exportedIds.filter((id) => id === j1.job.id)).toHaveLength(1);
    expect(exportedIds.filter((id) => id === jRetry.job.id)).toHaveLength(1);
    expect(exportedIds).not.toContain(jRevoked.job.id);
    expect(exportedIds).not.toContain(jExhaust.job.id);
  });

  it('12. expires completed export artifacts, rejects downloads with 410, and purges files while preserving export history', async () => {
    const org = await signupOwner('s332-expire');
    const created = await createAuditExportJob(
      { teamId: org.teamId, actorUserId: org.userId, exportScope: 'ADMIN_AUDIT', format: 'CSV' },
      primaryPool
    );
    const processed = await processNextAuditExportJob(primaryPool, { storageDir: exportStorageDir });
    expect(processed).toEqual({ processed: true, jobId: created.job.id, teamId: org.teamId, status: 'COMPLETED' });

    const pathRes = await withTenantPgClient(
      org.teamId,
      (client) => client.query(`SELECT storage_path FROM audit_export_jobs WHERE id = $1`, [created.job.id]),
      primaryPool
    );
    const diskPath = String(pathRes.rows[0].storage_path);
    await expect(fs.stat(diskPath)).resolves.toBeTruthy();

    // Backdate expires_at into the past
    await withTenantPgClient(
      org.teamId,
      async (client) => {
        await client.query(
          `UPDATE audit_export_jobs SET expires_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
          [created.job.id]
        );
        await client.query(
          `UPDATE audit_export_dispatch_queue SET expires_at = NOW() - INTERVAL '1 hour' WHERE job_id = $1`,
          [created.job.id]
        );
      },
      primaryPool
    );

    // Download immediately rejects with 410 EXPORT_EXPIRED
    const expiredDl = await request(app)
      .get(`/api/teams/${org.teamId}/history-exports/${created.job.id}/download`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(expiredDl.status).toBe(410);
    expect(expiredDl.body.code).toBe('EXPORT_EXPIRED');

    // Retention cleanup purges file from disk and transitions status to EXPIRED without deleting job history
    const cleanup = await cleanupExpiredAuditExports(primaryPool, { storageDir: exportStorageDir });
    expect(cleanup.purgedJobIds).toContain(created.job.id);
    await expect(fs.stat(diskPath)).rejects.toThrow();

    const statusAfter = await request(app)
      .get(`/api/teams/${org.teamId}/history-exports/${created.job.id}`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(statusAfter.status).toBe(200);
    expect(statusAfter.body.exportJob.status).toBe('EXPIRED');
    expect(statusAfter.body.exportJob.purgedAt).toBeTruthy();
  });
});
