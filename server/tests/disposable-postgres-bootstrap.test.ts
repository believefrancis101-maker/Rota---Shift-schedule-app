import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DISPOSABLE_INVITE_LOOKUP_DEFINER,
  DISPOSABLE_POSTGRES_DATA_DIR,
  assertDisposableConnectionUrl,
  assertDisposableContainerIdentity,
  assertDisposableNetworkIdentity,
  assertDisposablePortFree,
  assertValidPrivateGatewayIp,
  buildDisposableBootstrapArgs,
  buildDisposableCleanupArgs,
  buildDisposableDefinerCleanupArgs,
  buildDisposableMigrationUrl,
  buildDisposableNetworkCreateArgs,
  buildDisposablePostgresEnv,
  buildDisposablePostgresRunArgs,
  buildDisposableReadyCheckArgs,
  buildDisposableVolumeCreateArgs,
  createDisposablePostgres,
  disposableIdentityLabels,
  extractDisposableNetworkGateway,
  identityFromConfig,
  recoverOrphanedDisposablePostgres,
  recoverOrphanedDisposableVolume,
  renderDisposableBootstrapSql,
  renderDisposableDefinerCleanupSql,
  renderDisposableInitScript,
  renderDisposablePgHbaConf,
  resolveDisposablePostgresConfig,
  revokeDisposableDefinerMigrationMembership,
  startDisposablePostgres,
  type DockerCommandResult,
  type DockerCommandRunner,
  type DockerContainerInspect,
  type DockerNetworkInspect,
  type DockerVolumeInspect,
} from './support/disposable-postgres.js';
import {
  assertConnectedDatabaseIdentity,
  assertDisposableSuiteContext,
  createDisposableSuiteHarness,
} from './support/disposable-suite-lifecycle.js';
import {
  STABLE_DB_PORT,
  getDbSuiteByKey,
  toDbEnvironmentContext,
} from './support/suite-identity.js';
import {
  acquireSuiteLock,
  createSuiteLockRecord,
  suiteLockDir,
} from './support/suite-lock.js';
import { assertApprovedMigrationTarget } from './support/test-env-guard.js';

const lockRoots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of lockRoots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

async function makeLockRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rota-lock-test-'));
  lockRoots.push(root);
  return root;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function makeContainerInspect(config: ReturnType<typeof resolveDisposablePostgresConfig>): DockerContainerInspect {
  return {
    Name: `/${config.container}`,
    Config: {
      Image: config.image,
      Labels: { ...disposableIdentityLabels(config) },
    },
    HostConfig: {
      NetworkMode: config.network,
      PortBindings: {
        '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: config.port }],
      },
    },
    NetworkSettings: {
      Networks: { [config.network]: {} },
    },
    Mounts: [
      {
        Type: 'bind',
        Destination: '/docker-entrypoint-initdb.d/00-rota-test-hba.sh',
      },
      {
        Type: 'volume',
        Name: config.volume,
        Destination: DISPOSABLE_POSTGRES_DATA_DIR,
      },
    ],
    State: { Health: { Status: 'healthy' } },
  };
}

function makeVolumeInspect(config: ReturnType<typeof resolveDisposablePostgresConfig>): DockerVolumeInspect {
  return {
    Name: config.volume,
    Labels: { ...disposableIdentityLabels(config) },
    Mountpoint: `/var/lib/docker/volumes/${config.volume}/_data`,
  };
}

class RecordingDockerRunner implements DockerCommandRunner {
  readonly calls: { args: readonly string[]; input?: string }[] = [];

  constructor(
    private readonly inspects: ReadonlyMap<string, DockerContainerInspect | DockerVolumeInspect>
  ) {}

  async run(
    args: readonly string[],
    options: { readonly input?: string } = {}
  ): Promise<DockerCommandResult> {
    this.calls.push({ args, input: options.input });
    if (args[0] === 'inspect') {
      const value = this.inspects.get(args[1] || '');
      if (!value) {
        const error: any = new Error('Error: No such object');
        throw error;
      }
      return { stdout: JSON.stringify([value]), stderr: '' };
    }
    return { stdout: '', stderr: '' };
  }
}

async function writeExpiredLock(
  record: ReturnType<typeof createSuiteLockRecord>,
  lockRoot: string,
  target: Pick<ReturnType<typeof createSuiteLockRecord>, 'suiteKey'> = record
): Promise<void> {
  const dir = suiteLockDir(target, lockRoot);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'record.json'), JSON.stringify(record, null, 2));
}

