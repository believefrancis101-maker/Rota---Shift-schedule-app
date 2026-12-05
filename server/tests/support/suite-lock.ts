import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const SUITE_LOCK_VERSION = 1;
export const DEFAULT_SUITE_LOCK_ROOT = path.join(os.tmpdir(), 'rota-test-db-locks');
const DEFAULT_LEASE_MS = 15 * 60 * 1000;
const DEFAULT_HEARTBEAT_MS = 30 * 1000;
const DEFAULT_RECOVERY_ATTEMPTS = 10;
const RECORD_FILE = 'record.json';

export interface SuiteLockIdentity {
  readonly suiteKey: string;
  readonly project: string;
  readonly suiteFile: string;
  readonly port: string;
  readonly container: string;
  readonly network: string;
  readonly volume: string;
  readonly image: string;
}

export interface SuiteLockRecord extends SuiteLockIdentity {
  readonly version: number;
  readonly token: string;
  readonly pid: number;
  readonly acquiredAt: string;
  readonly expiresAt: string;
  readonly heartbeatAt: string;
}

export interface SuiteLockHandle {
  readonly token: string;
  readonly record: Readonly<SuiteLockRecord>;
  readonly lockDir: string;
  readonly recordPath: string;
  renew(now?: Date): Promise<void>;
  release(): Promise<void>;
}

export interface SuiteLockOptions {
  readonly lockRoot?: string;
  readonly leaseMs?: number;
  readonly heartbeatMs?: number;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly isProcessAlive?: (pid: number) => boolean;
}

const IDENTITY_FIELDS: readonly (keyof SuiteLockIdentity)[] = [
  'suiteKey',
  'project',
  'suiteFile',
  'port',
  'container',
  'network',
  'volume',
  'image',
];

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === 'EPERM';
  }
}

function isErrno(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && (error as any).code === code);
}

export function suiteLockDir(
  identity: Pick<SuiteLockIdentity, 'suiteKey'>,
  lockRoot: string = DEFAULT_SUITE_LOCK_ROOT
): string {
  return path.join(lockRoot, `${identity.suiteKey}.lock`);
}

export function suiteLockRecordPath(
  identity: Pick<SuiteLockIdentity, 'suiteKey'>,
  lockRoot: string = DEFAULT_SUITE_LOCK_ROOT
): string {
  return path.join(suiteLockDir(identity, lockRoot), RECORD_FILE);
}

export function createSuiteLockRecord(
  identity: SuiteLockIdentity,
  now: Date,
  leaseMs: number = DEFAULT_LEASE_MS
): SuiteLockRecord {
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) {
    throw new Error('[TEST LOCK] Lease duration must be positive.');
  }

  return {
    ...identity,
    version: SUITE_LOCK_VERSION,
    token: randomUUID(),
    pid: process.pid,
    acquiredAt: now.toISOString(),
    heartbeatAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + leaseMs).toISOString(),
  };
}

