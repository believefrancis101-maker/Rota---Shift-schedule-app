import { describe, expect, it } from 'vitest';
import unitConfig from '../vitest.config.js';
import dbWorkspace from '../vitest.db.config.js';
import {
  DB_SUITES,
  STABLE_DB_CONTEXT,
  assertDbSuiteMatchesFile,
  resolveDbSuiteFromEnv,
} from './support/suite-identity.js';

const UNIT_TEST_FILES = [
  'account-type-acceptance.test.ts',
  'auth.test.ts',
  'billing-security-static.test.ts',
  'billing-ui-contract.test.ts',
  'company-onboarding-acceptance.test.ts',
  'conflicts.test.ts',
  'flutterwave-adapter.test.ts',
  'mailer.test.ts',
  'onboarding-acceptance.test.ts',
  'payment-provider-capability.test.ts',
  'proration.test.ts',
  'saas-acceptance.test.ts',
  'security-session-isolation.test.ts',
  'security.test.ts',
  'test-isolation-guard.test.ts',
  'vitest-config-guard.test.ts',
];

describe('Vitest DB configuration guard', () => {
  it('defines exactly one project per DB suite', () => {
    const projects = dbWorkspace as any[];
    expect(projects).toHaveLength(DB_SUITES.length);

    for (const suite of DB_SUITES) {
      const project = projects.find((candidate) => candidate?.test?.name === suite.project);
      expect(project, `project ${suite.project}`).toBeDefined();
      expect(project.test.include).toEqual([`tests/${suite.file}`]);
      expect(project.test.env.ROTA_DB_SUITE).toBe(suite.key);
      expect(project.test.env.ROTA_DB_PORT).toBe(suite.primaryPort);
      expect(project.test.setupFiles).toEqual(['./tests/setup/test-isolation.ts']);
    }
  });

  it('gives full replay projects a no-password disposable URL', () => {
    const projects = dbWorkspace as any[];

    for (const suite of DB_SUITES) {
      const project = projects.find((candidate) => candidate?.test?.name === suite.project)!;
      if (suite.key === 'availability' || !suite.disposablePort) {
        expect(project.test.env.TEST_DATABASE_URL).toBeUndefined();
        continue;
      }

      expect(project.test.env.TEST_DATABASE_URL).toBe(
        `postgresql://rota_test_user@127.0.0.1:${suite.disposablePort}/rota_test_local`
      );
      expect(new URL(project.test.env.TEST_DATABASE_URL).password).toBe('');
    }
  });

  it('excludes every DB suite from the default unit config', () => {
    const excluded = (unitConfig as any).test.exclude as string[];
    for (const suite of DB_SUITES) {
      expect(excluded).toContain(`tests/${suite.file}`);
    }
  });

  it('keeps every unit test in the default config', () => {
    const config = unitConfig as any;
    expect(config.test.include).toEqual(['tests/*.test.ts']);
    const excluded = config.test.exclude as string[];
    for (const file of UNIT_TEST_FILES) {
      expect(excluded).not.toContain(`tests/${file}`);
    }
  });

  it('derives identity from fixed suite/port mapping and rejects mismatches', () => {
    const context = resolveDbSuiteFromEnv({
      ROTA_DB_SUITE: 'workplaces',
      ROTA_DB_PORT: '5436',
    });
    expect(context.suiteKey).toBe('workplaces');
    expect(context.kind).toBe('disposable');
    expect(context.allowedPorts).toEqual(['5436']);

    expect(() =>
      resolveDbSuiteFromEnv({ ROTA_DB_SUITE: 'workplaces', ROTA_DB_PORT: '5437' })
    ).toThrow(/not allowed/i);

    expect(() =>
      resolveDbSuiteFromEnv({ ROTA_DB_SUITE: 'unknown-suite', ROTA_DB_PORT: '5436' })
    ).toThrow(/Unknown ROTA_DB_SUITE/i);

    expect(resolveDbSuiteFromEnv({})).toBe(STABLE_DB_CONTEXT);
  });

  it('cross-checks configured identity against the actual test file', () => {
    const context = resolveDbSuiteFromEnv({
      ROTA_DB_SUITE: 'workplaces',
      ROTA_DB_PORT: '5436',
    });

    expect(
      assertDbSuiteMatchesFile('C:/repo/server/tests/workplaces-migration.test.ts', context)
    ).toBe(context);

    expect(() =>
      assertDbSuiteMatchesFile(
        'C:/repo/server/tests/membership-workplaces-migration.test.ts',
        context
      )
    ).toThrow(/may only run "workplaces-migration.test.ts"/i);
  });
});
