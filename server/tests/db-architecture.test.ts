import { describe, it, expect } from 'vitest';
import request from 'supertest';
import pg from 'pg';
import app from '../src/index.js';
import {
  primaryPool,
  primaryDb,
  getKyselyForPool,
  isInMemoryFallbackAllowed,
  withTenantTransaction,
  checkDatabaseHealth,
} from '../src/config/db.js';
import { getShardDbForTeam } from '../src/sharding/router.js';
import {
  runMigrationsForPool,
  getMigrationStatus,
  getMigrationConnectionStrings,
} from '../src/db/migrator.js';
import { assertApprovedMigrationTarget } from './support/test-env-guard.js';

describe('PostgreSQL + Kysely + Tracked Migrations & Tenant RLS Architecture', () => {
  it('reuses cached Kysely instances over existing pg.Pool and shard pools', () => {
    expect(getKyselyForPool(primaryPool)).toBe(primaryDb);
    const shardA = getShardDbForTeam('team-alpha');
    const shardB = getShardDbForTeam('team-alpha');
    expect(shardA.shardId).toBe(shardB.shardId);
    expect(shardA.db).toBe(shardB.db);
  });

  it('disables silent in-memory fallback in production unless explicitly overridden', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAllow = process.env.ALLOW_IN_MEMORY_FALLBACK;
    const prevRequire = process.env.REQUIRE_DATABASE;
    try {
      delete process.env.ALLOW_IN_MEMORY_FALLBACK;
      delete process.env.REQUIRE_DATABASE;
      process.env.NODE_ENV = 'production';
      expect(isInMemoryFallbackAllowed()).toBe(false);

      process.env.ALLOW_IN_MEMORY_FALLBACK = 'true';
      expect(isInMemoryFallbackAllowed()).toBe(true);

      process.env.REQUIRE_DATABASE = 'true';
      expect(isInMemoryFallbackAllowed()).toBe(false);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevAllow === undefined) delete process.env.ALLOW_IN_MEMORY_FALLBACK;
      else process.env.ALLOW_IN_MEMORY_FALLBACK = prevAllow;
      if (prevRequire === undefined) delete process.env.REQUIRE_DATABASE;
      else process.env.REQUIRE_DATABASE = prevRequire;
    }
  });

  it('applies tracked SQL migrations idempotently, persists tenant rows, and enforces PostgreSQL RLS', async () => {
    const initialHealth = await checkDatabaseHealth();
    if (!initialHealth.primaryConnected) {
      // Skip live DB assertions only if Docker Postgres is intentionally absent
      return;
    }

    assertApprovedMigrationTarget((primaryPool as any).options.connectionString);
    const migrationUrl = assertApprovedMigrationTarget(getMigrationConnectionStrings()[0].url);
    const adminPool = new pg.Pool({ connectionString: migrationUrl, max: 2 });
    try {
      const firstRun = await runMigrationsForPool(adminPool);
      const secondRun = await runMigrationsForPool(adminPool);
      expect(secondRun.applied).toEqual([]);
      expect(secondRun.skipped).toContain('002_team_country_operation.sql');
      expect(secondRun.skipped).toContain('003_schema_parity_and_tenant_rls.sql');
      expect(firstRun.applied.length + firstRun.skipped.length).toBeGreaterThanOrEqual(4);

      const status = await getMigrationStatus(primaryPool);
      expect(status.pending).toEqual([]);
      expect(status.checksumMismatches).toEqual([]);
    } finally {
      await adminPool.end();
    }

    const healthRes = await request(app).get('/api/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.ok).toBe(true);
    expect(healthRes.body.mode).toBe('postgres');
    expect(healthRes.body.database.schemaMigrationsReady).toBe(true);

    // Sign up two distinct organizations via API and persist departments
    const ts = Date.now();
    const signupA = await request(app).post('/api/auth/signup').send({
      email: `db-rls-a-${ts}@example.com`,
      password: 'Password123!',
      name: 'Ada TenantA',
      accountType: 'COMPANY',
      teamName: 'Tenant A Org',
      industry: 'retail',
      countryCode: 'NG',
    });
    expect(signupA.status).toBe(201);

    const signupB = await request(app).post('/api/auth/signup').send({
      email: `db-rls-b-${ts}@example.com`,
      password: 'Password123!',
      name: 'Chidi TenantB',
      accountType: 'COMPANY',
      teamName: 'Tenant B Org',
      industry: 'healthcare',
      countryCode: 'GB',
    });
    expect(signupB.status).toBe(201);

    const teamAId = signupA.body.user.teamId as string;
    const teamBId = signupB.body.user.teamId as string;

    const batchA = await request(app)
      .post(`/api/teams/${teamAId}/departments/batch`)
      .set('Authorization', `Bearer ${signupA.body.accessToken}`)
      .send({
        departments: [
          { name: 'Ikeja Branch', category: 'Branches' },
          { name: 'Cashiers', category: 'Departments' },
        ],
      });
    expect(batchA.status).toBe(201);

    const batchB = await request(app)
      .post(`/api/teams/${teamBId}/departments/batch`)
      .set('Authorization', `Bearer ${signupB.body.accessToken}`)
      .send({
        departments: [{ name: 'Cardiology Secret', category: 'Departments' }],
      });
    expect(batchB.status).toBe(201);

    // Verify PostgreSQL persisted rows directly via Kysely & enforces Row-Level Security without WHERE clause
    const rlsVisibleToA = await withTenantTransaction(teamAId, (trx) =>
      trx.selectFrom('departments').select(['team_id', 'name']).execute()
    );
    expect(rlsVisibleToA.length).toBeGreaterThanOrEqual(2);
    expect(rlsVisibleToA.every((row) => row.team_id === teamAId)).toBe(true);
    expect(rlsVisibleToA.some((row) => row.name === 'Cardiology Secret')).toBe(false);

    // Cleanup test tenants
    await primaryDb.deleteFrom('teams').where('id', 'in', [teamAId, teamBId]).execute();
  });
});
