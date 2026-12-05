import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/flutterwave-migration.test.ts', 'tests/payments-db-guard.test.ts'],
    environment: 'node',
    globals: true,
    testTimeout: 15000,
    setupFiles: ['tests/setupPaymentsDb.ts'],
  },
  resolve: { preserveSymlinks: true },
});
