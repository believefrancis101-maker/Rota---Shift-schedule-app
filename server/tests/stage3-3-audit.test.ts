import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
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
});
