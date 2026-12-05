import path from 'node:path';

export const STABLE_DB_PORT = '5435';
export const DISPOSABLE_DB_PORTS = ['5436', '5437', '5438', '5439', '5441', '5442', '5443', '5444', '5445'] as const;

export type DisposableDbPort = (typeof DISPOSABLE_DB_PORTS)[number];
export type DbKind = 'stable' | 'disposable';

export interface DbSuiteDefinition {
  readonly key: string;
  readonly project: string;
  readonly file: string;
  readonly primaryPort: string;
  readonly allowedPorts: readonly string[];
  readonly fullMigrationReplay: boolean;
  readonly disposablePort?: DisposableDbPort;
}

/**
 * Single fixed mapping used by both Vitest configuration and runtime guards.
 * Suite identity is derived from this table, never from a caller-supplied
 * `kind` flag.
 */
export const DB_SUITES = [
  {
    key: 'workplaces',
    project: 'db-workplaces',
    file: 'workplaces-migration.test.ts',
    primaryPort: '5436',
    allowedPorts: ['5436'],
    fullMigrationReplay: true,
    disposablePort: '5436',
  },
  {
    key: 'membership',
    project: 'db-membership',
    file: 'membership-workplaces-migration.test.ts',
    primaryPort: '5437',
    allowedPorts: ['5437'],
    fullMigrationReplay: true,
    disposablePort: '5437',
  },
  {
    key: 'legacy-reconciliation',
    project: 'db-legacy-reconciliation',
    file: 'workplace-legacy-reconciliation-m2b.test.ts',
    primaryPort: '5438',
    allowedPorts: ['5438'],
    fullMigrationReplay: true,
    disposablePort: '5438',
  },
  {
    key: 'core-integration',
    project: 'db-core-integration',
    file: 'core-db-integration.test.ts',
    primaryPort: '5439',
    allowedPorts: ['5439'],
    fullMigrationReplay: true,
    disposablePort: '5439',
  },
  {
    key: 'payment-integration',
    project: 'db-payment-integration',
    file: 'payment-db-integration.test.ts',
    primaryPort: '5441',
    allowedPorts: ['5441'],
    fullMigrationReplay: true,
    disposablePort: '5441',
  },
  {
    key: 'stage3-1-hardening',
    project: 'db-stage3-1',
    file: 'stage3-1-hardening.test.ts',
    primaryPort: '5442',
    allowedPorts: ['5442'],
    fullMigrationReplay: true,
    disposablePort: '5442',
  },
  {
    key: 'stage3-2-workplaces',
    project: 'db-stage3-2',
    file: 'stage3-2-workplaces.test.ts',
    primaryPort: '5443',
    allowedPorts: ['5443'],
    fullMigrationReplay: true,
    disposablePort: '5443',
  },
  {
    key: 'stage3-2-reconciliation',
    project: 'db-stage3-2-reconciliation',
    file: 'stage3-2-reconciliation.test.ts',
    primaryPort: '5444',
    allowedPorts: ['5444'],
    fullMigrationReplay: true,
    disposablePort: '5444',
  },
  {
    key: 'stage3-3-audit',
    project: 'db-stage3-3',
    file: 'stage3-3-audit.test.ts',
    primaryPort: '5445',
    allowedPorts: ['5445'],
    fullMigrationReplay: true,
    disposablePort: '5445',
  },
  {
    key: 'availability',
    project: 'db-availability',
    file: 'availability-timeoff-absences.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435', '5439'],
    fullMigrationReplay: true,
    disposablePort: '5439',
  },
  {
    key: 'employee-identity',
    project: 'db-employee-identity',
    file: 'employee-identity.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435'],
    fullMigrationReplay: false,
  },
  {
    key: 'db-architecture',
    project: 'db-architecture',
    file: 'db-architecture.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435'],
    fullMigrationReplay: false,
  },
  {
    key: 'security-audit',
    project: 'db-security-audit',
    file: 'security-audit.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435'],
    fullMigrationReplay: false,
  },
  {
    key: 'mvp-hardening',
    project: 'db-mvp-hardening',
    file: 'mvp-hardening.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435'],
    fullMigrationReplay: false,
  },
  {
    key: 'authorization-foundation',
    project: 'db-authorization-foundation',
    file: 'authorization-foundation.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435'],
    fullMigrationReplay: false,
  },
  {
    key: 'batch-b-rbac',
    project: 'db-batch-b-rbac',
    file: 'batch-b-rbac-containment.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435'],
    fullMigrationReplay: false,
  },
  {
    key: 'batch-c-membership-status',
    project: 'db-batch-c-membership-status',
    file: 'batch-c-membership-status.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435'],
    fullMigrationReplay: false,
  },
  {
    key: 'batch-d-pd3013',
    project: 'db-batch-d-pd3013',
    file: 'batch-d-pd3013-scope.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435'],
    fullMigrationReplay: false,
  },
  {
    key: 'batch-e1-invitations',
    project: 'db-batch-e1-invitations',
    file: 'batch-e1-invitation-acceptance.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435'],
    fullMigrationReplay: false,
  },
  {
    key: 'schedule-builder-authz',
    project: 'db-schedule-builder-authz',
    file: 'schedule-builder-authz.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435'],
    fullMigrationReplay: false,
  },
  {
    key: 'shift-claim-reliability',
    project: 'db-shift-claim-reliability',
    file: 'shift-claim-reliability.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435'],
    fullMigrationReplay: false,
  },
  {
    key: 'weekly-schedule-builder',
    project: 'db-weekly-schedule-builder',
    file: 'weekly-schedule-builder.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435'],
    fullMigrationReplay: false,
  },
  {
    key: 'account-security-emails',
    project: 'db-account-security-emails',
    file: 'account-security-emails.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435'],
    fullMigrationReplay: false,
  },
  {
    key: 'email-verification',
    project: 'db-email-verification',
    file: 'email-verification.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435'],
    fullMigrationReplay: false,
  },
  {
    key: 'geo',
    project: 'db-geo',
    file: 'geo.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435'],
    fullMigrationReplay: false,
  },
  {
    key: 'industry-presets',
    project: 'db-industry-presets',
    file: 'industry-presets.test.ts',
    primaryPort: '5435',
    allowedPorts: ['5435'],
    fullMigrationReplay: false,
  },
] as const satisfies readonly DbSuiteDefinition[];

