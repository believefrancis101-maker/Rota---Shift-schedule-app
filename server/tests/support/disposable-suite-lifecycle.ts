import crypto from 'node:crypto';
import pg from 'pg';
import { runMigrationsForPool } from '../../src/db/migrator.js';
import {
  DISPOSABLE_MIGRATION_USER,
  assertDisposableConnectionUrl,
  resolveDisposablePostgresConfig,
  revokeDisposableDefinerMigrationMembership,
  startDisposablePostgres,
  type DisposablePostgresCluster,
  type DisposablePostgresConfig,
} from './disposable-postgres.js';
import {
  STABLE_DB_PORT,
  assertDbSuiteMatchesFile,
  getDbSuiteByKey,
  resolveDbSuiteFromEnv,
  toDbEnvironmentContext,
  type DbEnvironmentContext,
} from './suite-identity.js';
import {
  assertApprovedMigrationTarget,
  assertApprovedTestDatabaseUrl,
} from './test-env-guard.js';

const { Pool } = pg;

const TEMP_DB_NAME_PATTERN = /^rota_test_[a-z0-9_]+$/;

export function withDatabaseName(rawUrl: string, dbName: string): string {
  const url = new URL(rawUrl);
  url.pathname = `/${encodeURIComponent(dbName)}`;
  return url.toString();
}

export function quoteSqlIdentifier(id: string): string {
  return `"${id.replace(/"/g, '""')}"`;
}

export function assertDisposableSuiteContext(
  suiteKey: string,
  config: DisposablePostgresConfig,
  context: DbEnvironmentContext
): void {
  if (context.suiteKey !== suiteKey || context.kind !== 'disposable' || context.port !== config.port) {
    throw new Error(
      `[DISPOSABLE PG] Expected disposable suite "${suiteKey}" on port "${config.port}", got suite="${context.suiteKey || '(none)'}" kind="${context.kind}" port="${context.port}".`
    );
  }
}

export async function assertConnectedDatabaseIdentity(
  pool: pg.Pool,
  expectedDatabase: string,
  expectedRole: string = DISPOSABLE_MIGRATION_USER
): Promise<void> {
  const res = await pool.query<{
    db_name: string;
    role_name: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
  }>(
    `SELECT current_database() AS db_name,
            current_user AS role_name,
            r.rolsuper,
            r.rolbypassrls
     FROM pg_roles r
     WHERE r.rolname = current_user
     LIMIT 1`
  );
  const row = res.rows[0];
  if (!row) {
    throw new Error('[DISPOSABLE PG] Unable to verify active PostgreSQL session identity.');
  }
  if (row.db_name !== expectedDatabase) {
    throw new Error(
      `[DISPOSABLE PG] Connected to unexpected database "${row.db_name}"; expected "${expectedDatabase}".`
    );
  }
  if (row.role_name !== expectedRole) {
    throw new Error(
      `[DISPOSABLE PG] Connected as unexpected role "${row.role_name}"; expected "${expectedRole}".`
    );
  }
  if (row.rolsuper || row.rolbypassrls) {
    throw new Error(
      `[DISPOSABLE PG] Connected role "${row.role_name}" unexpectedly has SUPERUSER or BYPASSRLS.`
    );
  }
}

export interface DisposableSuiteHarnessOptions {
  readonly suiteKey:
    | 'workplaces'
    | 'membership'
    | 'legacy-reconciliation'
    | 'availability'
    | 'core-integration'
    | 'payment-integration'
    | 'stage3-1-hardening'
    | 'stage3-2-workplaces'
    | 'stage3-2-reconciliation'
    | 'stage3-3-audit';
  readonly tempDbPrefix: string;
}

export interface DisposableSuiteHarness {
  readonly tempDb: string;
  readonly config: DisposablePostgresConfig;
  setup(testPath?: string): Promise<void>;
  teardown(): Promise<void>;
  requireDb(): pg.Pool;
  getBaseUrl(): string;
}

