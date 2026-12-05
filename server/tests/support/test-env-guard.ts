import path from 'node:path';
import dotenv from 'dotenv';
import {
  STABLE_DB_CONTEXT,
  STABLE_DB_PORT,
  portKind,
  type DbEnvironmentContext,
} from './suite-identity.js';

const PROTECTED_DATABASE_NAMES = new Set([
  'postgres',
  'template0',
  'template1',
  'rota_primary',
  'rota_replica',
]);

const PROTECTED_DATABASE_PREFIX = /^rota_(?:primary|replica|shard)(?:[_-]|\d+|$)/i;
const APPROVED_TEST_DATABASE_PATTERN = /^rota_test(?:[_-]|$)/i;
const APPROVED_TEST_DATABASE_USER = 'rota_test_user';
const PRIVILEGED_DATABASE_USERS = new Set([
  'postgres',
  'rota_test_owner',
  'rota_owner',
  'root',
  'superuser',
]);
const LOCAL_REDIS_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function getPermittedTestDatabaseHosts(): Set<string> {
  const configured = (process.env.TEST_DATABASE_ALLOWED_HOSTS || '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);

  if (configured.length === 0) {
    throw new Error(
      '[TEST ISOLATION] TEST_DATABASE_ALLOWED_HOSTS is required. List every permitted test database host explicitly.'
    );
  }

  return new Set(configured);
}

export function assertApprovedTestDatabaseUrl(
  value: string | undefined | null,
  label = 'TEST_DATABASE_URL',
  context: DbEnvironmentContext = STABLE_DB_CONTEXT
): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) {
    throw new Error(`[TEST ISOLATION] ${label} is required. Tests must not fall back to development databases.`);
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`[TEST ISOLATION] ${label} is not a valid URL.`);
  }

  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`[TEST ISOLATION] ${label} must use postgres: or postgresql:.`);
  }

  if (!(context.allowedPorts as readonly string[]).includes(url.port)) {
    throw new Error(
      `[TEST ISOLATION] ${label} must use port ${context.allowedPorts.join(' or ')}; got "${url.port || 'implicit default 5432'}".`
    );
  }

  const isMixedStablePrimary =
    context.port === STABLE_DB_PORT &&
    (context.allowedPorts as readonly string[]).includes(STABLE_DB_PORT) &&
    label !== 'MIGRATION_DATABASE_URL' &&
    label !== 'DISPOSABLE_TEMP_DB_URL';

  if (
    context.fullMigrationReplay &&
    portKind(url.port) === 'stable' &&
    context.disposablePort &&
    !isMixedStablePrimary
  ) {
    throw new Error(
      `[TEST ISOLATION] ${label} belongs to a full migration replay suite and must use disposable port ${context.disposablePort}.`
    );
  }

  const permittedHosts = getPermittedTestDatabaseHosts();
  const host = url.hostname.toLowerCase();
  if (!permittedHosts.has(host)) {
    throw new Error(
      `[TEST ISOLATION] Host "${host}" in ${label} is not in TEST_DATABASE_ALLOWED_HOSTS.`
    );
  }

  const databaseName = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!databaseName) {
    throw new Error(`[TEST ISOLATION] ${label} must name a dedicated test database.`);
  }

  const normalizedName = databaseName.toLowerCase();
  if (PROTECTED_DATABASE_NAMES.has(normalizedName) || PROTECTED_DATABASE_PREFIX.test(databaseName)) {
    throw new Error(
      `[TEST ISOLATION] Protected database "${databaseName}" is forbidden in ${label}.`
    );
  }

  if (!APPROVED_TEST_DATABASE_PATTERN.test(databaseName)) {
    throw new Error(
      `[TEST ISOLATION] Database "${databaseName}" is not an approved test database. Approved names must match ^rota_test(?:[_-]|$).`
    );
  }

  if (!url.hostname || !url.username) {
    throw new Error(`[TEST ISOLATION] ${label} must include a hostname and username.`);
  }

  const normalizedUser = url.username.toLowerCase();
  if (PRIVILEGED_DATABASE_USERS.has(normalizedUser)) {
    throw new Error(
      `[TEST ISOLATION] Privileged database user "${url.username}" is forbidden in ${label}.`
    );
  }

  if (context.suiteKey && normalizedUser !== APPROVED_TEST_DATABASE_USER) {
    throw new Error(
      `[TEST ISOLATION] ${label} must use ${APPROVED_TEST_DATABASE_USER} for suite "${context.suiteKey}".`
    );
  }

  if (context.kind === 'disposable') {
    if (host !== '127.0.0.1') {
      throw new Error(
        `[TEST ISOLATION] ${label} for a disposable cluster must use 127.0.0.1.`
      );
    }
    if (url.password) {
      throw new Error(
        `[TEST ISOLATION] ${label} for a disposable cluster must not contain a password.`
      );
    }
  }

  return url.toString();
}

