import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { getMigrationConnectionStrings } from '../../src/db/migrator.js';

export const PAYMENTS_DB_HOSTS = new Set(['127.0.0.1', 'localhost']);
export const PAYMENTS_DB_PORT = 5440;
export const PAYMENTS_DB_NAME = 'rota_payments_dev';
// Payments uses DB-backed jobs only. Redis constants are retained for the
// optional standalone helper below and are NOT required by the DB guard.
export const PAYMENTS_REDIS_URL = 'redis://127.0.0.1:6380';
export const PAYMENTS_REDIS_PORT = 6380;
export const PAYMENTS_REDIS_KEY_PREFIX = 'payments:';
export const FORBIDDEN_DB_PORTS = new Set([5432, 5433, 5434]);
export const FORBIDDEN_DB_NAMES = new Set(['rota_primary', 'rota_replica', 'rota_shard2', 'postgres', 'template0', 'template1']);

export const PAYMENTS_DB_URL_KEYS = [
  'DATABASE_URL', 'POSTGRES_URL', 'DATABASE_PRIMARY_URL', 'DATABASE_APP_URL',
  'DATABASE_ADMIN_URL', 'MIGRATION_DATABASE_URL',
  'DATABASE_REPLICA_URL', 'DATABASE_APP_REPLICA_URL', 'MIGRATION_REPLICA_URL',
  'DATABASE_SHARD0_URL', 'DATABASE_SHARD1_URL', 'MIGRATION_SHARD1_URL',
  'DATABASE_SHARD2_URL', 'MIGRATION_SHARD2_URL', 'DATABASE_SHARD_URL',
  'TEST_DATABASE_URL', 'TEST_DATABASE_ADMIN_URL', 'MIGRATION_TEST_DATABASE_URL',
  'ROTA_TEST_DATABASE_URL', 'ROTA_TEST_ADMIN_URL', 'DATABASE_TEMP_URL',
] as const;

const REQUIRED_DB_URL_KEYS = [
  'DATABASE_PRIMARY_URL', 'DATABASE_APP_URL', 'DATABASE_ADMIN_URL', 'MIGRATION_DATABASE_URL',
  'MIGRATION_REPLICA_URL', 'DATABASE_REPLICA_URL', 'DATABASE_APP_REPLICA_URL',
  'DATABASE_SHARD0_URL', 'DATABASE_SHARD1_URL', 'MIGRATION_SHARD1_URL',
  'DATABASE_SHARD2_URL', 'MIGRATION_SHARD2_URL', 'DATABASE_SHARD_URL',
] as const;

type Env = NodeJS.ProcessEnv | Record<string, string | undefined>;

