import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Static, database-free guard for forward migration 018.
 * It verifies the SQL uses the real schema identifiers from migration 014 and
 * cannot delete historical provider data or touch the active provider.
 * It does not apply the migration; application requires an authorised isolated DB.
 */
describe('migration 018 provider capability retirement (static)', () => {
  const migrationPath = path.resolve(process.cwd(), 'src/db/migrations/018_deactivate_legacy_paystack_capabilities.sql');

  it('exists and targets only legacy Paystack capability rows', () => {
    expect(fs.existsSync(migrationPath)).toBe(true);
    const sql = fs.readFileSync(migrationPath, 'utf8');

    // Real identifiers/values from migration 014.
    expect(sql).toContain('payment_provider_capabilities');
    expect(sql).toContain("WHERE provider = 'paystack'");
    expect(sql).toContain('SET active = FALSE');
    expect(sql).toContain('active IS DISTINCT FROM FALSE'); // idempotent

    // Must not delete/destroy history or alter the active provider.
    // Ignore descriptive comments; inspect executable statements only.
    const statements = sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    expect(statements).not.toMatch(/\b(DELETE|DROP|TRUNCATE)\b/i);
    expect(statements).not.toContain("provider = 'flutterwave'");
    expect(statements).not.toMatch(/teams|ledger|processed_webhooks|webhook_events/i);
  });

  it('is a new, independently versioned forward migration', () => {
    const dir = path.resolve(process.cwd(), 'src/db/migrations');
    const names = fs.readdirSync(dir).filter((n) => n.endsWith('.sql'));
    expect(names).toContain('018_deactivate_legacy_paystack_capabilities.sql');
    expect(names).toContain('014_flutterwave_payment_infrastructure.sql');
    expect(names).toContain('015_workplace_legacy_reconciliation_m2b.sql');
    expect(names).toContain('016_payment_least_privilege.sql');
    expect(names).toContain('017_processed_webhooks_immutability.sql');
  });
});