/**
 * Guard used by migration tests before any migration pool is created.
 */
export function assertApprovedMigrationTarget(
  value: string | undefined | null,
  context: DbEnvironmentContext = STABLE_DB_CONTEXT
): string {
  return assertApprovedTestDatabaseUrl(value, 'MIGRATION_DATABASE_URL', context);
}

const TEST_DATABASE_ENVIRONMENT_VARIABLES = [
  'DATABASE_URL',
  'DATABASE_APP_URL',
  'DATABASE_PRIMARY_URL',
  'DATABASE_ADMIN_URL',
  'DATABASE_REPLICA_URL',
  'DATABASE_APP_REPLICA_URL',
  'DATABASE_SHARD0_URL',
  'DATABASE_SHARD1_URL',
  'MIGRATION_DATABASE_URL',
  'MIGRATION_REPLICA_URL',
  'MIGRATION_SHARD1_URL',
] as const;

/**
 * Rebind all process-level DB settings after a suite bootstrap changes the
 * active test database. This must revalidate the derived URL before use.
 */
export function applyApprovedTestDatabaseUrl(
  value: string | undefined | null,
  context: DbEnvironmentContext = STABLE_DB_CONTEXT,
  label = 'TEST_DATABASE_URL'
): string {
  const approvedUrl = assertApprovedTestDatabaseUrl(value, label, context);
  process.env.TEST_DATABASE_URL = approvedUrl;
  for (const name of TEST_DATABASE_ENVIRONMENT_VARIABLES) {
    process.env[name] = approvedUrl;
  }
  return approvedUrl;
}

export function assertApprovedTestRedisUrl(
  value: string | undefined | null,
  label = 'TEST_REDIS_URL'
): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) {
    throw new Error(`[TEST ISOLATION] ${label} is required when TEST_REDIS_MODE=isolated.`);
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`[TEST ISOLATION] ${label} is not a valid URL.`);
  }

  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
    throw new Error(`[TEST ISOLATION] ${label} must use redis: or rediss:.`);
  }

  const port = url.port || '6379';
  const host = url.hostname.toLowerCase();
  if (port === '6379' && LOCAL_REDIS_HOSTS.has(host)) {
    throw new Error(`[TEST ISOLATION] ${label} must not target shared Redis on localhost:6379.`);
  }

  if (!url.hostname) {
    throw new Error(`[TEST ISOLATION] ${label} must include a hostname.`);
  }

  return url.toString();
}

/**
 * Fail-closed test environment configuration.
 *
 * This must run before application, database, migrator, or queue modules are
 * imported. It intentionally overwrites all production connection settings so
 * module-level pools and clients cannot silently select development services.
 */
export function configureTestEnvironment(
  context: DbEnvironmentContext = STABLE_DB_CONTEXT
): void {
  dotenv.config({ path: path.resolve(process.cwd(), '.env.test') });

  process.env.NODE_ENV = 'test';

  applyApprovedTestDatabaseUrl(process.env.TEST_DATABASE_URL, context);
  process.env.ROTA_TEST_DB_PORT = context.port;
  process.env.ROTA_TEST_DB_KIND = context.kind;

  process.env.DATABASE_REPLICA_ENABLED = 'false';
  process.env.AUTO_MIGRATE = 'false';

  const redisMode = (process.env.TEST_REDIS_MODE || 'mock').toLowerCase();
  if (redisMode === 'mock') {
    process.env.REDIS_URL = 'redis://test-redis.invalid:6380/15';
    process.env.REDIS_HOST = 'test-redis.invalid';
    process.env.REDIS_PORT = '6380';
    return;
  }

  if (redisMode === 'isolated') {
    const testRedisUrl = assertApprovedTestRedisUrl(process.env.TEST_REDIS_URL);
    const url = new URL(testRedisUrl);
    process.env.REDIS_URL = testRedisUrl;
    process.env.REDIS_HOST = url.hostname;
    process.env.REDIS_PORT = url.port || '6379';
    return;
  }

  throw new Error(
    `[TEST ISOLATION] Unknown TEST_REDIS_MODE "${redisMode}". Use "mock" or "isolated".`
  );
}
