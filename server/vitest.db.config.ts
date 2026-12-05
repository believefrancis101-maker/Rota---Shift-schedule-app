import { defineProject, defineWorkspace } from 'vitest/config';
import { DB_SUITES, DISPOSABLE_DB_PORTS } from './tests/support/suite-identity';

function projectEnv(suite: (typeof DB_SUITES)[number]): Record<string, string> {
  const env: Record<string, string> = {
    NODE_ENV: 'test',
    ROTA_DB_SUITE: suite.key,
    ROTA_DB_PORT: suite.primaryPort,
  };

  // Full replay suites that start on a disposable cluster receive a no-password
  // URL from Vitest configuration, before any application module is imported.
  // The stable cluster and mixed availability suite continue to use .env.test.
  if ((DISPOSABLE_DB_PORTS as readonly string[]).includes(suite.primaryPort)) {
    env.TEST_DATABASE_URL = `postgresql://rota_test_user@127.0.0.1:${suite.primaryPort}/rota_test_local`;
  }

  return env;
}

export default defineWorkspace(
  DB_SUITES.map((suite) =>
    defineProject({
      test: {
        name: suite.project,
        environment: 'node',
        globals: true,
        testTimeout: 15000,
        env: projectEnv(suite),
        include: [`tests/${suite.file}`],
        setupFiles: ['./tests/setup/test-isolation.ts'],
      },
      resolve: {
        preserveSymlinks: true,
      },
    })
  )
);
