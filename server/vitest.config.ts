import { configDefaults, defineConfig } from 'vitest/config';
import { DB_SUITES } from './tests/support/suite-identity';

const dbSuiteExcludes = DB_SUITES.map((suite) => `tests/${suite.file}`);
const paymentsHarnessExcludes = [
  'tests/flutterwave-migration.test.ts',
  'tests/payments-db-guard.test.ts',
];

export default defineConfig({
  test: {
    include: ['tests/*.test.ts'],
    exclude: [...configDefaults.exclude, ...dbSuiteExcludes, ...paymentsHarnessExcludes],
    environment: 'node',
    globals: true,
    testTimeout: 15000,
    env: {
      NODE_ENV: 'test',
    },
    setupFiles: ['./tests/setup/test-isolation.ts'],
  },
  resolve: {
    preserveSymlinks: true,
  },
});