export function createDisposableSuiteHarness(
  options: DisposableSuiteHarnessOptions
): DisposableSuiteHarness {
  if (!TEMP_DB_NAME_PATTERN.test(options.tempDbPrefix)) {
    throw new Error(`[DISPOSABLE PG] Invalid temporary database prefix "${options.tempDbPrefix}".`);
  }

  const config = resolveDisposablePostgresConfig(options.suiteKey);
  const tempDb = `${options.tempDbPrefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const tempDbPattern = new RegExp(`^${options.tempDbPrefix}_[a-f0-9]{12}$`);

  let cluster: DisposablePostgresCluster | undefined;
  let adminPool: pg.Pool | undefined;
  let tempPool: pg.Pool | undefined;
  let baseUrl = '';

  async function teardown(): Promise<void> {
    const activeTempPool = tempPool;
    const activeAdminPool = adminPool;
    const activeCluster = cluster;
    tempPool = undefined;
    adminPool = undefined;
    cluster = undefined;
    baseUrl = '';

    try {
      await activeTempPool?.end().catch(() => {});
      if (activeAdminPool) {
        await activeAdminPool
          .query(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
            [tempDb]
          )
          .catch(() => {});
        await activeAdminPool.query(`DROP DATABASE IF EXISTS ${quoteSqlIdentifier(tempDb)}`).catch(() => {});
        await activeAdminPool.end().catch(() => {});
      }
    } finally {
      await activeCluster?.stop();
    }
  }

  async function setup(testPath?: string): Promise<void> {
    const context = assertDbSuiteMatchesFile(testPath, resolveDbSuiteFromEnv());
    assertApprovedTestDatabaseUrl(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL', context);

    const disposableContext =
      context.port === STABLE_DB_PORT && context.disposablePort === config.port
        ? toDbEnvironmentContext(getDbSuiteByKey(options.suiteKey)!, config.port)
        : context;
    assertDisposableSuiteContext(options.suiteKey, config, disposableContext);

    cluster = await startDisposablePostgres(options.suiteKey);
    try {
      assertDisposableConnectionUrl(cluster.url, config);
      assertApprovedMigrationTarget(cluster.url, disposableContext);
      baseUrl = cluster.url;

      const adminDbUrl = withDatabaseName(cluster.url, 'postgres');
      const tempDbUrl = withDatabaseName(cluster.url, tempDb);
      assertDisposableConnectionUrl(tempDbUrl, config, tempDbPattern);
      assertApprovedTestDatabaseUrl(tempDbUrl, 'DISPOSABLE_TEMP_DB_URL', disposableContext);

      adminPool = new Pool({ connectionString: adminDbUrl, max: 2, connectionTimeoutMillis: 5000 });
      await assertConnectedDatabaseIdentity(adminPool, 'postgres', DISPOSABLE_MIGRATION_USER);

      await adminPool.query(`CREATE DATABASE ${quoteSqlIdentifier(tempDb)}`);
      tempPool = new Pool({ connectionString: tempDbUrl, max: 4, connectionTimeoutMillis: 5000 });
      await assertConnectedDatabaseIdentity(tempPool, tempDb, DISPOSABLE_MIGRATION_USER);

      await runMigrationsForPool(tempPool);
      await revokeDisposableDefinerMigrationMembership(config);
    } catch (error) {
      await teardown();
      throw error;
    }
  }

  function requireDb(): pg.Pool {
    if (!tempPool) {
      throw new Error('TEST_DB_UNAVAILABLE: isolated temporary test database required');
    }
    return tempPool;
  }

  function getBaseUrl(): string {
    if (!baseUrl) {
      throw new Error('TEST_DB_UNAVAILABLE: disposable cluster base URL is not initialized');
    }
    return baseUrl;
  }

  return {
    tempDb,
    config,
    setup,
    teardown,
    requireDb,
    getBaseUrl,
  };
}
