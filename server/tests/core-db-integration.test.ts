import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { getMigrationStatus, runMigrationsForPool } from '../src/db/migrator.js';
import { withTenantPgClient, withTenantTransaction } from '../src/config/db.js';
import { authorizeActiveOrgMembership } from '../src/modules/auth/authorization.js';
import { getActivityFeedCursorPaginated } from '../src/modules/shifts/cursor.js';
import { createDisposableSuiteHarness } from './support/disposable-suite-lifecycle.js';

describe('A4.4 Core PostgreSQL Integration Suite (Disposable Port 5439)', () => {
  const harness = createDisposableSuiteHarness({
    suiteKey: 'core-integration',
    tempDbPrefix: 'rota_test_core',
  });
  let pool!: pg.Pool;

  beforeAll(async () => {
    await harness.setup(expect.getState().testPath);
    pool = harness.requireDb();
  }, 180000);

  afterAll(async () => {
    await harness.teardown();
  }, 120000);

  async function seedOrg(label: string) {
    const teamId = crypto.randomUUID();
    const ownerId = crypto.randomUUID();
    const ownerMembershipId = crypto.randomUUID();
    const slug = `${label}-${crypto.randomUUID().slice(0, 8)}`;

    await pool.query(
      `INSERT INTO teams (id, name, invite_code, plan, subscription_status)
       VALUES ($1, $2, $3, 'TEAM', 'ACTIVE')`,
      [teamId, `Org ${slug}`, `INV-${slug.toUpperCase()}`]
    );
    await pool.query(
      `INSERT INTO users (id, team_id, email, password_hash, name, role, membership_status)
       VALUES ($1, $2, $3, 'hash', $4, 'OWNER', 'ACTIVE')`,
      [ownerId, teamId, `owner-${slug}@example.com`, `Owner ${label}`]
    );
    await pool.query(
      `INSERT INTO team_memberships (id, user_id, team_id, role, membership_status)
       VALUES ($1, $2, $3, 'OWNER', 'ACTIVE')`,
      [ownerMembershipId, ownerId, teamId]
    );

    return { teamId, ownerId, ownerMembershipId, slug };
  }

  async function addMember(opts: {
    teamId: string;
    role: 'OWNER' | 'MANAGER' | 'STAFF';
    membershipStatus?: 'ACTIVE' | 'PENDING' | 'REJECTED';
    assignedBranch?: string | null;
    authorizedBranches?: string[] | null;
    companyStaffId?: string | null;
    managerPermissionsConfigured?: boolean;
    label: string;
  }) {
    const userId = crypto.randomUUID();
    const membershipId = crypto.randomUUID();
    const slug = `${opts.label}-${crypto.randomUUID().slice(0, 8)}`;
    const status = opts.membershipStatus ?? 'ACTIVE';

    await pool.query(
      `INSERT INTO users (id, team_id, email, password_hash, name, role, membership_status)
       VALUES ($1, $2, $3, 'hash', $4, $5, $6)`,
      [userId, opts.teamId, `${slug}@example.com`, `User ${opts.label}`, opts.role, status]
    );
    await pool.query(
      `INSERT INTO team_memberships (
         id, user_id, team_id, role, membership_status,
         assigned_branch, authorized_branches, company_staff_id, manager_permissions_configured
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        membershipId,
        userId,
        opts.teamId,
        opts.role,
        status,
        opts.assignedBranch ?? null,
        opts.authorizedBranches ?? null,
        opts.companyStaffId ?? null,
        opts.managerPermissionsConfigured ?? false,
      ]
    );
    return { userId, membershipId };
  }

  it('1. verifies full migration chain 002-018, idempotency, checksums, and role least-privilege', async () => {
    const migDir = path.resolve(process.cwd(), 'src/db/migrations');
    const expectedFiles = fs
      .readdirSync(migDir)
      .filter((f) => f.endsWith('.sql'))
      .sort((a, b) => a.localeCompare(b));
    expect(expectedFiles.length).toBeGreaterThanOrEqual(17);

    const status = await getMigrationStatus(pool);
    expect(status.applied).toEqual(expectedFiles);
    expect(status.pending).toEqual([]);
    expect(status.checksumMismatches).toEqual([]);

    // Re-running migrator on already initialized disposable DB must skip everything cleanly
    const secondRun = await runMigrationsForPool(pool);
    expect(secondRun.initializedBaseline).toBe(false);
    expect(secondRun.applied).toEqual([]);
    expect(secondRun.skipped).toEqual(expectedFiles);

    // Roles and payment capabilities
    const rolesRes = await pool.query<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcanlogin: boolean;
    }>(
      `SELECT rolname, rolsuper, rolbypassrls, rolcanlogin
       FROM pg_roles
       WHERE rolname IN ('rota_app', 'rota_app_user', 'rota_test_user')
       ORDER BY rolname`
    );
    expect(rolesRes.rows.map((r) => r.rolname)).toEqual([
      'rota_app',
      'rota_app_user',
      'rota_test_user',
    ]);
    for (const row of rolesRes.rows) {
      expect(row.rolsuper).toBe(false);
      expect(row.rolbypassrls).toBe(false);
    }

    const caps = await pool.query<{ provider: string; country_code: string; currency: string; active: boolean }>(
      `SELECT provider, country_code, currency, active
       FROM payment_provider_capabilities
       ORDER BY provider, country_code`
    );
    expect(caps.rows.filter((c) => c.provider === 'flutterwave').every((c) => c.active)).toBe(true);
    expect(caps.rows.filter((c) => c.provider === 'paystack').every((c) => !c.active)).toBe(true);
  });

  it('2. enforces fail-closed PostgreSQL RLS and clean pooled context reset across operational tenant tables', async () => {
    const orgA = await seedOrg('rls-a');
    const orgB = await seedOrg('rls-b');
    const staffA = await addMember({ teamId: orgA.teamId, role: 'STAFF', label: 'rls-staff-a' });
    const shiftAId = crypto.randomUUID();
    const actAId = crypto.randomUUID();
    const teAId = crypto.randomUUID();
    const histAId = crypto.randomUUID();
    const reqAvailAId = crypto.randomUUID();
    const toAId = crypto.randomUUID();
    const absAId = crypto.randomUUID();
    const swapAId = crypto.randomUUID();
    const dispAId = crypto.randomUUID();
    const wsrAId = crypto.randomUUID();
    const ledgerAId = crypto.randomUUID();

    await withTenantPgClient(
      orgA.teamId,
      async (client) => {
        await client.query(
          `INSERT INTO shifts (id, team_id, user_id, role_required, department, start_time, end_time, status)
           VALUES ($1, $2, $3, 'Cashier', 'Floor', '2026-12-10T09:00:00Z', '2026-12-10T17:00:00Z', 'PUBLISHED')`,
          [shiftAId, orgA.teamId, staffA.userId]
        );
        await client.query(
          `INSERT INTO activity_feed (id, team_id, actor_id, type, details)
           VALUES ($1, $2, $3, 'SHIFT_CREATED', '{"branch":"Main"}'::jsonb)`,
          [actAId, orgA.teamId, orgA.ownerId]
        );
        await client.query(
          `INSERT INTO time_entries (id, team_id, shift_id, user_id, status)
           VALUES ($1, $2, $3, $4, 'CLOCKED_IN')`,
          [teAId, orgA.teamId, shiftAId, staffA.userId]
        );
        await client.query(
          `INSERT INTO staff_availability (id, user_id, team_id, day_of_week, is_available)
           VALUES ($1, $2, $3, 1, true)`,
          [crypto.randomUUID(), staffA.userId, orgA.teamId]
        );
        await client.query(
          `INSERT INTO staff_availability_history (id, team_id, user_id, snapshot)
           VALUES ($1, $2, $3, '[]'::jsonb)`,
          [histAId, orgA.teamId, staffA.userId]
        );
        await client.query(
          `INSERT INTO availability_change_requests (id, team_id, user_id, effective_from, requested_days, reason)
           VALUES ($1, $2, $3, '2026-12-15', '[]'::jsonb, 'School run')`,
          [reqAvailAId, orgA.teamId, staffA.userId]
        );
        await client.query(
          `INSERT INTO time_off_requests (id, team_id, user_id, start_date, end_date)
           VALUES ($1, $2, $3, '2026-12-20', '2026-12-21')`,
          [toAId, orgA.teamId, staffA.userId]
        );
        await client.query(
          `INSERT INTO absence_reports (id, team_id, user_id, shift_id, absence_date, explanation)
           VALUES ($1, $2, $3, $4, '2026-12-10', 'Unwell')`,
          [absAId, orgA.teamId, staffA.userId, shiftAId]
        );
        await client.query(
          `INSERT INTO shift_swaps (id, team_id, shift_id, requester_id)
           VALUES ($1, $2, $3, $4)`,
          [swapAId, orgA.teamId, shiftAId, staffA.userId]
        );
        await client.query(
          `INSERT INTO shift_disputes (id, team_id, shift_id, user_id, reason)
           VALUES ($1, $2, $3, $4, 'Hours mismatch')`,
          [dispAId, orgA.teamId, shiftAId, staffA.userId]
        );
        await client.query(
          `INSERT INTO weekly_staffing_requirements (id, team_id, week_start, day_of_week, shift_window, required_count)
           VALUES ($1, $2, '2026-12-07', 0, 'MORNING', 2)`,
          [wsrAId, orgA.teamId]
        );
        await client.query(
          `INSERT INTO ledger (id, team_id, amount_cents, type, description, reference)
           VALUES ($1, $2, 5000, 'CHARGE', 'Plan charge', 'ref-a-1')`,
          [ledgerAId, orgA.teamId]
        );
      },
      pool
    );

    const tenantTables = [
      'activity_feed',
      'time_entries',
      'staff_availability',
      'staff_availability_history',
      'availability_change_requests',
      'time_off_requests',
      'absence_reports',
      'shift_swaps',
      'shift_disputes',
      'weekly_staffing_requirements',
      'ledger',
    ];

    // Under non-superuser rota_app_user without tenant setting OR with orgB setting, orgA rows are invisible
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE rota_app_user');
      for (const tbl of tenantTables) {
        const res = await client.query(`SELECT id FROM ${tbl}`);
        expect(res.rowCount, `${tbl} must return 0 rows with no tenant context`).toBe(0);
      }

      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [orgB.teamId]);
      for (const tbl of tenantTables) {
        const res = await client.query(`SELECT id FROM ${tbl}`);
        expect(res.rowCount, `${tbl} must return 0 orgA rows under orgB context`).toBe(0);
      }

      // Cross-tenant INSERT fails RLS WITH CHECK
      await expect(
        client.query(
          `INSERT INTO activity_feed (id, team_id, type, details) VALUES ($1, $2, 'INJECTED', '{}'::jsonb)`,
          [crypto.randomUUID(), orgA.teamId]
        )
      ).rejects.toThrow(/row-level security/i);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }

    // Recycled single connection after rollback in withTenantTransaction clears app.current_tenant_id
    const singleConnUrl = new URL(harness.getBaseUrl());
    singleConnUrl.pathname = `/${harness.tempDb}`;
    const singleConnPool = new pg.Pool({ connectionString: singleConnUrl.toString(), max: 1 });
    try {
      await expect(
        withTenantTransaction(
          orgA.teamId,
          async () => {
            throw new Error('rollback check');
          },
          singleConnPool
        )
      ).rejects.toThrow('rollback check');
      const postReset = await singleConnPool.query<{ ctx: string }>(
        `SELECT COALESCE(current_setting('app.current_tenant_id', true), '') AS ctx`
      );
      expect(postReset.rows[0].ctx).toBe('');
    } finally {
      await singleConnPool.end();
    }
  });

  it('3. enforces membership_workplaces same-org composite FKs, constraints, and single active primary index', async () => {
    const orgA = await seedOrg('mw-a');
    const orgB = await seedOrg('mw-b');
    const staffA = await addMember({ teamId: orgA.teamId, role: 'STAFF', label: 'mw-staff-a' });
    const wpA1 = crypto.randomUUID();
    const wpA2 = crypto.randomUUID();
    const wpB1 = crypto.randomUUID();

    await withTenantPgClient(
      orgA.teamId,
      async (client) => {
        await client.query(
          `INSERT INTO workplaces (id, team_id, name, name_normalized, status)
           VALUES ($1, $2, 'North', 'north', 'ACTIVE'), ($3, $2, 'South', 'south', 'ACTIVE')`,
          [wpA1, orgA.teamId, wpA2]
        );
      },
      pool
    );
    await withTenantPgClient(
      orgB.teamId,
      async (client) => {
        await client.query(
          `INSERT INTO workplaces (id, team_id, name, name_normalized, status)
           VALUES ($1, $2, 'West', 'west', 'ACTIVE')`,
          [wpB1, orgB.teamId]
        );
      },
      pool
    );

    // Active STAFF_PRIMARY succeeds
    await withTenantPgClient(
      orgA.teamId,
      (client) =>
        client.query(
          `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type, status)
           VALUES ($1, $2, $3, $4, 'STAFF_PRIMARY', 'ACTIVE')`,
          [crypto.randomUUID(), orgA.teamId, staffA.membershipId, wpA1]
        ),
      pool
    );

    // Second ACTIVE STAFF_PRIMARY for same membership must fail partial unique index
    await expect(
      withTenantPgClient(
        orgA.teamId,
        (client) =>
          client.query(
            `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type, status)
             VALUES ($1, $2, $3, $4, 'STAFF_PRIMARY', 'ACTIVE')`,
            [crypto.randomUUID(), orgA.teamId, staffA.membershipId, wpA2]
          ),
        pool
      )
    ).rejects.toThrow(/duplicate key|uq_membership_workplaces_one_active_primary/i);

    // Historical INACTIVE STAFF_PRIMARY on wpA2 is allowed alongside ACTIVE on wpA1
    await withTenantPgClient(
      orgA.teamId,
      (client) =>
        client.query(
          `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type, status)
           VALUES ($1, $2, $3, $4, 'STAFF_PRIMARY', 'INACTIVE')`,
          [crypto.randomUUID(), orgA.teamId, staffA.membershipId, wpA2]
        ),
      pool
    );

    // Cross-org workplace reference rejected by fk_membership_workplaces_workplace_same_org
    await expect(
      withTenantPgClient(
        orgA.teamId,
        (client) =>
          client.query(
            `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type, status)
             VALUES ($1, $2, $3, $4, 'STAFF_AUTHORIZED', 'ACTIVE')`,
            [crypto.randomUUID(), orgA.teamId, staffA.membershipId, wpB1]
          ),
        pool
      )
    ).rejects.toThrow(/foreign key|fk_membership_workplaces_workplace_same_org/i);

    // Invalid relationship_type rejected by CHECK
    await expect(
      withTenantPgClient(
        orgA.teamId,
        (client) =>
          client.query(
            `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type, status)
             VALUES ($1, $2, $3, $4, 'ORG_WIDE_BYPASS', 'ACTIVE')`,
            [crypto.randomUUID(), orgA.teamId, staffA.membershipId, wpA2]
          ),
        pool
      )
    ).rejects.toThrow(/check constraint/i);
  });

  it('4. enforces live DB manager permissions, SQL activity_feed branch/visibility filtering, and FOR UPDATE lock serialization on separate connections', async () => {
    const org = await seedOrg('mgr-authz');
    const unconfiguredMgr = await addMember({
      teamId: org.teamId,
      role: 'MANAGER',
      assignedBranch: 'Main',
      authorizedBranches: ['Main'],
      managerPermissionsConfigured: false,
      label: 'mgr-unconf',
    });
    const configuredMgr = await addMember({
      teamId: org.teamId,
      role: 'MANAGER',
      assignedBranch: 'Main',
      authorizedBranches: ['Main'],
      managerPermissionsConfigured: true,
      label: 'mgr-conf',
    });
    const staffMain = await addMember({
      teamId: org.teamId,
      role: 'STAFF',
      assignedBranch: 'Main',
      authorizedBranches: ['Main'],
      label: 'staff-main',
    });

    await withTenantPgClient(
      org.teamId,
      (client) =>
        client.query(
          `INSERT INTO membership_permission_grants (id, team_id, membership_id, permission_id, granted_by)
           VALUES ($1, $2, $3, 'SCHED.SHIFTS.CREATE', $4)`,
          [crypto.randomUUID(), org.teamId, configuredMgr.membershipId, org.ownerId]
        ),
      pool
    );

    // Migration 023: verify FORCE RLS & fail-closed cross-tenant isolation on membership_permission_grants
    const mpgRls = await pool.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'membership_permission_grants'`
    );
    expect(mpgRls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    for (const roleName of ['rota_app', 'rota_app_user']) {
      const priv = await pool.query(
        `SELECT
           has_table_privilege($1, 'public.membership_permission_grants', 'SELECT') AS can_select,
           has_table_privilege($1, 'public.membership_permission_grants', 'INSERT') AS can_insert,
           has_table_privilege($1, 'public.membership_permission_grants', 'UPDATE') AS can_update,
           has_table_privilege($1, 'public.membership_permission_grants', 'DELETE') AS can_delete,
           has_table_privilege($1, 'public.membership_permission_grants', 'TRUNCATE') AS can_truncate`,
        [roleName]
      );
      expect(priv.rows[0]).toEqual({
        can_select: true,
        can_insert: true,
        can_update: true,
        can_delete: true,
        can_truncate: false,
      });
    }
    const rlsClient = await pool.connect();
    try {
      await rlsClient.query('BEGIN');
      await rlsClient.query('SET LOCAL ROLE rota_app_user');
      const noCtxGrants = await rlsClient.query(`SELECT id FROM membership_permission_grants`);
      expect(noCtxGrants.rowCount).toBe(0);
      await expect(
        rlsClient.query(
          `INSERT INTO membership_permission_grants (id, team_id, membership_id, permission_id)
           VALUES ($1, $2, $3, 'SCHED.SHIFTS.VIEW')`,
          [crypto.randomUUID(), org.teamId, configuredMgr.membershipId]
        )
      ).rejects.toMatchObject({ code: '42501' });
      await rlsClient.query('ROLLBACK');

      await rlsClient.query('BEGIN');
      await rlsClient.query('SET LOCAL ROLE rota_app_user');
      await rlsClient.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [crypto.randomUUID()]);
      const wrongTenantGrants = await rlsClient.query(`SELECT id FROM membership_permission_grants`);
      expect(wrongTenantGrants.rowCount).toBe(0);
      await expect(
        rlsClient.query(
          `INSERT INTO membership_permission_grants (id, team_id, membership_id, permission_id)
           VALUES ($1, $2, $3, 'SCHED.SHIFTS.VIEW')`,
          [crypto.randomUUID(), org.teamId, configuredMgr.membershipId]
        )
      ).rejects.toMatchObject({ code: '42501' });
      await rlsClient.query('ROLLBACK');
    } finally {
      rlsClient.release();
    }

    const unconfDenied = await withTenantPgClient(
      org.teamId,
      (client) =>
        authorizeActiveOrgMembership(client, org.teamId, unconfiguredMgr.userId, {
          allowedRoles: ['OWNER', 'MANAGER'],
          requiredPermissions: ['SCHED.SHIFTS.CREATE'],
        }),
      pool
    );
    expect(unconfDenied.ok).toBe(false);
    if (!unconfDenied.ok) expect(unconfDenied.code).toBe('MANAGER_NOT_CONFIGURED');

    const confAllowed = await withTenantPgClient(
      org.teamId,
      (client) =>
        authorizeActiveOrgMembership(client, org.teamId, configuredMgr.userId, {
          allowedRoles: ['OWNER', 'MANAGER'],
          requiredPermissions: ['SCHED.SHIFTS.CREATE'],
        }),
      pool
    );
    expect(confAllowed.ok).toBe(true);
    if (confAllowed.ok) expect(confAllowed.value.isOrgWide).toBe(false);

    const confMissingPerm = await withTenantPgClient(
      org.teamId,
      (client) =>
        authorizeActiveOrgMembership(client, org.teamId, configuredMgr.userId, {
          allowedRoles: ['OWNER', 'MANAGER'],
          requiredPermissions: ['SCHED.SHIFTS.DELETE'],
        }),
      pool
    );
    expect(confMissingPerm.ok).toBe(false);
    if (!confMissingPerm.ok) expect(confMissingPerm.code).toBe('PERMISSION_REQUIRED');

    // Live SQL activity_feed cursor + visibility + branch filtering
    await withTenantPgClient(
      org.teamId,
      async (client) => {
        await client.query(
          `INSERT INTO activity_feed (id, team_id, actor_id, type, details, visibility, target_user_id, created_at) VALUES
           ('act-1', $1, $2, 'SHIFT_PUBLISHED', '{"branch":"Main"}'::jsonb, 'ALL', NULL, '2026-12-01T10:00:00Z'),
           ('act-2', $1, $2, 'SHIFT_PUBLISHED', '{"branch":"North"}'::jsonb, 'ALL', NULL, '2026-12-01T11:00:00Z'),
           ('act-3', $1, $2, 'PRIVATE_AUDIT', '{"branch":"Main"}'::jsonb, 'MANAGERS', NULL, '2026-12-01T12:00:00Z'),
           ('act-4', $1, $2, 'DIRECT_NOTE', '{"branch":"Main"}'::jsonb, 'TARGETED', $3, '2026-12-01T13:00:00Z'),
           ('act-5', $1, $2, 'SHIFT_PUBLISHED', '{"branch":"Main"}'::jsonb, 'ALL', NULL, '2026-12-01T14:00:00Z')`,
          [org.teamId, org.ownerId, staffMain.userId]
        );
      },
      pool
    );

    const page1 = await getActivityFeedCursorPaginated(pool, org.teamId, {
      limit: 2,
      viewerRole: 'STAFF',
      viewerUserId: staffMain.userId,
      allowedBranches: ['Main'],
    });
    // Excludes act-2 (North) and act-3 (MANAGERS); ordered DESC: act-5, act-4 -> nextCursor to act-1
    expect(page1.items.map((i) => i.id)).toEqual(['act-5', 'act-4']);
    expect(page1.hasMore).toBe(true);
    const page2 = await getActivityFeedCursorPaginated(pool, org.teamId, {
      cursor: page1.nextCursor!,
      limit: 2,
      viewerRole: 'STAFF',
      viewerUserId: staffMain.userId,
      allowedBranches: ['Main'],
    });
    expect(page2.items.map((i) => i.id)).toEqual(['act-1']);
    expect(page2.hasMore).toBe(false);

    // Concurrency test across TWO separate physical connections:
    // Conn 1 holds FOR UPDATE on configuredMgr's team_memberships row; Conn 2 revokes permissions concurrently and blocks until Conn 1 commits.
    const conn1 = await pool.connect();
    const conn2 = await pool.connect();
    try {
      await conn1.query('BEGIN');
      const locked = await conn1.query(
        `SELECT id, manager_permissions_configured FROM team_memberships WHERE team_id = $1 AND id = $2 FOR UPDATE`,
        [org.teamId, configuredMgr.membershipId]
      );
      expect(locked.rows[0].manager_permissions_configured).toBe(true);

      let conn2Finished = false;
      const conn2UpdatePromise = (async () => {
        await conn2.query('BEGIN');
        await conn2.query(
          `UPDATE team_memberships SET manager_permissions_configured = false WHERE team_id = $1 AND id = $2`,
          [org.teamId, configuredMgr.membershipId]
        );
        await conn2.query('COMMIT');
        conn2Finished = true;
      })();

      // Give conn2 a brief tick to reach the PostgreSQL row lock wait
      await new Promise((r) => setTimeout(r, 120));
      expect(conn2Finished).toBe(false);

      await conn1.query('COMMIT');
      await conn2UpdatePromise;
      expect(conn2Finished).toBe(true);

      const afterRevoke = await withTenantPgClient(
        org.teamId,
        (client) =>
          authorizeActiveOrgMembership(client, org.teamId, configuredMgr.userId, {
            allowedRoles: ['OWNER', 'MANAGER'],
            requiredPermissions: ['SCHED.SHIFTS.CREATE'],
          }),
        pool
      );
      expect(afterRevoke.ok).toBe(false);
      if (!afterRevoke.ok) expect(afterRevoke.code).toBe('MANAGER_NOT_CONFIGURED');
    } finally {
      await conn1.query('ROLLBACK').catch(() => {});
      await conn2.query('ROLLBACK').catch(() => {});
      conn1.release();
      conn2.release();
    }
  });

  it('5. allocates collision-free rota_employee_id concurrently across separate DB connections and normalizes company_staff_id', async () => {
    const org = await seedOrg('emp-id');
    // Seed 6 distinct users first
    const userIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const uid = crypto.randomUUID();
      userIds.push(uid);
      await pool.query(
        `INSERT INTO users (id, team_id, email, password_hash, name, role, membership_status)
         VALUES ($1, $2, $3, 'hash', $4, 'STAFF', 'ACTIVE')`,
        [uid, org.teamId, `conc-${i}-${uid.slice(0, 6)}@example.com`, `Worker ${i}`]
      );
    }

    // Acquire 6 separate physical connections from a dedicated pool (tempPool max is 4) to execute concurrent INSERTs simultaneously
    const concUrl = new URL(harness.getBaseUrl());
    concUrl.pathname = `/${harness.tempDb}`;
    const concPool = new pg.Pool({ connectionString: concUrl.toString(), max: 8, connectionTimeoutMillis: 5000 });
    const clients: pg.PoolClient[] = [];
    try {
      for (let i = 0; i < userIds.length; i++) {
        clients.push(await concPool.connect());
      }
      const results = await Promise.all(
        clients.map(async (c, idx) => {
          const r = await c.query<{ rota_employee_id: string; company_staff_id: string | null }>(
            `INSERT INTO team_memberships (id, user_id, team_id, role, membership_status, company_staff_id)
             VALUES ($1, $2, $3, 'STAFF', 'ACTIVE', $4)
             RETURNING rota_employee_id, company_staff_id`,
            [crypto.randomUUID(), userIds[idx], org.teamId, `  STF-${idx}  `]
          );
          return r.rows[0];
        })
      );

      const rotaIds = results.map((r) => r.rota_employee_id);
      expect(new Set(rotaIds).size).toBe(6);
      for (const id of rotaIds) {
        expect(id).toMatch(/^ROT-\d{4}$/);
      }
      expect(results.map((r) => r.company_staff_id)).toEqual([
        'STF-0',
        'STF-1',
        'STF-2',
        'STF-3',
        'STF-4',
        'STF-5',
      ]);
    } finally {
      for (const c of clients) c.release();
      await concPool.end();
    }

    // Duplicate non-null company_staff_id within same org rejected; immutable rota_employee_id update rejected
    const dupUser = crypto.randomUUID();
    await pool.query(
      `INSERT INTO users (id, team_id, email, password_hash, name, role, membership_status)
       VALUES ($1, $2, $3, 'hash', 'Dup Staff', 'STAFF', 'ACTIVE')`,
      [dupUser, org.teamId, `dup-${dupUser.slice(0, 6)}@example.com`]
    );
    await expect(
      pool.query(
        `INSERT INTO team_memberships (id, user_id, team_id, role, membership_status, company_staff_id)
         VALUES ($1, $2, $3, 'STAFF', 'ACTIVE', 'STF-0')`,
        [crypto.randomUUID(), dupUser, org.teamId]
      )
    ).rejects.toThrow(/already assigned|duplicate key|uq_team_memberships_company_staff_id/i);

    await expect(
      pool.query(
        `UPDATE team_memberships SET rota_employee_id = 'ROTA-9999' WHERE team_id = $1 AND user_id = $2`,
        [org.teamId, userIds[0]]
      )
    ).rejects.toThrow(/immutable/i);
  });

  it('6. enforces multi-org staff_availability uniqueness concurrently on separate connections and staffing CHECK constraints', async () => {
    const orgA = await seedOrg('avail-a');
    const orgB = await seedOrg('avail-b');
    const sharedUser = await addMember({ teamId: orgA.teamId, role: 'STAFF', label: 'avail-shared' });
    await pool.query(
      `INSERT INTO team_memberships (id, user_id, team_id, role, membership_status)
       VALUES ($1, $2, $3, 'STAFF', 'ACTIVE')`,
      [crypto.randomUUID(), sharedUser.userId, orgB.teamId]
    );

    // Same user & day_of_week succeeds independently in orgA and orgB (RLS requires tenant context)
    await withTenantPgClient(
      orgA.teamId,
      (client) =>
        client.query(
          `INSERT INTO staff_availability (id, user_id, team_id, day_of_week, is_available)
           VALUES ($1, $2, $3, 2, true)`,
          [crypto.randomUUID(), sharedUser.userId, orgA.teamId]
        ),
      pool
    );
    await withTenantPgClient(
      orgB.teamId,
      (client) =>
        client.query(
          `INSERT INTO staff_availability (id, user_id, team_id, day_of_week, is_available)
           VALUES ($1, $2, $3, 2, false)`,
          [crypto.randomUUID(), sharedUser.userId, orgB.teamId]
        ),
      pool
    );

    // Two separate connections race to insert day_of_week=3 in orgA: one succeeds, one fails uq_team_user_day_avail
    const c1 = await pool.connect();
    const c2 = await pool.connect();
    const insertDay3OnConn = async (c: pg.PoolClient, avail: boolean) => {
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL ROLE rota_app');
        await c.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [orgA.teamId]);
        await c.query(
          `INSERT INTO staff_availability (id, user_id, team_id, day_of_week, is_available) VALUES ($1, $2, $3, 3, $4)`,
          [crypto.randomUUID(), sharedUser.userId, orgA.teamId, avail]
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw err;
      }
    };
    try {
      const outcomes = await Promise.allSettled([
        insertDay3OnConn(c1, true),
        insertDay3OnConn(c2, false),
      ]);
      const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
      const rejected = outcomes.filter((o) => o.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
    } finally {
      c1.release();
      c2.release();
    }

    // Weekly staffing CHECK bounds (day 0..6, required_count >= 0)
    await expect(
      withTenantPgClient(
        orgA.teamId,
        (client) =>
          client.query(
            `INSERT INTO weekly_staffing_requirements (id, team_id, week_start, day_of_week, shift_window, required_count)
             VALUES ($1, $2, '2026-12-07', 7, 'MORNING', 1)`,
            [crypto.randomUUID(), orgA.teamId]
          ),
        pool
      )
    ).rejects.toThrow(/chk_wsr_day_range/i);
  });

  it('7. enforces trg_enforce_shift_assignment_integrity on branch mismatch, REJECTED status, missing membership, and case-insensitive match', async () => {
    const orgA = await seedOrg('shift-a');
    const orgB = await seedOrg('shift-b');
    const staffMain = await addMember({
      teamId: orgA.teamId,
      role: 'STAFF',
      assignedBranch: 'Main',
      authorizedBranches: ['Main'],
      label: 'shift-main',
    });
    const staffRejected = await addMember({
      teamId: orgA.teamId,
      role: 'STAFF',
      membershipStatus: 'REJECTED',
      assignedBranch: 'Main',
      authorizedBranches: ['Main'],
      label: 'shift-rej',
    });
    const outsiderB = await addMember({
      teamId: orgB.teamId,
      role: 'STAFF',
      assignedBranch: 'Main',
      authorizedBranches: ['Main'],
      label: 'shift-outsider',
    });

    // Case-insensitive + whitespace trimmed branch succeeds
    const okShiftId = crypto.randomUUID();
    await withTenantPgClient(
      orgA.teamId,
      (client) =>
        client.query(
          `INSERT INTO shifts (id, team_id, user_id, role_required, department, branch, start_time, end_time, status)
           VALUES ($1, $2, $3, 'Cashier', 'Ops', '  main  ', '2026-12-12T09:00:00Z', '2026-12-12T17:00:00Z', 'PUBLISHED')`,
          [okShiftId, orgA.teamId, staffMain.userId]
        ),
      pool
    );

    // Unauthorized branch rejected with SQLSTATE 23514
    await expect(
      withTenantPgClient(
        orgA.teamId,
        (client) =>
          client.query(
            `INSERT INTO shifts (id, team_id, user_id, role_required, department, branch, start_time, end_time, status)
             VALUES ($1, $2, $3, 'Cashier', 'Ops', 'North', '2026-12-13T09:00:00Z', '2026-12-13T17:00:00Z', 'PUBLISHED')`,
            [crypto.randomUUID(), orgA.teamId, staffMain.userId]
          ),
        pool
      )
    ).rejects.toThrow(/not authorized for workplace/i);

    // Updating an existing shift onto an unauthorized branch also rejected
    await expect(
      withTenantPgClient(
        orgA.teamId,
        (client) =>
          client.query(`UPDATE shifts SET branch = 'North' WHERE id = $1 AND team_id = $2`, [
            okShiftId,
            orgA.teamId,
          ]),
        pool
      )
    ).rejects.toThrow(/not authorized for workplace/i);

    // REJECTED membership rejected
    await expect(
      withTenantPgClient(
        orgA.teamId,
        (client) =>
          client.query(
            `INSERT INTO shifts (id, team_id, user_id, role_required, department, branch, start_time, end_time, status)
             VALUES ($1, $2, $3, 'Cashier', 'Ops', 'Main', '2026-12-14T09:00:00Z', '2026-12-14T17:00:00Z', 'PUBLISHED')`,
            [crypto.randomUUID(), orgA.teamId, staffRejected.userId]
          ),
        pool
      )
    ).rejects.toThrow(/does not hold an active membership/i);

    // User from orgB without membership in orgA rejected
    await expect(
      withTenantPgClient(
        orgA.teamId,
        (client) =>
          client.query(
            `INSERT INTO shifts (id, team_id, user_id, role_required, department, branch, start_time, end_time, status)
             VALUES ($1, $2, $3, 'Cashier', 'Ops', 'Main', '2026-12-15T09:00:00Z', '2026-12-15T17:00:00Z', 'PUBLISHED')`,
            [crypto.randomUUID(), orgA.teamId, outsiderB.userId]
          ),
        pool
      )
    ).rejects.toThrow(/does not hold an active membership/i);
  });

  it('8. verifies RESTRICT/CASCADE/SET NULL foreign keys and full multi-statement transaction rollback', async () => {
    const org = await seedOrg('fk-tx');
    const mgr = await addMember({
      teamId: org.teamId,
      role: 'MANAGER',
      assignedBranch: 'Main',
      authorizedBranches: ['Main'],
      label: 'fk-mgr',
    });
    const creator = await addMember({ teamId: org.teamId, role: 'STAFF', label: 'fk-creator' });
    const wpId = crypto.randomUUID();
    const mwId = crypto.randomUUID();
    const grantId = crypto.randomUUID();

    await withTenantPgClient(
      org.teamId,
      async (client) => {
        await client.query(
          `INSERT INTO workplaces (id, team_id, name, name_normalized, status, created_by)
           VALUES ($1, $2, 'Main', 'main', 'ACTIVE', $3)`,
          [wpId, org.teamId, creator.userId]
        );
        await client.query(
          `INSERT INTO membership_workplaces (id, team_id, membership_id, workplace_id, relationship_type, status)
           VALUES ($1, $2, $3, $4, 'MANAGER_SCOPE', 'ACTIVE')`,
          [mwId, org.teamId, mgr.membershipId, wpId]
        );
      },
      pool
    );

    await withTenantPgClient(
      org.teamId,
      (client) =>
        client.query(
          `INSERT INTO membership_permission_grants (id, team_id, membership_id, permission_id, granted_by)
           VALUES ($1, $2, $3, 'SCHED.SHIFTS.CREATE', $4)`,
          [grantId, org.teamId, mgr.membershipId, creator.userId]
        ),
      pool
    );

    // Least-privilege (021): rota_app cannot DELETE from workplaces
    await withTenantPgClient(
      org.teamId,
      async (client) => {
        await expect(
          client.query(`DELETE FROM workplaces WHERE id = $1 AND team_id = $2`, [wpId, org.teamId])
        ).rejects.toThrow(/permission denied/i);
      },
      pool
    );

    // ON DELETE RESTRICT: workplace referenced by membership_workplaces cannot be deleted even by table owner
    const restrictOwnerClient = await pool.connect();
    try {
      await restrictOwnerClient.query('BEGIN');
      await restrictOwnerClient.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [org.teamId]);
      await expect(
        restrictOwnerClient.query(`DELETE FROM workplaces WHERE id = $1 AND team_id = $2`, [wpId, org.teamId])
      ).rejects.toThrow(/foreign key|fk_membership_workplaces_workplace_same_org/i);
    } finally {
      await restrictOwnerClient.query('ROLLBACK').catch(() => {});
      restrictOwnerClient.release();
    }

    // ON DELETE SET NULL: deleting creator sets workplaces.created_by and grants.granted_by to NULL
    await pool.query(`DELETE FROM users WHERE id = $1`, [creator.userId]);
    const wpAfter = await withTenantPgClient(
      org.teamId,
      (c) => c.query(`SELECT created_by FROM workplaces WHERE id = $1`, [wpId]),
      pool
    );
    expect(wpAfter.rows[0].created_by).toBeNull();
    const grantAfter = await withTenantPgClient(
      org.teamId,
      (c) => c.query(`SELECT granted_by FROM membership_permission_grants WHERE id = $1`, [grantId]),
      pool
    );
    expect(grantAfter.rows[0].granted_by).toBeNull();

    // Least-privilege: rota_app cannot DELETE from membership_workplaces
    await expect(
      withTenantPgClient(
        org.teamId,
        (c) => c.query(`DELETE FROM membership_workplaces WHERE id = $1 AND team_id = $2`, [mwId, org.teamId]),
        pool
      )
    ).rejects.toThrow(/permission denied/i);

    // ON DELETE CASCADE: deleting membership_permission_grants' parent membership cascades (after table-owner removes RESTRICT row)
    const ownerClient = await pool.connect();
    try {
      await ownerClient.query('BEGIN');
      await ownerClient.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [org.teamId]);
      await ownerClient.query(`DELETE FROM membership_workplaces WHERE id = $1 AND team_id = $2`, [mwId, org.teamId]);
      await ownerClient.query('COMMIT');
    } catch (e) {
      await ownerClient.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      ownerClient.release();
    }
    await pool.query(`DELETE FROM team_memberships WHERE id = $1`, [mgr.membershipId]);
    const grantCountAfter = await withTenantPgClient(
      org.teamId,
      (c) => c.query(`SELECT COUNT(*)::int AS cnt FROM membership_permission_grants WHERE id = $1`, [grantId]),
      pool
    );
    expect(grantCountAfter.rows[0].cnt).toBe(0);

    // Multi-statement transaction rollback: valid first insert must roll back if second statement fails trigger
    const validShiftId = crypto.randomUUID();
    const staffMain = await addMember({
      teamId: org.teamId,
      role: 'STAFF',
      assignedBranch: 'Main',
      authorizedBranches: ['Main'],
      label: 'tx-staff',
    });
    await expect(
      withTenantPgClient(
        org.teamId,
        async (client) => {
          await client.query(
            `INSERT INTO shifts (id, team_id, user_id, role_required, department, branch, start_time, end_time, status)
             VALUES ($1, $2, $3, 'Cashier', 'Ops', 'Main', '2026-12-16T09:00:00Z', '2026-12-16T17:00:00Z', 'PUBLISHED')`,
            [validShiftId, org.teamId, staffMain.userId]
          );
          // Second insert deliberately violates branch trigger -> whole transaction rolls back
          await client.query(
            `INSERT INTO shifts (id, team_id, user_id, role_required, department, branch, start_time, end_time, status)
             VALUES ($1, $2, $3, 'Cashier', 'Ops', 'ForbiddenBranch', '2026-12-17T09:00:00Z', '2026-12-17T17:00:00Z', 'PUBLISHED')`,
            [crypto.randomUUID(), org.teamId, staffMain.userId]
          );
        },
        pool
      )
    ).rejects.toThrow(/not authorized/i);

    const rolledBackShift = await withTenantPgClient(
      org.teamId,
      (c) => c.query(`SELECT id FROM shifts WHERE id = $1`, [validShiftId]),
      pool
    );
    expect(rolledBackShift.rowCount).toBe(0);
  });

  it('9. enforces append-only triggers and least-privilege grants on ledger, processed_webhooks, and payment_intents', async () => {
    const org = await seedOrg('audit-prot');
    const ledgerId = crypto.randomUUID();
    const webhookId = `evt_${crypto.randomUUID()}`;
    const intentId = crypto.randomUUID();

    await withTenantPgClient(
      org.teamId,
      async (client) => {
        await client.query(
          `INSERT INTO ledger (id, team_id, amount_cents, type, description, reference, entry_type)
           VALUES ($1, $2, 5000, 'CHARGE', 'Sub charge', 'ref-imm-1', 'charge')`,
          [ledgerId, org.teamId]
        );
        await client.query(
          `INSERT INTO payment_intents (id, team_id, kind, plan, seats, amount_cents, currency, status, tx_ref, idempotency_key, provider)
           VALUES ($1, $2, 'activate', 'TEAM', 15, 5000, 'USD', 'PENDING', $3, $4, 'flutterwave')`,
          [intentId, org.teamId, `tx-${intentId}`, `idem-${intentId}`]
        );
      },
      pool
    );
    await pool.query(
      `INSERT INTO processed_webhooks (event_id, provider, event_type) VALUES ($1, 'paystack', 'charge.success')`,
      [webhookId]
    );

    // 1) Even table owner (rota_test_user) with tenant context is blocked by append-only & payment_intent triggers
    const runAsOwnerInOrg = async (fn: (client: pg.PoolClient) => Promise<void>) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [org.teamId]);
        await fn(c);
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        c.release();
      }
    };

    await expect(
      runAsOwnerInOrg(async (c) => {
        await c.query(`UPDATE ledger SET amount_cents = 0 WHERE id = $1`, [ledgerId]);
      })
    ).rejects.toThrow(/append-only/i);

    await expect(
      runAsOwnerInOrg(async (c) => {
        await c.query(`DELETE FROM ledger WHERE id = $1`, [ledgerId]);
      })
    ).rejects.toThrow(/append-only/i);

    // payment_intents: forward status PENDING -> PROCESSING works; backward PROCESSING -> PENDING rejected; immutable plan rejected
    await runAsOwnerInOrg(async (c) => {
      await c.query(`UPDATE payment_intents SET status = 'PROCESSING' WHERE id = $1`, [intentId]);
    });
    await expect(
      runAsOwnerInOrg(async (c) => {
        await c.query(`UPDATE payment_intents SET status = 'PENDING' WHERE id = $1`, [intentId]);
      })
    ).rejects.toThrow(/move forward only/i);
    await expect(
      runAsOwnerInOrg(async (c) => {
        await c.query(`UPDATE payment_intents SET plan = 'BUSINESS' WHERE id = $1`, [intentId]);
      })
    ).rejects.toThrow(/immutable fields/i);

    await expect(
      pool.query(`UPDATE processed_webhooks SET event_type = 'tampered' WHERE event_id = $1`, [webhookId])
    ).rejects.toThrow(/append-only/i);
    await expect(
      pool.query(`DELETE FROM processed_webhooks WHERE event_id = $1`, [webhookId])
    ).rejects.toThrow(/append-only/i);
    await expect(pool.query(`TRUNCATE TABLE processed_webhooks`)).rejects.toThrow(/append-only/i);

    // 2) Least-privilege check as rota_app_user (REVOKE takes effect even before triggers)
    const appClient = await pool.connect();
    try {
      await appClient.query('BEGIN');
      await appClient.query('SET LOCAL ROLE rota_app_user');
      await expect(
        appClient.query(`UPDATE ledger SET amount_cents = 0 WHERE id = $1`, [ledgerId])
      ).rejects.toThrow(/permission denied/i);
    } finally {
      await appClient.query('ROLLBACK').catch(() => {});
      appClient.release();
    }
    const appClient2 = await pool.connect();
    try {
      await appClient2.query('BEGIN');
      await appClient2.query('SET LOCAL ROLE rota_app_user');
      await expect(
        appClient2.query(`UPDATE processed_webhooks SET event_type = 'x' WHERE event_id = $1`, [webhookId])
      ).rejects.toThrow(/permission denied|append-only/i);
    } finally {
      await appClient2.query('ROLLBACK').catch(() => {});
      appClient2.release();
    }
    const appClient3 = await pool.connect();
    try {
      await appClient3.query('BEGIN');
      await appClient3.query('SET LOCAL ROLE rota_app_user');
      await expect(appClient3.query(`DELETE FROM payment_intents`)).rejects.toThrow(/permission denied/i);
    } finally {
      await appClient3.query('ROLLBACK').catch(() => {});
      appClient3.release();
    }
  });
});
