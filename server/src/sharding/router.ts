import pg from 'pg';
import crypto from 'crypto';
import type { Kysely } from 'kysely';
import { getKyselyForPool, withTenantTransaction } from '../config/db.js';
import type { RotaDatabase } from '../db/types.js';
import type { Transaction } from 'kysely';

const { Pool } = pg;

const POOL_CONFIG = {
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 3000,
};

// Shard 0 Pool (least-privilege application login)
export const shard0Pool = new Pool({
  connectionString:
    process.env.DATABASE_SHARD0_URL ||
    process.env.DATABASE_PRIMARY_URL ||
    'postgresql://rota_app_user:rota_app_password@localhost:5432/rota_primary',
  ...POOL_CONFIG,
});

// Shard 1 Pool (2nd PostgreSQL database instance, least-privilege login)
export const shard1Pool = new Pool({
  connectionString:
    process.env.DATABASE_SHARD1_URL ||
    'postgresql://rota_app_user:rota_app_password@localhost:5434/rota_shard2',
  ...POOL_CONFIG,
});

export const SHARD_POOLS = [shard0Pool, shard1Pool];

/**
 * Deterministic hash-based shard key router.
 * Uses SHA-256 hash of team_id modulo total shards count.
 * 
 * Why team_id?
 * It guarantees that all shifts, users, swaps, and activity feeds for a single team
 * co-locate in the same database shard. This avoids distributed transactions and multi-shard joins
 * for 99.9% of normal operational queries.
 */
export function calculateShardId(teamId: string, shardCount: number = 2): number {
  if (!teamId) {
    throw new Error('teamId is required for shard routing');
  }

  const hash = crypto.createHash('sha256').update(teamId).digest('hex');
  // Take first 8 chars and parse as unsigned integer
  const intVal = parseInt(hash.substring(0, 8), 16);
  return intVal % shardCount;
}

/**
 * Returns the correct database pool for a given team.
 */
export function getShardPoolForTeam(teamId: string): { shardId: number; pool: pg.Pool } {
  const shardId = calculateShardId(teamId, SHARD_POOLS.length);
  return {
    shardId,
    pool: SHARD_POOLS[shardId],
  };
}

export function getShardDbForTeam(teamId: string): { shardId: number; db: Kysely<RotaDatabase> } {
  const { shardId, pool } = getShardPoolForTeam(teamId);
  return {
    shardId,
    db: getKyselyForPool(pool),
  };
}

export async function withShardTenantTransaction<T>(
  teamId: string,
  fn: (trx: Transaction<RotaDatabase>) => Promise<T>
): Promise<{ shardId: number; result: T }> {
  const { shardId, pool } = getShardPoolForTeam(teamId);
  const result = await withTenantTransaction(teamId, fn, pool);
  return { shardId, result };
}

/**
 * Cross-Shard Fan-Out Query Helper:
 * Queries all shards concurrently and merges results.
 * Required for platform-wide operations (e.g. admin system audits).
 */
export async function executeCrossShardQuery<T>(
  queryText: string,
  params: any[] = []
): Promise<{ shardId: number; rows: T[] }[]> {
  const promises = SHARD_POOLS.map(async (pool, shardId) => {
    try {
      const res = await pool.query(queryText, params);
      return { shardId, rows: res.rows as T[] };
    } catch (error) {
      console.error(`Cross-shard query failed on shard ${shardId}:`, error);
      throw error;
    }
  });

  return Promise.all(promises);
}