describe('disposable PostgreSQL bootstrap safety', () => {
  it('resolves only disposable suites and never the stable port', () => {
    const expected: Record<string, string> = {
      workplaces: '5436',
      membership: '5437',
      'legacy-reconciliation': '5438',
      availability: '5439',
      'core-integration': '5439',
      'payment-integration': '5441',
      'stage3-1-hardening': '5442',
      'stage3-2-workplaces': '5443',
      'stage3-2-reconciliation': '5444',
      'stage3-3-audit': '5445',
    };

    for (const [suiteKey, port] of Object.entries(expected)) {
      const config = resolveDisposablePostgresConfig(suiteKey);
      expect(config.port).toBe(port);
      expect(config.port).not.toBe(STABLE_DB_PORT);
      expect(config.container).not.toBe('rota-postgres-test');
      expect(config.volume).not.toBe('rota_test_pg_data');
    }

    expect(() => resolveDisposablePostgresConfig('employee-identity')).toThrow(
      /stable-only suite/i
    );
    expect(() => resolveDisposablePostgresConfig('unknown')).toThrow(/Unknown suite/i);
  });

  it('binds only 127.0.0.1 and passes no privileged password', () => {
    const config = resolveDisposablePostgresConfig('workplaces');
    const args = buildDisposablePostgresRunArgs(config, 'C:/temp/00-rota-test-hba.sh');
    const portIndex = args.indexOf('-p');

    expect(portIndex).toBeGreaterThanOrEqual(0);
    expect(args[portIndex + 1]).toBe('127.0.0.1:5436:5432');
    expect(args).toContain('127.0.0.1:5436:5432');
    expect(args.join('\n')).not.toMatch(/0\.0\.0\.0|::0|\*:/);

    expect(buildDisposablePostgresEnv(config)).toEqual([
      'POSTGRES_USER=rota_test_owner',
      'POSTGRES_DB=postgres',
      'POSTGRES_HOST_AUTH_METHOD=trust',
    ]);

    const joined = args.join('\n').toUpperCase();
    expect(joined).not.toContain('POSTGRES_PASSWORD');
    expect(joined).not.toContain('PGPASSWORD');
    expect(joined).not.toContain('--PASSWORD');
    expect(args).not.toContain('--network=host');
  });

  it('keeps bootstrap inside the container and uses rota_test_user for migrations', () => {
    const config = resolveDisposablePostgresConfig('membership');
    const args = buildDisposableBootstrapArgs(config);
    const sql = renderDisposableBootstrapSql(config);
    const url = buildDisposableMigrationUrl(config);

    expect(args.slice(0, 3)).toEqual(['exec', '-i', config.container]);
    expect(args).toContain('psql');
    expect(args).toContain('-U');
    expect(args[args.indexOf('-U') + 1]).toBe('rota_test_owner');
    expect(args).not.toContain('-h');
    expect(args.join('\n').toUpperCase()).not.toContain('PGPASSWORD');

    expect(sql).toContain("ALTER SYSTEM SET createrole_self_grant = 'set,inherit'");
    expect(sql).toContain("ALTER SYSTEM SET password_encryption = 'scram-sha-256'");
    expect(sql).toContain('SELECT pg_reload_conf();');
    expect(sql).toMatch(
      /CREATE ROLE rota_test_user LOGIN NOSUPERUSER NOREPLICATION NOBYPASSRLS CREATEDB CREATEROLE INHERIT PASSWORD '[a-f0-9]{48}';/
    );
    expect(sql).not.toContain(DISPOSABLE_INVITE_LOOKUP_DEFINER);
    expect(sql).toContain('CREATE DATABASE rota_test_local OWNER rota_test_user');
    expect(sql).not.toMatch(/\bSUPERUSER\b/);

    const cleanupArgs = buildDisposableDefinerCleanupArgs(config);
    expect(cleanupArgs.slice(0, 6)).toEqual(['exec', '-i', config.container, 'psql', '-U', 'rota_test_owner']);
    expect(cleanupArgs).toContain('-qAt');

    const cleanupSql = renderDisposableDefinerCleanupSql(config);
    expect(cleanupSql).toContain(`REVOKE ${DISPOSABLE_INVITE_LOOKUP_DEFINER} FROM rota_test_user CASCADE;`);
    expect(cleanupSql).toContain('REVOKE %I FROM %I GRANTED BY %I CASCADE');
    expect(cleanupSql).toContain('FROM pg_auth_members am');
    expect(cleanupSql).not.toContain('m.rolname =');

    const explicitSql = renderDisposableBootstrapSql(config, 'ephemeral_scram_secret_1');
    expect(explicitSql).toContain("PASSWORD 'ephemeral_scram_secret_1'");
    expect(() => renderDisposableBootstrapSql(config, 'short')).toThrow(/at least 16 characters/i);

    expect(url).toBe('postgresql://rota_test_user@127.0.0.1:5437/rota_test_local');
    expect(new URL(url).password).toBe('');
  });

  it('writes an HBA file that permits only verified /32 SCRAM rules and rejects trust, md5, and broad host rules', () => {
    const baselineHba = renderDisposablePgHbaConf();
    expect(baselineHba).toBe(
      [
        'local all rota_test_owner trust',
        'host all rota_test_user 127.0.0.1/32 scram-sha-256',
        'host all rota_app_user 127.0.0.1/32 scram-sha-256',
        'local all all reject',
        'host all all 127.0.0.1/32 reject',
        'host all all ::1/128 reject',
        'host all all 0.0.0.0/0 reject',
        'host all all ::/0 reject',
        '',
      ].join('\n')
    );
    expect(baselineHba).not.toMatch(/^host\s+.*\b(?:trust|md5)\b/im);

    const withGateway = renderDisposablePgHbaConf('172.21.0.1');
    expect(withGateway).toBe(
      [
        'local all rota_test_owner trust',
        'host all rota_test_user 127.0.0.1/32 scram-sha-256',
        'host all rota_test_user 172.21.0.1/32 scram-sha-256',
        'host all rota_app_user 127.0.0.1/32 scram-sha-256',
        'host all rota_app_user 172.21.0.1/32 scram-sha-256',
        'local all all reject',
        'host all all 127.0.0.1/32 reject',
        'host all all 172.21.0.1/32 reject',
        'host all all ::1/128 reject',
        'host all all 0.0.0.0/0 reject',
        'host all all ::/0 reject',
        '',
      ].join('\n')
    );
    expect(withGateway).not.toMatch(/^host\s+.*\b(?:trust|md5)\b/im);
    expect(withGateway).not.toMatch(
      /\/16\b|\/24\b|samenet|(?:0\.0\.0\.0\/0|::\/0|all\s+all\s+172\.\S*)\s+(?!reject\b)/
    );

    for (const bad of ['0.0.0.0', '172.21.0.0/16', '172.21.0.1/24', '127.0.0.1', '8.8.8.8', 'all', 'samenet', '']) {
      expect(() => assertValidPrivateGatewayIp(bad), `bad gateway ${bad}`).toThrow();
      expect(() => renderDisposablePgHbaConf(bad), `bad HBA gateway ${bad}`).toThrow();
    }

    const config = resolveDisposablePostgresConfig('membership');
    expect(
      extractDisposableNetworkGateway(
        {
          Name: config.network,
          Driver: 'bridge',
          IPAM: { Config: [{ Subnet: '172.21.0.0/16', Gateway: '172.21.0.1' }] },
        },
        config
      )
    ).toBe('172.21.0.1');
    expect(() =>
      extractDisposableNetworkGateway(
        {
          Name: config.network,
          Driver: 'bridge',
          IPAM: { Config: [{ Subnet: '172.21.0.0/16', Gateway: '172.21.0.0/16' }] },
        },
        config
      )
    ).toThrow(/without CIDR mask/i);

    const script = renderDisposableInitScript('172.21.0.1');
    expect(script).toContain('cat > "$PGDATA/pg_hba.conf" <<\'ROTA_HBA\'');
    expect(script).toContain('host all rota_test_user 127.0.0.1/32 scram-sha-256');
    expect(script).toContain('host all rota_test_user 172.21.0.1/32 scram-sha-256');
    expect(script).toContain('host all rota_app_user 172.21.0.1/32 scram-sha-256');
    expect(script).not.toMatch(/^host\s+.*\b(?:trust|md5)\b/im);
    expect(script).toContain('chmod 600 "$PGDATA/pg_hba.conf"');
    expect(script).not.toContain('\r');
    expect(script).not.toContain('POSTGRES_PASSWORD');
  });

  it('passes the approved migration-target guard with no password', () => {
    vi.stubEnv('TEST_DATABASE_ALLOWED_HOSTS', '127.0.0.1');
    const config = resolveDisposablePostgresConfig('legacy-reconciliation');
    const suite = getDbSuiteByKey(config.suiteKey)!;
    const context = toDbEnvironmentContext(suite, config.port);
    const url = buildDisposableMigrationUrl(config);

    expect(assertApprovedMigrationTarget(url, context)).toBe(url);
    expect(new URL(url).username).toBe('rota_test_user');
    expect(new URL(url).password).toBe('');
  });

  it('creates the disposable volume with the exact suite identity labels', () => {
    const config = resolveDisposablePostgresConfig('availability');
    const args = buildDisposableVolumeCreateArgs(config);

    expect(args).toContain('volume');
    expect(args).toContain('create');
    expect(args[args.indexOf('--name') + 1]).toBe('rota_mig_avail_data');
    expect(disposableIdentityLabels(config)).toMatchObject({
      'rota.test.managed': 'true',
      'rota.test.suite': 'availability',
      'rota.test.port': '5439',
      'rota.test.volume': 'rota_mig_avail_data',
      'rota.test.image': config.image,
    });
  });

  it('verifies exact container identity before cleanup', () => {
    const config = resolveDisposablePostgresConfig('workplaces');
    const base = makeContainerInspect(config);
    expect(() => assertDisposableContainerIdentity(base, config)).not.toThrow();

    const wrongName = clone(base);
    (wrongName as any).Name = '/rota-postgres-test';
    expect(() => assertDisposableContainerIdentity(wrongName, config)).toThrow(/Container identity/i);

    const wrongImage = clone(base);
    (wrongImage.Config as any).Image = 'postgres:15-alpine';
    expect(() => assertDisposableContainerIdentity(wrongImage, config)).toThrow(/Image mismatch/i);

    const wrongSuite = clone(base);
    (wrongSuite.Config as any).Labels['rota.test.suite'] = 'membership';
    expect(() => assertDisposableContainerIdentity(wrongSuite, config)).toThrow(/label/i);

    const wrongNetwork = clone(base);
    (wrongNetwork.HostConfig as any).NetworkMode = 'bridge';
    expect(() => assertDisposableContainerIdentity(wrongNetwork, config)).toThrow(/Network mismatch/i);

    const wrongBind = clone(base);
    (wrongBind.HostConfig as any).PortBindings['5432/tcp'][0].HostIp = '0.0.0.0';
    expect(() => assertDisposableContainerIdentity(wrongBind, config)).toThrow(/Port binding/i);

    const wrongVolume = clone(base);
    (wrongVolume.Mounts as any)[1].Name = 'rota_test_pg_data';
    expect(() => assertDisposableContainerIdentity(wrongVolume, config)).toThrow(
      /Volume identity mismatch/i
    );
  });

  it('cleanup commands target only the disposable container and volume', () => {
    const config = resolveDisposablePostgresConfig('membership');
    const { containerRemoveArgs, volumeRemoveArgs } = buildDisposableCleanupArgs(config);
    const joined = [...containerRemoveArgs, ...volumeRemoveArgs].join(' ');

    expect(containerRemoveArgs).toEqual(['rm', '-f', 'rota-postgres-mig-mw']);
    expect(volumeRemoveArgs).toEqual(['volume', 'rm', 'rota_mig_mw_data']);
    expect(joined).not.toContain('rota-postgres-test');
    expect(joined).not.toContain('rota_test_pg_data');
    expect(joined).not.toContain('network');
  });

  it('refuses to probe, resolve, or remove the stable database port', async () => {
    expect(() => buildDisposableMigrationUrl({ ...resolveDisposablePostgresConfig('workplaces'), port: STABLE_DB_PORT })).toThrow(
      /non-disposable port|migration URL on port/i
    );
    await expect(assertDisposablePortFree(STABLE_DB_PORT)).rejects.toThrow(/not approved/i);
  });
});

