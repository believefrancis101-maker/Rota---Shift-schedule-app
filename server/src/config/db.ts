import pg from 'pg';
import { Redis } from 'ioredis';
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import type { RotaDatabase } from '../db/types.js';
import { getMigrationStatus } from '../db/migrator.js';

const { Pool } = pg;

/**
 * Connection Pooling Configuration:
 * Pool size is capped at 20 connections per instance.
 * Justification: PostgreSQL default max_connections is typically 100.
 * Allocating 20 pooled connections multiplexed over asynchronous Node.js non-blocking I/O
 * comfortably handles over 1,000 req/sec while preserving connection overhead for
 * background workers, replication slots, and avoiding the "Amaka's bakery" Valentine's Day crash.
 */
const POOL_CONFIG = {
  max: 20, // Max clients in pool
  idleTimeoutMillis: 30000, // Close idle clients after 30s
  connectionTimeoutMillis: 3000, // Return an error after 3s if connection could not be established
};

// PostgreSQL Primary Application Connection Pool (Least-privilege NOSUPERUSER / NOBYPASSRLS login)
export const primaryPool = new Pool({
  connectionString:
    process.env.DATABASE_APP_URL ||
    process.env.DATABASE_PRIMARY_URL ||
    'postgresql://rota_app_user:rota_app_password@localhost:5432/rota_primary',
  ...POOL_CONFIG,
});

// PostgreSQL Read Replica Application Connection Pool
export const replicaPool = new Pool({
  connectionString:
    process.env.DATABASE_APP_REPLICA_URL ||
    process.env.DATABASE_REPLICA_URL ||
    'postgresql://rota_app_user:rota_app_password@localhost:5433/rota_replica',
  ...POOL_CONFIG,
});

// Redis client for Caching, Rate Limiting, Idempotency, and RYOW marker
export const redisClient = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
  maxRetriesPerRequest: null,
  enableOfflineQueue: false,
  retryStrategy(times) {
    const delay = Math.min(times * 100, 3000);
    return delay;
  },
  lazyConnect: true,
});

redisClient.on('error', () => {
  // Graceful silence for offline local environment
});

primaryPool.on('error', () => {
  // Graceful silence for offline DB pool client
});

replicaPool.on('error', () => {
  // Graceful silence for offline DB pool client
});

/**
 * "Read Your Own Writes" (RYOW) Router
 * 
 * Replication lag problem: After a user writes to Primary, an immediate read to a Replica
 * can return stale data.
 * Solution: When a user performs a write, we set `ryow:<userId>` in Redis for 5 seconds.
 * Any read query for that user within this 5-second window is routed directly to the Primary.
 */
const kyselyByPool = new WeakMap<pg.Pool, Kysely<RotaDatabase>>();

export function getKyselyForPool(pool: pg.Pool): Kysely<RotaDatabase> {
  const existing = kyselyByPool.get(pool);
  if (existing) return existing;
  const instance = new Kysely<RotaDatabase>({
    dialect: new PostgresDialect({ pool }),
  });
  kyselyByPool.set(pool, instance);
  return instance;
}

export const primaryDb = getKyselyForPool(primaryPool);
export const replicaDb = getKyselyForPool(replicaPool);

/**
 * Returns whether silent in-memory Map fallbacks are permitted when PostgreSQL is unavailable.
 * Production mode disables in-memory fallback unless explicitly overridden via ALLOW_IN_MEMORY_FALLBACK=true.
 */
export function isInMemoryFallbackAllowed(): boolean {
  if (process.env.REQUIRE_DATABASE === 'true') return false;
  if (process.env.ALLOW_IN_MEMORY_FALLBACK === 'true') return true;
  if (process.env.ALLOW_IN_MEMORY_FALLBACK === 'false') return false;
  return process.env.NODE_ENV !== 'production';
}

export async function getDbClientForRead(userId?: string): Promise<pg.Pool> {
  if (process.env.DATABASE_REPLICA_ENABLED !== 'true') {
    return primaryPool;
  }

  if (userId) {
    try {
      const hasRecentWrite = await redisClient.exists(`ryow:${userId}`);
      if (hasRecentWrite === 1) {
        return primaryPool;
      }
    } catch {
      return primaryPool;
    }
  }

  // Fallback safely if replica is unreachable
  try {
    await replicaPool.query('SELECT 1');
    return replicaPool;
  } catch {
    return primaryPool;
  }
}

export async function getKyselyForRead(userId?: string): Promise<Kysely<RotaDatabase>> {
  const pool = await getDbClientForRead(userId);
  return getKyselyForPool(pool);
}

/**
 * Executes a Kysely callback inside a PostgreSQL transaction scoped to `teamId`
 * via transaction-local `set_config('app.current_tenant_id', teamId, true)`.
 * Rejects empty/missing tenantId so tenant queries fail closed.
 */
export async function withTenantTransaction<T>(
  teamId: string,
  fn: (trx: Transaction<RotaDatabase>) => Promise<T>,
  pool: pg.Pool = primaryPool
): Promise<T> {
  const cleanTeamId = typeof teamId === 'string' ? teamId.trim() : '';
  if (!cleanTeamId) {
    throw new Error('Tenant context teamId is required for withTenantTransaction');
  }
  const db = getKyselyForPool(pool);
  return db.transaction().execute(async (trx) => {
    await sql`SET LOCAL ROLE rota_app`.execute(trx);
    await sql`SELECT set_config('app.current_tenant_id', ${cleanTeamId}, true)`.execute(trx);
    return fn(trx);
  });
}

