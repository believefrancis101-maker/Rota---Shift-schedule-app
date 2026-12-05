import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'crypto';
import dotenv from 'dotenv';
import { getMigrationConnectionStrings } from '../src/db/migrator.js';
import { assertPaymentsDbConnection, assertPaymentsDatabaseSafe } from './helpers/assertPaymentsDb.js';

dotenv.config();
assertPaymentsDatabaseSafe(process.env);

// Run ONLY against isolated rota_payments_dev AFTER explicit approval to apply 014.
// No migration is applied by this test.
const adminUrl = getMigrationConnectionStrings()[0].url;
const appUrl = process.env.DATABASE_APP_URL || process.env.DATABASE_PRIMARY_URL || adminUrl;
const adminPool = new pg.Pool({ connectionString: adminUrl, max: 1 });
const appPool = new pg.Pool({ connectionString: appUrl, max: 2 });

const teamA = randomUUID();
const teamB = randomUUID();
// Every team created by this file is tracked for cleanup. Ledger rows are
// append-only by design and cannot be deleted; see afterAll.
const createdTeams: string[] = [teamA, teamB];
const createdWebhookEventIds: string[] = [];

async function createTeam(name: string): Promise<string> {
  const id = randomUUID();
  await adminQuery(`INSERT INTO teams (id, name) VALUES ($1, $2)`, [id, name]);
  createdTeams.push(id);
  return id;
}