describe('disposable PostgreSQL locking and orphan recovery', () => {
  it('serializes access and releases only the owning lock', async () => {
    const lockRoot = await makeLockRoot();
    const config = resolveDisposablePostgresConfig('workplaces');
    const identity = identityFromConfig(config);
    const options = { lockRoot, isProcessAlive: () => true };

    const first = await acquireSuiteLock(identity, options);
    await expect(acquireSuiteLock(identity, options)).rejects.toThrow(/already locked/i);
    await expect(first.release()).resolves.toBeUndefined();

    const second = await acquireSuiteLock(identity, options);
    expect(second.token).not.toBe(first.token);
    await second.release();
  });

  it('never recovers a lock whose identity does not match exactly', async () => {
    const lockRoot = await makeLockRoot();
    const expected = identityFromConfig(resolveDisposablePostgresConfig('workplaces'));
    const mismatched = {
      ...createSuiteLockRecord(
        identityFromConfig(resolveDisposablePostgresConfig('membership')),
        new Date(Date.now() - 60_000),
        1_000
      ),
      pid: 999_999_999,
    };

    await writeExpiredLock(mismatched, lockRoot, expected);
    await expect(
      acquireSuiteLock(expected, { lockRoot, isProcessAlive: () => false })
    ).rejects.toThrow(/identity mismatch/i);

    expect(await readdir(lockRoot)).toEqual(['workplaces.lock']);
  });

  it('recovers an exact expired lock only after its process is gone', async () => {
    const lockRoot = await makeLockRoot();
    const identity = identityFromConfig(resolveDisposablePostgresConfig('availability'));
    const expired = {
      ...createSuiteLockRecord(identity, new Date(Date.now() - 60_000), 1_000),
      pid: 999_999_999,
    };

    await writeExpiredLock(expired, lockRoot);

    await expect(
      acquireSuiteLock(identity, { lockRoot, isProcessAlive: () => true })
    ).rejects.toThrow(/already locked/i);

    const recovered = await acquireSuiteLock(identity, {
      lockRoot,
      isProcessAlive: () => false,
    });
    expect(recovered.token).not.toBe(expired.token);

    const entries = await readdir(lockRoot);
    expect(entries.some((entry) => entry.startsWith('availability.lock.stale-'))).toBe(true);
    await recovered.release();
  });

  it('destroys an exact orphan only after identity verification', async () => {
    const lockRoot = await makeLockRoot();
    const config = resolveDisposablePostgresConfig('legacy-reconciliation');
    const lock = await acquireSuiteLock(identityFromConfig(config), {
      lockRoot,
      isProcessAlive: () => true,
    });
    const docker = new RecordingDockerRunner(
      new Map([
        [config.container, makeContainerInspect(config)],
        [config.volume, makeVolumeInspect(config)],
      ])
    );

    try {
      await expect(recoverOrphanedDisposablePostgres(config, lock, { docker })).resolves.toBe(true);
      expect(docker.calls.some((call) => call.args[0] === 'rm' && call.args[2] === config.container)).toBe(
        true
      );
      expect(docker.calls.some((call) => call.args[0] === 'volume')).toBe(false);
    } finally {
      await lock.release();
    }
  });

  it('refuses orphan recovery when the image is not exact', async () => {
    const lockRoot = await makeLockRoot();
    const config = resolveDisposablePostgresConfig('workplaces');
    const lock = await acquireSuiteLock(identityFromConfig(config), {
      lockRoot,
      isProcessAlive: () => true,
    });
    const wrong = clone(makeContainerInspect(config));
    (wrong.Config as any).Image = 'postgres:15-alpine';
    const docker = new RecordingDockerRunner(new Map([[config.container, wrong]]));

    try {
      await expect(recoverOrphanedDisposablePostgres(config, lock, { docker })).rejects.toThrow(
        /Image mismatch/i
      );
      expect(docker.calls.some((call) => call.args[0] === 'rm')).toBe(false);
    } finally {
      await lock.release();
    }
  });
});

