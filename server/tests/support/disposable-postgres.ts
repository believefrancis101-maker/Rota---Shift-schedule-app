import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  DISPOSABLE_DB_PORTS,
  STABLE_DB_PORT,
  getDbSuiteByKey,
  toDbEnvironmentContext,
} from './suite-identity.js';
import {
  DEFAULT_SUITE_LOCK_ROOT,
  acquireSuiteLock,
  assertSuiteLockIdentityMatches,
  startSuiteLockHeartbeat,
  suiteLockDir,
  type SuiteLockHandle,
  type SuiteLockIdentity,
  type SuiteLockOptions,
} from './suite-lock.js';
import { applyApprovedTestDatabaseUrl } from './test-env-guard.js';

export const DISPOSABLE_POSTGRES_IMAGE = 'postgres:16-alpine';
export const DISPOSABLE_POSTGRES_NETWORK = 'rota_test_pg_net';
export const DISPOSABLE_POSTGRES_DATA_DIR = '/var/lib/postgresql/data';
export const DISPOSABLE_POSTGRES_PORT = '5432';
export const DISPOSABLE_BOOTSTRAP_USER = 'rota_test_owner';
export const DISPOSABLE_MIGRATION_USER = 'rota_test_user';
export const DISPOSABLE_INVITE_LOOKUP_DEFINER = 'rota_invite_lookup_definer';
export const DISPOSABLE_TEST_DATABASE = 'rota_test_local';

export const STABLE_CONTAINER_NAME = 'rota-postgres-test';
export const STABLE_VOLUME_NAME = 'rota_test_pg_data';

const MANAGED_LABEL = 'rota.test.managed';

interface DisposableResourceName {
  readonly container: string;
  readonly volume: string;
}

const DISPOSABLE_RESOURCE_NAMES: Readonly<Record<string, DisposableResourceName>> = {
  workplaces: { container: 'rota-postgres-mig-wp', volume: 'rota_mig_wp_data' },
  membership: { container: 'rota-postgres-mig-mw', volume: 'rota_mig_mw_data' },
  'legacy-reconciliation': { container: 'rota-postgres-mig-m2b', volume: 'rota_mig_m2b_data' },
  availability: { container: 'rota-postgres-mig-avail', volume: 'rota_mig_avail_data' },
  'core-integration': { container: 'rota-postgres-mig-core', volume: 'rota_mig_core_data' },
  'payment-integration': { container: 'rota-postgres-mig-pay', volume: 'rota_mig_pay_data' },
  'stage3-1-hardening': { container: 'rota-postgres-mig-s31', volume: 'rota_mig_s31_data' },
  'stage3-2-workplaces': { container: 'rota-postgres-mig-s32', volume: 'rota_mig_s32_data' },
  'stage3-2-reconciliation': { container: 'rota-postgres-mig-s32r', volume: 'rota_mig_s32r_data' },
  'stage3-3-audit': { container: 'rota-postgres-mig-s33', volume: 'rota_mig_s33_data' },
};

export interface DisposablePostgresConfig {
  readonly suiteKey: string;
  readonly project: string;
  readonly suiteFile: string;
  readonly port: string;
  readonly container: string;
  readonly network: string;
  readonly volume: string;
  readonly image: string;
  readonly database: string;
  readonly bootstrapUser: string;
  readonly migrationUser: string;
}

export interface DockerCommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface DockerCommandRunner {
  run(args: readonly string[], options?: { readonly input?: string }): Promise<DockerCommandResult>;
}

export interface DockerContainerInspect {
  readonly Name?: string;
  readonly Config?: {
    readonly Image?: string;
    readonly Labels?: Record<string, string>;
  };
  readonly HostConfig?: {
    readonly NetworkMode?: string;
    readonly PortBindings?: Record<
      string,
      readonly { readonly HostIp?: string; readonly HostPort?: string }[]
    >;
  };
  readonly NetworkSettings?: {
    readonly Networks?: Record<string, unknown>;
  };
  readonly Mounts?: readonly {
    readonly Type?: string;
    readonly Name?: string;
    readonly Destination?: string;
  }[];
  readonly State?: {
    readonly Health?: { readonly Status?: string };
  };
}

export interface DockerVolumeInspect {
  readonly Name?: string;
  readonly Labels?: Record<string, string>;
  readonly Mountpoint?: string;
}

export interface DockerNetworkInspect {
  readonly Name?: string;
  readonly Driver?: string;
  readonly IPAM?: {
    readonly Config?: readonly {
      readonly Subnet?: string;
      readonly Gateway?: string;
    }[];
  };
}

export interface DisposablePostgresCluster {
  readonly config: DisposablePostgresConfig;
  readonly url: string;
  stop(): Promise<void>;
}

