import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import dotenv from 'dotenv';
import pg from 'pg';

const MIGRATION_LOCK_KEY = 8429103;
const { Pool } = pg;

export interface MigrationRunResult {
  applied: string[];
  skipped: string[];
  initializedBaseline: boolean;
}

export interface MigrationStatus {
  applied: string[];
  pending: string[];
  checksumMismatches: string[];
}

export function getMigrationConnectionStrings(): { name: string; url: string }[] {
  const primary =
    process.env.MIGRATION_DATABASE_URL ||
    process.env.DATABASE_ADMIN_URL ||
    'postgresql://rota_user:rota_password@localhost:5432/rota_primary';
  const nodes: { name: string; url: string }[] = [{ name: 'primary', url: primary }];

  const replicaUrl =
    process.env.MIGRATION_REPLICA_URL || 'postgresql://rota_user:rota_password@localhost:5433/rota_replica';
  const shard1Url =
    process.env.MIGRATION_SHARD1_URL || 'postgresql://rota_user:rota_password@localhost:5434/rota_shard2';

  if (replicaUrl && replicaUrl !== primary) {
    nodes.push({ name: 'replica', url: replicaUrl });
  }
  if (shard1Url && shard1Url !== primary && shard1Url !== replicaUrl) {
    nodes.push({ name: 'shard2', url: shard1Url });
  }
  return nodes;
}

function createAdminPool(connectionString: string): pg.Pool {
  return new Pool({
    connectionString,
    max: 3,
    connectionTimeoutMillis: 4000,
    idleTimeoutMillis: 5000,
  });
}

function resolveSqlPaths(): { initSqlPath: string; migrationsDir: string } {
  const candidates = [
    path.resolve(process.cwd(), 'src/db'),
    path.resolve(process.cwd(), 'server/src/db'),
    path.resolve(process.cwd(), 'dist/db'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'migrations'))) {
      return {
        initSqlPath: path.join(dir, 'init.sql'),
        migrationsDir: path.join(dir, 'migrations'),
      };
    }
  }
  const fallback = path.resolve(process.cwd(), 'src/db');
  return {
    initSqlPath: path.join(fallback, 'init.sql'),
    migrationsDir: path.join(fallback, 'migrations'),
  };
}

function sha256(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function listMigrationFiles(migrationsDir: string): string[] {
  if (!fs.existsSync(migrationsDir)) return [];
  return fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));
}

async function ensureMigrationsTable(client: pg.PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(255) PRIMARY KEY,
      checksum VARCHAR(64) NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

export async function runMigrationsForPool(
  pool: pg.Pool,
  options?: { migrationsDir?: string; initSqlPath?: string }
): Promise<MigrationRunResult> {
  const defaults = resolveSqlPaths();
  const migrationsDir = options?.migrationsDir || defaults.migrationsDir;
  const initSqlPath = options?.initSqlPath || defaults.initSqlPath;

  const client = await pool.connect();
  const applied: string[] = [];
  const skipped: string[] = [];
  let initializedBaseline = false;

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await ensureMigrationsTable(client);

    // Ensure baseline schema exists on fresh/empty databases before ordered migrations
    const baselineCheck = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = current_schema() AND table_name = 'teams'
       ) AS exists`
    );
    if (!baselineCheck.rows[0]?.exists && fs.existsSync(initSqlPath)) {
      const initSql = fs.readFileSync(initSqlPath, 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(initSql);
        await client.query('COMMIT');
        initializedBaseline = true;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    const existingRes = await client.query<{ version: string; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations'
    );
    const appliedMap = new Map(existingRes.rows.map((r) => [r.version, r.checksum]));

    for (const file of listMigrationFiles(migrationsDir)) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      const checksum = sha256(sql);

      if (appliedMap.has(file)) {
        const expectedChecksum = appliedMap.get(file)!;
        if (expectedChecksum !== checksum) {
          throw new Error(
            `Migration checksum mismatch for ${file}: expected ${expectedChecksum}, got ${checksum}. Refusing to proceed.`
          );
        }
        skipped.push(file);
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)',
          [file, checksum]
        );
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    return { applied, skipped, initializedBaseline };
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    } catch { }
    client.release();
  }
}

export async function getMigrationStatus(
  pool: pg.Pool,
  migrationsDir?: string
): Promise<MigrationStatus> {
  const dir = migrationsDir || resolveSqlPaths().migrationsDir;
  const files = listMigrationFiles(dir);

  const tableExists = await pool.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = current_schema() AND table_name = 'schema_migrations'
     ) AS exists`
  );
  if (!tableExists.rows[0]?.exists) {
    return { applied: [], pending: files, checksumMismatches: [] };
  }

  const res = await pool.query<{ version: string; checksum: string }>(
    'SELECT version, checksum FROM schema_migrations ORDER BY version ASC'
  );
  const appliedMap = new Map(res.rows.map((r) => [r.version, r.checksum]));
  const checksumMismatches: string[] = [];

  for (const file of files) {
    const recorded = appliedMap.get(file);
    if (recorded) {
      const diskChecksum = sha256(fs.readFileSync(path.join(dir, file), 'utf8'));
      if (recorded !== diskChecksum) {
        checksumMismatches.push(file);
      }
    }
  }

  return {
    applied: res.rows.map((r) => r.version),
    pending: files.filter((f) => !appliedMap.has(f)),
    checksumMismatches,
  };
}

export async function runMigrationsAllNodes(): Promise<Record<string, MigrationRunResult>> {
  const results: Record<string, MigrationRunResult> = {};
  for (const node of getMigrationConnectionStrings()) {
    const pool = createAdminPool(node.url);
    try {
      results[node.name] = await runMigrationsForPool(pool);
    } finally {
      await pool.end();
    }
  }
  return results;
}

const isCli =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.includes('migrator');

if (isCli) {
  dotenv.config();
  const checkOnly = process.argv.includes('--check');
  const allNodes = process.argv.includes('--all');
  (async () => {
    const nodes = getMigrationConnectionStrings();
    const targetNodes = allNodes ? nodes : [nodes[0]];
    try {
      if (checkOnly) {
        const statuses: Record<string, MigrationStatus> = {};
        let failed = false;
        for (const node of targetNodes) {
          const pool = createAdminPool(node.url);
          try {
            const st = await getMigrationStatus(pool);
            statuses[node.name] = st;
            if (st.pending.length > 0 || st.checksumMismatches.length > 0) {
              failed = true;
            }
          } finally {
            await pool.end();
          }
        }
        console.log(JSON.stringify({ statuses }, null, 2));
        process.exit(failed ? 1 : 0);
      }

      const results: Record<string, MigrationRunResult> = {};
      for (const node of targetNodes) {
        const pool = createAdminPool(node.url);
        try {
          results[node.name] = await runMigrationsForPool(pool);
        } finally {
          await pool.end();
        }
      }
      console.log(JSON.stringify({ ok: true, results }, null, 2));
      process.exit(0);
    } catch (err: any) {
      console.error('[MIGRATOR FAILED]', err?.message || err);
      process.exit(1);
    }
  })();
}