describe('A4.1 disposable lifecycle & fail-closed guards', () => {
  it('ensures disposable network, waits for bootstrap readiness, and checks URL invariants', async () => {
    const lockRoot = await makeLockRoot();
    const config = resolveDisposablePostgresConfig('workplaces');
    const lock = await acquireSuiteLock(identityFromConfig(config), {
      lockRoot,
      isProcessAlive: () => true,
    });

    const resources = new Map<string, DockerContainerInspect | DockerVolumeInspect | DockerNetworkInspect>();
    const calls: { args: readonly string[]; input?: string }[] = [];
    const fakeDocker: DockerCommandRunner = {
      async run(args, options = {}) {
        calls.push({ args, input: options.input });
        if (args[0] === 'inspect') {
          const val = resources.get(args[1] || '');
          if (!val) throw new Error(`Error: No such object: ${args[1]}`);
          return { stdout: JSON.stringify([val]), stderr: '' };
        }
        if (args[0] === 'network' && args[1] === 'inspect') {
          const val = resources.get(args[2] || '');
          if (!val) throw new Error(`Error: No such network: ${args[2]}`);
          return { stdout: JSON.stringify([val]), stderr: '' };
        }
        if (args[0] === 'network' && args[1] === 'create') {
          resources.set(config.network, {
            Name: config.network,
            Driver: 'bridge',
            IPAM: { Config: [{ Subnet: '172.21.0.0/16', Gateway: '172.21.0.1' }] },
          });
          return { stdout: '', stderr: '' };
        }
        if (args[0] === 'volume' && args[1] === 'create') {
          resources.set(config.volume, makeVolumeInspect(config));
          return { stdout: '', stderr: '' };
        }
        if (args[0] === 'run') {
          resources.set(config.container, makeContainerInspect(config));
          return { stdout: 'cid', stderr: '' };
        }
        if (args[0] === 'exec' && args.includes('-Atc')) {
          return { stdout: 'ready\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    };

    try {
      const url = await createDisposablePostgres(config, lock, {
        docker: fakeDocker,
        lockRoot,
        healthAttempts: 2,
        healthIntervalMs: 1,
        assertPortFree: async () => {},
      });
      expect(url).toBe('postgresql://rota_test_user@127.0.0.1:5436/rota_test_local');

      const netCreateIdx = calls.findIndex((c) => c.args[0] === 'network' && c.args[1] === 'create');
      const runIdx = calls.findIndex((c) => c.args[0] === 'run');
      const readyIdx = calls.findIndex(
        (c) => c.args[0] === 'exec' && c.args.join(' ') === buildDisposableReadyCheckArgs(config).join(' ')
      );
      const bootstrapIdx = calls.findIndex((c) => c.input !== undefined);
      expect(netCreateIdx).toBeGreaterThanOrEqual(0);
      expect(netCreateIdx).toBeLessThan(runIdx);
      expect(readyIdx).toBeGreaterThan(runIdx);
      expect(bootstrapIdx).toBeGreaterThan(readyIdx);
      expect(buildDisposableNetworkCreateArgs(config)).toEqual([
        'network',
        'create',
        '--driver',
        'bridge',
        'rota_test_pg_net',
      ]);
    } finally {
      await lock.release();
    }
  });

  it('cleans up container, volume, init script, and lock when bootstrap fails in startDisposablePostgres', async () => {
    const lockRoot = await makeLockRoot();
    vi.stubEnv('TEST_DATABASE_ALLOWED_HOSTS', '127.0.0.1');
    const config = resolveDisposablePostgresConfig('membership');
    const resources = new Map<string, DockerContainerInspect | DockerVolumeInspect | DockerNetworkInspect>([
      [config.network, { Name: config.network, Driver: 'bridge' }],
    ]);
    const calls: { args: readonly string[]; input?: string }[] = [];

    const failingBootstrapDocker: DockerCommandRunner = {
      async run(args, options = {}) {
        calls.push({ args, input: options.input });
        if (args[0] === 'inspect') {
          const val = resources.get(args[1] || '');
          if (!val) throw new Error(`Error: No such object: ${args[1]}`);
          return { stdout: JSON.stringify([val]), stderr: '' };
        }
        if (args[0] === 'network' && args[1] === 'inspect') {
          const val = resources.get(args[2] || '');
          if (!val) throw new Error(`Error: No such network: ${args[2]}`);
          return { stdout: JSON.stringify([val]), stderr: '' };
        }
        if (args[0] === 'volume' && args[1] === 'create') {
          resources.set(config.volume, makeVolumeInspect(config));
          return { stdout: '', stderr: '' };
        }
        if (args[0] === 'run') {
          resources.set(config.container, makeContainerInspect(config));
          return { stdout: 'cid', stderr: '' };
        }
        if (args[0] === 'exec' && args.includes('-Atc')) {
          return { stdout: 'ready\n', stderr: '' };
        }
        if (options.input !== undefined) {
          throw new Error('simulated bootstrap SQL failure');
        }
        if (args[0] === 'rm') {
          resources.delete(config.container);
          return { stdout: '', stderr: '' };
        }
        if (args[0] === 'volume' && args[1] === 'rm') {
          resources.delete(config.volume);
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    };

    await expect(
      startDisposablePostgres('membership', {
        docker: failingBootstrapDocker,
        lockRoot,
        isProcessAlive: () => true,
        healthAttempts: 2,
        healthIntervalMs: 1,
      })
    ).rejects.toThrow(/simulated bootstrap SQL failure/);

    expect(calls.some((c) => c.args[0] === 'rm' && c.args[2] === config.container)).toBe(true);
    expect(calls.some((c) => c.args[0] === 'volume' && c.args[1] === 'rm' && c.args[2] === config.volume)).toBe(
      true
    );
    expect(resources.has(config.container)).toBe(false);
    expect(resources.has(config.volume)).toBe(false);
    expect(await readdir(lockRoot)).toEqual([]);
  });

  it('fails closed on occupied ports, non-bridge networks, unexpected DB names, unexpected roles, or wrong suite context', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(5438, '127.0.0.1', resolve));
    try {
      await expect(assertDisposablePortFree('5438')).rejects.toThrow(/already in use/i);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }

    const config = resolveDisposablePostgresConfig('workplaces');
    expect(() =>
      assertDisposableNetworkIdentity({ Name: 'rota_test_pg_net', Driver: 'host' }, config)
    ).toThrow(/bridge/i);

    expect(() =>
      assertDisposableConnectionUrl('postgresql://postgres@127.0.0.1:5436/rota_test_local', config)
    ).toThrow(/Role mismatch/i);
    expect(() =>
      assertDisposableConnectionUrl('postgresql://rota_test_user@127.0.0.1:5435/rota_test_local', config)
    ).toThrow(/Port mismatch/i);
    expect(() =>
      assertDisposableConnectionUrl('postgresql://rota_test_user@127.0.0.1:5436/rota_primary', config)
    ).toThrow(/Unexpected database name/i);
    expect(() =>
      assertDisposableConnectionUrl('postgresql://rota_test_user:pw@127.0.0.1:5436/rota_test_local', config)
    ).toThrow(/must not include a password/i);

    const stableCtx = toDbEnvironmentContext(getDbSuiteByKey('security-audit')!);
    expect(() => assertDisposableSuiteContext('workplaces', config, stableCtx)).toThrow(
      /Expected disposable suite/i
    );

    const wrongDbPool = {
      async query() {
        return {
          rows: [{ db_name: 'rota_primary', role_name: 'rota_test_user', rolsuper: false, rolbypassrls: false }],
        };
      },
    } as any;
    await expect(assertConnectedDatabaseIdentity(wrongDbPool, 'rota_test_local')).rejects.toThrow(
      /unexpected database/i
    );

    const wrongRolePool = {
      async query() {
        return {
          rows: [{ db_name: 'rota_test_local', role_name: 'postgres', rolsuper: false, rolbypassrls: false }],
        };
      },
    } as any;
    await expect(assertConnectedDatabaseIdentity(wrongRolePool, 'rota_test_local')).rejects.toThrow(
      /unexpected role/i
    );

    const superRolePool = {
      async query() {
        return {
          rows: [{ db_name: 'rota_test_local', role_name: 'rota_test_user', rolsuper: true, rolbypassrls: false }],
        };
      },
    } as any;
    await expect(assertConnectedDatabaseIdentity(superRolePool, 'rota_test_local')).rejects.toThrow(
      /SUPERUSER or BYPASSRLS/i
    );

    expect(() =>
      createDisposableSuiteHarness({ suiteKey: 'workplaces', tempDbPrefix: 'rota_primary' })
    ).toThrow(/Invalid temporary database prefix/i);
  });

  it('fails closed if post-migration definer membership cleanup fails or leaves pg_auth_members rows', async () => {
    const config = resolveDisposablePostgresConfig('stage3-1-hardening');
    const resources = new Map<string, DockerContainerInspect>([
      [config.container, makeContainerInspect(config)],
    ]);

    const nonZeroRunner: DockerCommandRunner = {
      async run(args) {
        if (args[0] === 'inspect') {
          return { stdout: JSON.stringify([resources.get(args[1] || '')]), stderr: '' };
        }
        return { stdout: '1\n', stderr: '' };
      },
    };
    await expect(
      revokeDisposableDefinerMigrationMembership(config, { docker: nonZeroRunner })
    ).rejects.toThrow(/expected 0 pg_auth_members rows.*got "1"/i);

    const execFailingRunner: DockerCommandRunner = {
      async run(args) {
        if (args[0] === 'inspect') {
          return { stdout: JSON.stringify([resources.get(args[1] || '')]), stderr: '' };
        }
        throw new Error('psql revoke error');
      },
    };
    await expect(
      revokeDisposableDefinerMigrationMembership(config, { docker: execFailingRunner })
    ).rejects.toThrow(/psql revoke error/);

    const cleanRunner: DockerCommandRunner = {
      async run(args) {
        if (args[0] === 'inspect') {
          return { stdout: JSON.stringify([resources.get(args[1] || '')]), stderr: '' };
        }
        return { stdout: '0\n', stderr: '' };
      },
    };
    await expect(
      revokeDisposableDefinerMigrationMembership(config, { docker: cleanRunner })
    ).resolves.toBeUndefined();
  });

  it('safely removes an orphaned disposable volume only after exact project, suite, and ownership label verification', async () => {
    const lockRoot = await makeLockRoot();
    vi.stubEnv('TEST_DATABASE_ALLOWED_HOSTS', '127.0.0.1');
    const config = resolveDisposablePostgresConfig('workplaces');
    const lock = await acquireSuiteLock(identityFromConfig(config), {
      lockRoot,
      isProcessAlive: () => true,
    });

    try {
      // 1. Same volume name with NO labels -> fail closed and never call docker volume rm
      const unlabelledDocker = new RecordingDockerRunner(
        new Map<string, DockerContainerInspect | DockerVolumeInspect>([
          [config.volume, { Name: config.volume, Labels: {} }],
        ])
      );
      await expect(recoverOrphanedDisposableVolume(config, lock, { docker: unlabelledDocker })).rejects.toThrow(
        /ownership mismatch/i
      );
      expect(unlabelledDocker.calls.some((c) => c.args[0] === 'volume' && c.args[1] === 'rm')).toBe(false);

      // 2. Mismatched project/suite label -> fail closed and never call docker volume rm
      const wrongProjectVol = makeVolumeInspect(config);
      (wrongProjectVol.Labels as Record<string, string>)['rota.test.project'] = 'other-project';
      const wrongProjectDocker = new RecordingDockerRunner(
        new Map<string, DockerContainerInspect | DockerVolumeInspect>([[config.volume, wrongProjectVol]])
      );
      await expect(recoverOrphanedDisposableVolume(config, lock, { docker: wrongProjectDocker })).rejects.toThrow(
        /rota\.test\.project.*ownership mismatch/i
      );
      expect(wrongProjectDocker.calls.some((c) => c.args[0] === 'volume' && c.args[1] === 'rm')).toBe(false);

      // 3. Mismatched suite label -> fail closed
      const wrongSuiteVol = makeVolumeInspect(config);
      (wrongSuiteVol.Labels as Record<string, string>)['rota.test.suite'] = 'membership';
      const wrongSuiteDocker = new RecordingDockerRunner(
        new Map<string, DockerContainerInspect | DockerVolumeInspect>([[config.volume, wrongSuiteVol]])
      );
      await expect(recoverOrphanedDisposableVolume(config, lock, { docker: wrongSuiteDocker })).rejects.toThrow(
        /rota\.test\.suite.*ownership mismatch/i
      );
      expect(wrongSuiteDocker.calls.some((c) => c.args[0] === 'volume' && c.args[1] === 'rm')).toBe(false);

      // 4. Exact matching project/suite/ownership labels with no container -> removes orphaned volume cleanly
      const validOrphanDocker = new RecordingDockerRunner(
        new Map<string, DockerContainerInspect | DockerVolumeInspect>([
          [config.volume, makeVolumeInspect(config)],
        ])
      );
      await expect(recoverOrphanedDisposableVolume(config, lock, { docker: validOrphanDocker })).resolves.toBe(true);
      expect(
        validOrphanDocker.calls.some(
          (c) => c.args[0] === 'volume' && c.args[1] === 'rm' && c.args[2] === config.volume
        )
      ).toBe(true);

      // 5. End-to-end createDisposablePostgres recovers verified orphan volume before creating fresh volume
      const resources = new Map<string, DockerContainerInspect | DockerVolumeInspect | DockerNetworkInspect>([
        [config.network, { Name: config.network, Driver: 'bridge' }],
        [config.volume, makeVolumeInspect(config)],
      ]);
      const e2eCalls: { args: readonly string[] }[] = [];
      const e2eDocker: DockerCommandRunner = {
        async run(args) {
          e2eCalls.push({ args });
          if (args[0] === 'inspect') {
            const v = resources.get(args[1] || '');
            if (!v) throw new Error(`Error: No such object: ${args[1]}`);
            return { stdout: JSON.stringify([v]), stderr: '' };
          }
          if (args[0] === 'network' && args[1] === 'inspect') {
            const v = resources.get(args[2] || '');
            if (!v) throw new Error(`Error: No such network: ${args[2]}`);
            return { stdout: JSON.stringify([v]), stderr: '' };
          }
          if (args[0] === 'volume' && args[1] === 'rm') {
            resources.delete(config.volume);
            return { stdout: '', stderr: '' };
          }
          if (args[0] === 'volume' && args[1] === 'create') {
            resources.set(config.volume, makeVolumeInspect(config));
            return { stdout: '', stderr: '' };
          }
          if (args[0] === 'run') {
            resources.set(config.container, makeContainerInspect(config));
            return { stdout: 'cid', stderr: '' };
          }
          if (args[0] === 'exec' && args.includes('-Atc')) {
            return { stdout: 'ready\n', stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      };

      const url = await createDisposablePostgres(config, lock, {
        docker: e2eDocker,
        lockRoot,
        healthAttempts: 2,
        healthIntervalMs: 1,
        assertPortFree: async () => {},
      });
      expect(url).toBe('postgresql://rota_test_user@127.0.0.1:5436/rota_test_local');
      const volRmIdx = e2eCalls.findIndex((c) => c.args[0] === 'volume' && c.args[1] === 'rm');
      const volCreateIdx = e2eCalls.findIndex((c) => c.args[0] === 'volume' && c.args[1] === 'create');
      expect(volRmIdx).toBeGreaterThanOrEqual(0);
      expect(volCreateIdx).toBeGreaterThan(volRmIdx);
    } finally {
      await lock.release();
    }
  });
});