function normalizedDatabaseName(pathname: string): string {
  const db = decodeURIComponent(pathname.replace(/^\//, ''));
  return db || '';
}

export function assertPaymentsDbTarget(target: string, source = 'DB'): void {
  let url: URL;
  try { url = new URL(target); } catch { throw new Error(`${source}: invalid DB URL`); }
  const protocol = url.protocol.replace(':', '').toLowerCase();
  if (!['postgres', 'postgresql'].includes(protocol)) throw new Error(`${source}: protocol must be postgres/postgresql`);
  const host = (url.hostname || '').toLowerCase();
  if (!PAYMENTS_DB_HOSTS.has(host)) throw new Error(`${source}: host ${host || '<empty>'} not allowed; only 127.0.0.1/localhost`);
  const port = url.port ? Number(url.port) : 5432;
  if (port !== PAYMENTS_DB_PORT || FORBIDDEN_DB_PORTS.has(port)) throw new Error(`${source}: port ${port} not allowed; only ${PAYMENTS_DB_PORT}`);
  const expectedHost = `${url.hostname}:${PAYMENTS_DB_PORT}`.toLowerCase();
  if (url.host.toLowerCase() !== expectedHost) throw new Error(`${source}: multi-host/socket/userinfo target not allowed`);
  const db = normalizedDatabaseName(url.pathname);
  if (db !== PAYMENTS_DB_NAME || FORBIDDEN_DB_NAMES.has(db)) throw new Error(`${source}: database ${db || '<empty>'} not allowed; only ${PAYMENTS_DB_NAME}`);
  for (const key of ['database', 'host', 'port', 'hostaddr', 'service', 'options']) {
    if (url.searchParams.has(key)) throw new Error(`${source}: query ${key} override not allowed`);
  }
}

const SERVER_ROOT = fileURLToPath(new URL('../..', import.meta.url));

export function resolvePaymentsEnvPath(
  envPath?: string,
  env: Env = process.env
): string {
  if (envPath !== undefined) {
    const cleanArg = envPath.trim();
    if (!cleanArg) {
      throw new Error('PAYMENTS_ENV_FILE cannot be empty or whitespace-only.');
    }
    const resolved = path.resolve(cleanArg);
    if (!fs.existsSync(resolved)) {
      throw new Error(`PAYMENTS_ENV_FILE not found: ${resolved}`);
    }
    return resolved;
  }

  if (env.PAYMENTS_ENV_FILE !== undefined) {
    const configured = env.PAYMENTS_ENV_FILE.trim();
    if (!configured) {
      throw new Error('PAYMENTS_ENV_FILE cannot be empty or whitespace-only.');
    }
    const resolved = path.isAbsolute(configured)
      ? configured
      : path.resolve(SERVER_ROOT, configured);
    if (!fs.existsSync(resolved)) {
      throw new Error(`PAYMENTS_ENV_FILE not found: ${resolved}`);
    }
    return resolved;
  }

  const dedicatedPaymentsEnv = path.join(SERVER_ROOT, '.env.payments');
  if (fs.existsSync(dedicatedPaymentsEnv)) {
    return dedicatedPaymentsEnv;
  }

  return path.join(SERVER_ROOT, '.env');
}

export function loadPaymentsEnv(envPath?: string): string {
  const p = resolvePaymentsEnvPath(envPath, process.env);
  dotenv.config({ path: p, override: false });
  return p;
}

export function assertPaymentsDatabaseSafe(env: Env = process.env): void {
  for (const key of PAYMENTS_DB_URL_KEYS) {
    const value = env[key];
    if (!value) throw new Error(`${key} required; no shared/default DB fallback allowed`);
    assertPaymentsDbTarget(value, key);
  }
  for (const key of REQUIRED_DB_URL_KEYS) {
    const value = env[key];
    if (!value) throw new Error(`${key} required; no shared/default DB fallback allowed`);
    assertPaymentsDbTarget(value, key);
  }

  const pgHost = env.PGHOST;
  if (!pgHost) throw new Error(`PGHOST required; no default; only 127.0.0.1/localhost`);
  if (!PAYMENTS_DB_HOSTS.has(pgHost.toLowerCase())) throw new Error(`PGHOST not allowed: ${pgHost}`);
  const pgPortRaw = env.PGPORT;
  if (!pgPortRaw) throw new Error(`PGPORT required; no default; only ${PAYMENTS_DB_PORT}`);
  if (Number(pgPortRaw) !== PAYMENTS_DB_PORT) throw new Error(`PGPORT not allowed: ${pgPortRaw}; only ${PAYMENTS_DB_PORT}`);
  const pgDb = env.PGDATABASE;
  if (!pgDb) throw new Error(`PGDATABASE required; no default; only ${PAYMENTS_DB_NAME}`);
  if (pgDb !== PAYMENTS_DB_NAME) throw new Error(`PGDATABASE not allowed: ${pgDb}; only ${PAYMENTS_DB_NAME}`);

  const pgOptions = env.PGOPTIONS || '';
  if (/(?:-c\s+)?(?:search_path|database|host|port)\s*=/i.test(pgOptions)) throw new Error(`PGOPTIONS target override not allowed: ${pgOptions}`);

  // Deliberately no Redis requirement: payment jobs are DB-backed and no Redis
  // connection is used by payments. assertPaymentsRedisSafe is opt-in only.
  if (env.AUTO_MIGRATE !== 'false') throw new Error('AUTO_MIGRATE must be false for payments DB tests');
  if (env.REQUIRE_DATABASE !== 'true') throw new Error('REQUIRE_DATABASE must be true for payments DB tests');
  if (env.ALLOW_IN_MEMORY_FALLBACK !== 'false') throw new Error('ALLOW_IN_MEMORY_FALLBACK must be false for payments DB tests');
  if (env.DATABASE_REPLICA_ENABLED !== 'false') throw new Error('DATABASE_REPLICA_ENABLED must be false for payments DB tests');

  for (const node of getMigrationConnectionStrings()) assertPaymentsDbTarget(node.url, `getMigrationConnectionStrings:${node.name}`);
}

// No DB defaults are provided here. Required targets are validated before the original migrator runs.

export function assertPaymentsRedisSafe(env: Env = process.env): void {
  if (!env.REDIS_URL) throw new Error(`REDIS_URL required; no default; only local safe Redis port ${PAYMENTS_REDIS_PORT}`);
  const urls = [env.REDIS_URL, env.PAYMENTS_REDIS_URL].filter((v): v is string => typeof v === 'string' && v.length > 0);
  if (urls.length === 0) throw new Error(`REDIS_URL/PAYMENTS_REDIS_URL required; only ${PAYMENTS_REDIS_URL} allowed`);
  for (const redisUrl of urls) {
    let url: URL;
    try { url = new URL(redisUrl); } catch { throw new Error('REDIS_URL invalid'); }
    const protocol = url.protocol.replace(':', '').toLowerCase();
    if (!['redis', 'rediss'].includes(protocol)) throw new Error(`REDIS_URL protocol not allowed: ${protocol}`);
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') throw new Error(`REDIS_URL host not allowed: ${url.hostname}`);
    const port = url.port ? Number(url.port) : 6379;
    if (port !== PAYMENTS_REDIS_PORT) throw new Error(`REDIS_URL port not allowed: ${port}; only ${PAYMENTS_REDIS_PORT}`);
    if (port === 6379 || url.hostname.includes('rota-redis')) throw new Error('shared Redis 6379/rota-redis not allowed');
    if (url.username || url.password) throw new Error('REDIS_URL credentials not allowed');
    if (url.pathname && url.pathname !== '/' && url.pathname !== '/0') throw new Error(`REDIS_URL database path not allowed: ${url.pathname}; only default DB 0`);
  }
  const redisHost = (env.REDIS_HOST || '').toLowerCase();
  if (!redisHost) throw new Error(`REDIS_HOST required; no default; only 127.0.0.1/localhost port ${PAYMENTS_REDIS_PORT}`);
  if (redisHost !== '127.0.0.1' && redisHost !== 'localhost') {
    throw new Error(`REDIS_HOST not allowed: ${env.REDIS_HOST}`);
  }
  const redisPortRaw = env.REDIS_PORT;
  if (redisPortRaw === undefined || redisPortRaw === '') throw new Error(`REDIS_PORT required; no default; only ${PAYMENTS_REDIS_PORT}`);
  if (Number(redisPortRaw) !== PAYMENTS_REDIS_PORT) {
    throw new Error(`REDIS_PORT not allowed: ${redisPortRaw}; only ${PAYMENTS_REDIS_PORT}`);
  }
  if (redisHost === 'rota-redis' || redisPortRaw === '6379') throw new Error('shared Redis not allowed');
  if (env.REDIS_DB && env.REDIS_DB !== '0') throw new Error(`REDIS_DB not allowed: ${env.REDIS_DB}`);
}

export function assertPaymentsRedisKey(key: string): string {
  if (!key.startsWith(PAYMENTS_REDIS_KEY_PREFIX)) throw new Error(`Redis key must start with ${PAYMENTS_REDIS_KEY_PREFIX}`);
  if (key === 'FLUSHALL' || key === 'FLUSHDB' || /(^|:)flush(all|db)$/i.test(key)) throw new Error('FLUSHALL/FLUSHDB not allowed');
  return key;
}

export function assertNoRedisFlush(command: string): void {
  if (/\b(FLUSHALL|FLUSHDB)\b/i.test(command)) throw new Error('FLUSHALL/FLUSHDB not allowed');
}

export async function assertPaymentsDbConnection(client: pg.PoolClient, expectedPort = PAYMENTS_DB_PORT): Promise<void> {
  // Container Postgres listens on 5432; Docker maps host 5440 -> container 5432. Check client side, not inet_server_port().
  const clientHost = (client.host || '').toLowerCase();
  const clientPort = Number(client.port);
  if (!PAYMENTS_DB_HOSTS.has(clientHost)) throw new Error(`Client host ${clientHost || '<empty>'}; abort, only 127.0.0.1/localhost`);
  if (clientPort !== expectedPort || clientPort !== PAYMENTS_DB_PORT) throw new Error(`Client port ${clientPort}; abort, only ${PAYMENTS_DB_PORT}`);
  if (client.database !== PAYMENTS_DB_NAME) throw new Error(`Client database ${client.database || '<empty>'}; abort, only ${PAYMENTS_DB_NAME}`);

  const res = await client.query<{ database: string; marker: string | null; schema: string }>(
    `SELECT current_database() AS database, current_setting('payments.sandbox', true) AS marker, current_schema() AS schema`
  );
  const row = res.rows[0];
  if (!row) throw new Error('Cannot verify current_database/payments.sandbox/current_schema');
  const db = String(row.database);
  if (db !== PAYMENTS_DB_NAME) throw new Error(`Connected database ${db}; abort, only ${PAYMENTS_DB_NAME}`);
  if (row.marker !== PAYMENTS_DB_NAME) throw new Error(`Missing/wrong payments.sandbox marker ${row.marker || '<null>'}; abort`);
  if (String(row.schema || 'public') !== 'public') throw new Error(`Connected schema ${row.schema}; abort, only public`);
}

export async function withPaymentsDbClient<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await assertPaymentsDbConnection(client);
    return await fn(client);
  } finally { client.release(); }
}

export function assertPaymentsMigrationEnv(env: NodeJS.ProcessEnv = process.env): void {
  assertPaymentsDatabaseSafe(env);
  for (const node of getMigrationConnectionStrings()) assertPaymentsDbTarget(node.url, `getMigrationConnectionStrings:${node.name}`);
}