async function appQuery<T = any>(teamId: string, sql: string, params: any[] = []): Promise<pg.QueryResult<T>> {
  const client = await appPool.connect();
  try {
    await assertPaymentsDbConnection(client); // first statement on new connection
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE rota_app');
    await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [teamId]);
    const res = await client.query<T>(sql, params);
    await client.query('COMMIT');
    return res;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Base application role (rota_app_user), no SET ROLE. Global payment tables
 *  (webhook_events/payment_jobs) are deliberately used through this helper. */
async function baseQuery<T = any>(sql: string, params: any[] = [], teamId?: string): Promise<pg.QueryResult<T>> {
  const client = await appPool.connect();
  try {
    await assertPaymentsDbConnection(client); // first statement on new connection
    await client.query('BEGIN');
    if (teamId) await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [teamId]);
    const res = await client.query<T>(sql, params);
    await client.query('COMMIT');
    return res;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function adminQuery<T = any>(sql: string, params: any[] = []): Promise<pg.QueryResult<T>> {
  const client = await adminPool.connect();
  try {
    await assertPaymentsDbConnection(client); // first statement on new connection
    return await client.query<T>(sql, params);
  } finally { client.release(); }
}

beforeAll(async () => {
  await adminQuery(`INSERT INTO teams (id, name) VALUES ($1,'Payment Test A'),($2,'Payment Test B')`, [teamA, teamB]);
});

afterAll(async () => {
  // Best-effort cleanup. Ledger rows are append-only and their FKs prevent
  // deleting referenced teams/intents/events; residue is expected and is
  // isolated by random UUIDs. No TRUNCATE and no trigger bypass is used.
  const cleanup = async (sql: string, params: any[] = []) => {
    try { await adminQuery(sql, params); } catch { /* expected append-only residue */ }
  };
  for (const id of createdWebhookEventIds) {
    await cleanup(`DELETE FROM payment_jobs WHERE webhook_event_id = $1`, [id]);
  }
  for (const id of createdTeams) {
    await cleanup(`DELETE FROM subscriptions WHERE team_id = $1`, [id]);
    await cleanup(`DELETE FROM payment_intents WHERE team_id = $1`, [id]);
  }
  for (const id of createdWebhookEventIds) {
    await cleanup(`DELETE FROM webhook_events WHERE id = $1`, [id]);
  }
  for (const id of createdTeams) {
    await cleanup(`DELETE FROM teams WHERE id = $1`, [id]);
  }
  await adminPool.end();
  await appPool.end();
});

describe('migration 014 payment infrastructure (rota_payments_dev; no applied migration in test)', () => {
  it('append-only ledger: UPDATE/DELETE/TRUNCATE fail for app role AND table owner; corrections are new rows', async () => {
    const id = randomUUID();
    await appQuery(teamA, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference,entry_type) VALUES ($1,$2,100,'USD','X','x','x','charge')`, [id, teamA]);

    await expect(appQuery(teamA, `UPDATE ledger SET amount_cents=999 WHERE id=$1`, [id])).rejects.toThrow();
    await expect(appQuery(teamA, `DELETE FROM ledger WHERE id=$1`, [id])).rejects.toThrow();
    await expect(appQuery(teamA, `TRUNCATE ledger`)).rejects.toThrow();

    await expect(adminQuery(`UPDATE ledger SET amount_cents=999 WHERE id=$1`, [id])).rejects.toThrow();
    await expect(adminQuery(`DELETE FROM ledger WHERE id=$1`, [id])).rejects.toThrow();

    const client = await adminPool.connect();
    try {
      await assertPaymentsDbConnection(client); // first statement on new connection
      await client.query('BEGIN');
      await expect(client.query(`TRUNCATE ledger`)).rejects.toThrow();
      await client.query('ROLLBACK');
    } finally { client.release(); }

    // correction = new reversing row, not update
    await appQuery(teamA, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference,entry_type,reverses_entry_id) VALUES ($1,$2,100,'USD','X','reverse','x','refund',$3)`, [randomUUID(), teamA, id]);
  });

  it('duplicate webhook event_id per provider rejected; duplicate idempotency_key rejected; tx_ref uniqueness', async () => {
    const eventId = `evt-${randomUUID()}`;
    const insertedEventId = randomUUID();
    createdWebhookEventIds.push(insertedEventId);
    // webhook_events is global and intentionally granted only to the base
    // application role (rota_app_user), never to the tenant role rota_app.
    await baseQuery(`INSERT INTO webhook_events (id,provider,event_id,sanitized_payload) VALUES ($1,'flutterwave',$2,'{}')`, [insertedEventId, eventId]);
    await expect(baseQuery(`INSERT INTO webhook_events (id,provider,event_id,sanitized_payload) VALUES ($1,'flutterwave',$2,'{}')`, [randomUUID(), eventId])).rejects.toThrow();
    // same event_id under different provider is allowed by UNIQUE(provider,event_id).
    const otherEventId = randomUUID();
    createdWebhookEventIds.push(otherEventId);
    await adminQuery(`INSERT INTO webhook_events (id,provider,event_id,sanitized_payload) VALUES ($1,'other',$2,'{}')`, [otherEventId, eventId]);

    const tx = `tx-${randomUUID()}`;
    const key = `key-${randomUUID()}`;
    await appQuery(teamA, `INSERT INTO payment_intents (id,team_id,kind,plan,seats,amount_cents,currency,tx_ref,idempotency_key,provider) VALUES ($1,$2,'activate','TEAM',15,5000,'USD',$3,$4,'flutterwave')`, [randomUUID(), teamA, tx, key]);
    await expect(appQuery(teamA, `INSERT INTO payment_intents (id,team_id,kind,plan,seats,amount_cents,currency,tx_ref,idempotency_key,provider) VALUES ($1,$2,'activate','TEAM',15,5000,'USD',$3,$4,'flutterwave')`, [randomUUID(), teamA, tx, `key2-${randomUUID()}`])).rejects.toThrow(); // tx_ref
    await expect(appQuery(teamA, `INSERT INTO payment_intents (id,team_id,kind,plan,seats,amount_cents,currency,tx_ref,idempotency_key,provider) VALUES ($1,$2,'activate','TEAM',15,5000,'USD',$3,$4,'flutterwave')`, [randomUUID(), teamA, `tx2-${randomUUID()}`, key])).rejects.toThrow(); // idempotency

    // ledger idempotency_key unique when not null
    const ledgerKey = `ledger-key-${randomUUID()}`;
    await appQuery(teamA, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference,idempotency_key,entry_type) VALUES ($1,$2,100,'USD','X','x','x',$3,'charge')`, [randomUUID(), teamA, ledgerKey]);
    await expect(appQuery(teamA, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference,idempotency_key,entry_type) VALUES ($1,$2,100,'USD','X','x','x',$3,'charge')`, [randomUUID(), teamA, ledgerKey])).rejects.toThrow();
  });

  it('payment_intents status forward-only + immutable amount/currency/team/plan', async () => {
    const id = randomUUID();
    await appQuery(teamA, `INSERT INTO payment_intents (id,team_id,kind,plan,seats,amount_cents,currency,tx_ref,idempotency_key,provider) VALUES ($1,$2,'activate','TEAM',15,5000,'USD',$3,$4,'flutterwave')`, [id, teamA, `tx-${id}`, `key-${id}`]);
    await appQuery(teamA, `UPDATE payment_intents SET status='PROCESSING' WHERE id=$1`, [id]);
    await appQuery(teamA, `UPDATE payment_intents SET status='SUCCEEDED' WHERE id=$1`, [id]);
    await expect(appQuery(teamA, `UPDATE payment_intents SET status='PROCESSING' WHERE id=$1`, [id])).rejects.toThrow();
    await expect(appQuery(teamA, `UPDATE payment_intents SET amount_cents=1 WHERE id=$1`, [id])).rejects.toThrow();
    await expect(appQuery(teamA, `UPDATE payment_intents SET currency='NGN' WHERE id=$1`, [id])).rejects.toThrow();
    await expect(appQuery(teamA, `UPDATE payment_intents SET team_id=$2 WHERE id=$1`, [id, teamB])).rejects.toThrow();
    await expect(appQuery(teamA, `UPDATE payment_intents SET plan='BUSINESS' WHERE id=$1`, [id])).rejects.toThrow();
  });

  it('cross-team isolation: team A cannot read team B intents/ledger/subscription', async () => {
    // insert B data via B context
    await appQuery(teamB, `INSERT INTO payment_intents (id,team_id,kind,plan,seats,amount_cents,currency,tx_ref,idempotency_key,provider) VALUES ($1,$2,'activate','TEAM',15,5000,'USD',$3,$4,'flutterwave')`, [randomUUID(), teamB, `tx-${randomUUID()}`, `key-${randomUUID()}`]);
    await appQuery(teamB, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference,entry_type) VALUES ($1,$2,5000,'USD','X','x','x','charge')`, [randomUUID(), teamB]);
    await appQuery(teamB, `INSERT INTO subscriptions (team_id,plan,seats,status) VALUES ($1,'TEAM',15,'ACTIVE') ON CONFLICT (team_id) DO NOTHING`, [teamB]);

    const intentsA = await appQuery(teamA, `SELECT * FROM payment_intents WHERE team_id=$1`, [teamB]);
    const ledgerA = await appQuery(teamA, `SELECT * FROM ledger WHERE team_id=$1`, [teamB]);
    const subsA = await appQuery(teamA, `SELECT * FROM subscriptions WHERE team_id=$1`, [teamB]);
    expect(intentsA.rows).toHaveLength(0);
    expect(ledgerA.rows).toHaveLength(0);
    expect(subsA.rows).toHaveLength(0);
  });

  it('webhook_events not writable/readable by arbitrary tenant sessions; no DELETE/TRUNCATE', async () => {
    const id = randomUUID();
    createdWebhookEventIds.push(id);
    await adminQuery(`INSERT INTO webhook_events (id,provider,event_id,sanitized_payload) VALUES ($1,'flutterwave',$1,'{}')`, [id]);
    // arbitrary tenant session + rota_app has no privileges on global webhook_events
    await expect(appQuery(teamA, `SELECT * FROM webhook_events WHERE id=$1`, [id])).rejects.toThrow();
    await expect(appQuery(teamA, `INSERT INTO webhook_events (id,provider,event_id,sanitized_payload) VALUES ($1,'flutterwave',$1,'{}')`, [randomUUID()])).rejects.toThrow();
    await expect(appQuery(teamA, `UPDATE webhook_events SET status='processed' WHERE id=$1`, [id])).rejects.toThrow();
    await expect(appQuery(teamA, `DELETE FROM webhook_events WHERE id=$1`, [id])).rejects.toThrow();
    await expect(appQuery(teamA, `TRUNCATE webhook_events`)).rejects.toThrow();
  });

  it('legacy ledger rows rebuild safely; entry_type authoritative; NULLs retained', async () => {
    const legacyTeam = await createTeam('Legacy');
    // old-style row: type=SUBSCRIPTION_CHARGE, entry_type NULL, plan/seats/period NULL
    await appQuery(legacyTeam, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference) VALUES ($1,$2,5000,'USD','SUBSCRIPTION_CHARGE','legacy','x')`, [randomUUID(), legacyTeam]);
    const rebuiltLegacy = await appQuery(legacyTeam, `SELECT to_jsonb(rebuild_subscription_state($1)) AS rebuilt`, [legacyTeam]);
    expect(rebuiltLegacy.rows[0].rebuilt.plan).toBe('BUSINESS'); // original default/current projection, not inferred from type
    expect(rebuiltLegacy.rows[0].rebuilt.seats).toBe(40);
    expect(rebuiltLegacy.rows[0].rebuilt.current_period_start).toBeNull();
    expect(rebuiltLegacy.rows[0].rebuilt.current_period_end).toBeNull();
    expect(rebuiltLegacy.rows[0].rebuilt.status).toBe('TRIALING'); // NULL entry_type has no effect

    // type and entry_type can disagree; entry_type is authoritative. `type` retained only for legacy/information.
    await appQuery(legacyTeam, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference,entry_type,plan,seats) VALUES ($1,$2,5000,'USD','SUBSCRIPTION_CHARGE','x','x','credit','TEAM',15)`, [randomUUID(), legacyTeam]);
    const credit = await appQuery(legacyTeam, `SELECT to_jsonb(rebuild_subscription_state($1)) AS rebuilt`, [legacyTeam]);
    expect(credit.rows[0].rebuilt.plan).toBe('BUSINESS'); // not TEAM from a disagreeing `credit` row

    await appQuery(legacyTeam, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference,entry_type,plan,seats) VALUES ($1,$2,5000,'USD','X','x','x','charge','TEAM',15)`, [randomUUID(), legacyTeam]);
    const charge = await appQuery(legacyTeam, `SELECT to_jsonb(rebuild_subscription_state($1)) AS rebuilt`, [legacyTeam]);
    expect(charge.rows[0].rebuilt.plan).toBe('TEAM');
    expect(charge.rows[0].rebuilt.seats).toBe(15);
    expect(charge.rows[0].rebuilt.status).toBe('ACTIVE');
  });

  it('team deletion current behaviour: append-only ledger prevents team cascade delete; keep ledger/anonymize policy proposed not implemented', async () => {
    const teamId = await createTeam('Delete Test');
    await appQuery(teamId, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference,entry_type) VALUES ($1,$2,100,'USD','X','x','x','charge')`, [randomUUID(), teamId]);
    await appQuery(teamId, `INSERT INTO payment_intents (id,team_id,kind,plan,seats,amount_cents,currency,tx_ref,idempotency_key,provider) VALUES ($1,$2,'activate','TEAM',15,5000,'USD',$3,$4,'flutterwave')`, [randomUUID(), teamId, `tx-${randomUUID()}`, `key-${randomUUID()}`]);
    await appQuery(teamId, `INSERT INTO subscriptions (team_id,plan,seats,status) VALUES ($1,'TEAM',15,'ACTIVE')`, [teamId]);

    await expect(adminQuery(`DELETE FROM teams WHERE id=$1`, [teamId])).rejects.toThrow();
    const team = await adminQuery(`SELECT id FROM teams WHERE id=$1`, [teamId]);
    const ledger = await adminQuery(`SELECT id FROM ledger WHERE team_id=$1`, [teamId]);
    expect(team.rows.length).toBe(1);
    expect(ledger.rows.length).toBe(1);
  });

  it('rebuild_subscription_state derives state from ledger and equals stored projection', async () => {
    const idA = randomUUID(); const idB = randomUUID(); const idC = randomUUID();
    const start = new Date('2026-01-01T00:00:00Z').toISOString(); const end = new Date('2026-02-01T00:00:00Z').toISOString();
    await appQuery(teamA, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference,entry_type,plan,seats,period_start,period_end) VALUES ($1,$2,5000,'USD','X','first','x','charge','TEAM',15,$3,$4)`, [idA, teamA, start, end]);
    await appQuery(teamA, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference,entry_type) VALUES ($1,$2,100,'USD','X','credit','x','credit')`, [idB, teamA]);
    await appQuery(teamA, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference,entry_type,plan,seats) VALUES ($1,$2,0,'USD','X','pending','pending_downgrade','adjustment','STARTER',5)`, [idC, teamA]);
    await appQuery(teamA, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference,entry_type) VALUES ($1,$2,0,'USD','X','cancel','cancel_at_period_end','adjustment')`, [randomUUID(), teamA]);

    const rebuilt = await appQuery(teamA, `SELECT to_jsonb(rebuild_subscription_state($1)) AS rebuilt`, [teamA]);
    const stored = await appQuery(teamA, `SELECT to_jsonb(s.*) AS stored FROM subscriptions s WHERE team_id=$1`, [teamA]);
    expect(rebuilt.rows[0].rebuilt).toEqual(stored.rows[0].stored);
    expect(rebuilt.rows[0].rebuilt.plan).toBe('TEAM');
    expect(rebuilt.rows[0].rebuilt.seats).toBe(15);
    expect(rebuilt.rows[0].rebuilt.pending_plan).toBe('STARTER');
    expect(rebuilt.rows[0].rebuilt.pending_seats).toBe(5);
    expect(rebuilt.rows[0].rebuilt.cancel_at_period_end).toBe(true);
  });

  it('refund/credit reversals remove entitlement and rebuild remains deterministic', async () => {
    const teamId = await createTeam('Reversal Test');
    const chargeId = randomUUID();
    const start = new Date('2026-01-01T00:00:00Z').toISOString();
    const end = new Date('2026-02-01T00:00:00Z').toISOString();
    await appQuery(teamId, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference,entry_type,plan,seats,period_start,period_end) VALUES ($1,$2,5000,'USD','X','charge','x','charge','TEAM',15,$3,$4)`, [chargeId, teamId, start, end]);

    const paid = await appQuery(teamId, `SELECT to_jsonb(rebuild_subscription_state($1)) AS r`, [teamId]);
    expect(paid.rows[0].r.status).toBe('ACTIVE');
    expect(paid.rows[0].r.plan).toBe('TEAM');
    // PostgreSQL renders timestamptz as +00:00 in to_jsonb; compare exact UTC instants.
    expect(new Date(paid.rows[0].r.current_period_end).toISOString()).toBe(end);

    await appQuery(teamId, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference,entry_type,reverses_entry_id) VALUES ($1,$2,5000,'USD','X','refund','x','refund',$3)`, [randomUUID(), teamId, chargeId]);
    const refunded = await appQuery(teamId, `SELECT to_jsonb(rebuild_subscription_state($1)) AS r`, [teamId]);
    expect(refunded.rows[0].r.status).toBe('EXPIRED');
    expect(refunded.rows[0].r.plan).toBe('BUSINESS'); // derived from teams, not a hardcoded default
    expect(refunded.rows[0].r.seats).toBe(40);
    expect(refunded.rows[0].r.current_period_end).toBeNull();

    const again = await appQuery(teamId, `SELECT to_jsonb(rebuild_subscription_state($1)) AS r`, [teamId]);
    // updated_at is the rebuild timestamp, not entitlement state; compare the
    // substantive projection fields exactly.
    const entitlementState = (row: any) => Object.fromEntries(
      Object.entries(row).filter(([key]) => key !== 'updated_at')
    );
    expect(entitlementState(again.rows[0].r)).toEqual(entitlementState(refunded.rows[0].r));

    const creditOnlyTeam = await createTeam('Credit Only');
    await appQuery(creditOnlyTeam, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference,entry_type,plan,seats) VALUES ($1,$2,500,'USD','X','credit','x','credit','TEAM',15)`, [randomUUID(), creditOnlyTeam]);
    const credited = await appQuery(creditOnlyTeam, `SELECT to_jsonb(rebuild_subscription_state($1)) AS r`, [creditOnlyTeam]);
    expect(credited.rows[0].r.plan).toBe('BUSINESS'); // plain credit never grants entitlement
  });

  it('payment intents carry market/currency metadata; provider and price capability tables are readable', async () => {
    const teamId = await createTeam('Market Test');
    const intentId = randomUUID();
    await appQuery(teamId, `INSERT INTO payment_intents (id,team_id,kind,plan,seats,amount_cents,currency,tx_ref,idempotency_key,provider,country_code,minor_unit_digits) VALUES ($1,$2,'activate','TEAM',15,5000,'USD',$3,$4,'flutterwave','US',2)`, [intentId, teamId, `tx-${intentId}`, `key-${intentId}`]);
    const row = await appQuery(teamId, `SELECT provider,country_code,minor_unit_digits FROM payment_intents WHERE id=$1`, [intentId]);
    expect(row.rows[0]).toMatchObject({ provider: 'flutterwave', country_code: 'US', minor_unit_digits: 2 });

    await expect(appQuery(teamId, `INSERT INTO payment_intents (id,team_id,kind,plan,seats,amount_cents,currency,tx_ref,idempotency_key,provider,minor_unit_digits) VALUES ($1,$2,'activate','TEAM',15,5000,'USD',$3,$4,'flutterwave',5)`, [randomUUID(), teamId, `tx-${randomUUID()}`, `key-${randomUUID()}`])).rejects.toThrow();

    const caps = await appQuery(teamId, `SELECT provider,country_code,currency FROM payment_provider_capabilities ORDER BY provider,country_code,currency`);
    expect(caps.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'flutterwave', country_code: 'NG', currency: 'NGN' }),
      expect.objectContaining({ provider: 'paystack', country_code: 'NG', currency: 'NGN' }),
    ]));
    const price = await appQuery(teamId, `SELECT base_amount_minor_units,extra_seat_amount_minor_units FROM plan_prices WHERE plan='TEAM' AND country_code='US' AND currency='USD'`);
    expect(price.rows[0]).toMatchObject({ base_amount_minor_units: 5000, extra_seat_amount_minor_units: 300 });
  });

  it('migration 016: application roles cannot DELETE or TRUNCATE protected payment tables', async () => {
    const teamId = await createTeam('Least Privilege Negative');
    const intentId = randomUUID();
    await appQuery(teamId, `INSERT INTO payment_intents (id,team_id,kind,plan,seats,amount_cents,currency,tx_ref,idempotency_key,provider) VALUES ($1,$2,'activate','TEAM',15,5000,'USD',$3,$4,'flutterwave')`, [intentId, teamId, `tx-${intentId}`, `key-${intentId}`]);
    await expect(appQuery(teamId, `DELETE FROM payment_intents WHERE id=$1`, [intentId])).rejects.toThrow(/permission denied/i);
    await expect(baseQuery(`DELETE FROM payment_intents WHERE id=$1`, [intentId], teamId)).rejects.toThrow(/permission denied/i);

    await appQuery(teamId, `INSERT INTO subscriptions (team_id,plan,seats,status) VALUES ($1,'TEAM',15,'ACTIVE')`, [teamId]);
    await expect(appQuery(teamId, `DELETE FROM subscriptions WHERE team_id=$1`, [teamId])).rejects.toThrow(/permission denied/i);
    await expect(baseQuery(`DELETE FROM subscriptions WHERE team_id=$1`, [teamId], teamId)).rejects.toThrow(/permission denied/i);

    // Configuration data is SELECT-only for application roles.
    expect((await appQuery(teamId, `SELECT count(*)::int AS n FROM plan_prices`)).rows[0].n).toBeGreaterThan(0);
    expect((await baseQuery(`SELECT count(*)::int AS n FROM payment_provider_capabilities`, [], teamId)).rows[0].n).toBeGreaterThan(0);
    await expect(appQuery(teamId, `DELETE FROM plan_prices WHERE plan='TEAM'`)).rejects.toThrow(/permission denied/i);
    await expect(baseQuery(`DELETE FROM payment_provider_capabilities WHERE provider='flutterwave'`, [], teamId)).rejects.toThrow(/permission denied/i);
    await expect(appQuery(teamId, `INSERT INTO plan_prices (plan,country_code,currency,base_amount_minor_units,included_seats) VALUES ('TEST','US','USD',100,1)`)).rejects.toThrow(/permission denied/i);
    await expect(baseQuery(`UPDATE plan_prices SET active=false WHERE plan='TEAM'`, [], teamId)).rejects.toThrow(/permission denied/i);

    for (const table of ['payment_intents', 'subscriptions', 'plan_prices', 'payment_provider_capabilities', 'webhook_events', 'payment_jobs', 'ledger']) {
      await expect(appQuery(teamId, `TRUNCATE ${table}`)).rejects.toThrow(/permission denied/i);
      await expect(baseQuery(`TRUNCATE ${table}`, [], teamId)).rejects.toThrow(/permission denied/i);
    }
  });

  it('migration 016: intended SELECT/INSERT/UPDATE, global webhook access and RLS remain intact', async () => {
    const teamId = await createTeam('Least Privilege Positive');
    const intentId = randomUUID();
    await appQuery(teamId, `INSERT INTO payment_intents (id,team_id,kind,plan,seats,amount_cents,currency,tx_ref,idempotency_key,provider) VALUES ($1,$2,'activate','TEAM',15,5000,'USD',$3,$4,'flutterwave')`, [intentId, teamId, `tx-${intentId}`, `key-${intentId}`]);
    await appQuery(teamId, `UPDATE payment_intents SET status='PROCESSING' WHERE id=$1`, [intentId]);
    expect((await appQuery(teamId, `SELECT status FROM payment_intents WHERE id=$1`, [intentId])).rows[0].status).toBe('PROCESSING');
    await baseQuery(`UPDATE payment_intents SET status='SUCCEEDED' WHERE id=$1`, [intentId], teamId);
    expect((await baseQuery(`SELECT status FROM payment_intents WHERE id=$1`, [intentId], teamId)).rows[0].status).toBe('SUCCEEDED');

    await appQuery(teamId, `INSERT INTO subscriptions (team_id,plan,seats,status) VALUES ($1,'TEAM',15,'ACTIVE')`, [teamId]);
    await appQuery(teamId, `UPDATE subscriptions SET seats=18 WHERE team_id=$1`, [teamId]);
    expect((await baseQuery(`SELECT seats FROM subscriptions WHERE team_id=$1`, [teamId], teamId)).rows[0].seats).toBe(18);

    const eventId = randomUUID();
    createdWebhookEventIds.push(eventId);
    await baseQuery(`INSERT INTO webhook_events (id,provider,event_id,sanitized_payload) VALUES ($1,'flutterwave',$2,'{}')`, [eventId, `perm-${eventId}`]);
    await baseQuery(`UPDATE webhook_events SET status='processed' WHERE id=$1`, [eventId]);
    expect((await baseQuery(`SELECT status FROM webhook_events WHERE id=$1`, [eventId])).rows[0].status).toBe('processed');
    await expect(appQuery(teamId, `SELECT * FROM webhook_events WHERE id=$1`, [eventId])).rejects.toThrow(/permission denied/i);

    const otherTeam = await createTeam('Least Privilege Other');
    const otherIntent = randomUUID();
    await appQuery(otherTeam, `INSERT INTO payment_intents (id,team_id,kind,plan,seats,amount_cents,currency,tx_ref,idempotency_key,provider) VALUES ($1,$2,'activate','TEAM',15,5000,'USD',$3,$4,'flutterwave')`, [otherIntent, otherTeam, `tx-${otherIntent}`, `key-${otherIntent}`]);
    expect((await appQuery(teamId, `SELECT * FROM payment_intents WHERE team_id=$1`, [otherTeam])).rows).toHaveLength(0);
    expect((await baseQuery(`SELECT * FROM payment_intents WHERE team_id=$1`, [otherTeam], teamId)).rows).toHaveLength(0);
  });

  it('migration 017: processed_webhooks is insert/select-only for app roles and append-only for owner', async () => {
    const eventId = `pwh-${randomUUID()}`;

    // Both application roles can SELECT and INSERT terminal dedupe records.
    await appQuery(teamA, `INSERT INTO processed_webhooks (event_id,provider,event_type) VALUES ($1,'paystack','charge.success')`, [eventId]);
    expect((await appQuery(teamA, `SELECT provider FROM processed_webhooks WHERE event_id=$1`, [eventId])).rows[0].provider).toBe('paystack');
    expect((await baseQuery(`SELECT provider FROM processed_webhooks WHERE event_id=$1`, [eventId])).rows[0].provider).toBe('paystack');

    // The existing primary key still rejects duplicate event ids.
    await expect(appQuery(teamA, `INSERT INTO processed_webhooks (event_id,provider,event_type) VALUES ($1,'paystack','charge.success')`, [eventId])).rejects.toThrow(/duplicate|primary key/i);
    await expect(baseQuery(`INSERT INTO processed_webhooks (event_id,provider,event_type) VALUES ($1,'flutterwave','charge.completed')`, [eventId])).rejects.toThrow(/duplicate|primary key/i);

    // Application roles cannot mutate or delete terminal records.
    await expect(appQuery(teamA, `UPDATE processed_webhooks SET processed_at=NOW() WHERE event_id=$1`, [eventId])).rejects.toThrow(/permission denied/i);
    await expect(baseQuery(`UPDATE processed_webhooks SET processed_at=NOW() WHERE event_id=$1`, [eventId])).rejects.toThrow(/permission denied/i);
    await expect(appQuery(teamA, `DELETE FROM processed_webhooks WHERE event_id=$1`, [eventId])).rejects.toThrow(/permission denied/i);
    await expect(baseQuery(`DELETE FROM processed_webhooks WHERE event_id=$1`, [eventId])).rejects.toThrow(/permission denied/i);
    await expect(appQuery(teamA, `TRUNCATE processed_webhooks`)).rejects.toThrow(/permission denied/i);
    await expect(baseQuery(`TRUNCATE processed_webhooks`)).rejects.toThrow(/permission denied/i);

    // Append-only trigger protects even the table owner.
    await expect(adminQuery(`UPDATE processed_webhooks SET event_type='tampered' WHERE event_id=$1`, [eventId])).rejects.toThrow(/append-only/i);
    await expect(adminQuery(`DELETE FROM processed_webhooks WHERE event_id=$1`, [eventId])).rejects.toThrow(/append-only/i);
    await expect(adminQuery(`TRUNCATE processed_webhooks`)).rejects.toThrow(/append-only/i);

    // Existing ledger and payment-intent protections remain intact.
    const ledgerId = randomUUID();
    await appQuery(teamA, `INSERT INTO ledger (id,team_id,amount_cents,currency,type,description,reference,entry_type) VALUES ($1,$2,100,'USD','X','x','x','charge')`, [ledgerId, teamA]);
    await expect(appQuery(teamA, `UPDATE ledger SET amount_cents=999 WHERE id=$1`, [ledgerId])).rejects.toThrow(/append-only|permission denied/i);
    const intentId = randomUUID();
    await appQuery(teamA, `INSERT INTO payment_intents (id,team_id,kind,plan,seats,amount_cents,currency,tx_ref,idempotency_key,provider) VALUES ($1,$2,'activate','TEAM',15,5000,'USD',$3,$4,'flutterwave')`, [intentId, teamA, `tx-${intentId}`, `key-${intentId}`]);
    await expect(appQuery(teamA, `UPDATE payment_intents SET amount_cents=1 WHERE id=$1`, [intentId])).rejects.toThrow();
  });
});