/**
 * Executes a raw pg.PoolClient callback inside a transaction-local tenant RLS scope.
 */
export async function withTenantPgClient<T>(
  teamId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
  pool: pg.Pool = primaryPool,
  options?: { isolationLevel?: 'READ COMMITTED' | 'REPEATABLE READ' }
): Promise<T> {
  const cleanTeamId = typeof teamId === 'string' ? teamId.trim() : '';
  if (!cleanTeamId) {
    throw new Error('Tenant context teamId is required for withTenantPgClient');
  }
  const client = await pool.connect();
  try {
    const beginSql =
      options?.isolationLevel === 'REPEATABLE READ'
        ? 'BEGIN ISOLATION LEVEL REPEATABLE READ'
        : 'BEGIN';
    await client.query(beginSql);
    await client.query('SET LOCAL ROLE rota_app');
    await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [cleanTeamId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch { }
    throw err;
  } finally {
    client.release();
  }
}

export interface DatabaseRoleInfo {
  name: string;
  isSuperuser: boolean;
  bypassRls: boolean;
}

export interface DatabaseHealthStatus {
  primaryConnected: boolean;
  replicaConnected: boolean;
  schemaMigrationsReady: boolean;
  appliedMigrations: string[];
  pendingMigrations: string[];
  checksumMismatches: string[];
  role?: DatabaseRoleInfo;
  error?: string;
}

export async function checkDatabaseHealth(): Promise<DatabaseHealthStatus> {
  let primaryConnected = false;
  let replicaConnected = false;
  let schemaMigrationsReady = false;
  let appliedMigrations: string[] = [];
  let pendingMigrations: string[] = [];
  let checksumMismatches: string[] = [];
  let role: DatabaseRoleInfo | undefined;
  let error: string | undefined;

  try {
    const roleRes = await primaryPool.query<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT r.rolname, r.rolsuper, r.rolbypassrls
       FROM pg_roles r
       WHERE r.rolname = current_user
       LIMIT 1`
    );
    primaryConnected = true;
    if (roleRes.rows[0]) {
      role = {
        name: roleRes.rows[0].rolname,
        isSuperuser: Boolean(roleRes.rows[0].rolsuper),
        bypassRls: Boolean(roleRes.rows[0].rolbypassrls),
      };
    }

    const migTable = await primaryPool.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'schema_migrations'
       ) AS exists`
    );
    schemaMigrationsReady = Boolean(migTable.rows[0]?.exists);
    if (schemaMigrationsReady) {
      const migStatus = await getMigrationStatus(primaryPool);
      appliedMigrations = migStatus.applied;
      pendingMigrations = migStatus.pending;
      checksumMismatches = migStatus.checksumMismatches;
    }
  } catch (err: any) {
    error = err?.code || err?.message || 'Primary database unreachable';
  }

  if (process.env.DATABASE_REPLICA_ENABLED === 'true') {
    try {
      await replicaPool.query('SELECT 1');
      replicaConnected = true;
    } catch {
      replicaConnected = false;
    }
  } else {
    replicaConnected = primaryConnected;
  }

  return {
    primaryConnected,
    replicaConnected,
    schemaMigrationsReady,
    appliedMigrations,
    pendingMigrations,
    checksumMismatches,
    ...(role ? { role } : {}),
    ...(error ? { error } : {}),
  };
}

export async function assertDatabaseReady(): Promise<DatabaseHealthStatus> {
  const health = await checkDatabaseHealth();
  if (!health.primaryConnected && !isInMemoryFallbackAllowed()) {
    throw new Error(
      `PostgreSQL primary connection failed (${health.error || 'unknown error'}). Refusing to start without persistence.`
    );
  }
  if (
    health.primaryConnected &&
    process.env.NODE_ENV === 'production' &&
    process.env.ALLOW_SUPERUSER_DB !== 'true' &&
    (health.role?.isSuperuser || health.role?.bypassRls)
  ) {
    throw new Error(
      `Refusing production startup: PostgreSQL runtime login "${health.role?.name}" has SUPERUSER or BYPASSRLS privileges.`
    );
  }
  if (
    health.primaryConnected &&
    process.env.NODE_ENV === 'production' &&
    (health.pendingMigrations.length > 0 || health.checksumMismatches.length > 0)
  ) {
    throw new Error(
      `Database schema check failed (pending: ${health.pendingMigrations.join(',') || 'none'}, mismatches: ${health.checksumMismatches.join(',') || 'none'}). Run migrations separately before starting production servers.`
    );
  }
  return health;
}

/**
 * Marks that a user has performed a write, activating the 5-second RYOW window.
 */
export async function markUserWrite(userId: string): Promise<void> {
  try {
    await redisClient.set(`ryow:${userId}`, '1', 'EX', 5);
  } catch (error) {
    console.error('Failed to set RYOW key in Redis:', error);
  }
}
