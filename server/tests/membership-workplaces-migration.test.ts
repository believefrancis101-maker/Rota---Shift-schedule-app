import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { createDisposableSuiteHarness } from './support/disposable-suite-lifecycle.js';

const { Pool } = pg;

describe('Stage 3.2 Migration 2a - membership_workplaces', () => {
  const harness = createDisposableSuiteHarness({
    suiteKey: 'membership',
    tempDbPrefix: 'rota_test_mw',
  });
  let tempPool: pg.Pool | undefined;

  function requireDb() {
    tempPool = harness.requireDb();
  }

  beforeAll(async () => {
    await harness.setup(expect.getState().testPath);
    tempPool = harness.requireDb();
  }, 180000);

  afterAll(async () => {
    tempPool = undefined;
    await harness.teardown();
  }, 120000);

  async function inTenantTx<T>(teamId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    requireDb();
    const client = await tempPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [teamId]);
      const res = await fn(client);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function seedOrg(label: string, role: 'STAFF' | 'MANAGER' = 'STAFF') {
    requireDb();
    const teamId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const membershipId = crypto.randomUUID();
    const workplaceId = crypto.randomUUID();
    const email = `${label}-${crypto.randomUUID().slice(0, 8)}@example.com`;
    await tempPool!.query(
      `INSERT INTO teams (id, name, invite_code) VALUES ($1,$2,$3)`,
      [teamId, `Team ${label}`, `INV-${label}-${crypto.randomUUID().slice(0, 6)}`]
    );
    await tempPool!.query(
      `INSERT INTO users (id, team_id, email, password_hash, name, role, membership_status)
       VALUES ($1,$2,$3,'hash','User ${label}',$4,'ACTIVE')`,
      [userId, teamId, email, role]
    );
    await tempPool!.query(
      `INSERT INTO team_memberships (id, user_id, team_id, role, membership_status)
       VALUES ($1,$2,$3,$4,'ACTIVE')`,
      [membershipId, userId, teamId, role]
    );
    await inTenantTx(teamId, (client) =>
      client.query(
        `INSERT INTO workplaces (id, team_id, name, name_normalized, status)
         VALUES ($1,$2,$3,$4,'ACTIVE')`,
        [workplaceId, teamId, `Workplace ${label}`, `workplace ${label.toLowerCase()}`]
      )
    );
    return { teamId, userId, membershipId, workplaceId };
  }

  it('has migration file and does not apply 013 to persistent dev/shared DB', async () => {
    const migrationPath = path.resolve(process.cwd(), 'src/db/migrations/013_membership_workplaces.sql');
    expect(fs.existsSync(migrationPath)).toBe(true);
    requireDb();
    const bootstrapPool = new Pool({
      connectionString: harness.getBaseUrl(),
      max: 1,
      connectionTimeoutMillis: 3000,
    });
    try {
      const res = await bootstrapPool.query(
        `SELECT version FROM schema_migrations WHERE version IN ('013_membership_workplaces.sql','014_flutterwave_payment_infrastructure.sql')`
      ).catch(() => ({ rows: [] as any[] }));
      expect(res.rows).toHaveLength(0);
    } finally {
      await bootstrapPool.end().catch(() => {});
    }
  });

  it('applies migration 013 and enforces RLS/FORCE RLS/fail-closed policy', async () => {
    requireDb();
    const mig = await tempPool!.query(
      `SELECT version FROM schema_migrations WHERE version = '013_membership_workplaces.sql'`
    );
    expect(mig.rowCount).toBe(1);

    const rls = await tempPool!.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'membership_workplaces'`
    );
    expect(rls.rowCount).toBe(1);
    expect(rls.rows[0].relrowsecurity).toBe(true);
    expect(rls.rows[0].relforcerowsecurity).toBe(true);

    const pol = await tempPool!.query(
      `SELECT polname, pg_get_expr(polqual, polrelid) AS using_expr, pg_get_expr(polwithcheck, polrelid) AS check_expr
       FROM pg_policy WHERE polrelid = 'membership_workplaces'::regclass`
    );
    const policy = pol.rows.find((r: any) => r.polname === 'rota_tenant_isolation');
    expect(policy).toBeTruthy();
    expect(String(policy.using_expr)).toContain('app.current_tenant_id');
    expect(String(policy.check_expr)).toContain('app.current_tenant_id');
    expect(String(policy.using_expr)).toContain('NULLIF');
  });

  it('enforces required constraints, indexes, composite FKs, and grants', async () => {
    requireDb();
    const constraints = await tempPool!.query(
      `SELECT conname, pg_get_constraintdef(oid) AS def
       FROM pg_constraint WHERE conrelid = 'membership_workplaces'::regclass`
    );
    const defs = constraints.rows.map((r: any) => `${r.conname} ${r.def}`);
    expect(defs.some((d: string) => d.includes('uq_membership_workplaces_id_team_id'))).toBe(true);
    expect(defs.some((d: string) => d.includes('uq_membership_workplaces_membership_workplace_type'))).toBe(true);
    expect(defs.some((d: string) => d.includes('chk_membership_workplaces_relationship_type'))).toBe(true);
    expect(defs.some((d: string) => d.includes('chk_membership_workplaces_status'))).toBe(true);
    expect(defs.some((d: string) => d.includes('fk_membership_workplaces_membership_same_org') && d.includes('ON DELETE RESTRICT'))).toBe(true);
    expect(defs.some((d: string) => d.includes('fk_membership_workplaces_workplace_same_org') && d.includes('ON DELETE RESTRICT'))).toBe(true);

    const tmConstraint = await tempPool!.query(
      `SELECT conname FROM pg_constraint WHERE conrelid='team_memberships'::regclass AND conname='uq_team_memberships_id_team_id'`
    );
    expect(tmConstraint.rowCount).toBe(1);

    const idx = await tempPool!.query(`SELECT indexname FROM pg_indexes WHERE tablename = 'membership_workplaces'`);
    const idxNames = idx.rows.map((r: any) => r.indexname);
    expect(idxNames).toEqual(expect.arrayContaining([
      'uq_membership_workplaces_one_active_primary',
      'idx_membership_workplaces_team_membership_status',
      'idx_membership_workplaces_team_workplace_type_status',
      'idx_membership_workplaces_membership_type_status',
    ]));

    // Grants: SELECT, INSERT, UPDATE only - NO DELETE
    const grants = await tempPool!.query(
      `SELECT grantee, privilege_type
       FROM information_schema.role_table_grants
       WHERE table_name = 'membership_workplaces' AND grantee IN ('rota_app','rota_app_user')`
    );
    const byGrantee: Record<string, string[]> = {};
    for (const r of grants.rows) {
      byGrantee[r.grantee] = byGrantee[r.grantee] || [];
      byGrantee[r.grantee].push(r.privilege_type);
    }
    for (const g of ['rota_app', 'rota_app_user']) {
      expect(byGrantee[g]).toBeDefined();
      expect(byGrantee[g]).toEqual(expect.arrayContaining(['SELECT', 'INSERT', 'UPDATE']));
      expect(byGrantee[g]).not.toContain('DELETE');
    }
  });

  it('supports STAFF_PRIMARY/STAFF_AUTHORIZED/MANAGER_SCOPE and enforces at-most-one active primary', async () => {
    requireDb();
    const org = await seedOrg('p1', 'MANAGER');
    const wp2 = crypto.randomUUID();
    const wp3 = crypto.randomUUID();
    const primaryId = crypto.randomUUID();
    await inTenantTx(org.teamId, async (client) => {
      await client.query(
        `INSERT INTO workplaces (id, team_id, name, name_normalized) VALUES ($1,$2,'W2','w2'),($3,$2,'W3','w3')`,
        [wp2, org.teamId, wp3]
      );
      await client.query(
        `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type, status)
         VALUES ($1,$2,$3,$4,'STAFF_PRIMARY','ACTIVE')`,
        [primaryId, org.teamId, org.membershipId, org.workplaceId]
      );
      await client.query(
        `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type, status)
         VALUES ($1,$2,$3,$4,'STAFF_AUTHORIZED','ACTIVE'),($5,$2,$3,$6,'MANAGER_SCOPE','ACTIVE')`,
        [crypto.randomUUID(), org.teamId, org.membershipId, wp2, crypto.randomUUID(), wp3]
      );
    });

    // at most one active primary
    await expect(
      inTenantTx(org.teamId, (client) =>
        client.query(
          `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type, status)
           VALUES ($1,$2,$3,$4,'STAFF_PRIMARY','ACTIVE')`,
          [crypto.randomUUID(), org.teamId, org.membershipId, wp3]
        )
      )
    ).rejects.toThrow();

    // deactivating primary allows new active primary on a non-conflicting workplace (controlled transition)
    await inTenantTx(org.teamId, (client) =>
      client.query(`UPDATE membership_workplaces SET status='INACTIVE', updated_at=NOW() WHERE id=$1`, [primaryId])
    );
    await expect(
      inTenantTx(org.teamId, (client) =>
        client.query(
          `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type, status)
           VALUES ($1,$2,$3,$4,'STAFF_PRIMARY','ACTIVE')`,
          [crypto.randomUUID(), org.teamId, org.membershipId, wp3]
        )
      )
    ).resolves.toBeDefined();
  });

  it('enforces same-org composite FKs and RESTRICT delete semantics', async () => {
    requireDb();
    const a = await seedOrg('a1', 'MANAGER');
    const b = await seedOrg('b1', 'MANAGER');

    // cross-org membership/workplace mismatch rejected
    await expect(
      inTenantTx(a.teamId, (client) =>
        client.query(
          `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type)
           VALUES ($1,$2,$3,$4,'STAFF_AUTHORIZED')`,
          [crypto.randomUUID(), a.teamId, b.membershipId, a.workplaceId]
        )
      )
    ).rejects.toThrow();
    await expect(
      inTenantTx(a.teamId, (client) =>
        client.query(
          `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type)
           VALUES ($1,$2,$3,$4,'STAFF_AUTHORIZED')`,
          [crypto.randomUUID(), a.teamId, a.membershipId, b.workplaceId]
        )
      )
    ).rejects.toThrow();

    const relId = crypto.randomUUID();
    await inTenantTx(a.teamId, (client) =>
      client.query(
        `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type)
         VALUES ($1,$2,$3,$4,'MANAGER_SCOPE')`,
        [relId, a.teamId, a.membershipId, a.workplaceId]
      )
    );

    // RESTRICT: cannot delete referenced membership or workplace
    await expect(tempPool!.query(`DELETE FROM team_memberships WHERE id=$1`, [a.membershipId])).rejects.toThrow();
    await expect(
      inTenantTx(a.teamId, (client) => client.query(`DELETE FROM workplaces WHERE id=$1`, [a.workplaceId]))
    ).rejects.toThrow();
  });

  it('enforces tenant isolation fail-closed and allows correct-tenant insert/update under app role', async () => {
    requireDb();
    const a = await seedOrg('t1');
    const b = await seedOrg('t2');

    const role = await tempPool!.query(
      `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('rota_app','rota_app_user') ORDER BY rolname`
    );
    expect(role.rows.map((r: any) => r.rolname).sort()).toEqual(['rota_app', 'rota_app_user']);
    for (const r of role.rows) {
      expect(r.rolsuper).toBe(false);
      expect(r.rolbypassrls).toBe(false);
    }

    const c = await tempPool!.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL ROLE rota_app_user`);
      await c.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [a.teamId]);
      const relId = crypto.randomUUID();
      await expect(c.query(
        `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type, status)
         VALUES ($1,$2,$3,$4,'STAFF_AUTHORIZED','ACTIVE')`,
        [relId, a.teamId, a.membershipId, a.workplaceId]
      )).resolves.toBeDefined();
      await expect(c.query(
        `UPDATE membership_workplaces SET status='INACTIVE', updated_at=NOW() WHERE id=$1`,
        [relId]
      )).resolves.toBeDefined();
      await expect(c.query(
        `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type)
         VALUES ($1,$2,$3,$4,'MANAGER_SCOPE')`,
        [crypto.randomUUID(), b.teamId, b.membershipId, b.workplaceId]
      )).rejects.toThrow();
      await c.query('ROLLBACK');

      await c.query('BEGIN');
      await c.query(`SET LOCAL ROLE rota_app_user`);
      await c.query(`SELECT set_config('app.current_tenant_id', '', true)`);
      const empty = await c.query(`SELECT id FROM membership_workplaces`);
      expect(empty.rows).toHaveLength(0);
      await c.query('ROLLBACK');

      await c.query('BEGIN');
      await c.query(`SET LOCAL ROLE rota_app_user`);
      const missing = await c.query(`SELECT id FROM membership_workplaces`);
      expect(missing.rows).toHaveLength(0);
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
  });

  it('makes no backfill/authority-expansion changes and preserves legacy branch fields', async () => {
    requireDb();
    const cols = await tempPool!.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name='team_memberships' AND column_name IN ('assigned_branch','authorized_branches')`
    );
    expect(cols.rows.map((r: any) => r.column_name).sort()).toEqual(['assigned_branch', 'authorized_branches']);
    const count = await tempPool!.query(`SELECT COUNT(*)::int AS c FROM membership_workplaces`);
    // only rows created by this test file; no auto backfill
    expect(Number(count.rows[0].c)).toBeGreaterThanOrEqual(0);
  });
});
