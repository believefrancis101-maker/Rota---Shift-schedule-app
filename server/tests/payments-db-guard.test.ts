import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import {
  assertPaymentsDatabaseSafe,
  assertPaymentsDbTarget,
  assertPaymentsRedisKey,
  assertNoRedisFlush,
  assertPaymentsRedisSafe,
  loadPaymentsEnv,
  resolvePaymentsEnvPath,
  withPaymentsDbClient,
  PAYMENTS_DB_URL_KEYS,
} from './helpers/assertPaymentsDb.js';
import { getMigrationConnectionStrings } from '../src/db/migrator.js';

const safeUrl = 'postgresql://rota_user@127.0.0.1:5440/rota_payments_dev';
const redisUrl = 'redis://127.0.0.1:6380';
const safeEnv: NodeJS.ProcessEnv = {
  DATABASE_URL: safeUrl,
  POSTGRES_URL: safeUrl,
  DATABASE_PRIMARY_URL: safeUrl,
  DATABASE_APP_URL: safeUrl,
  DATABASE_ADMIN_URL: safeUrl,
  MIGRATION_DATABASE_URL: safeUrl,
  DATABASE_REPLICA_URL: safeUrl,
  DATABASE_APP_REPLICA_URL: safeUrl,
  MIGRATION_REPLICA_URL: safeUrl,
  DATABASE_SHARD0_URL: safeUrl,
  DATABASE_SHARD1_URL: safeUrl,
  MIGRATION_SHARD1_URL: safeUrl,
  DATABASE_SHARD2_URL: safeUrl,
  MIGRATION_SHARD2_URL: safeUrl,
  DATABASE_SHARD_URL: safeUrl,
  TEST_DATABASE_URL: safeUrl,
  TEST_DATABASE_ADMIN_URL: safeUrl,
  MIGRATION_TEST_DATABASE_URL: safeUrl,
  ROTA_TEST_DATABASE_URL: safeUrl,
  ROTA_TEST_ADMIN_URL: safeUrl,
  DATABASE_TEMP_URL: safeUrl,
  PGHOST: '127.0.0.1',
  PGPORT: '5440',
  PGDATABASE: 'rota_payments_dev',
  PGUSER: 'rota_app_user',
  POSTGRES_HOST: '127.0.0.1',
  POSTGRES_PORT: '5440',
  POSTGRES_DB: 'rota_payments_dev',
  POSTGRES_USER: 'rota_user',
  PGOPTIONS: '',
  // No Redis keys: the payments DB guard must not depend on Redis.
  AUTO_MIGRATE: 'false',
  REQUIRE_DATABASE: 'true',
  ALLOW_IN_MEMORY_FALLBACK: 'false',
  DATABASE_REPLICA_ENABLED: 'false',
};

const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; });

function applySafeEnv(env: NodeJS.ProcessEnv = {}) {
  process.env = { ...saved, ...safeEnv, ...env };
}

function expectThrowBeforeConnect(mutate: () => void) {
  applySafeEnv();
  mutate();
  expect(() => assertPaymentsDatabaseSafe(process.env)).toThrow();
}

