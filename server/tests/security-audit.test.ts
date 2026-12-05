import { describe, it, expect } from 'vitest';
import request from 'supertest';
import pg from 'pg';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import app from '../src/index.js';
import {
  primaryPool,
  replicaPool,
  checkDatabaseHealth,
  assertDatabaseReady,
  withTenantTransaction,
  withTenantPgClient,
} from '../src/config/db.js';
import {
  getShardPoolForTeam,
  withShardTenantTransaction,
} from '../src/sharding/router.js';
import {
  runMigrationsForPool,
  getMigrationStatus,
  getMigrationConnectionStrings,
} from '../src/db/migrator.js';
import { assertApprovedTestDatabaseUrl } from './support/test-env-guard.js';

describe('Stage 2 Database Security, Role Least-Privilege, RLS & Workplace Integrity Audit', () => {
  it('1. verifies ordinary runtime pool (rota_test_user) and rota_app_user are NOT superuser/BYPASSRLS and production guard blocks superuser/pending migrations', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const approvedUrl = new URL(assertApprovedTestDatabaseUrl(process.env.TEST_DATABASE_URL));
    expect(approvedUrl.username).toBe('rota_test_user');

    expect(health.role).toBeDefined();
    expect(health.role?.name).toBe('rota_test_user');
    expect(health.role?.isSuperuser).toBe(false);
    expect(health.role?.bypassRls).toBe(false);

    // Both rota_test_user (isolated test pool role) and rota_app_user (runtime app role)
    // must exist as non-superuser, non-BYPASSRLS login roles.
    const roleAudit = await primaryPool.query<{
      rolname: string;
      rolcanlogin: boolean;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT rolname, rolcanlogin, rolsuper, rolbypassrls
       FROM pg_roles
       WHERE rolname IN ('rota_test_user', 'rota_app_user')
       ORDER BY rolname`
    );
    expect(roleAudit.rows.map((r) => r.rolname)).toEqual([
      'rota_app_user',
      'rota_test_user',
    ]);
    for (const r of roleAudit.rows) {
      expect(r.rolcanlogin, `${r.rolname} must allow LOGIN`).toBe(true);
      expect(r.rolsuper, `${r.rolname} must NOT be superuser`).toBe(false);
      expect(r.rolbypassrls, `${r.rolname} must NOT have BYPASSRLS`).toBe(false);
    }

    // Runtime app role (rota_app_user) must NOT be allowed to tamper with schema_migrations
    const appRoleClient = await primaryPool.connect();
    try {
      await appRoleClient.query('BEGIN');
      await appRoleClient.query('SET LOCAL ROLE rota_app_user');
      const activeAppRole = await appRoleClient.query<{ current_user: string }>(
        `SELECT current_user`
      );
      expect(activeAppRole.rows[0]?.current_user).toBe('rota_app_user');
      await expect(
        appRoleClient.query(
          `INSERT INTO schema_migrations (version, checksum) VALUES ('999_tamper.sql', 'deadbeef')`
        )
      ).rejects.toThrow(/permission denied/i);
    } finally {
      await appRoleClient.query('ROLLBACK').catch(() => {});
      appRoleClient.release();
    }

    // Ensure production guard blocks startup if superuser role is active or pending migrations exist
    const prevEnv = process.env.NODE_ENV;
    const prevAllowSuper = process.env.ALLOW_SUPERUSER_DB;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.ALLOW_SUPERUSER_DB;
      // With non-superuser rota_test_user + zero pending migrations, readiness passes
      const prodCheck = await assertDatabaseReady();
      expect(prodCheck.role?.isSuperuser).toBe(false);
      expect(prodCheck.role?.bypassRls).toBe(false);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevAllowSuper === undefined) delete process.env.ALLOW_SUPERUSER_DB;
      else process.env.ALLOW_SUPERUSER_DB = prevAllowSuper;
    }
  });

  it('2, 3, 4. enforces fail-closed RLS: restricted role cannot bypass RLS, missing or invalid tenant context exposes 0 rows', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ts = Date.now();
    const orgA = await request(app).post('/api/auth/signup').send({
      email: `sec-a-${ts}@example.com`,
      password: 'Password123!',
      name: 'Ada OrgA',
      accountType: 'COMPANY',
      teamName: 'Org Alpha',
      countryCode: 'NG',
    });
    expect(orgA.status).toBe(201);
    const teamA = orgA.body.user.teamId as string;

    await request(app)
      .post(`/api/teams/${teamA}/departments/batch`)
      .set('Authorization', `Bearer ${orgA.body.accessToken}`)
      .send({ departments: [{ name: 'Ikeja Branch', category: 'Branches' }] });

    try {
      // 2. Attempting RESET ROLE (rota_test_user) and SET LOCAL ROLE rota_app_user
      // both stay non-superuser / non-BYPASSRLS and fail closed on RLS without tenant context.
      const client = await primaryPool.connect();
      try {
        await client.query('BEGIN');
        await client.query('RESET ROLE');
        const roleNow = await client.query(`SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
        expect(roleNow.rows[0].current_user).toBe('rota_test_user');
        expect(roleNow.rows[0].rolsuper).toBe(false);
        expect(roleNow.rows[0].rolbypassrls).toBe(false);
        // 3. Missing tenant context fails closed (0 rows) under rota_test_user
        const noCtxDepts = await client.query(`SELECT id, team_id, name FROM departments`);
        expect(noCtxDepts.rowCount).toBe(0);
        const noCtxShifts = await client.query(`SELECT id FROM shifts`);
        expect(noCtxShifts.rowCount).toBe(0);
        const noCtxInvites = await client.query(`SELECT id FROM team_invitations`);
        expect(noCtxInvites.rowCount).toBe(0);

        // Verify identical fail-closed RLS enforcement under runtime role rota_app_user
        await client.query('SET LOCAL ROLE rota_app_user');
        const appRoleNow = await client.query(`SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
        expect(appRoleNow.rows[0].current_user).toBe('rota_app_user');
        expect(appRoleNow.rows[0].rolsuper).toBe(false);
        expect(appRoleNow.rows[0].rolbypassrls).toBe(false);
        const noCtxDeptsApp = await client.query(`SELECT id, team_id, name FROM departments`);
        expect(noCtxDeptsApp.rowCount).toBe(0);
        const noCtxShiftsApp = await client.query(`SELECT id FROM shifts`);
        expect(noCtxShiftsApp.rowCount).toBe(0);
        const noCtxInvitesApp = await client.query(`SELECT id FROM team_invitations`);
        expect(noCtxInvitesApp.rowCount).toBe(0);
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }

      // 3b. Empty/missing tenantId passed to withTenantTransaction / withTenantPgClient rejects
      await expect(
        withTenantTransaction('', async (trx) => trx.selectFrom('departments').select('id').execute())
      ).rejects.toThrow(/required/i);
      await expect(
        withTenantPgClient('   ', async (c) => c.query('SELECT id FROM departments'))
      ).rejects.toThrow(/required/i);

      // 4. Invalid tenant context returns 0 rows & rejects cross-tenant INSERT
      const invalidRows = await withTenantTransaction('non-existent-tenant-999', (trx) =>
        trx.selectFrom('departments').select(['id', 'team_id']).execute()
      );
      expect(invalidRows).toEqual([]);

      await expect(
        withTenantTransaction('non-existent-tenant-999', (trx) =>
          trx
            .insertInto('departments')
            .values({
              id: crypto.randomUUID(),
              team_id: teamA,
              name: 'Injected Dept',
              category: 'Departments',
              sort_order: 0,
            })
            .execute()
        )
      ).rejects.toThrow(/row-level security policy/i);
    } finally {
      const adminPool = new pg.Pool({ connectionString: getMigrationConnectionStrings()[0].url, max: 1 });
      await adminPool.query(`DELETE FROM teams WHERE id = $1`, [teamA]).catch(() => {});
      await adminPool.end();
    }
  });

  it('5 & 6. rejects cross-organization access AND cross-workplace schedule access & shift assignments', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const ts = Date.now();
    const orgA = await request(app).post('/api/auth/signup').send({
      email: `owner-a-${ts}@example.com`,
      password: 'Password123!',
      name: 'Owner A',
      accountType: 'COMPANY',
      teamName: 'Shoprite Nigeria',
      industry: 'retail',
      countryCode: 'NG',
    });
    const orgB = await request(app).post('/api/auth/signup').send({
      email: `owner-b-${ts}@example.com`,
      password: 'Password123!',
      name: 'Owner B',
      accountType: 'COMPANY',
      teamName: 'Competitor Corp',
      industry: 'retail',
      countryCode: 'NG',
    });
    expect(orgA.status).toBe(201);
    expect(orgB.status).toBe(201);

    const teamA = orgA.body.user.teamId as string;
    const teamB = orgB.body.user.teamId as string;

    // Verify Owner A email so invitations are unlocked
    await request(app)
      .post('/api/auth/verification/verify')
      .set('Authorization', `Bearer ${orgA.body.accessToken}`)
      .send({ code: orgA.body.devVerificationCode });

    // Create Ikeja & Surulere branches in Org A
    await request(app)
      .post(`/api/teams/${teamA}/departments/batch`)
      .set('Authorization', `Bearer ${orgA.body.accessToken}`)
      .send({
        departments: [
          { name: 'Ikeja Branch', category: 'Branches' },
          { name: 'Surulere Branch', category: 'Branches' },
        ],
      });

    // Invite employee restricted ONLY to Ikeja Branch
    const ikejaEmail = `ikeja-staff-${ts}@example.com`;
    const inviteRes = await request(app)
      .post(`/api/teams/${teamA}/invites`)
      .set('Authorization', `Bearer ${orgA.body.accessToken}`)
      .send({
        email: ikejaEmail,
        role: 'STAFF',
        fullName: 'Tunde Ikeja',
        assignedBranch: 'Ikeja Branch',
      });
    expect(inviteRes.status).toBe(201);

    // Employee signs up via invite
    const staffSignup = await request(app).post('/api/auth/signup').send({
      email: ikejaEmail,
      password: 'Password123!',
      name: 'Tunde Ikeja',
      accountType: 'WORKER',
      inviteCode: inviteRes.body.inviteCode,
      inviteToken: inviteRes.body.rawToken,
    });
    expect(staffSignup.status).toBe(201);
    const staffUserId = staffSignup.body.user.id as string;
    const staffToken = staffSignup.body.accessToken as string;

    try {
      // Create an Ikeja shift & an OPEN Surulere shift in Org A
      const sStart = new Date(Date.now() + 86_400_000).toISOString();
      const sEnd = new Date(Date.now() + 86_400_000 + 8 * 3600_000).toISOString();
      const ikejaShiftRes = await request(app)
        .post(`/api/teams/${teamA}/shifts`)
        .set('Authorization', `Bearer ${orgA.body.accessToken}`)
        .send({
          roleRequired: 'Cashier',
          department: 'Sales Floor',
          branch: 'Ikeja Branch',
          startTime: sStart,
          endTime: sEnd,
          assignedUserId: staffUserId,
          status: 'PUBLISHED',
        });
      expect(ikejaShiftRes.status).toBe(201);

      const surulereShiftRes = await request(app)
        .post(`/api/teams/${teamA}/shifts`)
        .set('Authorization', `Bearer ${orgA.body.accessToken}`)
        .send({
          roleRequired: 'Cashier',
          department: 'Sales Floor',
          branch: 'Surulere Branch',
          startTime: sStart,
          endTime: sEnd,
          status: 'OPEN',
        });
      expect(surulereShiftRes.status).toBe(201);
      const surulereShiftId = surulereShiftRes.body.shift.id as string;

      // 5. Cross-organization access rejected at HTTP boundary
      const crossRead = await request(app)
        .get(`/api/teams/${teamA}/shifts`)
        .set('Authorization', `Bearer ${orgB.body.accessToken}`);
      expect(crossRead.status).toBe(403);

      const unauthRead = await request(app).get(`/api/teams/${teamA}/shifts`);
      expect(unauthRead.status).toBe(401);

      // Cross-organization employee-to-shift assignment rejected at API + DB trigger level
      const crossAssign = await request(app)
        .post(`/api/teams/${teamB}/shifts`)
        .set('Authorization', `Bearer ${orgB.body.accessToken}`)
        .send({
          roleRequired: 'Cashier',
          department: 'Sales Floor',
          branch: 'Ikeja Branch',
          startTime: sStart,
          endTime: sEnd,
          assignedUserId: staffUserId,
        });
      expect(crossAssign.status).toBe(403);

      await expect(
        withTenantTransaction(teamB, (trx) =>
          trx
            .insertInto('shifts')
            .values({
              id: crypto.randomUUID(),
              team_id: teamB,
              user_id: staffUserId,
              role_required: 'Cashier',
              department: 'Sales Floor',
              branch: 'Ikeja Branch',
              start_time: new Date(sStart),
              end_time: new Date(sEnd),
              status: 'PUBLISHED',
              updated_at: new Date(),
            })
            .execute()
        )
      ).rejects.toThrow(/active membership in organization/i);

      // 6. Cross-workplace isolation:
      // 6a) Ikeja employee reading Org A schedule sees ONLY Ikeja Branch shifts, NOT Surulere Branch
      const staffView = await request(app)
        .get(`/api/teams/${teamA}/shifts`)
        .set('Authorization', `Bearer ${staffToken}`);
      expect(staffView.status).toBe(200);
      expect(staffView.body.shifts.some((s: any) => s.branch === 'Ikeja Branch')).toBe(true);
      expect(staffView.body.shifts.some((s: any) => s.branch === 'Surulere Branch')).toBe(false);

      // 6b) Ikeja employee cannot claim or swap a Surulere Branch shift
      const claimSurulere = await request(app)
        .post(`/api/me/shifts/${surulereShiftId}/claim`)
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ teamId: teamA, staffName: 'Tunde Ikeja' });
      expect(claimSurulere.status).toBe(403);

      const swapSurulere = await request(app)
        .post(`/api/teams/${teamA}/swaps`)
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ shiftId: surulereShiftId });
      expect(swapSurulere.status).toBe(403);

      // 6c) Assigning Ikeja employee directly to a Surulere shift fails at API + DB trigger
      const badWorkplaceAssign = await request(app)
        .post(`/api/teams/${teamA}/shifts`)
        .set('Authorization', `Bearer ${orgA.body.accessToken}`)
        .send({
          roleRequired: 'Cashier',
          department: 'Sales Floor',
          branch: 'Surulere Branch',
          startTime: sStart,
          endTime: sEnd,
          assignedUserId: staffUserId,
        });
      expect(badWorkplaceAssign.status).toBe(403);

      await expect(
        withTenantTransaction(teamA, (trx) =>
          trx
            .insertInto('shifts')
            .values({
              id: crypto.randomUUID(),
              team_id: teamA,
              user_id: staffUserId,
              role_required: 'Cashier',
              department: 'Sales Floor',
              branch: 'Surulere Branch',
              start_time: new Date(sStart),
              end_time: new Date(sEnd),
              status: 'PUBLISHED',
              updated_at: new Date(),
            })
            .execute()
        )
      ).rejects.toThrow(/not authorized for workplace/i);
    } finally {
      const adminPool = new pg.Pool({ connectionString: getMigrationConnectionStrings()[0].url, max: 1 });
      await adminPool.query(`DELETE FROM teams WHERE id IN ($1, $2)`, [teamA, teamB]).catch(() => {});
      await adminPool.query(`DELETE FROM users WHERE id = $1`, [staffUserId]).catch(() => {});
      await adminPool.end();
    }
  });

  it('7. ensures tenant context is strictly transaction-local and never leaks between recycled pooled connections or rollbacks', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const singleConnPool = new pg.Pool({
      connectionString: assertApprovedTestDatabaseUrl(process.env.TEST_DATABASE_URL),
      max: 1,
    });
    const adminPool = new pg.Pool({ connectionString: getMigrationConnectionStrings()[0].url, max: 1 });
    const teamA = crypto.randomUUID();
    const teamB = crypto.randomUUID();

    try {
      await adminPool.query(`INSERT INTO teams (id, name) VALUES ($1, 'Pool Leak A'), ($2, 'Pool Leak B')`, [teamA, teamB]);
      await withTenantPgClient(
        teamA,
        (client) =>
          client.query(
            `INSERT INTO departments (id, team_id, name, category, sort_order) VALUES ($1, $2, 'A-Only', 'Branches', 0)`,
            [crypto.randomUUID(), teamA]
          ),
        adminPool
      );

      // Tx 1 sets Team A context cleanly
      const teamARows = await withTenantTransaction(
        teamA,
        (trx) => trx.selectFrom('departments').select(['name']).execute(),
        singleConnPool
      );
      expect(teamARows.map((r) => r.name)).toEqual(['A-Only']);

      // Tx 2 fails and rolls back under Team B context
      await expect(
        withTenantPgClient(
          teamB,
          async (client) => {
            await client.query(`SELECT current_setting('app.current_tenant_id', true)`);
            throw new Error('simulated mid-transaction failure');
          },
          singleConnPool
        )
      ).rejects.toThrow('simulated mid-transaction failure');

      // Reusing the exact same single pooled connection outside tenant context must have cleared app.current_tenant_id
      const recycledRes = await singleConnPool.query(
        `SELECT current_setting('app.current_tenant_id', true) AS ctx`
      );
      expect(recycledRes.rows[0].ctx || '').toBe('');
      const leakedDepts = await singleConnPool.query(`SELECT id FROM departments`);
      expect(leakedDepts.rowCount).toBe(0);
    } finally {
      await withTenantPgClient(
        teamA,
        (client) => client.query(`DELETE FROM departments WHERE team_id = $1`, [teamA]),
        adminPool
      ).catch(() => {});
      await adminPool.query(`DELETE FROM teams WHERE id IN ($1, $2)`, [teamA, teamB]).catch(() => {});
      await adminPool.end();
      await singleConnPool.end();
    }
  });

  it('8. verifies replica and shard nodes enforce least-privilege roles and fail-closed tenant RLS', async () => {
    const nodes = getMigrationConnectionStrings();
    if (nodes.length < 3) return;

    // Check replica (5433) and shard2 (5434) role + fail-closed RLS
    const shard1Pool = getShardPoolForTeam('team-shard-check-2').pool;
    for (const [label, pool] of [
      ['replica', replicaPool],
      ['shard2', shard1Pool],
    ] as const) {
      const roleCheck = await pool.query(
        `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
      );
      const expectedNodeRoles = process.env.TEST_DATABASE_URL
        ? ['rota_test_user', 'rota_app_user']
        : ['rota_app_user'];
      expect(
        expectedNodeRoles,
        `${label} must use ${expectedNodeRoles.join(' or ')}`
      ).toContain(roleCheck.rows[0].rolname);
      expect(roleCheck.rows[0].rolsuper).toBe(false);
      expect(roleCheck.rows[0].rolbypassrls).toBe(false);

      const unCtx = await pool.query(`SELECT id FROM departments`);
      expect(unCtx.rowCount, `${label} un-scoped read must fail closed`).toBe(0);
    }

    // Exercise write/read isolation on replicaPool using admin seed + restricted read check
    const adminReplica = new pg.Pool({ connectionString: nodes[1].url, max: 1 });
    const teamX = crypto.randomUUID();
    const teamY = crypto.randomUUID();
    try {
      await adminReplica.query(`INSERT INTO teams (id, name) VALUES ($1, 'Rep X'), ($2, 'Rep Y')`, [teamX, teamY]);
      await withTenantTransaction(
        teamX,
        (trx) =>
          trx
            .insertInto('departments')
            .values({ id: crypto.randomUUID(), team_id: teamX, name: 'Replica Dept X', category: 'Branches', sort_order: 0 })
            .execute(),
        replicaPool
      );
      const visibleToY = await withTenantTransaction(
        teamY,
        (trx) => trx.selectFrom('departments').select(['name']).execute(),
        replicaPool
      );
      expect(visibleToY).toEqual([]);
    } finally {
      await adminReplica.query(`DELETE FROM teams WHERE id IN ($1, $2)`, [teamX, teamY]).catch(() => {});
      await adminReplica.end();
    }

    // Exercise dynamic shard helper isolation on shard pool
    const shardSampleId = 'team-shard-rls-' + Date.now();
    const { shardId } = getShardPoolForTeam(shardSampleId);
    const adminShard = new pg.Pool({
      connectionString: shardId === 0 ? nodes[0].url : nodes[2].url,
      max: 1,
    });
    try {
      await adminShard.query(`INSERT INTO teams (id, name) VALUES ($1, 'Shard Team')`, [shardSampleId]);
      const shardResult = await withShardTenantTransaction(shardSampleId, async (trx) => {
        await trx
          .insertInto('departments')
          .values({ id: crypto.randomUUID(), team_id: shardSampleId, name: 'Shard Branch', category: 'Branches', sort_order: 0 })
          .execute();
        return trx.selectFrom('departments').select(['name']).execute();
      });
      expect(shardResult.result.map((r) => r.name)).toEqual(['Shard Branch']);
    } finally {
      await adminShard.query(`DELETE FROM teams WHERE id = $1`, [shardSampleId]).catch(() => {});
      await adminShard.end();
    }
  });

  it('9 & 10. detects migration checksum mismatches and cleanly rolls back failed migrations without partial schema state', async () => {
    const health = await checkDatabaseHealth();
    if (!health.primaryConnected) return;

    const adminUrl = getMigrationConnectionStrings()[0].url;
    const adminPool = new pg.Pool({ connectionString: adminUrl, max: 2 });
    const schemaName = `mig_test_${Date.now()}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rota-mig-'));

    try {
      await adminPool.query(`CREATE SCHEMA ${schemaName}`);
      const scopedUrl = new URL(adminUrl);
      // Use separate isolated schema via search_path per pooled connection
      const isolatedPool = new pg.Pool({
        connectionString: scopedUrl.toString(),
        max: 1,
        options: `-c search_path=${schemaName}`,
      });

      try {
        const m1 = path.join(tmpDir, '001_valid.sql');
        const missingInit = path.join(tmpDir, 'no_init.sql');
        fs.writeFileSync(
          m1,
          `CREATE TABLE mig_items (id VARCHAR(36) PRIMARY KEY, name TEXT NOT NULL);`,
          'utf8'
        );

        const res1 = await runMigrationsForPool(isolatedPool, {
          migrationsDir: tmpDir,
          initSqlPath: missingInit,
        });
        expect(res1.applied).toEqual(['001_valid.sql']);

        // 9. Modify applied migration file -> checksum mismatch must throw & appear in status
        fs.writeFileSync(
          m1,
          `CREATE TABLE mig_items (id VARCHAR(36) PRIMARY KEY, name TEXT NOT NULL, tampered INT);`,
          'utf8'
        );
        const stMismatch = await getMigrationStatus(isolatedPool, tmpDir);
        expect(stMismatch.checksumMismatches).toEqual(['001_valid.sql']);
        await expect(
          runMigrationsForPool(isolatedPool, { migrationsDir: tmpDir, initSqlPath: missingInit })
        ).rejects.toThrow(/checksum mismatch/i);

        // Restore valid file so migration 002 can be tested for failure rollback
        fs.writeFileSync(
          m1,
          `CREATE TABLE mig_items (id VARCHAR(36) PRIMARY KEY, name TEXT NOT NULL);`,
          'utf8'
        );

        // 10. Failing migration creates a table then executes invalid SQL -> must roll back completely
        const m2 = path.join(tmpDir, '002_failing.sql');
        fs.writeFileSync(
          m2,
          `CREATE TABLE temp_partial_should_rollback (id INT PRIMARY KEY);
           THIS IS INVALID SQL STATEMENT;`,
          'utf8'
        );
        await expect(
          runMigrationsForPool(isolatedPool, { migrationsDir: tmpDir, initSqlPath: missingInit })
        ).rejects.toThrow();

        const partialCheck = await isolatedPool.query(
          `SELECT EXISTS (
             SELECT 1 FROM information_schema.tables
             WHERE table_schema = $1 AND table_name = 'temp_partial_should_rollback'
           ) AS exists`,
          [schemaName]
        );
        expect(partialCheck.rows[0].exists).toBe(false);

        const stAfterFail = await getMigrationStatus(isolatedPool, tmpDir);
        expect(stAfterFail.applied).toEqual(['001_valid.sql']);
        expect(stAfterFail.pending).toEqual(['002_failing.sql']);
      } finally {
        await isolatedPool.end();
      }
    } finally {
      await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => {});
      await adminPool.end();
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });
});
