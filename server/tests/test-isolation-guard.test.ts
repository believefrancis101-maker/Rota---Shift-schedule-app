import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  assertApprovedMigrationTarget,
  assertApprovedTestDatabaseUrl,
  assertApprovedTestRedisUrl,
} from './support/test-env-guard.js';
import { resolveDbSuiteFromEnv } from './support/suite-identity.js';
import app from '../src/index.js';
import IORedisDefault, { Redis as IORedisNamed } from 'ioredis';
import { notificationQueue } from '../src/modules/notifications/queue.js';
import { redisClient } from '../src/config/db.js';

const originalAllowedHosts = process.env.TEST_DATABASE_ALLOWED_HOSTS;
process.env.TEST_DATABASE_ALLOWED_HOSTS = 'localhost,127.0.0.1';

afterAll(() => {
  if (originalAllowedHosts === undefined) delete process.env.TEST_DATABASE_ALLOWED_HOSTS;
  else process.env.TEST_DATABASE_ALLOWED_HOSTS = originalAllowedHosts;
});

const approvedUrl = 'postgresql://rota_test_user:rota_test_password@127.0.0.1:5435/rota_test_isolation';

describe('test infrastructure isolation guard', () => {
  it('fails closed when test database configuration is missing', () => {
    expect(() => assertApprovedTestDatabaseUrl(undefined)).toThrow(/required/i);
    expect(() => assertApprovedTestDatabaseUrl('   ')).toThrow(/required/i);
  });

  it('requires an explicit permitted-host allowlist', () => {
    try {
      delete process.env.TEST_DATABASE_ALLOWED_HOSTS;
      expect(() => assertApprovedTestDatabaseUrl(approvedUrl)).toThrow(
        /TEST_DATABASE_ALLOWED_HOSTS is required/i
      );

      process.env.TEST_DATABASE_ALLOWED_HOSTS = 'db.test.internal';
      expect(() => assertApprovedTestDatabaseUrl(approvedUrl)).toThrow(
        /not in TEST_DATABASE_ALLOWED_HOSTS/i
      );
    } finally {
      process.env.TEST_DATABASE_ALLOWED_HOSTS = 'localhost,127.0.0.1';
    }
  });

  it('rejects rota_primary', () => {
    expect(() =>
      assertApprovedTestDatabaseUrl('postgresql://u:p@127.0.0.1:5435/rota_primary')
    ).toThrow(/Protected database "rota_primary"/i);
  });

  it('rejects rota_replica', () => {
    expect(() =>
      assertApprovedTestDatabaseUrl('postgresql://u:p@127.0.0.1:5435/rota_replica')
    ).toThrow(/Protected database "rota_replica"/i);
  });

  it('rejects other shared or unapproved database targets', () => {
    expect(() =>
      assertApprovedTestDatabaseUrl('postgresql://u:p@127.0.0.1:5435/postgres')
    ).toThrow(/Protected database "postgres"/i);
    expect(() =>
      assertApprovedTestDatabaseUrl('postgresql://u:p@127.0.0.1:5435/rota_shard2')
    ).toThrow(/Protected database "rota_shard2"/i);
    expect(() =>
      assertApprovedTestDatabaseUrl('postgresql://u:p@127.0.0.1:5435/rota_unapproved')
    ).toThrow(/not an approved test database/i);
  });

  it('accepts an explicitly approved test database on a permitted host', () => {
    expect(assertApprovedTestDatabaseUrl(approvedUrl)).toContain(':5435/rota_test_isolation');
    expect(() => assertApprovedTestDatabaseUrl(approvedUrl)).not.toThrow();
  });

  it('rejects development PostgreSQL port 5432 even with an approved database name', () => {
    expect(() =>
      assertApprovedTestDatabaseUrl('postgresql://u:p@127.0.0.1:5432/rota_test_isolation')
    ).toThrow(/must use port 5435/i);
  });

  it('rejects implicit default PostgreSQL port and other development ports', () => {
    for (const url of [
      'postgresql://u:p@127.0.0.1/rota_test_isolation',
      'postgresql://u:p@127.0.0.1:5433/rota_test_isolation',
      'postgresql://u:p@127.0.0.1:5434/rota_test_isolation',
      'postgresql://u:p@127.0.0.1:5440/rota_test_isolation',
      'postgresql://u:p@127.0.0.1:55432/rota_test_isolation',
    ]) {
      expect(() => assertApprovedTestDatabaseUrl(url)).toThrow(/must use port 5435/i);
    }
  });

  it('accepts the dedicated test database port 5435', () => {
    const accepted = assertApprovedTestDatabaseUrl(approvedUrl);
    expect(accepted).toContain(':5435/rota_test_isolation');
    expect(accepted).toContain('/rota_test_isolation');
  });

  it('rejects an approved database name on an unpermitted host', () => {
    try {
      process.env.TEST_DATABASE_ALLOWED_HOSTS = 'db.test.internal';
      expect(() =>
        assertApprovedTestDatabaseUrl(
          'postgresql://u:p@production-db.example.com:5435/rota_test_isolation'
        )
      ).toThrow(/not in TEST_DATABASE_ALLOWED_HOSTS/i);
    } finally {
      process.env.TEST_DATABASE_ALLOWED_HOSTS = 'localhost,127.0.0.1';
    }
  });

  it('rejects shared Redis on localhost:6379 even in explicit Redis mode', () => {
    expect(() => assertApprovedTestRedisUrl('redis://localhost:6379')).toThrow(/shared Redis/i);
    expect(() => assertApprovedTestRedisUrl('redis://127.0.0.1:6379/0')).toThrow(/shared Redis/i);
    expect(assertApprovedTestRedisUrl('redis://127.0.0.1:6380/15')).toContain(':6380/15');
  });

  it('supports named and default ioredis imports used by app and BullMQ', async () => {
    expect(IORedisNamed).toBe(IORedisDefault);
    const client = new IORedisDefault('redis://localhost:6379');
    expect((client as any).__testRedisStub).toBe(true);
    expect((client as any).connect).not.toHaveBeenCalled();

    // BullMQ imports ioredis via its default export and ioredis/built/utils.
    const bullmq = await import('bullmq');
    expect(typeof bullmq.Queue).toBe('function');
  });

  it('uses a mocked notification queue, never a live BullMQ queue', () => {
    expect(app).toBeDefined();
    expect((notificationQueue as any).__testQueueStub).toBe(true);
    expect(vi.isMockFunction(notificationQueue.add)).toBe(true);
  });

  it('application import creates no live Redis connection', () => {
    expect((redisClient as any).__testRedisStub).toBe(true);
    expect((redisClient as any).connect).not.toHaveBeenCalled();
    expect((redisClient as any).set).not.toHaveBeenCalled();
    expect(process.env.REDIS_URL).toBe('redis://test-redis.invalid:6380/15');
  });

  it('uses a stubbed Redis client and never targets shared Redis', () => {
    expect((redisClient as any).__testRedisStub).toBe(true);
    expect(process.env.REDIS_URL).not.toMatch(/localhost:6379|127\.0\.0\.1:6379/);
    expect(process.env.REDIS_HOST).toBe('test-redis.invalid');
    expect(process.env.REDIS_PORT).toBe('6380');
  });

  it('db-architecture migration guard rejects rota_primary, rota_replica and unapproved databases', () => {
    expect(() =>
      assertApprovedMigrationTarget(
        'postgresql://rota_user:rota_password@127.0.0.1:5435/rota_primary'
      )
    ).toThrow(/Protected database "rota_primary"/i);
    expect(() =>
      assertApprovedMigrationTarget(
        'postgresql://rota_user:rota_password@127.0.0.1:5435/rota_replica'
      )
    ).toThrow(/Protected database "rota_replica"/i);
    expect(() =>
      assertApprovedMigrationTarget(
        'postgresql://rota_user:rota_password@127.0.0.1:5435/rota_unapproved'
      )
    ).toThrow(/not an approved test database/i);
  });

  it('db-architecture migration guard enforces the dedicated test port', () => {
    expect(() =>
      assertApprovedMigrationTarget(
        'postgresql://rota_user:rota_password@127.0.0.1:5432/rota_test_isolation'
      )
    ).toThrow(/must use port 5435/i);

    expect(
      assertApprovedMigrationTarget(
        'postgresql://rota_user:rota_password@127.0.0.1:5435/rota_test_isolation'
      )
    ).toContain(':5435/rota_test_isolation');
  });

  it('db-architecture migration guard rejects an approved name on an unpermitted host', () => {
    try {
      process.env.TEST_DATABASE_ALLOWED_HOSTS = 'db.test.internal';
      expect(() =>
        assertApprovedMigrationTarget(
          'postgresql://rota_user:rota_password@production-db.example.com:5435/rota_test_isolation'
        )
      ).toThrow(/not in TEST_DATABASE_ALLOWED_HOSTS/i);
    } finally {
      process.env.TEST_DATABASE_ALLOWED_HOSTS = 'localhost,127.0.0.1';
    }
  });

  it('rejects privileged database users', () => {
    for (const user of ['postgres', 'rota_test_owner', 'root']) {
      expect(() =>
        assertApprovedTestDatabaseUrl(
          `postgresql://${user}:pw@127.0.0.1:5435/rota_test_isolation`
        )
      ).toThrow(/Privileged database user/i);
    }
  });

  it('accepts only passwordless rota_test_user URLs on disposable ports', () => {
    const disposable = resolveDbSuiteFromEnv({
      ROTA_DB_SUITE: 'workplaces',
      ROTA_DB_PORT: '5436',
    });

    expect(
      assertApprovedTestDatabaseUrl(
        'postgresql://rota_test_user@127.0.0.1:5436/rota_test_local',
        'TEST_DATABASE_URL',
        disposable
      )
    ).toContain(':5436/rota_test_local');

    expect(() =>
      assertApprovedTestDatabaseUrl(
        'postgresql://rota_test_user:pw@127.0.0.1:5436/rota_test_local',
        'TEST_DATABASE_URL',
        disposable
      )
    ).toThrow(/must not contain a password/i);

    expect(() =>
      assertApprovedTestDatabaseUrl(
        'postgresql://rota_test_user@127.0.0.1:5437/rota_test_local',
        'TEST_DATABASE_URL',
        disposable
      )
    ).toThrow(/must use port 5436/i);
  });

  it('rejects full migration replay suites on the stable port', () => {
    const workplaces = resolveDbSuiteFromEnv({
      ROTA_DB_SUITE: 'workplaces',
      ROTA_DB_PORT: '5436',
    });

    expect(() =>
      assertApprovedTestDatabaseUrl(
        'postgresql://rota_test_user:rota_test_password@127.0.0.1:5435/rota_test_local',
        'TEST_DATABASE_URL',
        workplaces
      )
    ).toThrow(/must use port 5436/i);
  });

  it('requires rota_test_user for configured DB suites', () => {
    const stableSuite = resolveDbSuiteFromEnv({
      ROTA_DB_SUITE: 'db-architecture',
      ROTA_DB_PORT: '5435',
    });

    expect(() =>
      assertApprovedTestDatabaseUrl(
        'postgresql://some_user:pw@127.0.0.1:5435/rota_test_local',
        'TEST_DATABASE_URL',
        stableSuite
      )
    ).toThrow(/must use rota_test_user/i);
  });
});