export interface DisposablePostgresDeps extends SuiteLockOptions {
  readonly docker?: DockerCommandRunner;
  readonly healthAttempts?: number;
  readonly healthIntervalMs?: number;
  readonly assertPortFree?: (port: string) => Promise<void>;
  readonly migrationPassword?: string;
}

function assertSqlIdentifier(value: string, label: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error(`[DISPOSABLE PG] Invalid SQL identifier for ${label}: "${value}".`);
  }
}

function isErrno(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && (error as any).code === code);
}

export function assertNotStableResource(name: string, label: string): void {
  if (
    name === STABLE_CONTAINER_NAME ||
    name === STABLE_VOLUME_NAME ||
    name === STABLE_DB_PORT
  ) {
    throw new Error(`[DISPOSABLE PG] ${label} "${name}" belongs to the stable database.`);
  }
}

export function resolveDisposablePostgresConfig(suiteKey: string): DisposablePostgresConfig {
  const suite = getDbSuiteByKey(suiteKey);
  if (!suite) {
    throw new Error(`[DISPOSABLE PG] Unknown suite "${suiteKey}".`);
  }
  const disposablePort = 'disposablePort' in suite ? suite.disposablePort : undefined;
  if (!disposablePort) {
    throw new Error(
      `[DISPOSABLE PG] Suite "${suite.key}" is a stable-only suite and has no disposable cluster.`
    );
  }

  const port = disposablePort;
  if (!(DISPOSABLE_DB_PORTS as readonly string[]).includes(port) || String(port) === STABLE_DB_PORT) {
    throw new Error(`[DISPOSABLE PG] Refusing to use non-disposable port "${port}".`);
  }

  const names = DISPOSABLE_RESOURCE_NAMES[suite.key];
  if (!names) {
    throw new Error(`[DISPOSABLE PG] No disposable resource names for suite "${suite.key}".`);
  }
  assertNotStableResource(names.container, 'container');
  assertNotStableResource(names.volume, 'volume');

  return {
    suiteKey: suite.key,
    project: suite.project,
    suiteFile: suite.file,
    port,
    container: names.container,
    network: DISPOSABLE_POSTGRES_NETWORK,
    volume: names.volume,
    image: DISPOSABLE_POSTGRES_IMAGE,
    database: DISPOSABLE_TEST_DATABASE,
    bootstrapUser: DISPOSABLE_BOOTSTRAP_USER,
    migrationUser: DISPOSABLE_MIGRATION_USER,
  };
}

export function identityFromConfig(config: DisposablePostgresConfig): SuiteLockIdentity {
  return {
    suiteKey: config.suiteKey,
    project: config.project,
    suiteFile: config.suiteFile,
    port: config.port,
    container: config.container,
    network: config.network,
    volume: config.volume,
    image: config.image,
  };
}

export function disposableIdentityLabels(
  config: DisposablePostgresConfig
): Record<string, string> {
  return {
    [MANAGED_LABEL]: 'true',
    'rota.test.suite': config.suiteKey,
    'rota.test.project': config.project,
    'rota.test.file': config.suiteFile,
    'rota.test.port': config.port,
    'rota.test.network': config.network,
    'rota.test.volume': config.volume,
    'rota.test.image': config.image,
    'rota.test.container': config.container,
  };
}

export function buildDisposablePostgresEnv(config: DisposablePostgresConfig): string[] {
  return [
    `POSTGRES_USER=${config.bootstrapUser}`,
    'POSTGRES_DB=postgres',
    'POSTGRES_HOST_AUTH_METHOD=trust',
  ];
}

export function assertValidPrivateGatewayIp(gatewayIp: string): string {
  const clean = typeof gatewayIp === 'string' ? gatewayIp.trim() : '';
  if (!clean || clean.includes('/')) {
    throw new Error(
      `[DISPOSABLE PG] Gateway IP must be a bare single IPv4 address without CIDR mask; got "${gatewayIp}".`
    );
  }
  const match = clean.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) {
    throw new Error(`[DISPOSABLE PG] Invalid Docker bridge gateway IP "${gatewayIp}".`);
  }
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
    throw new Error(`[DISPOSABLE PG] Invalid IPv4 octet in gateway IP "${gatewayIp}".`);
  }
  const [a, b] = octets;
  const isPrivateBridge =
    a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  if (!isPrivateBridge) {
    throw new Error(
      `[DISPOSABLE PG] Refusing non-private or loopback gateway IP "${gatewayIp}" for HBA rule.`
    );
  }
  return clean;
}

export function extractDisposableNetworkGateway(
  inspect: DockerNetworkInspect,
  config: Pick<DisposablePostgresConfig, 'network'>
): string | undefined {
  assertDisposableNetworkIdentity(inspect, config);
  const configs = inspect.IPAM?.Config;
  if (!configs || configs.length === 0) return undefined;
  const rawGateway = configs.find((entry) => Boolean(entry?.Gateway))?.Gateway;
  if (!rawGateway) {
    throw new Error(
      `[DISPOSABLE PG] Network "${config.network}" IPAM config is missing a bridge Gateway IP.`
    );
  }
  return assertValidPrivateGatewayIp(rawGateway);
}