export type DbSuiteKey = (typeof DB_SUITES)[number]['key'];

export interface DbEnvironmentContext {
  readonly suiteKey?: DbSuiteKey;
  readonly project?: string;
  readonly suiteFile?: string;
  readonly port: string;
  readonly allowedPorts: readonly string[];
  readonly kind: DbKind;
  readonly fullMigrationReplay: boolean;
  readonly disposablePort?: DisposableDbPort;
}

export const STABLE_DB_CONTEXT: DbEnvironmentContext = {
  port: STABLE_DB_PORT,
  allowedPorts: [STABLE_DB_PORT],
  kind: 'stable',
  fullMigrationReplay: false,
};

export function getDbSuiteByKey(key: string | undefined): (typeof DB_SUITES)[number] | undefined {
  if (!key) return undefined;
  return DB_SUITES.find((suite) => suite.key === key || suite.project === key);
}

export function isDbSuiteFile(filePath: string | undefined): boolean {
  if (!filePath) return false;
  const normalized = filePath.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return DB_SUITES.some((suite) => suite.file === base);
}

export function portKind(port: string): DbKind {
  return (DISPOSABLE_DB_PORTS as readonly string[]).includes(port) ? 'disposable' : 'stable';
}

export function toDbEnvironmentContext(
  suite: (typeof DB_SUITES)[number],
  port: string = suite.primaryPort
): DbEnvironmentContext {
  if (!(suite.allowedPorts as readonly string[]).includes(port)) {
    throw new Error(
      `[TEST ISOLATION] Suite "${suite.key}" is not allowed on port "${port || 'implicit default 5432'}".`
    );
  }

  return {
    suiteKey: suite.key,
    project: suite.project,
    suiteFile: suite.file,
    port,
    allowedPorts: suite.allowedPorts,
    kind: portKind(port),
    fullMigrationReplay: suite.fullMigrationReplay,
    disposablePort: suite.disposablePort,
  };
}

/** Identity from actual Vitest project configuration. No `kind` input is accepted. */
export function resolveDbSuiteFromEnv(
  env: Record<string, string | undefined> = process.env
): DbEnvironmentContext {
  const suiteKey = env.ROTA_DB_SUITE;
  const configuredPort = env.ROTA_DB_PORT;

  if (!suiteKey && !configuredPort) return STABLE_DB_CONTEXT;

  const suite = getDbSuiteByKey(suiteKey);
  if (!suite) {
    throw new Error(
      `[TEST ISOLATION] Unknown ROTA_DB_SUITE "${suiteKey ?? ''}". It must come from vitest.db.config.ts.`
    );
  }

  if (configuredPort && !(suite.allowedPorts as readonly string[]).includes(configuredPort)) {
    throw new Error(
      `[TEST ISOLATION] Configured ROTA_DB_PORT "${configuredPort}" is not allowed for suite "${suite.key}".`
    );
  }

  return toDbEnvironmentContext(suite, configuredPort || suite.primaryPort);
}

/**
 * Cross-check configured identity against the actual test file running.
 * Call this from DB suites with `expect.getState().testPath`.
 */
export function assertDbSuiteMatchesFile(
  testPath: string | undefined,
  context: DbEnvironmentContext = resolveDbSuiteFromEnv()
): DbEnvironmentContext {
  if (!context.suiteKey) {
    if (isDbSuiteFile(testPath)) {
      throw new Error(
        '[TEST ISOLATION] DB suite is running without a Vitest DB project identity.'
      );
    }
    return context;
  }

  const suite = getDbSuiteByKey(context.suiteKey);
  if (!suite) {
    throw new Error(`[TEST ISOLATION] Unknown suite identity "${context.suiteKey}".`);
  }

  if (!testPath) {
    throw new Error(
      `[TEST ISOLATION] Cannot verify test file for suite "${suite.key}".`
    );
  }

  const normalized = testPath.replace(/\\/g, '/');
  const actualFile = normalized.slice(normalized.lastIndexOf('/') + 1);
  if (actualFile !== suite.file) {
    throw new Error(
      `[TEST ISOLATION] Suite "${suite.key}" may only run "${suite.file}"; got "${actualFile}".`
    );
  }

  return context;
}