describe('payments DB safety guard', () => {
  it('single all-safe case passes', () => {
    applySafeEnv();
    expect(() => assertPaymentsDatabaseSafe(process.env)).not.toThrow();
    expect(getMigrationConnectionStrings().every((n) => n.url.includes('127.0.0.1:5440/rota_payments_dev'))).toBe(true);
  });

  it('every PAYMENTS_DB_URL_KEYS key rejects rota_primary on 5432', () => {
    for (const key of PAYMENTS_DB_URL_KEYS) {
      expectThrowBeforeConnect(() => { process.env[key] = 'postgresql://rota_user@127.0.0.1:5432/rota_primary'; });
    }
  });

  it('every PAYMENTS_DB_URL_KEYS key unset throws', () => {
    for (const key of PAYMENTS_DB_URL_KEYS) {
      expectThrowBeforeConnect(() => { delete process.env[key]; });
    }
  });

  it('every PAYMENTS_DB_URL_KEYS key rejects empty or unparseable values', () => {
    for (const key of PAYMENTS_DB_URL_KEYS) {
      expectThrowBeforeConnect(() => { process.env[key] = ''; });
      expectThrowBeforeConnect(() => { process.env[key] = 'not-a-url'; });
      expectThrowBeforeConnect(() => { process.env[key] = 'postgresql://'; });
    }
  });

  it('wrong port only throws', () => {
    for (const port of [5432, 5433, 5434, 5441]) {
      expectThrowBeforeConnect(() => { process.env.DATABASE_PRIMARY_URL = `postgresql://rota_user@127.0.0.1:${port}/rota_payments_dev`; });
    }
  });

  it('wrong database only throws, case-sensitively', () => {
    for (const db of ['rota_primary', 'rota_payments_dev2', 'ROTA_PAYMENTS_DEV']) {
      expectThrowBeforeConnect(() => { process.env.DATABASE_PRIMARY_URL = `postgresql://rota_user@127.0.0.1:5440/${db}`; });
    }
  });

  it('wrong host only throws; localhost substring is not localhost', () => {
    for (const host of ['db.example.com', '10.0.0.5', 'localhost.evil.com', 'notlocalhost']) {
      expectThrowBeforeConnect(() => { process.env.DATABASE_PRIMARY_URL = `postgresql://rota_user@${host}:5440/rota_payments_dev`; });
    }
  });

  it('userinfo / multi-host / socket / query overrides throw', () => {
    const values = [
      'postgres://x@127.0.0.1:5440@evil/rota_payments_dev',
      'postgres://127.0.0.1:5440,127.0.0.1:5432/rota_payments_dev',
      'postgres://127.0.0.1:5440,evil:5440/rota_payments_dev',
      'postgresql:///rota_payments_dev',
      'postgresql://127.0.0.1:5440/rota_payments_dev?host=127.0.0.1',
      'postgresql://127.0.0.1:5440/rota_payments_dev?host=evil',
      'postgresql://127.0.0.1:5440/rota_payments_dev?host=/var/run/postgresql',
      'postgresql://127.0.0.1:5440/rota_payments_dev?port=5432',
      'postgresql://127.0.0.1:5440/rota_payments_dev?database=rota_primary',
      'postgresql://127.0.0.1:5440/rota_payments_dev?hostaddr=10.0.0.5',
      'postgresql://127.0.0.1:5440/rota_payments_dev?service=rota_primary',
      'postgresql://127.0.0.1:5440/rota_payments_dev?options=-c%20search_path%3Dx',
    ];
    for (const value of values) expect(() => assertPaymentsDbTarget(value)).toThrow();
  });

  it('PGHOST/PGPORT/PGDATABASE unset or pointing elsewhere throws', () => {
    for (const key of ['PGHOST', 'PGPORT', 'PGDATABASE']) expectThrowBeforeConnect(() => { delete process.env[key]; });
    expectThrowBeforeConnect(() => { process.env.PGHOST = 'evil'; });
    expectThrowBeforeConnect(() => { process.env.PGHOST = 'localhost.evil.com'; });
    expectThrowBeforeConnect(() => { process.env.PGPORT = '5433'; });
    expectThrowBeforeConnect(() => { process.env.PGDATABASE = 'rota_primary'; });
  });

  it('payments DB guard does not require Redis configuration', () => {
    applySafeEnv();
    expect(() => assertPaymentsDatabaseSafe(process.env)).not.toThrow();
  });

  it('optional Redis helper still rejects shared/unsafe Redis targets', () => {
    const base = {
      REDIS_URL: redisUrl,
      PAYMENTS_REDIS_URL: redisUrl,
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: '6380',
      REDIS_DB: '0',
    };
    expect(() => assertPaymentsRedisSafe(base)).not.toThrow();
    for (const patch of [
      { REDIS_URL: 'redis://localhost:6379' },
      { REDIS_URL: 'redis://127.0.0.1:6379' },
      { REDIS_URL: 'redis://rota-redis:6379' },
      { REDIS_HOST: 'rota-redis' },
      { REDIS_PORT: '6379' },
      { REDIS_URL: '' },
      { REDIS_URL: 'not-a-url' },
      { REDIS_PORT: 'not-a-number' },
    ]) {
      expect(() => assertPaymentsRedisSafe({ ...base, ...patch })).toThrow();
    }
  });

  it('shell-set DB env wins over safe .env; resolved env is checked', () => {
    applySafeEnv({ DATABASE_PRIMARY_URL: 'postgresql://rota_user@127.0.0.1:5432/rota_primary' });
    expect(() => assertPaymentsDatabaseSafe(process.env)).toThrow();
  });

  it('safe flags reject true/unset', () => {
    expectThrowBeforeConnect(() => { process.env.AUTO_MIGRATE = 'true'; });
    expectThrowBeforeConnect(() => { delete process.env.REQUIRE_DATABASE; });
    expectThrowBeforeConnect(() => { process.env.ALLOW_IN_MEMORY_FALLBACK = 'true'; });
    expectThrowBeforeConnect(() => { process.env.DATABASE_REPLICA_ENABLED = 'true'; });
  });

  it('runtime check aborts current_database=rota_primary before any further statement', async () => {
    const statements: string[] = [];
    let released = false;
    const client = {
      host: '127.0.0.1', port: 5440, database: 'rota_payments_dev',
      query: async (sql: string) => { statements.push(sql); return { rows: [{ database: 'rota_primary', marker: 'rota_payments_dev', schema: 'public' }] }; },
      release: () => { released = true; },
    } as unknown as pg.PoolClient;
    const pool = { connect: async () => client } as unknown as pg.Pool;
    await expect(withPaymentsDbClient(pool, async () => { statements.push('caller'); })).rejects.toThrow();
    expect(statements.length).toBe(1);
    expect(statements[0]).toContain('current_database()');
    expect(statements).not.toContain('caller');
    expect(released).toBe(true);
  });

  it('runtime check aborts missing sandbox marker before any further statement', async () => {
    const statements: string[] = [];
    let released = false;
    const client = {
      host: '127.0.0.1', port: 5440, database: 'rota_payments_dev',
      query: async (sql: string) => { statements.push(sql); return { rows: [{ database: 'rota_payments_dev', marker: null, schema: 'public' }] }; },
      release: () => { released = true; },
    } as unknown as pg.PoolClient;
    const pool = { connect: async () => client } as unknown as pg.Pool;
    await expect(withPaymentsDbClient(pool, async () => { statements.push('caller'); })).rejects.toThrow();
    expect(statements.length).toBe(1);
    expect(statements[0]).toContain("current_setting('payments.sandbox', true)");
    expect(statements).not.toContain('caller');
    expect(released).toBe(true);
  });

  it('runtime check aborts wrong sandbox marker before any further statement', async () => {
    const statements: string[] = [];
    const client = {
      host: '127.0.0.1', port: 5440, database: 'rota_payments_dev',
      query: async (sql: string) => { statements.push(sql); return { rows: [{ database: 'rota_payments_dev', marker: 'rota_primary', schema: 'public' }] }; },
      release: () => {},
    } as unknown as pg.PoolClient;
    const pool = { connect: async () => client } as unknown as pg.Pool;
    await expect(withPaymentsDbClient(pool, async () => { statements.push('caller'); })).rejects.toThrow();
    expect(statements.length).toBe(1);
    expect(statements).not.toContain('caller');
  });

  it.each([5432, 5433, 5434])('client-side port %i aborts before any query is sent', async (port) => {
    let queries = 0;
    let released = false;
    const client = {
      host: '127.0.0.1', port, database: 'rota_payments_dev',
      query: async () => { queries += 1; return { rows: [{ database: 'rota_payments_dev', marker: 'rota_payments_dev', schema: 'public' }] }; },
      release: () => { released = true; },
    } as unknown as pg.PoolClient;
    const pool = { connect: async () => client } as unknown as pg.Pool;
    await expect(withPaymentsDbClient(pool, async () => { queries += 1; })).rejects.toThrow();
    expect(queries).toBe(0);
    expect(released).toBe(true);
  });

  it('correct client port + database + marker passes; container 5432 is irrelevant', async () => {
    const statements: string[] = [];
    const client = {
      host: '127.0.0.1', port: 5440, database: 'rota_payments_dev',
      query: async (sql: string) => { statements.push(sql); return { rows: [{ database: 'rota_payments_dev', marker: 'rota_payments_dev', schema: 'public' }] }; },
      release: () => {},
    } as unknown as pg.PoolClient;
    const pool = { connect: async () => client } as unknown as pg.Pool;
    await expect(withPaymentsDbClient(pool, async () => { statements.push('caller'); })).resolves.toBeUndefined();
    expect(statements.length).toBe(2);
    expect(statements[0]).toContain('current_database()');
    expect(statements[0]).toContain('current_setting');
    expect(statements[0]).not.toContain('inet_server_port');
    expect(statements[1]).toBe('caller');
  });

  it('Redis key prefix and flush rejection remains', () => {
    expect(assertPaymentsRedisKey('payments:job:1')).toBe('payments:job:1');
    expect(() => assertPaymentsRedisKey('rota:job:1')).toThrow();
    expect(() => assertPaymentsRedisKey('job:1')).toThrow();
    expect(() => assertNoRedisFlush('FLUSHALL')).toThrow();
    expect(() => assertNoRedisFlush('FLUSHDB')).toThrow();
  });

  it('loadPaymentsEnv resolves explicit PAYMENTS_ENV_FILE fail-closed, rejects empty/whitespace, and respects shell env overrides', () => {
    expect(() => resolvePaymentsEnvPath('')).toThrow(/empty or whitespace-only/i);
    expect(() => resolvePaymentsEnvPath('   \t  ')).toThrow(/empty or whitespace-only/i);
    expect(() => resolvePaymentsEnvPath(undefined, { PAYMENTS_ENV_FILE: '' })).toThrow(
      /empty or whitespace-only/i
    );
    expect(() => resolvePaymentsEnvPath(undefined, { PAYMENTS_ENV_FILE: '   ' })).toThrow(
      /empty or whitespace-only/i
    );
    process.env = { ...saved, PAYMENTS_ENV_FILE: '   ' };
    expect(() => loadPaymentsEnv()).toThrow(/empty or whitespace-only/i);

    expect(() => resolvePaymentsEnvPath('/nonexistent/rota/.env.payments')).toThrow(/not found/i);
    expect(() => resolvePaymentsEnvPath(undefined, { PAYMENTS_ENV_FILE: '.env.does-not-exist' })).toThrow(
      /not found/i
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rota-pay-env-'));
    try {
      const envFile = path.join(tmpDir, '.env.payments');
      const lines = [
        ...Object.entries(safeEnv).map(([k, v]) => `${k}=${v ?? ''}`),
      ];
      fs.writeFileSync(envFile, `${lines.join('\n')}\n`, 'utf8');

      // Clear DB keys first so values must come from the explicit PAYMENTS_ENV_FILE
      process.env = { PAYMENTS_ENV_FILE: envFile };
      const loadedPath = loadPaymentsEnv();
      expect(loadedPath).toBe(envFile);
      expect(() => assertPaymentsDatabaseSafe(process.env)).not.toThrow();

      // Shell-set unsafe var overrides env file because override: false -> must still fail closed
      process.env = {
        PAYMENTS_ENV_FILE: envFile,
        DATABASE_PRIMARY_URL: 'postgresql://rota_user@127.0.0.1:5432/rota_primary',
      };
      loadPaymentsEnv();
      expect(() => assertPaymentsDatabaseSafe(process.env)).toThrow(/5432|not allowed/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