export function renderDisposablePgHbaConf(gatewayIp?: string): string {
  const verifiedGateway =
    gatewayIp !== undefined ? assertValidPrivateGatewayIp(gatewayIp) : undefined;
  const lines = [
    `local all ${DISPOSABLE_BOOTSTRAP_USER} trust`,
    `host all ${DISPOSABLE_MIGRATION_USER} 127.0.0.1/32 scram-sha-256`,
  ];
  if (verifiedGateway) {
    lines.push(`host all ${DISPOSABLE_MIGRATION_USER} ${verifiedGateway}/32 scram-sha-256`);
  }
  lines.push('host all rota_app_user 127.0.0.1/32 scram-sha-256');
  if (verifiedGateway) {
    lines.push(`host all rota_app_user ${verifiedGateway}/32 scram-sha-256`);
  }
  lines.push(
    'local all all reject',
    'host all all 127.0.0.1/32 reject',
    ...(verifiedGateway ? [`host all all ${verifiedGateway}/32 reject`] : []),
    'host all all ::1/128 reject',
    'host all all 0.0.0.0/0 reject',
    'host all all ::/0 reject',
    ''
  );
  return lines.join('\n');
}

export function renderDisposableInitScript(gatewayIp?: string): string {
  const script = `#!/bin/sh
set -eu
cat > "$PGDATA/pg_hba.conf" <<'ROTA_HBA'
${renderDisposablePgHbaConf(gatewayIp)}ROTA_HBA
chmod 600 "$PGDATA/pg_hba.conf"
`;
  return script.replace(/\r\n/g, '\n');
}

export function renderDisposableBootstrapSql(
  config: DisposablePostgresConfig,
  migrationPassword?: string
): string {
  assertSqlIdentifier(config.bootstrapUser, 'bootstrap user');
  assertSqlIdentifier(config.migrationUser, 'migration user');
  assertSqlIdentifier(config.database, 'database');
  const password =
    migrationPassword !== undefined
      ? migrationPassword
      : crypto.randomBytes(24).toString('hex');
  if (typeof password !== 'string' || password.trim().length < 16) {
    throw new Error('[DISPOSABLE PG] Ephemeral SCRAM password for disposable role must be at least 16 characters.');
  }
  const escapedPassword = password.replace(/'/g, "''");

  return `ALTER SYSTEM SET createrole_self_grant = 'set,inherit';
ALTER SYSTEM SET password_encryption = 'scram-sha-256';
SELECT pg_reload_conf();
CREATE ROLE ${config.migrationUser} LOGIN NOSUPERUSER NOREPLICATION NOBYPASSRLS CREATEDB CREATEROLE INHERIT PASSWORD '${escapedPassword}';
CREATE DATABASE ${config.database} OWNER ${config.migrationUser};
`;
}

export function renderDisposableDefinerCleanupSql(
  config: Pick<DisposablePostgresConfig, 'bootstrapUser' | 'migrationUser'>
): string {
  assertSqlIdentifier(config.bootstrapUser, 'bootstrap user');
  assertSqlIdentifier(config.migrationUser, 'migration user');
  assertSqlIdentifier(DISPOSABLE_INVITE_LOOKUP_DEFINER, 'definer role');

  return `REVOKE ${DISPOSABLE_INVITE_LOOKUP_DEFINER} FROM ${config.migrationUser} CASCADE;
DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT m.rolname AS member_name, g.rolname AS grantor_name
    FROM pg_auth_members am
    JOIN pg_roles r ON r.oid = am.roleid
    JOIN pg_roles m ON m.oid = am.member
    JOIN pg_roles g ON g.oid = am.grantor
    WHERE r.rolname = '${DISPOSABLE_INVITE_LOOKUP_DEFINER}'
  LOOP
    EXECUTE format(
      'REVOKE %I FROM %I GRANTED BY %I CASCADE',
      '${DISPOSABLE_INVITE_LOOKUP_DEFINER}',
      rec.member_name,
      rec.grantor_name
    );
  END LOOP;
END $$;
SELECT COUNT(*)::int
FROM pg_auth_members am
JOIN pg_roles r ON r.oid = am.roleid
WHERE r.rolname = '${DISPOSABLE_INVITE_LOOKUP_DEFINER}';
`;
}

export function buildDisposableDefinerCleanupArgs(
  config: Pick<DisposablePostgresConfig, 'container' | 'bootstrapUser'>
): string[] {
  return [
    'exec',
    '-i',
    config.container,
    'psql',
    '-U',
    config.bootstrapUser,
    '-d',
    'postgres',
    '-v',
    'ON_ERROR_STOP=1',
    '-qAt',
  ];
}

export function buildDisposableMigrationUrl(config: DisposablePostgresConfig): string {
  if (!(DISPOSABLE_DB_PORTS as readonly string[]).includes(config.port)) {
    throw new Error(`[DISPOSABLE PG] Refusing migration URL on port "${config.port}".`);
  }
  return `postgresql://${config.migrationUser}@127.0.0.1:${config.port}/${config.database}`;
}

export function applyDisposableMigrationEnvironment(config: DisposablePostgresConfig): string {
  const suite = getDbSuiteByKey(config.suiteKey);
  if (!suite) {
    throw new Error(`[DISPOSABLE PG] Unknown suite "${config.suiteKey}".`);
  }
  const context = toDbEnvironmentContext(suite, config.port);
  return applyApprovedTestDatabaseUrl(
    buildDisposableMigrationUrl(config),
    context,
    'MIGRATION_DATABASE_URL'
  );
}

function labelArgs(labels: Record<string, string>): string[] {
  return Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]);
}

