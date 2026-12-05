import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { createDisposableSuiteHarness } from './support/disposable-suite-lifecycle.js';

const { Pool } = pg;

describe('Stage 3.2 Migration 1 - workplaces core entity', () => {
  const harness = createDisposableSuiteHarness({
    suiteKey: 'workplaces',
    tempDbPrefix: 'rota_test_wp',
  });
  let tempPool: pg.Pool | undefined;

  function requireDb(): pg.Pool {
    tempPool = harness.requireDb();
    return tempPool;
  }

  async function withTenantTx<T>(
    teamId: string,
    fn: (client: pg.PoolClient) => Promise<T>
  ): Promise<T> {
    const pool = requireDb();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [teamId]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    await harness.setup(expect.getState().testPath);
    tempPool = harness.requireDb();
  }, 180000);

  afterAll(async () => {
    tempPool = undefined;
    await harness.teardown();
  }, 120000);

  it('has no applied 012_payment_billing.sql record in target dev DB and creates 012 workplaces migration file', async () => {
    const migrationPath = path.resolve(process.cwd(), 'src/db/migrations/012_workplaces_core_entities.sql');
    expect(fs.existsSync(migrationPath)).toBe(true);
    requireDb();
    const bootstrapPool = new Pool({
      connectionString: harness.getBaseUrl(),
      max: 1,
      connectionTimeoutMillis: 3000,
    });
    try {
      const res = await bootstrapPool.query(
        `SELECT version FROM schema_migrations WHERE version = '012_payment_billing.sql'`
      ).catch(() => ({ rows: [] as any[] }));
      expect(res.rows).toHaveLength(0);
    } finally {
      await bootstrapPool.end().catch(() => {});
    }
  });

  it('applies migration 012 and enforces RLS/FORCE RLS on workplaces', async () => {
    requireDb();
    const mig = await tempPool.query(
      `SELECT version FROM schema_migrations WHERE version = '012_workplaces_core_entities.sql'`
    );
    expect(mig.rowCount).toBe(1);

    const rls = await tempPool.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'workplaces'`
    );
    expect(rls.rowCount).toBe(1);
    expect(rls.rows[0].relrowsecurity).toBe(true);
    expect(rls.rows[0].relforcerowsecurity).toBe(true);

    const pol = await tempPool.query(
      `SELECT polname, pg_get_expr(polqual, polrelid) AS using_expr, pg_get_expr(polwithcheck, polrelid) AS check_expr
       FROM pg_policy WHERE polrelid = 'workplaces'::regclass`
    );
    expect(pol.rows.some((r: any) => r.polname === 'rota_tenant_isolation')).toBe(true);
    const policy = pol.rows.find((r: any) => r.polname === 'rota_tenant_isolation');
    expect(String(policy.using_expr)).toContain('app.current_tenant_id');
    expect(String(policy.check_expr)).toContain('app.current_tenant_id');
  });

  it('enforces required constraints, indexes, and FKs', async () => {
    requireDb();
    const cols = await tempPool.query(
      `SELECT column_name, is_nullable, column_default
       FROM information_schema.columns WHERE table_name = 'workplaces'`
    );
    const names = cols.rows.map((r: any) => r.column_name);
    expect(names).toEqual(expect.arrayContaining([
      'id','team_id','name','name_normalized','status','created_at','updated_at','created_by','updated_by','deactivated_at','deactivated_by'
    ]));

    const constraints = await tempPool.query(
      `SELECT conname, pg_get_constraintdef(oid) AS def
       FROM pg_constraint WHERE conrelid = 'workplaces'::regclass`
    );
    const defs = constraints.rows.map((r: any) => `${r.conname} ${r.def}`);
    expect(defs.some((d: string) => d.includes('UNIQUE (team_id, name_normalized)'))).toBe(true);
    expect(defs.some((d: string) => d.includes('uq_workplaces_id_team_id') || (d.includes('UNIQUE (id, team_id)')))).toBe(true);
    expect(defs.some((d: string) => d.includes('chk_workplaces_status'))).toBe(true);
    expect(defs.some((d: string) => d.includes('chk_workplaces_name_nonempty'))).toBe(true);
    expect(defs.some((d: string) => d.includes('chk_workplaces_name_normalized'))).toBe(true);
    expect(defs.some((d: string) => d.includes('FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE RESTRICT'))).toBe(true);

    const idx = await tempPool.query(`SELECT indexname FROM pg_indexes WHERE tablename = 'workplaces'`);
    const idxNames = idx.rows.map((r: any) => r.indexname);
    expect(idxNames).toEqual(expect.arrayContaining(['idx_workplaces_team_status', 'idx_workplaces_team_created_at']));
  });

  it('enforces trimmed case-insensitive uniqueness and rejects inconsistent name_normalized', async () => {
    const pool = requireDb();
    const teamA = crypto.randomUUID();
    const teamB = crypto.randomUUID();
    await pool.query(`INSERT INTO teams (id, name, invite_code) VALUES ($1,'Team A','TA'),($2,'Team B','TB')`, [teamA, teamB]);

    await withTenantTx(teamA, (c) =>
      c.query(
        `INSERT INTO workplaces (id, team_id, name, name_normalized) VALUES ($1,$2,$3,$4)`,
        [crypto.randomUUID(), teamA, 'Ward A', 'ward a']
      )
    );

    await expect(
      withTenantTx(teamA, (c) =>
        c.query(
          `INSERT INTO workplaces (id, team_id, name, name_normalized) VALUES ($1,$2,$3,$4)`,
          [crypto.randomUUID(), teamA, ' ward a ', 'ward a']
        )
      )
    ).rejects.toMatchObject({ code: '23505' });

    // same normalized name in different org is allowed
    await expect(
      withTenantTx(teamB, (c) =>
        c.query(
          `INSERT INTO workplaces (id, team_id, name, name_normalized) VALUES ($1,$2,$3,$4)`,
          [crypto.randomUUID(), teamB, 'Ward A', 'ward a']
        )
      )
    ).resolves.toBeDefined();

    // inconsistent name_normalized is rejected by CHECK
    await expect(
      withTenantTx(teamA, (c) =>
        c.query(
          `INSERT INTO workplaces (id, team_id, name, name_normalized) VALUES ($1,$2,$3,$4)`,
          [crypto.randomUUID(), teamA, 'Ward B', 'WARD B']
        )
      )
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('enforces RESTRICT on team deletion and supports ACTIVE/INACTIVE lifecycle metadata', async () => {
    const pool = requireDb();
    const teamId = crypto.randomUUID();
    const wpId = crypto.randomUUID();
    await pool.query(`INSERT INTO teams (id, name, invite_code) VALUES ($1,'Team C','TC')`, [teamId]);
    await withTenantTx(teamId, (c) =>
      c.query(
        `INSERT INTO workplaces (id, team_id, name, name_normalized, status) VALUES ($1,$2,'Clinic','clinic','ACTIVE')`,
        [wpId, teamId]
      )
    );
    await expect(pool.query(`DELETE FROM teams WHERE id = $1`, [teamId])).rejects.toMatchObject({ code: '23503' });

    await expect(
      withTenantTx(teamId, (c) =>
        c.query(
          `UPDATE workplaces SET status='INACTIVE', deactivated_at=NOW(), deactivated_by=NULL, updated_at=NOW() WHERE id=$1`,
          [wpId]
        )
      )
    ).resolves.toBeDefined();
    const row = await withTenantTx(teamId, (c) =>
      c.query(`SELECT status, deactivated_at FROM workplaces WHERE id=$1`, [wpId])
    );
    expect(row.rows[0].status).toBe('INACTIVE');
    expect(row.rows[0].deactivated_at).toBeTruthy();

    await expect(
      withTenantTx(teamId, (c) =>
        c.query(`UPDATE workplaces SET status='BOGUS' WHERE id=$1`, [wpId])
      )
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('enforces tenant isolation and fail-closed RLS for non-bypass app role', async () => {
    const pool = requireDb();
    const teamA = crypto.randomUUID();
    const teamB = crypto.randomUUID();
    const wpA = crypto.randomUUID();
    const wpB = crypto.randomUUID();
    await pool.query(`INSERT INTO teams (id, name, invite_code) VALUES ($1,'Team D','TD'),($2,'Team E','TE')`, [teamA, teamB]);
    await withTenantTx(teamA, (c) =>
      c.query(
        `INSERT INTO workplaces (id, team_id, name, name_normalized) VALUES ($1,$2,'A1','a1')`,
        [wpA, teamA]
      )
    );
    await withTenantTx(teamB, (c) =>
      c.query(
        `INSERT INTO workplaces (id, team_id, name, name_normalized) VALUES ($1,$2,'B1','b1')`,
        [wpB, teamB]
      )
    );

    // Verify role attributes: app roles cannot bypass RLS
    const role = await tempPool.query(
      `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('rota_app','rota_app_user') ORDER BY rolname`
    );
    expect(role.rows.map((r: any) => r.rolname).sort()).toEqual(['rota_app', 'rota_app_user']);
    for (const r of role.rows) {
      expect(r.rolsuper).toBe(false);
      expect(r.rolbypassrls).toBe(false);
    }

    // Simulate non-bypass app role via SET ROLE (does not change cluster state)
    const c = await tempPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL ROLE rota_app_user`);
      await c.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [teamA]);
      const visible = await c.query(`SELECT id, team_id FROM workplaces ORDER BY id`);
      expect(visible.rows).toHaveLength(1);
      expect(visible.rows[0].team_id).toBe(teamA);

      // same-tenant insert and update allowed under correct tenant context
      const wpA2 = crypto.randomUUID();
      await expect(c.query(
        `INSERT INTO workplaces (id, team_id, name, name_normalized) VALUES ($1,$2,'A2','a2')`,
        [wpA2, teamA]
      )).resolves.toBeDefined();
      await expect(c.query(
        `UPDATE workplaces SET name=$1, name_normalized=$2, updated_at=NOW() WHERE id=$3`,
        ['A2 Updated', 'a2 updated', wpA2]
      )).resolves.toBeDefined();
      const updated = await c.query(`SELECT name, name_normalized FROM workplaces WHERE id=$1`, [wpA2]);
      expect(updated.rows[0]).toMatchObject({ name: 'A2 Updated', name_normalized: 'a2 updated' });

      // cross-tenant insert rejected
      await expect(c.query(
        `INSERT INTO workplaces (id, team_id, name, name_normalized) VALUES ($1,$2,'Cross','cross')`,
        [crypto.randomUUID(), teamB]
      )).rejects.toThrow();
      await c.query('ROLLBACK');

      await c.query('BEGIN');
      await c.query(`SET LOCAL ROLE rota_app_user`);
      await c.query(`SELECT set_config('app.current_tenant_id', '', true)`);
      const emptyTenant = await c.query(`SELECT id FROM workplaces`);
      expect(emptyTenant.rows).toHaveLength(0);
      await expect(c.query(
        `INSERT INTO workplaces (id, team_id, name, name_normalized) VALUES ($1,$2,'NoTenant','notenant')`,
        [crypto.randomUUID(), teamA]
      )).rejects.toThrow();
      await c.query('ROLLBACK');

      await c.query('BEGIN');
      await c.query(`SET LOCAL ROLE rota_app_user`);
      // missing tenant setting (default) - fail closed
      const missingTenant = await c.query(`SELECT id FROM workplaces`);
      expect(missingTenant.rows).toHaveLength(0);
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
  });
});
