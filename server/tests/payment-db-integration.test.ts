import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import pg from 'pg';
import { getMigrationStatus, runMigrationsForPool } from '../src/db/migrator.js';
import { FlutterwaveV3Adapter } from '../src/modules/billing/providers/FlutterwaveV3Adapter.js';
import { createDisposableSuiteHarness } from './support/disposable-suite-lifecycle.js';

describe('A4.5 Payment PostgreSQL Integration Suite (Disposable Port 5441)', () => {
  const harness = createDisposableSuiteHarness({
    suiteKey: 'payment-integration',
    tempDbPrefix: 'rota_test_pay',
  });
  let pool!: pg.Pool;

  beforeAll(async () => {
    await harness.setup(expect.getState().testPath);
    pool = harness.requireDb();
  }, 180000);

  afterAll(async () => {
    await harness.teardown();
  }, 120000);

  type DbRole = 'owner' | 'rota_app' | 'rota_app_user';

  async function inRoleTx<T>(
    role: DbRole,
    teamId: string | null,
    fn: (client: pg.PoolClient) => Promise<T>
  ): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (role !== 'owner') {
        await client.query(`SET LOCAL ROLE ${role}`);
      }
      if (teamId !== null) {
        await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [teamId]);
      }
      const res = await fn(client);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function seedPaymentOrg(opts?: {
    label?: string;
    plan?: 'STARTER' | 'TEAM' | 'BUSINESS';
    seatsLimit?: number;
    subscriptionStatus?: 'TRIALING' | 'ACTIVE' | 'EXPIRED' | 'GRACE_PERIOD' | 'SUSPENDED';
    paystackCustomerCode?: string | null;
    paystackSubscriptionCode?: string | null;
  }) {
    const teamId = crypto.randomUUID();
    const slug = `${opts?.label ?? 'pay'}-${crypto.randomUUID().slice(0, 8)}`;
    const anchor = '2026-01-15T12:00:00.000Z';

    await pool.query(
      `INSERT INTO teams (
         id, name, invite_code, plan, seats_limit, extra_seats,
         subscription_status, billing_cycle_anchor,
         paystack_customer_code, paystack_subscription_code
       )
       VALUES ($1, $2, $3, $4, $5, 0, $6, $7, $8, $9)`,
      [
        teamId,
        `Payment Org ${slug}`,
        `INV-${crypto.randomUUID().slice(0, 12).toUpperCase()}`,
        opts?.plan ?? 'BUSINESS',
        opts?.seatsLimit ?? 40,
        opts?.subscriptionStatus ?? 'TRIALING',
        anchor,
        opts?.paystackCustomerCode ?? null,
        opts?.paystackSubscriptionCode ?? null,
      ]
    );

    return { teamId, anchor, slug };
  }

  function createMockFlutterwaveAdapter(opts: {
    webhookSecret: string;
    verifyPayload: Record<string, unknown>;
    checkoutUrl?: string;
  }) {
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/v3/payments')) {
        return new Response(
          JSON.stringify({
            status: 'success',
            data: { link: opts.checkoutUrl ?? 'https://checkout.flutterwave.test/pay/abc123' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/v3/transactions/') && url.endsWith('/verify')) {
        return new Response(JSON.stringify(opts.verifyPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected mocked fetch URL: ${url}`);
    };

    return new FlutterwaveV3Adapter({
      secretKey: 'flw_test_secret_key_not_live',
      webhookSecret: opts.webhookSecret,
      baseUrl: 'https://mock.flutterwave.local',
      fetchImpl: fetchMock,
    });
  }

  it('1. verifies full migrations 002-018, migration 018 active provider state, and config table least privilege', async () => {
    const status = await getMigrationStatus(pool);
    expect(status.applied.length).toBeGreaterThanOrEqual(17);
    expect(status.pending).toHaveLength(0);
    expect(status.checksumMismatches).toHaveLength(0);
    expect(status.applied[0]).toMatch(/^002_/);
    expect(status.applied).toContain('018_deactivate_legacy_paystack_capabilities.sql');

    const replay = await runMigrationsForPool(pool);
    expect(replay.applied).toHaveLength(0);

    const capsRes = await pool.query<{
      provider: string;
      country_code: string;
      currency: string;
      active: boolean;
    }>(
      `SELECT provider, country_code, currency, active
       FROM payment_provider_capabilities
       ORDER BY provider, country_code, currency`
    );
    expect(capsRes.rows).toEqual([
      { provider: 'flutterwave', country_code: 'NG', currency: 'NGN', active: true },
      { provider: 'flutterwave', country_code: 'US', currency: 'USD', active: true },
      { provider: 'paystack', country_code: 'NG', currency: 'NGN', active: false },
      { provider: 'paystack', country_code: 'US', currency: 'USD', active: false },
    ]);

    const activeProviders = capsRes.rows.filter((r) => r.active).map((r) => r.provider);
    expect(new Set(activeProviders)).toEqual(new Set(['flutterwave']));

    for (const role of ['rota_app', 'rota_app_user'] as const) {
      const priceRead = await inRoleTx(role, null, (c) =>
        c.query(`SELECT plan, base_amount_minor_units, included_seats FROM plan_prices WHERE country_code='US' AND currency='USD'`)
      );
      expect(priceRead.rows.length).toBeGreaterThanOrEqual(3);

      await expect(
        inRoleTx(role, null, (c) =>
          c.query(`UPDATE payment_provider_capabilities SET active = TRUE WHERE provider = 'paystack'`)
        )
      ).rejects.toThrow(/permission denied/i);
      await expect(
        inRoleTx(role, null, (c) =>
          c.query(`DELETE FROM plan_prices WHERE plan = 'TEAM'`)
        )
      ).rejects.toThrow(/permission denied/i);
      await expect(
        inRoleTx(role, null, (c) =>
          c.query(
            `INSERT INTO plan_prices (plan, country_code, currency, base_amount_minor_units, included_seats)
             VALUES ('TEST_PLAN', 'US', 'USD', 100, 1)`
          )
        )
      ).rejects.toThrow(/permission denied/i);
    }
  });

  it('2. enforces ledger append-only triggers across roles and deterministic reversal accounting via rebuild_subscription_state', async () => {
    const org = await seedPaymentOrg({ label: 'ledger-imm' });
    const chargeId = crypto.randomUUID();
    const start = '2026-02-01T00:00:00.000Z';
    const end = '2026-03-01T00:00:00.000Z';

    await inRoleTx('rota_app', org.teamId, (c) =>
      c.query(
        `INSERT INTO ledger (
           id, team_id, amount_cents, currency, type, description, reference,
           provider, entry_type, plan, seats, period_start, period_end
         )
         VALUES ($1, $2, 5000, 'USD', 'SUBSCRIPTION_CHARGE', 'Initial activation', 'flw-ref-1', 'flutterwave', 'charge', 'TEAM', 15, $3, $4)`,
        [chargeId, org.teamId, start, end]
      )
    );

    for (const role of ['rota_app', 'rota_app_user'] as const) {
      await expect(
        inRoleTx(role, org.teamId, (c) => c.query(`UPDATE ledger SET amount_cents = 1 WHERE id = $1`, [chargeId]))
      ).rejects.toThrow(/permission denied|append-only/i);
      await expect(
        inRoleTx(role, org.teamId, (c) => c.query(`DELETE FROM ledger WHERE id = $1`, [chargeId]))
      ).rejects.toThrow(/permission denied|append-only/i);
      await expect(
        inRoleTx(role, org.teamId, (c) => c.query(`TRUNCATE TABLE ledger`))
      ).rejects.toThrow(/permission denied|append-only/i);
    }

    await expect(
      inRoleTx('owner', org.teamId, (c) => c.query(`UPDATE ledger SET amount_cents = 1 WHERE id = $1`, [chargeId]))
    ).rejects.toThrow(/append-only/i);
    await expect(
      inRoleTx('owner', org.teamId, (c) => c.query(`DELETE FROM ledger WHERE id = $1`, [chargeId]))
    ).rejects.toThrow(/append-only/i);
    await expect(pool.query(`TRUNCATE TABLE ledger`)).rejects.toThrow(/append-only/i);

    const activeState = await inRoleTx('rota_app', org.teamId, (c) =>
      c.query(`SELECT to_jsonb(rebuild_subscription_state($1)) AS state`, [org.teamId])
    );
    expect(activeState.rows[0].state).toMatchObject({
      team_id: org.teamId,
      plan: 'TEAM',
      seats: 15,
      status: 'ACTIVE',
    });

    // Appending a plain financial credit without reverses_entry_id does not overwrite active plan/seats.
    await inRoleTx('rota_app', org.teamId, (c) =>
      c.query(
        `INSERT INTO ledger (id, team_id, amount_cents, currency, type, description, reference, provider, entry_type, plan, seats)
         VALUES ($1, $2, 500, 'USD', 'CREDIT', 'Promo credit', 'credit-1', 'flutterwave', 'credit', 'STARTER', 5)`,
        [crypto.randomUUID(), org.teamId]
      )
    );
    const afterCredit = await inRoleTx('rota_app', org.teamId, (c) =>
      c.query(`SELECT to_jsonb(rebuild_subscription_state($1)) AS state`, [org.teamId])
    );
    expect(afterCredit.rows[0].state).toMatchObject({ plan: 'TEAM', seats: 15, status: 'ACTIVE' });

    // Appending a reversing refund removes active entitlement cleanly.
    await inRoleTx('rota_app', org.teamId, (c) =>
      c.query(
        `INSERT INTO ledger (
           id, team_id, amount_cents, currency, type, description, reference,
           provider, entry_type, reverses_entry_id
         )
         VALUES ($1, $2, 5000, 'USD', 'REFUND', 'Chargeback refund', 'refund-1', 'flutterwave', 'refund', $3)`,
        [crypto.randomUUID(), org.teamId, chargeId]
      )
    );
    const reversed = await inRoleTx('rota_app', org.teamId, (c) =>
      c.query(`SELECT to_jsonb(rebuild_subscription_state($1)) AS state`, [org.teamId])
    );
    expect(reversed.rows[0].state).toMatchObject({
      team_id: org.teamId,
      plan: 'BUSINESS',
      seats: 40,
      status: 'EXPIRED',
      current_period_start: null,
      current_period_end: null,
    });
  });

  it('3. enforces webhook signature gate, global webhook_events/payment_jobs privileges, FOR UPDATE SKIP LOCKED concurrency, and processed_webhooks immutability', async () => {
    const adapter = createMockFlutterwaveAdapter({
      webhookSecret: 'expected-flw-verif-hash',
      verifyPayload: {},
    });

    const rawWebhook = JSON.stringify({
      event: 'charge.completed',
      data: {
        id: 987654,
        tx_ref: 'tx-sig-check',
        amount: 50,
        currency: 'USD',
        status: 'successful',
      },
    });

    expect(
      adapter.verifyWebhook({
        rawBody: rawWebhook,
        headers: { 'verif-hash': 'wrong-hash' },
      })
    ).toBe(false);
    expect(
      adapter.verifyWebhook({
        rawBody: rawWebhook,
        headers: {},
      })
    ).toBe(false);
    expect(
      adapter.verifyWebhook({
        rawBody: rawWebhook,
        headers: { 'verif-hash': 'expected-flw-verif-hash' },
      })
    ).toBe(true);

    const parsed = adapter.parseEvent(rawWebhook);
    const webhookRowId = crypto.randomUUID();
    const jobRowId = crypto.randomUUID();

    // Global webhook_events & payment_jobs are accessible to rota_app_user, never rota_app.
    await expect(
      inRoleTx('rota_app', null, (c) => c.query(`SELECT * FROM webhook_events LIMIT 1`))
    ).rejects.toThrow(/permission denied/i);
    await expect(
      inRoleTx('rota_app', null, (c) => c.query(`SELECT * FROM payment_jobs LIMIT 1`))
    ).rejects.toThrow(/permission denied/i);

    await inRoleTx('rota_app_user', null, async (c) => {
      await c.query(
        `INSERT INTO webhook_events (id, provider, event_id, event_type, sanitized_payload)
         VALUES ($1, 'flutterwave', $2, $3, $4::jsonb)`,
        [webhookRowId, parsed.dedupeKey, parsed.type, JSON.stringify({ tx_ref: parsed.txRef })]
      );
      await c.query(
        `INSERT INTO payment_jobs (id, webhook_event_id, provider, event_id, status)
         VALUES ($1, $2, 'flutterwave', $3, 'ready')`,
        [jobRowId, webhookRowId, parsed.dedupeKey]
      );
    });

    // Duplicate provider+event_id and duplicate webhook_event_id are rejected.
    await expect(
      inRoleTx('rota_app_user', null, (c) =>
        c.query(
          `INSERT INTO webhook_events (id, provider, event_id, sanitized_payload)
           VALUES ($1, 'flutterwave', $2, '{}'::jsonb)`,
          [crypto.randomUUID(), parsed.dedupeKey]
        )
      )
    ).rejects.toThrow(/duplicate key/i);
    await expect(
      inRoleTx('rota_app_user', null, (c) =>
        c.query(
          `INSERT INTO payment_jobs (id, webhook_event_id, provider, event_id, status)
           VALUES ($1, $2, 'flutterwave', $3, 'ready')`,
          [crypto.randomUUID(), webhookRowId, parsed.dedupeKey]
        )
      )
    ).rejects.toThrow(/duplicate key/i);

    await expect(
      inRoleTx('rota_app_user', null, (c) => c.query(`DELETE FROM webhook_events WHERE id = $1`, [webhookRowId]))
    ).rejects.toThrow(/permission denied/i);
    await expect(
      inRoleTx('rota_app_user', null, (c) => c.query(`DELETE FROM payment_jobs WHERE id = $1`, [jobRowId]))
    ).rejects.toThrow(/permission denied/i);

    // Concurrent worker claiming via FOR UPDATE SKIP LOCKED across two separate connections.
    const worker1 = await pool.connect();
    const worker2 = await pool.connect();
    try {
      await worker1.query('BEGIN');
      await worker1.query('SET LOCAL ROLE rota_app_user');
      const claim1 = await worker1.query<{ id: string }>(
        `SELECT id FROM payment_jobs
         WHERE status = 'ready' AND id = $1
         FOR UPDATE SKIP LOCKED`,
        [jobRowId]
      );
      expect(claim1.rows.map((r) => r.id)).toEqual([jobRowId]);

      await worker2.query('BEGIN');
      await worker2.query('SET LOCAL ROLE rota_app_user');
      const claim2 = await worker2.query<{ id: string }>(
        `SELECT id FROM payment_jobs
         WHERE status = 'ready' AND id = $1
         FOR UPDATE SKIP LOCKED`,
        [jobRowId]
      );
      expect(claim2.rows).toHaveLength(0);
      await worker2.query('COMMIT');

      await worker1.query(
        `UPDATE payment_jobs SET status = 'processed', processed_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [jobRowId]
      );
      await worker1.query('COMMIT');
    } finally {
      await worker1.query('ROLLBACK').catch(() => {});
      await worker2.query('ROLLBACK').catch(() => {});
      worker1.release();
      worker2.release();
    }

    // processed_webhooks: insert/select-only for app roles, duplicate PK fails, UPDATE/DELETE/TRUNCATE blocked even for owner.
    const processedKey = parsed.dedupeKey;
    await inRoleTx('rota_app_user', null, (c) =>
      c.query(
        `INSERT INTO processed_webhooks (event_id, provider, event_type) VALUES ($1, 'flutterwave', 'charge.completed')`,
        [processedKey]
      )
    );
    await expect(
      inRoleTx('rota_app', null, (c) =>
        c.query(
          `INSERT INTO processed_webhooks (event_id, provider, event_type) VALUES ($1, 'flutterwave', 'charge.completed')`,
          [processedKey]
        )
      )
    ).rejects.toThrow(/duplicate|primary key/i);
    await expect(
      inRoleTx('rota_app_user', null, (c) =>
        c.query(`UPDATE processed_webhooks SET event_type = 'tampered' WHERE event_id = $1`, [processedKey])
      )
    ).rejects.toThrow(/permission denied/i);
    await expect(
      pool.query(`DELETE FROM processed_webhooks WHERE event_id = $1`, [processedKey])
    ).rejects.toThrow(/append-only/i);
  });

  it('4. verifies DB transaction contract: provider verification mismatch and DB error roll back completely before fulfilment commits', async () => {
    const org = await seedPaymentOrg({ label: 'tx-contract', plan: 'STARTER', seatsLimit: 5, subscriptionStatus: 'TRIALING' });
    const intentId = crypto.randomUUID();
    const txRef = `tx-contract-${intentId.slice(0, 8)}`;
    const idempotencyKey = `idem-contract-${intentId.slice(0, 8)}`;
    const providerTxId = 'flw-tx-441001';

    await inRoleTx('rota_app', org.teamId, (c) =>
      c.query(
        `INSERT INTO payment_intents (
           id, team_id, kind, plan, seats, amount_cents, currency, status,
           tx_ref, idempotency_key, provider, country_code, minor_unit_digits
         )
         VALUES ($1, $2, 'activate', 'TEAM', 15, 5000, 'USD', 'PENDING', $3, $4, 'flutterwave', 'US', 2)`,
        [intentId, org.teamId, txRef, idempotencyKey]
      )
    );

    const webhookEventId = crypto.randomUUID();
    const webhookDedupeId = `flw:evt:${crypto.randomUUID()}`;
    const jobId = crypto.randomUUID();
    await inRoleTx('rota_app_user', null, async (c) => {
      await c.query(
        `INSERT INTO webhook_events (id, provider, event_id, event_type, sanitized_payload)
         VALUES ($1, 'flutterwave', $2, 'charge.completed', '{}'::jsonb)`,
        [webhookEventId, webhookDedupeId]
      );
      await c.query(
        `INSERT INTO payment_jobs (id, webhook_event_id, provider, event_id, status)
         VALUES ($1, $2, 'flutterwave', $3, 'processing')`,
        [jobId, webhookEventId, webhookDedupeId]
      );
    });

    // A) Verification mismatch (provider reports underpaid 10.00 USD vs expected 5000 cents) aborts DB transaction with zero side effects.
    const tamperedAdapter = createMockFlutterwaveAdapter({
      webhookSecret: 'sec',
      verifyPayload: {
        status: 'success',
        data: {
          id: providerTxId,
          tx_ref: txRef,
          status: 'successful',
          amount: 10,
          currency: 'USD',
          meta: { team_id: org.teamId, payment_id: intentId },
        },
      },
    });

    await expect(
      inRoleTx('rota_app_user', org.teamId, async (c) => {
        const intentRes = await c.query<{
          id: string;
          team_id: string;
          amount_cents: number;
          currency: string;
          tx_ref: string;
          minor_unit_digits: number;
        }>(`SELECT id, team_id, amount_cents, currency, tx_ref, minor_unit_digits FROM payment_intents WHERE id = $1 FOR UPDATE`, [
          intentId,
        ]);
        const intent = intentRes.rows[0];
        await c.query(`UPDATE payment_intents SET status = 'PROCESSING' WHERE id = $1`, [intent.id]);

        // Must verify against server-owned payment_intent expectations before writing ledger/entitlements.
        await tamperedAdapter.verifyTransaction({
          transactionId: providerTxId,
          txRef: intent.tx_ref,
          expectedAmountMinorUnits: intent.amount_cents,
          expectedCurrency: intent.currency,
          expectedPaymentId: intent.id,
          expectedTeamId: intent.team_id,
          minorUnitDigits: intent.minor_unit_digits,
        });
      })
    ).rejects.toThrow(/Amount mismatch/i);

    const afterTamperIntent = await inRoleTx('rota_app', org.teamId, (c) =>
      c.query(`SELECT status, provider_transaction_id FROM payment_intents WHERE id = $1`, [intentId])
    );
    expect(afterTamperIntent.rows[0]).toEqual({ status: 'PENDING', provider_transaction_id: null });
    expect((await inRoleTx('rota_app', org.teamId, (c) => c.query(`SELECT id FROM ledger WHERE team_id = $1`, [org.teamId]))).rows).toHaveLength(0);
    expect((await pool.query(`SELECT event_id FROM processed_webhooks WHERE event_id = $1`, [webhookDedupeId])).rows).toHaveLength(0);

    // B) Mid-transaction DB failure (broken FK on ledger after mutating intent & teams) rolls back everything atomically.
    const validAdapter = createMockFlutterwaveAdapter({
      webhookSecret: 'sec',
      verifyPayload: {
        status: 'success',
        data: {
          id: providerTxId,
          tx_ref: txRef,
          status: 'successful',
          amount: 50,
          currency: 'USD',
          meta: { team_id: org.teamId, payment_id: intentId },
        },
      },
    });

    await expect(
      inRoleTx('rota_app_user', org.teamId, async (c) => {
        await validAdapter.verifyTransaction({
          transactionId: providerTxId,
          txRef,
          expectedAmountMinorUnits: 5000,
          expectedCurrency: 'USD',
          expectedPaymentId: intentId,
          expectedTeamId: org.teamId,
          minorUnitDigits: 2,
        });
        await c.query(`UPDATE payment_intents SET status = 'SUCCEEDED', provider_transaction_id = $2 WHERE id = $1`, [
          intentId,
          providerTxId,
        ]);
        await c.query(`UPDATE teams SET plan = 'TEAM', seats_limit = 15, subscription_status = 'ACTIVE' WHERE id = $1`, [
          org.teamId,
        ]);
        // Force FK failure via non-existent reverses_entry_id.
        await c.query(
          `INSERT INTO ledger (id, team_id, amount_cents, currency, type, description, reference, provider, entry_type, reverses_entry_id)
           VALUES ($1, $2, 5000, 'USD', 'SUBSCRIPTION_CHARGE', 'Rollback test', 'rb-ref', 'flutterwave', 'charge', $3)`,
          [crypto.randomUUID(), org.teamId, crypto.randomUUID()]
        );
      })
    ).rejects.toThrow(/foreign key/i);

    const teamAfterRollback = await pool.query(
      `SELECT plan, seats_limit, subscription_status, billing_cycle_anchor FROM teams WHERE id = $1`,
      [org.teamId]
    );
    expect(teamAfterRollback.rows[0].plan).toBe('STARTER');
    expect(teamAfterRollback.rows[0].seats_limit).toBe(5);
    expect(teamAfterRollback.rows[0].subscription_status).toBe('TRIALING');
    expect((await inRoleTx('rota_app', org.teamId, (c) => c.query(`SELECT status FROM payment_intents WHERE id = $1`, [intentId]))).rows[0].status).toBe(
      'PENDING'
    );

    // C) Happy-path atomic DB fulfilment transaction contract.
    const periodStart = '2026-02-01T00:00:00.000Z';
    const periodEnd = '2026-03-01T00:00:00.000Z';
    const ledgerId = crypto.randomUUID();

    await inRoleTx('rota_app_user', org.teamId, async (c) => {
      const intentRes = await c.query<{
        id: string;
        team_id: string;
        plan: string;
        seats: number;
        amount_cents: number;
        currency: string;
        tx_ref: string;
        minor_unit_digits: number;
      }>(
        `SELECT id, team_id, plan, seats, amount_cents, currency, tx_ref, minor_unit_digits
         FROM payment_intents WHERE id = $1 FOR UPDATE`,
        [intentId]
      );
      const intent = intentRes.rows[0];

      await c.query(`UPDATE payment_intents SET status = 'PROCESSING' WHERE id = $1`, [intent.id]);

      const verified = await validAdapter.verifyTransaction({
        transactionId: providerTxId,
        txRef: intent.tx_ref,
        expectedAmountMinorUnits: intent.amount_cents,
        expectedCurrency: intent.currency,
        expectedPaymentId: intent.id,
        expectedTeamId: intent.team_id,
        minorUnitDigits: intent.minor_unit_digits,
      });

      await c.query(
        `UPDATE payment_intents
         SET status = 'SUCCEEDED', provider_transaction_id = $2
         WHERE id = $1`,
        [intent.id, verified.providerTransactionId]
      );

      await c.query(
        `INSERT INTO ledger (
           id, team_id, amount_cents, currency, type, description, reference,
           payment_intent_id, webhook_event_id, provider, idempotency_key,
           entry_type, plan, seats, period_start, period_end
         )
         VALUES ($1, $2, $3, $4, 'SUBSCRIPTION_CHARGE', 'Flutterwave activation', $5, $6, $7, 'flutterwave', $8, 'charge', $9, $10, $11, $12)`,
        [
          ledgerId,
          intent.team_id,
          verified.amountMinorUnits,
          verified.currency,
          verified.txRef,
          intent.id,
          webhookEventId,
          `ledger:${intent.id}`,
          intent.plan,
          intent.seats,
          periodStart,
          periodEnd,
        ]
      );

      const rebuilt = await c.query<{ plan: string; seats: number; status: string }>(
        `SELECT plan, seats, status FROM rebuild_subscription_state($1)`,
        [intent.team_id]
      );
      const projected = rebuilt.rows[0];

      // Sync teams projection in the same transaction without altering billing_cycle_anchor.
      await c.query(
        `UPDATE teams
         SET plan = $2,
             seats_limit = $3,
             extra_seats = 0,
             subscription_status = $4,
             grace_period_end = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [intent.team_id, projected.plan, projected.seats, projected.status]
      );

      await c.query(
        `INSERT INTO processed_webhooks (event_id, provider, event_type)
         VALUES ($1, 'flutterwave', 'charge.completed')`,
        [webhookDedupeId]
      );
      await c.query(
        `UPDATE webhook_events SET status = 'processed', processed_at = NOW() WHERE id = $1`,
        [webhookEventId]
      );
      await c.query(
        `UPDATE payment_jobs SET status = 'processed', processed_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [jobId]
      );
    });

    const finalTeam = await pool.query(
      `SELECT plan, seats_limit, subscription_status, billing_cycle_anchor FROM teams WHERE id = $1`,
      [org.teamId]
    );
    expect(finalTeam.rows[0].plan).toBe('TEAM');
    expect(finalTeam.rows[0].seats_limit).toBe(15);
    expect(finalTeam.rows[0].subscription_status).toBe('ACTIVE');
    expect(new Date(finalTeam.rows[0].billing_cycle_anchor).toISOString()).toBe(org.anchor);

    const finalSub = await inRoleTx('rota_app', org.teamId, (c) =>
      c.query(`SELECT plan, seats, status FROM subscriptions WHERE team_id = $1`, [org.teamId])
    );
    expect(finalSub.rows[0]).toEqual({ plan: 'TEAM', seats: 15, status: 'ACTIVE' });

    // Terminal status and immutable financial columns cannot be altered post-fulfilment.
    await expect(
      inRoleTx('rota_app', org.teamId, (c) => c.query(`UPDATE payment_intents SET status = 'PROCESSING' WHERE id = $1`, [intentId]))
    ).rejects.toThrow(/terminal status cannot move backward/i);
    await expect(
      inRoleTx('rota_app', org.teamId, (c) => c.query(`UPDATE payment_intents SET amount_cents = 999 WHERE id = $1`, [intentId]))
    ).rejects.toThrow(/immutable fields/i);
  });

  it('5. enforces fail-closed FORCE ROW LEVEL SECURITY across payment_intents, subscriptions, and ledger', async () => {
    const orgA = await seedPaymentOrg({ label: 'rls-pay-a' });
    const orgB = await seedPaymentOrg({ label: 'rls-pay-b' });

    await inRoleTx('rota_app', orgA.teamId, async (c) => {
      await c.query(
        `INSERT INTO payment_intents (id, team_id, kind, plan, seats, amount_cents, currency, tx_ref, idempotency_key, provider)
         VALUES ($1, $2, 'activate', 'TEAM', 15, 5000, 'USD', $3, $4, 'flutterwave')`,
        [crypto.randomUUID(), orgA.teamId, `tx-a-${crypto.randomUUID()}`, `key-a-${crypto.randomUUID()}`]
      );
      await c.query(
        `INSERT INTO ledger (id, team_id, amount_cents, currency, type, description, reference, provider, entry_type, plan, seats)
         VALUES ($1, $2, 5000, 'USD', 'SUBSCRIPTION_CHARGE', 'Org A', 'ref-a', 'flutterwave', 'charge', 'TEAM', 15)`,
        [crypto.randomUUID(), orgA.teamId]
      );
      await c.query(`SELECT rebuild_subscription_state($1)`, [orgA.teamId]);
    });

    for (const role of ['rota_app', 'rota_app_user'] as const) {
      // Unset or empty tenant context returns 0 rows and blocks writes.
      for (const emptyCtx of [null, '']) {
        expect((await inRoleTx(role, emptyCtx, (c) => c.query(`SELECT id FROM payment_intents WHERE team_id = $1`, [orgA.teamId]))).rows).toHaveLength(0);
        expect((await inRoleTx(role, emptyCtx, (c) => c.query(`SELECT team_id FROM subscriptions WHERE team_id = $1`, [orgA.teamId]))).rows).toHaveLength(0);
        expect((await inRoleTx(role, emptyCtx, (c) => c.query(`SELECT id FROM ledger WHERE team_id = $1`, [orgA.teamId]))).rows).toHaveLength(0);

        await expect(
          inRoleTx(role, emptyCtx, (c) =>
            c.query(
              `INSERT INTO payment_intents (id, team_id, kind, plan, seats, amount_cents, currency, tx_ref, idempotency_key, provider)
               VALUES ($1, $2, 'activate', 'TEAM', 15, 5000, 'USD', $3, $4, 'flutterwave')`,
              [crypto.randomUUID(), orgA.teamId, `tx-fail-${crypto.randomUUID()}`, `key-fail-${crypto.randomUUID()}`]
            )
          )
        ).rejects.toThrow(/row-level security/i);
      }

      // Cross-tenant isolation: Org B sees zero Org A rows and cannot insert into Org A.
      expect((await inRoleTx(role, orgB.teamId, (c) => c.query(`SELECT id FROM payment_intents`))).rows).toHaveLength(0);
      expect((await inRoleTx(role, orgB.teamId, (c) => c.query(`SELECT team_id FROM subscriptions`))).rows).toHaveLength(0);
      expect((await inRoleTx(role, orgB.teamId, (c) => c.query(`SELECT id FROM ledger`))).rows).toHaveLength(0);

      await expect(
        inRoleTx(role, orgB.teamId, (c) =>
          c.query(
            `INSERT INTO ledger (id, team_id, amount_cents, currency, type, description, reference, entry_type)
             VALUES ($1, $2, 100, 'USD', 'X', 'Cross-tenant write', 'ref-x', 'charge')`,
            [crypto.randomUUID(), orgA.teamId]
          )
        )
      ).rejects.toThrow(/row-level security/i);
    }
  });

  it('6. preserves historical Paystack metadata, ledger records, and processed_webhooks without activating Paystack capability or fabricating entitlements', async () => {
    const legacyTrialOrg = await seedPaymentOrg({
      label: 'hist-paystack-legacy',
      plan: 'BUSINESS',
      seatsLimit: 40,
      subscriptionStatus: 'TRIALING',
      paystackCustomerCode: 'CUS_hist_001',
      paystackSubscriptionCode: 'SUB_hist_001',
    });
    const historicalWebhookId = `paystack_evt_${crypto.randomUUID()}`;

    // Legacy pre-014 Paystack ledger row (entry_type IS NULL, provider IS NULL) + processed_webhooks row.
    await inRoleTx('rota_app', legacyTrialOrg.teamId, (c) =>
      c.query(
        `INSERT INTO ledger (id, team_id, amount_cents, currency, type, description, reference)
         VALUES ($1, $2, 12000, 'USD', 'SUBSCRIPTION_CHARGE', 'Historical Paystack charge', 'ps-ref-001')`,
        [crypto.randomUUID(), legacyTrialOrg.teamId]
      )
    );
    await inRoleTx('rota_app_user', null, (c) =>
      c.query(
        `INSERT INTO processed_webhooks (event_id, provider, event_type)
         VALUES ($1, 'paystack', 'charge.success')`,
        [historicalWebhookId]
      )
    );

    // Verify actual rebuild_subscription_state() behaviour: legacy NULL entry_type rows are preserved
    // without independently fabricating ACTIVE status or period dates.
    const rebuiltLegacyOnly = await inRoleTx('rota_app', legacyTrialOrg.teamId, (c) =>
      c.query(`SELECT to_jsonb(rebuild_subscription_state($1)) AS state`, [legacyTrialOrg.teamId])
    );
    expect(rebuiltLegacyOnly.rows[0].state).toMatchObject({
      team_id: legacyTrialOrg.teamId,
      plan: 'BUSINESS',
      seats: 40,
      status: 'TRIALING',
      current_period_start: null,
      current_period_end: null,
    });

    // Historical ledger rows with authoritative entry_type='charge' and provider='paystack' also remain readable/intact.
    const orgWithNormalizedHistory = await seedPaymentOrg({
      label: 'hist-paystack-normalized',
      plan: 'TEAM',
      seatsLimit: 15,
      subscriptionStatus: 'ACTIVE',
      paystackCustomerCode: 'CUS_hist_002',
      paystackSubscriptionCode: 'SUB_hist_002',
    });
    const pStart = '2026-01-01T00:00:00.000Z';
    const pEnd = '2026-02-01T00:00:00.000Z';
    await inRoleTx('rota_app', orgWithNormalizedHistory.teamId, (c) =>
      c.query(
        `INSERT INTO ledger (
           id, team_id, amount_cents, currency, type, description, reference,
           provider, entry_type, plan, seats, period_start, period_end
         )
         VALUES ($1, $2, 5000, 'USD', 'SUBSCRIPTION_CHARGE', 'Historical Paystack normalized charge', 'ps-ref-002', 'paystack', 'charge', 'TEAM', 15, $3, $4)`,
        [crypto.randomUUID(), orgWithNormalizedHistory.teamId, pStart, pEnd]
      )
    );
    const rebuiltNormalized = await inRoleTx('rota_app', orgWithNormalizedHistory.teamId, (c) =>
      c.query(`SELECT to_jsonb(rebuild_subscription_state($1)) AS state`, [orgWithNormalizedHistory.teamId])
    );
    expect(rebuiltNormalized.rows[0].state).toMatchObject({
      team_id: orgWithNormalizedHistory.teamId,
      plan: 'TEAM',
      seats: 15,
      status: 'ACTIVE',
    });

    // Historical Paystack metadata & records remain preserved and immutable, while capability stays inactive.
    const teamCheck = await pool.query(
      `SELECT paystack_customer_code, paystack_subscription_code FROM teams WHERE id = $1`,
      [legacyTrialOrg.teamId]
    );
    expect(teamCheck.rows[0]).toEqual({
      paystack_customer_code: 'CUS_hist_001',
      paystack_subscription_code: 'SUB_hist_001',
    });
    const pwhCheck = await inRoleTx('rota_app_user', null, (c) =>
      c.query(`SELECT provider, event_type FROM processed_webhooks WHERE event_id = $1`, [historicalWebhookId])
    );
    expect(pwhCheck.rows[0]).toEqual({ provider: 'paystack', event_type: 'charge.success' });

    await expect(
      pool.query(`UPDATE processed_webhooks SET provider = 'flutterwave' WHERE event_id = $1`, [historicalWebhookId])
    ).rejects.toThrow(/append-only/i);

    const activeCapabilities = await inRoleTx('rota_app', null, (c) =>
      c.query<{ provider: string; country_code: string; currency: string }>(
        `SELECT provider, country_code, currency
         FROM payment_provider_capabilities
         WHERE active = TRUE
         ORDER BY provider, country_code, currency`
      )
    );
    expect(activeCapabilities.rows.some((r) => r.provider === 'paystack')).toBe(false);
    expect(activeCapabilities.rows).toEqual([
      { provider: 'flutterwave', country_code: 'NG', currency: 'NGN' },
      { provider: 'flutterwave', country_code: 'US', currency: 'USD' },
    ]);
  });
});