export function buildDisposableVolumeCreateArgs(config: DisposablePostgresConfig): string[] {
  return [
    'volume',
    'create',
    ...labelArgs(disposableIdentityLabels(config)),
    '--name',
    config.volume,
  ];
}

export function buildDisposablePostgresRunArgs(
  config: DisposablePostgresConfig,
  initScriptPath: string
): string[] {
  return [
    'run',
    '-d',
    '--name',
    config.container,
    '--network',
    config.network,
    '-p',
    `127.0.0.1:${config.port}:${DISPOSABLE_POSTGRES_PORT}`,
    '--mount',
    `type=volume,src=${config.volume},dst=${DISPOSABLE_POSTGRES_DATA_DIR}`,
    '--mount',
    `type=bind,src=${initScriptPath},dst=/docker-entrypoint-initdb.d/00-rota-test-hba.sh,readonly`,
    ...labelArgs(disposableIdentityLabels(config)),
    ...buildDisposablePostgresEnv(config).flatMap((entry) => ['-e', entry]),
    '--health-cmd',
    `pg_isready -U ${config.migrationUser} -h 127.0.0.1`,
    '--health-interval',
    '1s',
    '--health-timeout',
    '3s',
    '--health-retries',
    '120',
    config.image,
  ];
}

export function buildDisposableBootstrapArgs(config: DisposablePostgresConfig): string[] {
  return [
    'exec',
    '-i',
    config.container,
    'psql',
    '-U',
    config.bootstrapUser,
    '-d',
    'postgres',
    '-v',
    'ON_ERROR_STOP=1',
  ];
}

export function buildDisposableReadyCheckArgs(config: DisposablePostgresConfig): string[] {
  return [
    'exec',
    config.container,
    'psql',
    '-U',
    config.bootstrapUser,
    '-d',
    'postgres',
    '-Atc',
    "SELECT CASE WHEN COALESCE(current_setting('listen_addresses', true), '') <> '' THEN 'ready' ELSE 'init' END",
  ];
}

export function buildDisposableNetworkCreateArgs(config: DisposablePostgresConfig): string[] {
  return ['network', 'create', '--driver', 'bridge', config.network];
}

export function assertDisposableNetworkIdentity(
  inspect: DockerNetworkInspect,
  config: Pick<DisposablePostgresConfig, 'network'>
): void {
  if (inspect.Name !== config.network) {
    throw new Error(
      `[DISPOSABLE PG] Network identity mismatch: expected "${config.network}", got "${inspect.Name || '(none)'}".`
    );
  }
  if (inspect.Driver && inspect.Driver !== 'bridge') {
    throw new Error(
      `[DISPOSABLE PG] Network "${config.network}" must use driver "bridge", got "${inspect.Driver}".`
    );
  }
}

export function assertDisposableConnectionUrl(
  rawUrl: string,
  config: Pick<DisposablePostgresConfig, 'port' | 'migrationUser' | 'database'>,
  allowedDatabasePattern?: RegExp
): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error(`[DISPOSABLE PG] Unexpected protocol "${parsed.protocol}".`);
  }
  if (
    !(DISPOSABLE_DB_PORTS as readonly string[]).includes(parsed.port) ||
    parsed.port !== config.port ||
    parsed.port === STABLE_DB_PORT
  ) {
    throw new Error(
      `[DISPOSABLE PG] Port mismatch: expected disposable port "${config.port}", got "${parsed.port || '(default)'}".`
    );
  }
  if (parsed.hostname.toLowerCase() !== '127.0.0.1') {
    throw new Error(`[DISPOSABLE PG] Host must be 127.0.0.1; got "${parsed.hostname}".`);
  }
  if (parsed.username !== config.migrationUser) {
    throw new Error(
      `[DISPOSABLE PG] Role mismatch: expected "${config.migrationUser}", got "${parsed.username || '(none)'}".`
    );
  }
  if (parsed.password) {
    throw new Error('[DISPOSABLE PG] Disposable connection URL must not include a password.');
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  const dbMatches =
    dbName === config.database || Boolean(allowedDatabasePattern && allowedDatabasePattern.test(dbName));
  if (!dbName || !dbMatches) {
    throw new Error(
      `[DISPOSABLE PG] Unexpected database name "${dbName || '(none)'}" for disposable cluster.`
    );
  }
  return parsed;
}

