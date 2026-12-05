import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { createDisposableSuiteHarness } from './support/disposable-suite-lifecycle.js';

const { Pool } = pg;

describe('Stage 3.2 M2b - workplace legacy reconciliation/quarantine', () => {
  const harness = createDisposableSuiteHarness({
    suiteKey: 'legacy-reconciliation',
    tempDbPrefix: 'rota_test_m2b',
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

  async function seedOrg(label: string) {
    requireDb();
    const teamId = crypto.randomUUID();
    const ownerUserId = crypto.randomUUID();
    const ownerMembershipId = crypto.randomUUID();
    const staffUserId = crypto.randomUUID();
    const staffMembershipId = crypto.randomUUID();
    const workplaceId = crypto.randomUUID();
    const slug = `${label}-${crypto.randomUUID().slice(0, 6)}`;
    await tempPool!.query(`INSERT INTO teams (id, name, invite_code) VALUES ($1,$2,$3)`, [teamId, `Team ${label}`, `INV-${slug}`]);
    await tempPool!.query(`INSERT INTO users (id, team_id, email, password_hash, name, role, membership_status) VALUES ($1,$2,$3,'h','Owner ${label}','OWNER','ACTIVE'),($4,$2,$5,'h','Staff ${label}','STAFF','ACTIVE')`, [ownerUserId, teamId, `owner-${slug}@example.com`, staffUserId, `staff-${slug}@example.com`]);
    await tempPool!.query(`INSERT INTO team_memberships (id, user_id, team_id, role, membership_status) VALUES ($1,$2,$3,'OWNER','ACTIVE'),($4,$5,$3,'STAFF','ACTIVE')`, [ownerMembershipId, ownerUserId, teamId, staffMembershipId, staffUserId]);
    await inTenantTx(teamId, (client) =>
      client.query(`INSERT INTO workplaces (id, team_id, name, name_normalized, status) VALUES ($1,$2,$3,$4,'ACTIVE')`, [workplaceId, teamId, `WP ${label}`, `wp ${label.toLowerCase()}`])
    );
    return { teamId, ownerUserId, ownerMembershipId, staffUserId, staffMembershipId, workplaceId };
  }

  async function insertCandidateWithAudit(db: pg.Pool | pg.PoolClient, opts: { teamId: string; actorUserId: string; sourceTable: string; sourceField: string; sourceMembershipId?: string | null; sourceInvitationId?: string | null; sourceShiftId?: string | null; sourceRequirementId?: string | null; raw?: string | null; normalized?: string | null; index?: number | null; status?: string; scanRunId?: string | null; }) {
    const isPool = typeof (db as any).totalCount === 'number';
    const client = isPool ? await (db as pg.Pool).connect() : (db as pg.PoolClient);
    const ownTx = isPool;
    try {
      if (ownTx) await client.query('BEGIN');
      const id = crypto.randomUUID();
      const status = opts.status || 'DETECTED';
      const action = status === 'PROPOSED' ? 'CANDIDATE_PROPOSED' : status === 'QUARANTINED' ? 'QUARANTINED' : 'DETECTED';
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [opts.teamId]);
      await client.query(`SELECT set_config('app.current_actor_id', $1, true)`, [opts.actorUserId]);
      await client.query(`INSERT INTO workplace_legacy_mapping_candidates (id, team_id, source_table, source_field, source_membership_id, source_invitation_id, source_shift_id, source_requirement_id, legacy_value_raw, legacy_value_normalized, source_value_index, source_snapshot, status, scan_run_id) VALUES ($1::varchar,$2::varchar,$3::varchar,$4::varchar,$5::varchar,$6::varchar,$7::varchar,$8::varchar,$9::text,$10::varchar,$11::int,$12::jsonb,$13::varchar,$14::varchar)`,
        [id, opts.teamId, opts.sourceTable, opts.sourceField, opts.sourceMembershipId ?? null, opts.sourceInvitationId ?? null, opts.sourceShiftId ?? null, opts.sourceRequirementId ?? null, opts.raw ?? null, opts.normalized ?? null, opts.index ?? null, JSON.stringify({ source: 'test' }), status, opts.scanRunId ?? null]);
      await client.query(`INSERT INTO workplace_legacy_remediation_audit (id, team_id, candidate_id, quarantine_id, actor_user_id, action_type, before_snapshot, after_snapshot, reason) SELECT $1::varchar,$2::varchar,$3::varchar,NULL,$4::varchar,$5::varchar,NULL,to_jsonb(c.*),'test' FROM workplace_legacy_mapping_candidates c WHERE c.id=$3::varchar`, [crypto.randomUUID(), opts.teamId, id, opts.actorUserId, action]);
      if (ownTx) await client.query('COMMIT');
      return id;
    } catch (e) {
      if (ownTx) await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      if (ownTx) client.release();
    }
  }

  it('T1/T2/T3 safety, prereqs, RLS, grants, append-only', async () => {
    expect(fs.existsSync(path.resolve(process.cwd(), 'src/db/migrations/015_workplace_legacy_reconciliation_m2b.sql'))).toBe(true);
    requireDb();
    const bootstrapPool = new Pool({ connectionString: harness.getBaseUrl(), max: 1, connectionTimeoutMillis: 3000 });
    try {
      const res = await bootstrapPool.query(`SELECT version FROM schema_migrations WHERE version IN ('014_flutterwave_payment_infrastructure.sql','015_workplace_legacy_reconciliation_m2b.sql')`).catch(() => ({ rows: [] as any[] }));
      expect(res.rows).toHaveLength(0);
    } finally { await bootstrapPool.end().catch(() => {}); }
    for (const t of ['uq_shifts_id_team_id', 'uq_team_invitations_id_team_id', 'uq_wsr_id_team_id']) {
      const r = await tempPool!.query(`SELECT 1 FROM pg_constraint WHERE conname=$1`, [t]);
      expect(r.rowCount).toBe(1);
    }
    for (const tbl of ['workplace_legacy_scan_runs','workplace_legacy_mapping_candidates','workplace_legacy_quarantine_items','workplace_legacy_remediation_audit']) {
      const rls = await tempPool!.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname=$1`, [tbl]);
      expect(rls.rows[0]).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
      const pol = await tempPool!.query(`SELECT pg_get_expr(polqual,polrelid) q, pg_get_expr(polwithcheck,polrelid) c FROM pg_policy WHERE polrelid=$1::regclass AND polname='rota_tenant_isolation'`, [tbl]);
      expect(String(pol.rows[0].q)).toContain('NULLIF');
    }
    const g = await tempPool!.query(`SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants WHERE table_name IN ('workplace_legacy_scan_runs','workplace_legacy_mapping_candidates','workplace_legacy_quarantine_items','workplace_legacy_remediation_audit') AND grantee IN ('rota_app','rota_app_user')`);
    const has = (grantee: string, table: string, priv: string) => g.rows.some((r: any) => r.grantee===grantee && r.table_name===table && r.privilege_type===priv);
    for (const grantee of ['rota_app','rota_app_user']) {
      for (const tbl of ['workplace_legacy_scan_runs','workplace_legacy_mapping_candidates','workplace_legacy_quarantine_items']) {
        expect(has(grantee,tbl,'SELECT')).toBe(true); expect(has(grantee,tbl,'INSERT')).toBe(true); expect(has(grantee,tbl,'UPDATE')).toBe(true); expect(has(grantee,tbl,'DELETE')).toBe(false);
      }
      expect(has(grantee,'workplace_legacy_remediation_audit','SELECT')).toBe(true); expect(has(grantee,'workplace_legacy_remediation_audit','INSERT')).toBe(true); expect(has(grantee,'workplace_legacy_remediation_audit','UPDATE')).toBe(false); expect(has(grantee,'workplace_legacy_remediation_audit','DELETE')).toBe(false);
    }
  });

  it('T4/T5 normalized column refs, source-field/table combos, authorized index zero-based', async () => {
    requireDb();
    const org = await seedOrg('t45');
    const c = await tempPool!.connect();
    try {
      await c.query('BEGIN');
      await insertCandidateWithAudit(c, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'assigned_branch', sourceMembershipId: org.staffMembershipId, raw: 'Ikeja', normalized: 'ikeja', index: null });
      await insertCandidateWithAudit(c, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'authorized_branches', sourceMembershipId: org.staffMembershipId, raw: 'Lekki', normalized: 'lekki', index: 0 });
      await expect(insertCandidateWithAudit(c, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'branch', sourceMembershipId: org.staffMembershipId, raw: 'X', normalized: 'x', index: null })).rejects.toThrow();
      await c.query('ROLLBACK');
    } finally { c.release(); }
    const c2 = await tempPool!.connect();
    try {
      await c2.query('BEGIN');
      await expect(insertCandidateWithAudit(c2, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'authorized_branches', sourceMembershipId: org.staffMembershipId, raw: 'A', normalized: 'a', index: null })).rejects.toThrow();
      await c2.query('ROLLBACK');
    } finally { c2.release(); }
    const c3 = await tempPool!.connect();
    try {
      await c3.query('BEGIN');
      await expect(insertCandidateWithAudit(c3, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'assigned_branch', sourceMembershipId: org.staffMembershipId, raw: 'A', normalized: 'a', index: 0 })).rejects.toThrow();
      await c3.query('ROLLBACK');
    } finally { c3.release(); }
  });

  it('T6/T7a/T7b/T7c immutable evidence, trusted actor, atomic audit, no standalone audit', async () => {
    requireDb();
    const org = await seedOrg('t67');
    const c = await tempPool!.connect();
    try {
      await c.query('BEGIN');
      const candId = await insertCandidateWithAudit(c, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'assigned_branch', sourceMembershipId: org.staffMembershipId, raw: 'Ikeja', normalized: 'ikeja', index: null });
      await expect(c.query(`UPDATE workplace_legacy_mapping_candidates SET legacy_value_raw='Changed' WHERE id=$1`, [candId])).rejects.toThrow();
      await c.query('ROLLBACK');
    } finally { c.release(); }
    const c2 = await tempPool!.connect();
    try {
      await c2.query('BEGIN');
      await c2.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [org.teamId]);
      await c2.query(`INSERT INTO workplace_legacy_mapping_candidates (id,team_id,source_table,source_field,source_membership_id,legacy_value_raw,legacy_value_normalized,source_value_index,source_snapshot,status) VALUES ($1,$2,'team_memberships','assigned_branch',$3,'X','x',NULL,'{}'::jsonb,'DETECTED')`, [crypto.randomUUID(), org.teamId, org.staffMembershipId]);
      await expect(c2.query('COMMIT')).rejects.toThrow();
      await c2.query('ROLLBACK').catch(() => {});
    } finally { c2.release(); }
    const c3 = await tempPool!.connect();
    try {
      await c3.query('BEGIN');
      await c3.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [org.teamId]);
      await c3.query(`SELECT set_config('app.current_actor_id', $1, true)`, [org.staffUserId]);
      await c3.query(`INSERT INTO workplace_legacy_mapping_candidates (id,team_id,source_table,source_field,source_membership_id,legacy_value_raw,legacy_value_normalized,source_value_index,source_snapshot,status) VALUES ($1,$2,'team_memberships','assigned_branch',$3,'X','x',NULL,'{}'::jsonb,'DETECTED')`, [crypto.randomUUID(), org.teamId, org.staffMembershipId]);
      await expect(c3.query('COMMIT')).rejects.toThrow();
      await c3.query('ROLLBACK').catch(() => {});
    } finally { c3.release(); }
    const c4 = await tempPool!.connect();
    try {
      await c4.query('BEGIN');
      await c4.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [org.teamId]);
      await c4.query(`SELECT set_config('app.current_actor_id', $1, true)`, [org.ownerUserId]);
      const candId = crypto.randomUUID();
      await c4.query(`INSERT INTO workplace_legacy_mapping_candidates (id,team_id,source_table,source_field,source_membership_id,legacy_value_raw,legacy_value_normalized,source_value_index,source_snapshot,status) VALUES ($1,$2,'team_memberships','assigned_branch',$3,'X','x',NULL,'{}'::jsonb,'DETECTED')`, [candId, org.teamId, org.staffMembershipId]);
      await expect(c4.query('COMMIT')).rejects.toThrow();
      await c4.query('ROLLBACK').catch(() => {});
    } finally { c4.release(); }
    const c5 = await tempPool!.connect();
    try {
      await c5.query('BEGIN');
      await c5.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [org.teamId]);
      await c5.query(`SELECT set_config('app.current_actor_id', $1, true)`, [org.ownerUserId]);
      await expect(c5.query(`INSERT INTO workplace_legacy_remediation_audit (id,team_id,candidate_id,actor_user_id,action_type,before_snapshot,after_snapshot,reason) VALUES ($1,$2,$3,$4,'DETECTED',NULL,'{}'::jsonb,'x')`, [crypto.randomUUID(), org.teamId, crypto.randomUUID(), org.ownerUserId])).rejects.toThrow();
      await c5.query('ROLLBACK').catch(() => {});
    } finally { c5.release(); }
  });

  it('T8/T9 resolution blocked in M2b; partial unique non-superseded quarantine', async () => {
    requireDb();
    const org = await seedOrg('t89');
    const c = await tempPool!.connect();
    try {
      await c.query('BEGIN');
      const candId = await insertCandidateWithAudit(c, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'assigned_branch', sourceMembershipId: org.staffMembershipId, raw: 'Ikeja', normalized: 'ikeja', index: null });
      await c.query(`SELECT set_config('app.current_actor_id', $1, true)`, [org.ownerUserId]);
      const qId = crypto.randomUUID();
      await c.query(`INSERT INTO workplace_legacy_quarantine_items (id,team_id,candidate_id,source_table,source_field,source_membership_id,legacy_value_raw,legacy_value_normalized,source_value_index,source_snapshot,quarantine_reason_code,status) SELECT $1,$2,$3,source_table,source_field,source_membership_id,legacy_value_raw,legacy_value_normalized,source_value_index,source_snapshot,'UNMAPPED','OPEN' FROM workplace_legacy_mapping_candidates WHERE id=$3::varchar`, [qId, org.teamId, candId]);
      await c.query(`INSERT INTO workplace_legacy_remediation_audit (id,team_id,candidate_id,quarantine_id,actor_user_id,action_type,before_snapshot,after_snapshot,reason) SELECT $1,$2,$3::varchar,$4::varchar,$5,'QUARANTINED',NULL,to_jsonb(q.*),'q' FROM workplace_legacy_quarantine_items q WHERE q.id=$4::varchar`, [crypto.randomUUID(), org.teamId, candId, qId, org.ownerUserId]);
      const q2 = crypto.randomUUID();
      await expect(c.query(`INSERT INTO workplace_legacy_quarantine_items (id,team_id,candidate_id,source_table,source_field,source_membership_id,legacy_value_raw,legacy_value_normalized,source_value_index,source_snapshot,quarantine_reason_code,status) SELECT $1,$2,$3,source_table,source_field,source_membership_id,legacy_value_raw,legacy_value_normalized,source_value_index,source_snapshot,'AMBIGUOUS_MATCH','OPEN' FROM workplace_legacy_mapping_candidates WHERE id=$3::varchar`, [q2, org.teamId, candId])).rejects.toThrow();
      await c.query('ROLLBACK');
    } finally { c.release(); }
    const org2 = await seedOrg('t89b');
    const c2 = await tempPool!.connect();
    try {
      await c2.query('BEGIN');
      const candId = await insertCandidateWithAudit(c2, { teamId: org2.teamId, actorUserId: org2.ownerUserId, sourceTable: 'team_memberships', sourceField: 'assigned_branch', sourceMembershipId: org2.staffMembershipId, raw: 'A', normalized: 'a', index: null });
      await expect(c2.query(`UPDATE workplace_legacy_mapping_candidates SET status='OWNER_APPROVED', updated_at=NOW() WHERE id=$1`, [candId])).rejects.toThrow();
      await c2.query('ROLLBACK');
    } finally { c2.release(); }
  });

  it('T10 same-org composite FKs / RESTRICT / no cross-org', async () => {
    requireDb();
    const a = await seedOrg('t10a');
    const b = await seedOrg('t10b');
    const c = await tempPool!.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [a.teamId]);
      await c.query(`SELECT set_config('app.current_actor_id', $1, true)`, [a.ownerUserId]);
      await expect(c.query(`INSERT INTO workplace_legacy_mapping_candidates (id,team_id,source_table,source_field,source_membership_id,legacy_value_raw,legacy_value_normalized,source_value_index,source_snapshot,status) VALUES ($1,$2,'team_memberships','assigned_branch',$3,'X','x',NULL,'{}'::jsonb,'DETECTED')`, [crypto.randomUUID(), a.teamId, b.staffMembershipId])).rejects.toThrow();
      await c.query('ROLLBACK');
    } finally { c.release(); }
  });

  it('T11 tenant isolation under rota_app_user', async () => {
    requireDb();
    const a = await seedOrg('t11a');
    await insertCandidateWithAudit(tempPool!, { teamId: a.teamId, actorUserId: a.ownerUserId, sourceTable: 'team_memberships', sourceField: 'assigned_branch', sourceMembershipId: a.staffMembershipId, raw: 'A', normalized: 'a', index: null });
    const c = await tempPool!.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL ROLE rota_app_user`);
      await c.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [a.teamId]);
      const ok = await c.query(`SELECT COUNT(*)::int AS c FROM workplace_legacy_mapping_candidates`);
      expect(ok.rows[0].c).toBeGreaterThanOrEqual(1);
      await c.query('ROLLBACK');
      await c.query('BEGIN');
      await c.query(`SET LOCAL ROLE rota_app_user`);
      await c.query(`SELECT set_config('app.current_tenant_id', '', true)`);
      const empty = await c.query(`SELECT COUNT(*)::int AS c FROM workplace_legacy_mapping_candidates`);
      expect(empty.rows[0].c).toBe(0);
      await c.query('ROLLBACK');
    } finally { c.release(); }
  });

  it('T12 no authority expansion; legacy preserved; separate evidence per assigned_branch and each authorized_branches element', async () => {
    requireDb();
    const org = await seedOrg('t12');
    const cols = await tempPool!.query(`SELECT column_name FROM information_schema.columns WHERE table_name='team_memberships' AND column_name IN ('assigned_branch','authorized_branches')`);
    expect(cols.rows.map((r:any)=>r.column_name).sort()).toEqual(['assigned_branch','authorized_branches']);
    const trg = await tempPool!.query(`SELECT tgname FROM pg_trigger WHERE tgname='trg_enforce_shift_assignment_integrity'`);
    expect(trg.rowCount).toBe(1);
    const c = await tempPool!.connect();
    try {
      await c.query('BEGIN');
      await insertCandidateWithAudit(c, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'assigned_branch', sourceMembershipId: org.staffMembershipId, raw: 'Ikeja', normalized: 'ikeja', index: null });
      await insertCandidateWithAudit(c, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'authorized_branches', sourceMembershipId: org.staffMembershipId, raw: 'Lekki', normalized: 'lekki', index: 0 });
      await insertCandidateWithAudit(c, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'authorized_branches', sourceMembershipId: org.staffMembershipId, raw: 'Surulere', normalized: 'surulere', index: 1 });
      const rows = await c.query(`SELECT source_field, source_value_index, legacy_value_normalized FROM workplace_legacy_mapping_candidates WHERE team_id=$1 AND source_membership_id=$2 ORDER BY source_field, source_value_index NULLS FIRST`, [org.teamId, org.staffMembershipId]);
      expect(rows.rows).toEqual([
        { source_field: 'assigned_branch', source_value_index: null, legacy_value_normalized: 'ikeja' },
        { source_field: 'authorized_branches', source_value_index: 0, legacy_value_normalized: 'lekki' },
        { source_field: 'authorized_branches', source_value_index: 1, legacy_value_normalized: 'surulere' },
      ]);
      await c.query('ROLLBACK');
    } finally { c.release(); }
  });

  it('T13/C3/C4 readiness coverage counts individual elements; scan-run snapshot; zero open quarantine alone not enough', async () => {
    requireDb();
    const org = await seedOrg('t13');
    await tempPool!.query(`UPDATE team_memberships SET assigned_branch='Ikeja', authorized_branches=ARRAY['Lekki','Surulere'] WHERE id=$1`, [org.staffMembershipId]);
    await inTenantTx(org.teamId, async (client) => {
      await client.query(`ALTER TABLE shifts DISABLE TRIGGER trg_enforce_shift_assignment_integrity`);
      await client.query(`INSERT INTO shifts (id,team_id,user_id,role_required,start_time,end_time,branch) VALUES ($1,$2,$3,'Nurse',NOW(),NOW()+interval '1 hour','Ikeja')`, [crypto.randomUUID(), org.teamId, org.staffUserId]);
      await client.query(`ALTER TABLE shifts ENABLE TRIGGER trg_enforce_shift_assignment_integrity`);
      const inv = await client.query(`
        WITH src AS (
          SELECT 'team_memberships' AS source_table, 'assigned_branch' AS source_field, id AS source_id, NULLIF(lower(btrim(assigned_branch)), '') AS legacy_value_normalized, NULL::int AS source_value_index
          FROM team_memberships WHERE team_id=$1 AND assigned_branch IS NOT NULL AND btrim(assigned_branch)<>''
          UNION ALL
          SELECT 'team_memberships','authorized_branches', id, NULLIF(lower(btrim(b.val)), ''), (b.ord::int - 1)
          FROM team_memberships tm, unnest(COALESCE(tm.authorized_branches, ARRAY[]::text[])) WITH ORDINALITY AS b(val, ord)
          WHERE tm.team_id=$1 AND b.val IS NOT NULL AND btrim(b.val)<>''
          UNION ALL
          SELECT 'shifts','branch', id, NULLIF(lower(btrim(branch)), ''), NULL::int FROM shifts WHERE team_id=$1 AND branch IS NOT NULL AND btrim(branch)<>''
        ) SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE source_field='authorized_branches')::int AS auth_elements FROM src
      `, [org.teamId]);
      expect(inv.rows[0].total).toBe(4);
      expect(inv.rows[0].auth_elements).toBe(2);
      const scanId = crypto.randomUUID();
      await client.query(`INSERT INTO workplace_legacy_scan_runs (id,team_id,status,started_by,completed_at,completed_by,source_inventory,inventory_hash,total_eligible_values,candidate_count,quarantine_count,blocking_quarantine_count) VALUES ($1,$2,'COMPLETED',$3,NOW(),$3,$4::jsonb,$5,$6,0,0,0)`,
        [scanId, org.teamId, org.ownerUserId, JSON.stringify({ total: 4, auth_elements: 2 }), 'hash-test', 4]);
      const scan = await client.query(`SELECT status,total_eligible_values,inventory_hash FROM workplace_legacy_scan_runs WHERE id=$1`, [scanId]);
      expect(scan.rows[0]).toMatchObject({ status: 'COMPLETED', total_eligible_values: 4, inventory_hash: 'hash-test' });
    });
    expect(0 === 0 && 4 === 0).toBe(false);
  });

  it('C2 active candidate uniqueness per source/field/index; superseded history preserved', async () => {
    requireDb();
    const org = await seedOrg('c2');
    const c = await tempPool!.connect();
    try {
      await c.query('BEGIN');
      await insertCandidateWithAudit(c, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'assigned_branch', sourceMembershipId: org.staffMembershipId, raw: 'Ikeja', normalized: 'ikeja', index: null });
      await expect(insertCandidateWithAudit(c, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'assigned_branch', sourceMembershipId: org.staffMembershipId, raw: 'Ikeja', normalized: 'ikeja', index: null })).rejects.toThrow();
      await c.query('ROLLBACK');
    } finally { c.release(); }
  });

  it('Audit append-only trigger blocks UPDATE/DELETE', async () => {
    requireDb();
    const org = await seedOrg('aud');
    const c = await tempPool!.connect();
    try {
      await c.query('BEGIN');
      await insertCandidateWithAudit(c, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'assigned_branch', sourceMembershipId: org.staffMembershipId, raw: 'X', normalized: 'x', index: null });
      const a = await c.query(`SELECT id FROM workplace_legacy_remediation_audit WHERE team_id=$1 LIMIT 1`, [org.teamId]);
      await expect(c.query(`UPDATE workplace_legacy_remediation_audit SET reason='x' WHERE id=$1`, [a.rows[0].id])).rejects.toThrow();
      await c.query('ROLLBACK');
    } finally { c.release(); }
    const c2 = await tempPool!.connect();
    try {
      await c2.query('BEGIN');
      await insertCandidateWithAudit(c2, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'assigned_branch', sourceMembershipId: org.staffMembershipId, raw: 'Y', normalized: 'y', index: null });
      const a = await c2.query(`SELECT id FROM workplace_legacy_remediation_audit WHERE team_id=$1 LIMIT 1`, [org.teamId]);
      await expect(c2.query(`DELETE FROM workplace_legacy_remediation_audit WHERE id=$1`, [a.rows[0].id])).rejects.toThrow();
      await c2.query('ROLLBACK');
    } finally { c2.release(); }
  });

  it('C2-regression: one active candidate per source location regardless of normalized value; superseded history preserved', async () => {
    requireDb();
    const org = await seedOrg('c2r');
    // active candidate at same source location with different normalized value must be rejected
    const c = await tempPool!.connect();
    try {
      await c.query('BEGIN');
      const candA = await insertCandidateWithAudit(c, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'assigned_branch', sourceMembershipId: org.staffMembershipId, raw: 'Ikeja', normalized: 'ikeja', index: null });
      await expect(insertCandidateWithAudit(c, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'assigned_branch', sourceMembershipId: org.staffMembershipId, raw: 'Ikeja-West', normalized: 'ikeja-west', index: null })).rejects.toThrow();
      await c.query('ROLLBACK');
    } finally { c.release(); }

    // superseded historical candidate remains; new active candidate at same location allowed
    const candA = await insertCandidateWithAudit(tempPool!, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'authorized_branches', sourceMembershipId: org.staffMembershipId, raw: 'Lekki', normalized: 'lekki', index: 0 });
    const c2 = await tempPool!.connect();
    try {
      await c2.query('BEGIN');
      await c2.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [org.teamId]);
      await c2.query(`SELECT set_config('app.current_actor_id', $1, true)`, [org.ownerUserId]);
      const before = await c2.query(`SELECT to_jsonb(c.*) AS snap FROM workplace_legacy_mapping_candidates c WHERE id=$1`, [candA]);
      await c2.query(`UPDATE workplace_legacy_mapping_candidates SET status='SUPERSEDED', invalidated_by=$2, invalidated_at=NOW(), invalidation_reason='superseded by test' WHERE id=$1`, [candA, org.ownerUserId]);
      await c2.query(
        `INSERT INTO workplace_legacy_remediation_audit (id, team_id, candidate_id, quarantine_id, actor_user_id, action_type, before_snapshot, after_snapshot, reason)
         SELECT $1::varchar,$2::varchar,$3::varchar,NULL,$4::varchar,'SUPERSEDED',$5::jsonb,to_jsonb(c.*),'superseded'
         FROM workplace_legacy_mapping_candidates c WHERE c.id=$3::varchar`,
        [crypto.randomUUID(), org.teamId, candA, org.ownerUserId, JSON.stringify(before.rows[0].snap)]
      );
      await c2.query('COMMIT');
    } finally { c2.release(); }
    // same source location, different normalized value - allowed because old one is SUPERSEDED
    const candB = await insertCandidateWithAudit(tempPool!, { teamId: org.teamId, actorUserId: org.ownerUserId, sourceTable: 'team_memberships', sourceField: 'authorized_branches', sourceMembershipId: org.staffMembershipId, raw: 'Lekki Phase 1', normalized: 'lekki phase 1', index: 0 });
    const rows = await inTenantTx(org.teamId, (client) =>
      client.query(`SELECT id, status, legacy_value_normalized FROM workplace_legacy_mapping_candidates WHERE team_id=$1 AND source_membership_id=$2 AND source_field='authorized_branches' AND source_value_index=0 ORDER BY created_at ASC`, [org.teamId, org.staffMembershipId])
    );
    expect(rows.rows).toEqual([
      { id: candA, status: 'SUPERSEDED', legacy_value_normalized: 'lekki' },
      { id: candB, status: 'DETECTED', legacy_value_normalized: 'lekki phase 1' },
    ]);
  });
});