export async function readSuiteLockRecord(recordPath: string): Promise<SuiteLockRecord | null> {
  let raw: string;
  try {
    raw = await readFile(recordPath, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return null;
    throw error;
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed as SuiteLockRecord;
  } catch {
    return null;
  }
}

export function assertSuiteLockIdentityMatches(
  record: Pick<SuiteLockRecord, keyof SuiteLockIdentity>,
  expected: SuiteLockIdentity,
  label = 'lock'
): void {
  for (const field of IDENTITY_FIELDS) {
    if (record[field] !== expected[field]) {
      throw new Error(
        `[TEST LOCK] ${label} identity mismatch for ${field}: expected "${expected[field]}", got "${String(record[field])}".`
      );
    }
  }
}

export function isSuiteLockExpired(record: SuiteLockRecord, now: Date = new Date()): boolean {
  const expiresAt = Date.parse(record.expiresAt);
  return Number.isFinite(expiresAt) && now.getTime() > expiresAt;
}

export function isSuiteLockRecoverable(
  record: SuiteLockRecord,
  expected: SuiteLockIdentity,
  options: {
    readonly now?: Date;
    readonly isProcessAlive?: (pid: number) => boolean;
  } = {}
): boolean {
  if (record.version !== SUITE_LOCK_VERSION) return false;
  try {
    assertSuiteLockIdentityMatches(record, expected);
  } catch {
    return false;
  }
  if (!Number.isInteger(record.pid) || record.pid <= 0) return false;
  if (!isSuiteLockExpired(record, options.now ?? new Date())) return false;

  const isAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  return !isAlive(record.pid);
}

function makeHandle(
  lockDir: string,
  initialRecord: SuiteLockRecord,
  options: SuiteLockOptions
): SuiteLockHandle {
  let current = initialRecord;
  const now = options.now ?? (() => new Date());
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const recordPath = path.join(lockDir, RECORD_FILE);

  const assertOwned = async (): Promise<SuiteLockRecord> => {
    const onDisk = await readSuiteLockRecord(recordPath);
    if (!onDisk || onDisk.token !== current.token) {
      throw new Error(`[TEST LOCK] Lost ownership of lock "${lockDir}". Refusing to mutate it.`);
    }
    return onDisk;
  };

  const renew = async (renewedAt: Date = now()): Promise<void> => {
    const onDisk = await assertOwned();
    const next: SuiteLockRecord = {
      ...onDisk,
      heartbeatAt: renewedAt.toISOString(),
      expiresAt: new Date(renewedAt.getTime() + leaseMs).toISOString(),
    };
    const tempPath = path.join(lockDir, `record.${randomUUID()}.tmp`);
    await writeFile(tempPath, JSON.stringify(next, null, 2), { flag: 'wx' });
    await rename(tempPath, recordPath);
    current = next;
  };

  const release = async (): Promise<void> => {
    await assertOwned();
    await rm(lockDir, { recursive: true, force: true });
  };

  return {
    get token() {
      return current.token;
    },
    get record() {
      return current;
    },
    lockDir,
    recordPath,
    renew,
    release,
  };
}

async function readRecordWithRetries(
  recordPath: string,
  sleep: (ms: number) => Promise<void>
): Promise<SuiteLockRecord | null> {
  for (let attempt = 0; attempt < DEFAULT_RECOVERY_ATTEMPTS; attempt += 1) {
    const record = await readSuiteLockRecord(recordPath);
    if (record) return record;
    await sleep(10);
  }
  return null;
}

export async function acquireSuiteLock(
  identity: SuiteLockIdentity,
  options: SuiteLockOptions = {}
): Promise<SuiteLockHandle> {
  const lockRoot = options.lockRoot ?? DEFAULT_SUITE_LOCK_ROOT;
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? defaultSleep;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const lockDir = suiteLockDir(identity, lockRoot);

  await mkdir(lockRoot, { recursive: true });

  for (let attempt = 0; attempt < DEFAULT_RECOVERY_ATTEMPTS; attempt += 1) {
    let created = false;
    try {
      await mkdir(lockDir);
      created = true;
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) throw error;
    }

    if (created) {
      const record = createSuiteLockRecord(identity, now(), leaseMs);
      const recordPath = path.join(lockDir, RECORD_FILE);
      try {
        await writeFile(recordPath, JSON.stringify(record, null, 2), { flag: 'wx' });
        return makeHandle(lockDir, record, options);
      } catch (error) {
        await rm(lockDir, { recursive: true, force: true });
        throw error;
      }
    }

    const record = await readRecordWithRetries(path.join(lockDir, RECORD_FILE), sleep);
    if (!record) {
      throw new Error(
        `[TEST LOCK] Lock "${lockDir}" is unreadable. Refusing to recover an unidentified lock.`
      );
    }
    if (record.version !== SUITE_LOCK_VERSION) {
      throw new Error(`[TEST LOCK] Unsupported lock version at "${lockDir}".`);
    }

    assertSuiteLockIdentityMatches(record, identity);
    if (!isSuiteLockRecoverable(record, identity, { now: now(), isProcessAlive })) {
      throw new Error(
        `[TEST LOCK] Suite "${identity.suiteKey}" is already locked by process ${record.pid}.`
      );
    }

    const staleDir = `${lockDir}.stale-${randomUUID()}`;
    try {
      await rename(lockDir, staleDir);
    } catch (error) {
      if (isErrno(error, 'ENOENT') || isErrno(error, 'EEXIST')) continue;
      throw error;
    }
  }

  throw new Error(`[TEST LOCK] Could not acquire lock "${lockDir}" after recovery attempts.`);
}

export function startSuiteLockHeartbeat(
  handle: SuiteLockHandle,
  options: SuiteLockOptions = {}
): () => void {
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  if (heartbeatMs <= 0) return () => undefined;

  const timer = setInterval(() => {
    void handle.renew().catch(() => undefined);
  }, heartbeatMs);
  if (typeof (timer as any).unref === 'function') (timer as any).unref();

  return () => clearInterval(timer);
}

export async function withSuiteLock<T>(
  identity: SuiteLockIdentity,
  callback: (handle: SuiteLockHandle) => Promise<T>,
  options: SuiteLockOptions = {}
): Promise<T> {
  const handle = await acquireSuiteLock(identity, options);
  const stopHeartbeat = startSuiteLockHeartbeat(handle, options);
  try {
    return await callback(handle);
  } finally {
    stopHeartbeat();
    try {
      await handle.release();
    } catch {
      // A lost/expired lock must never cause resource mutation during release.
    }
  }
}