export function buildDisposableCleanupArgs(config: DisposablePostgresConfig): {
  readonly containerRemoveArgs: readonly string[];
  readonly volumeRemoveArgs: readonly string[];
} {
  return {
    containerRemoveArgs: ['rm', '-f', config.container],
    volumeRemoveArgs: ['volume', 'rm', config.volume],
  };
}

export function assertDisposableContainerIdentity(
  inspect: DockerContainerInspect,
  config: DisposablePostgresConfig
): void {
  const actualName = (inspect.Name || '').replace(/^\//, '');
  if (actualName !== config.container) {
    throw new Error(
      `[DISPOSABLE PG] Container identity mismatch: expected "${config.container}", got "${actualName || '(none)'}".`
    );
  }
  if (inspect.Config?.Image !== config.image) {
    throw new Error(
      `[DISPOSABLE PG] Image mismatch: expected "${config.image}", got "${inspect.Config?.Image || '(none)'}".`
    );
  }

  const labels = inspect.Config?.Labels || {};
  for (const [key, value] of Object.entries(disposableIdentityLabels(config))) {
    if (labels[key] !== value) {
      throw new Error(
        `[DISPOSABLE PG] Container label "${key}" mismatch: expected "${value}", got "${labels[key] || '(none)'}".`
      );
    }
  }

  const networkMode = inspect.HostConfig?.NetworkMode;
  const networks = Object.keys(inspect.NetworkSettings?.Networks || {});
  if (networkMode !== config.network || networks.length !== 1 || networks[0] !== config.network) {
    throw new Error(
      `[DISPOSABLE PG] Network mismatch for "${config.container}"; expected only "${config.network}".`
    );
  }

  const bindings = inspect.HostConfig?.PortBindings?.[`${DISPOSABLE_POSTGRES_PORT}/tcp`];
  if (
    !Array.isArray(bindings) ||
    bindings.length !== 1 ||
    bindings[0]?.HostIp !== '127.0.0.1' ||
    String(bindings[0]?.HostPort) !== config.port
  ) {
    throw new Error(
      `[DISPOSABLE PG] Port binding for "${config.container}" must be 127.0.0.1:${config.port}->${DISPOSABLE_POSTGRES_PORT}.`
    );
  }

  const dataMounts = (inspect.Mounts || []).filter(
    (mount) => mount.Destination === DISPOSABLE_POSTGRES_DATA_DIR
  );
  const namedMounts = (inspect.Mounts || []).filter(
    (mount) => mount.Type === 'volume' && Boolean(mount.Name)
  );
  if (
    dataMounts.length !== 1 ||
    dataMounts[0]?.Type !== 'volume' ||
    dataMounts[0]?.Name !== config.volume ||
    namedMounts.length !== 1
  ) {
    throw new Error(
      `[DISPOSABLE PG] Volume identity mismatch for "${config.container}"; expected only "${config.volume}".`
    );
  }
}

export function assertDisposableVolumeIdentity(
  inspect: DockerVolumeInspect,
  config: DisposablePostgresConfig
): void {
  if (inspect.Name !== config.volume) {
    throw new Error(
      `[DISPOSABLE PG] Volume identity mismatch: expected "${config.volume}", got "${inspect.Name || '(none)'}".`
    );
  }

  const labels = inspect.Labels || {};
  for (const [key, value] of Object.entries(disposableIdentityLabels(config))) {
    if (labels[key] !== value) {
      throw new Error(
        `[DISPOSABLE PG] Volume label "${key}" ownership mismatch: expected "${value}", got "${labels[key] || '(none)'}".`
      );
    }
  }
}

export function isDisposableContainerHealthy(inspect: DockerContainerInspect): boolean {
  return inspect.State?.Health?.Status === 'healthy';
}

export class ChildProcessDockerRunner implements DockerCommandRunner {
  async run(
    args: readonly string[],
    options: { readonly input?: string } = {}
  ): Promise<DockerCommandResult> {
    return new Promise((resolve, reject) => {
      const child = spawn('docker', [...args], {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let settled = false;

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('error', (error) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        if (code === 0) {
          resolve({ stdout, stderr });
          return;
        }
        const error: any = new Error(
          `docker ${args.join(' ')} failed with exit code ${String(code)}. ${stderr || stdout}`.trim()
        );
        error.stdout = stdout;
        error.stderr = stderr;
        error.exitCode = code;
        reject(error);
      });

      if (options.input !== undefined) child.stdin.write(options.input);
      child.stdin.end();
    });
  }
}

export function isDockerNotFound(error: unknown): boolean {
  const details = [
    (error as any)?.message,
    (error as any)?.stdout,
    (error as any)?.stderr,
  ]
    .filter((value): value is string => typeof value === 'string')
    .join('\n');
  return /No such (?:object|container|volume|network)/i.test(details);
}

async function inspectJson<T>(
  docker: DockerCommandRunner,
  args: readonly string[]
): Promise<T | null> {
  try {
    const result = await docker.run(args);
    const parsed = JSON.parse(result.stdout);
    return (Array.isArray(parsed) ? parsed[0] : parsed) as T;
  } catch (error) {
    if (isDockerNotFound(error)) return null;
    throw error;
  }
}

export function inspectDisposableContainer(
  docker: DockerCommandRunner,
  container: string
): Promise<DockerContainerInspect | null> {
  return inspectJson<DockerContainerInspect>(docker, ['inspect', container]);
}

export function inspectDisposableVolume(
  docker: DockerCommandRunner,
  volume: string
): Promise<DockerVolumeInspect | null> {
  return inspectJson<DockerVolumeInspect>(docker, ['inspect', volume]);
}

export function initDirForSuite(
  config: Pick<DisposablePostgresConfig, 'suiteKey'>,
  lockRoot: string = DEFAULT_SUITE_LOCK_ROOT
): string {
  return path.join(suiteLockDir(config, lockRoot), `${config.suiteKey}.init`);
}

export function initScriptPathForSuite(
  config: Pick<DisposablePostgresConfig, 'suiteKey'>,
  lockRoot: string = DEFAULT_SUITE_LOCK_ROOT
): string {
  return path.join(initDirForSuite(config, lockRoot), '00-rota-test-hba.sh');
}

export async function prepareDisposableInitScript(
  config: DisposablePostgresConfig,
  lockRoot: string = DEFAULT_SUITE_LOCK_ROOT,
  gatewayIp?: string
): Promise<string> {
  const initDir = initDirForSuite(config, lockRoot);
  const scriptPath = initScriptPathForSuite(config, lockRoot);
  await mkdir(initDir, { recursive: true });
  await writeFile(scriptPath, renderDisposableInitScript(gatewayIp), { mode: 0o700, flag: 'w' });
  await chmod(scriptPath, 0o700);
  return scriptPath;
}

export async function cleanupDisposableInitScript(
  config: DisposablePostgresConfig,
  lockRoot: string = DEFAULT_SUITE_LOCK_ROOT
): Promise<void> {
  await rm(initDirForSuite(config, lockRoot), { recursive: true, force: true });
}

export async function assertDisposablePortFree(port: string): Promise<void> {
  if (!(DISPOSABLE_DB_PORTS as readonly string[]).includes(port)) {
    throw new Error(`[DISPOSABLE PG] Port "${port}" is not approved for disposable clusters.`);
  }

  await new Promise<void>((resolve, reject) => {
    const server = createServer();
    server.once('error', (error) => {
      if (isErrno(error, 'EADDRINUSE')) {
        reject(new Error(`[DISPOSABLE PG] Port ${port} is already in use on 127.0.0.1.`));
        return;
      }
      reject(error);
    });
    server.listen(Number(port), '127.0.0.1', () => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });
}

function assertOwnedLock(config: DisposablePostgresConfig, lock: SuiteLockHandle): void {
  assertSuiteLockIdentityMatches(lock.record, identityFromConfig(config), 'disposable lock');
}

async function ensureDisposableVolume(
  config: DisposablePostgresConfig,
  docker: DockerCommandRunner
): Promise<void> {
  const existing = await inspectDisposableVolume(docker, config.volume);
  if (!existing) {
    await docker.run(buildDisposableVolumeCreateArgs(config));
    const created = await inspectDisposableVolume(docker, config.volume);
    if (!created) {
      throw new Error(`[DISPOSABLE PG] Volume "${config.volume}" was not created.`);
    }
    assertDisposableVolumeIdentity(created, config);
    return;
  }
  assertDisposableVolumeIdentity(existing, config);
}

async function ensureDisposableNetwork(
  config: DisposablePostgresConfig,
  docker: DockerCommandRunner
): Promise<string | undefined> {
  const existing = await inspectJson<DockerNetworkInspect>(docker, [
    'network',
    'inspect',
    config.network,
  ]);
  if (!existing) {
    await docker.run(buildDisposableNetworkCreateArgs(config));
    const created = await inspectJson<DockerNetworkInspect>(docker, [
      'network',
      'inspect',
      config.network,
    ]);
    if (!created) {
      throw new Error(`[DISPOSABLE PG] Network "${config.network}" was not created.`);
    }
    return extractDisposableNetworkGateway(created, config);
  }
  return extractDisposableNetworkGateway(existing, config);
}

async function waitForDisposableBootstrapReady(
  config: DisposablePostgresConfig,
  docker: DockerCommandRunner,
  deps: DisposablePostgresDeps
): Promise<void> {
  const attempts = deps.healthAttempts ?? 120;
  const intervalMs = deps.healthIntervalMs ?? 500;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const inspect = await inspectDisposableContainer(docker, config.container);
    if (!inspect) {
      throw new Error(`[DISPOSABLE PG] Container "${config.container}" disappeared during init.`);
    }
    assertDisposableContainerIdentity(inspect, config);
    try {
      const check = await docker.run(buildDisposableReadyCheckArgs(config));
      if (check.stdout.trim() === 'ready') return;
    } catch {
      // Container is still initializing or restarting after initdb.
    }
    if (attempt + 1 < attempts) await sleep(intervalMs);
  }

  throw new Error(
    `[DISPOSABLE PG] Container "${config.container}" did not become ready for bootstrap.`
  );
}

export async function recoverOrphanedDisposablePostgres(
  config: DisposablePostgresConfig,
  lock: SuiteLockHandle,
  deps: DisposablePostgresDeps = {}
): Promise<boolean> {
  assertOwnedLock(config, lock);
  assertNotStableResource(config.container, 'container');
  assertNotStableResource(config.volume, 'volume');

  const docker = deps.docker ?? new ChildProcessDockerRunner();
  const container = await inspectDisposableContainer(docker, config.container);
  if (!container) return false;

  assertDisposableContainerIdentity(container, config);
  const volume = await inspectDisposableVolume(docker, config.volume);
  if (volume) assertDisposableVolumeIdentity(volume, config);

  // Both identities are verified before the only destructive Docker command.
  await docker.run(['rm', '-f', config.container]);
  return true;
}

export async function recoverOrphanedDisposableVolume(
  config: DisposablePostgresConfig,
  lock: SuiteLockHandle,
  deps: DisposablePostgresDeps = {}
): Promise<boolean> {
  assertOwnedLock(config, lock);
  assertNotStableResource(config.volume, 'volume');

  const docker = deps.docker ?? new ChildProcessDockerRunner();
  const existingContainer = await inspectDisposableContainer(docker, config.container);
  if (existingContainer) {
    throw new Error(
      `[DISPOSABLE PG] Refusing to remove volume "${config.volume}" while container "${config.container}" still exists.`
    );
  }

  const volume = await inspectDisposableVolume(docker, config.volume);
  if (!volume) return false;

  // Verify exact project, suite, and ownership labels before removing any volume.
  assertDisposableVolumeIdentity(volume, config);
  await docker.run(['volume', 'rm', config.volume]);
  return true;
}

export async function destroyDisposablePostgres(
  config: DisposablePostgresConfig,
  lock: SuiteLockHandle,
  deps: DisposablePostgresDeps = {}
): Promise<void> {
  assertOwnedLock(config, lock);
  assertNotStableResource(config.container, 'container');
  assertNotStableResource(config.volume, 'volume');

  const docker = deps.docker ?? new ChildProcessDockerRunner();
  const lockRoot = deps.lockRoot ?? DEFAULT_SUITE_LOCK_ROOT;
  const container = await inspectDisposableContainer(docker, config.container);
  const volume = await inspectDisposableVolume(docker, config.volume);

  if (container) assertDisposableContainerIdentity(container, config);
  if (volume) assertDisposableVolumeIdentity(volume, config);

  if (container) await docker.run(['rm', '-f', config.container]);
  if (volume) await docker.run(['volume', 'rm', config.volume]);
  await cleanupDisposableInitScript(config, lockRoot);
}

/**
 * Fatal post-migration cleanup executed by the disposable bootstrap superuser.
 * Revokes both the bootstrap-granted ADMIN/SET membership and any self-grant
 * recorded by migration 020, then verifies pg_auth_members holds zero rows
 * for rota_invite_lookup_definer.
 */
export async function revokeDisposableDefinerMigrationMembership(
  config: DisposablePostgresConfig,
  deps: Pick<DisposablePostgresDeps, 'docker'> = {}
): Promise<void> {
  assertNotStableResource(config.container, 'container');
  assertNotStableResource(config.volume, 'volume');

  const docker = deps.docker ?? new ChildProcessDockerRunner();
  const inspect = await inspectDisposableContainer(docker, config.container);
  if (!inspect) {
    throw new Error(
      `[DISPOSABLE PG] Definer membership cleanup failed: container "${config.container}" does not exist.`
    );
  }
  assertDisposableContainerIdentity(inspect, config);

  const result = await docker.run(buildDisposableDefinerCleanupArgs(config), {
    input: renderDisposableDefinerCleanupSql(config),
  });
  const lines = result.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const remainingCount = lines[lines.length - 1] ?? '';
  if (remainingCount !== '0') {
    throw new Error(
      `[DISPOSABLE PG] Definer membership cleanup failed: expected 0 pg_auth_members rows for "${DISPOSABLE_INVITE_LOOKUP_DEFINER}", got "${remainingCount || '(empty)'}".`
    );
  }
}

async function waitForDisposableHealth(
  config: DisposablePostgresConfig,
  docker: DockerCommandRunner,
  deps: DisposablePostgresDeps
): Promise<void> {
  const attempts = deps.healthAttempts ?? 120;
  const intervalMs = deps.healthIntervalMs ?? 1000;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const inspect = await inspectDisposableContainer(docker, config.container);
    if (!inspect) {
      throw new Error(`[DISPOSABLE PG] Container "${config.container}" disappeared during startup.`);
    }
    assertDisposableContainerIdentity(inspect, config);
    if (isDisposableContainerHealthy(inspect)) return;
    if (attempt + 1 < attempts) await sleep(intervalMs);
  }

  throw new Error(`[DISPOSABLE PG] Container "${config.container}" did not become healthy.`);
}

export async function createDisposablePostgres(
  config: DisposablePostgresConfig,
  lock: SuiteLockHandle,
  deps: DisposablePostgresDeps = {}
): Promise<string> {
  assertOwnedLock(config, lock);
  assertNotStableResource(config.container, 'container');
  assertNotStableResource(config.volume, 'volume');

  const docker = deps.docker ?? new ChildProcessDockerRunner();
  const lockRoot = deps.lockRoot ?? DEFAULT_SUITE_LOCK_ROOT;

  await recoverOrphanedDisposablePostgres(config, lock, deps);
  await recoverOrphanedDisposableVolume(config, lock, deps);
  const gatewayIp = await ensureDisposableNetwork(config, docker);
  await ensureDisposableVolume(config, docker);
  await (deps.assertPortFree ?? assertDisposablePortFree)(config.port);

  const migrationPassword = deps.migrationPassword ?? crypto.randomBytes(24).toString('hex');
  const initScriptPath = await prepareDisposableInitScript(config, lockRoot, gatewayIp);
  await docker.run(buildDisposablePostgresRunArgs(config, initScriptPath));
  await waitForDisposableBootstrapReady(config, docker, deps);
  await docker.run(buildDisposableBootstrapArgs(config), {
    input: renderDisposableBootstrapSql(config, migrationPassword),
  });
  await waitForDisposableHealth(config, docker, deps);

  const url = buildDisposableMigrationUrl(config);
  assertDisposableConnectionUrl(url, config);
  return url;
}

export async function startDisposablePostgres(
  suiteKey: string,
  deps: DisposablePostgresDeps = {}
): Promise<DisposablePostgresCluster> {
  const config = resolveDisposablePostgresConfig(suiteKey);
  const lock = await acquireSuiteLock(identityFromConfig(config), deps);
  const stopHeartbeat = startSuiteLockHeartbeat(lock, deps);
  const prevPgPassword = process.env.PGPASSWORD;
  const migrationPassword = deps.migrationPassword ?? crypto.randomBytes(24).toString('hex');
  let stopped = false;

  const handle: DisposablePostgresCluster = {
    config,
    url: '',
    stop: async () => {
      if (stopped) return;
      stopped = true;
      try {
        await destroyDisposablePostgres(config, lock, deps);
      } finally {
        await finish();
      }
    },
  };

  async function finish(): Promise<void> {
    if (prevPgPassword === undefined) delete process.env.PGPASSWORD;
    else process.env.PGPASSWORD = prevPgPassword;
    stopHeartbeat();
    await lock.release().catch(() => undefined);
  }

  try {
    const url = await createDisposablePostgres(config, lock, {
      ...deps,
      migrationPassword,
    });
    process.env.PGPASSWORD = migrationPassword;
    applyDisposableMigrationEnvironment(config);
    (handle as { url: string }).url = url;
    return handle;
  } catch (error) {
    stopped = true;
    try {
      await destroyDisposablePostgres(config, lock, deps);
    } catch {
      // The original startup error is the useful one; cleanup is best-effort.
    }
    await finish();
    throw error;
  }
}

export async function withDisposablePostgres<T>(
  suiteKey: string,
  callback: (cluster: DisposablePostgresCluster) => Promise<T>,
  deps: DisposablePostgresDeps = {}
): Promise<T> {
  const cluster = await startDisposablePostgres(suiteKey, deps);
  try {
    return await callback(cluster);
  } finally {
    await cluster.stop();
  }
}

export function stableDatabaseIsUntouched(config: DisposablePostgresConfig): boolean {
  return (
    config.port !== STABLE_DB_PORT &&
    config.container !== STABLE_CONTAINER_NAME &&
    config.volume !== STABLE_VOLUME_NAME
  );
}

export const DEFAULT_DISPOSABLE_LOCK_ROOT = DEFAULT_SUITE_LOCK_ROOT;
export const DEFAULT_DISPOSABLE_TMP_ROOT = os.tmpdir();
