# Payments & subscriptions integration

## Current scope / provider (reconciled)

- **Provider-independent architecture**: `PaymentProvider` is an open registry (`'flutterwave' | 'paystack' | string`). Entitlements, subscriptions, ledger and fulfilment must never reference a provider name.
- **Flutterwave v3 is the sole active adapter.** `POST /api/webhooks/paystack` has been retired/removed from `server/src/index.ts`, `paystack.ts` is marked `@deprecated`, and migration `018_deactivate_legacy_paystack_capabilities.sql` retires `paystack` in `payment_provider_capabilities`. No dual-active checkout.
- Existing Paystack schema columns (`paystack_subscription_code`, `paystack_customer_code`, `processed_webhooks`, legacy `ledger` rows) are preserved; 014 only adds nullable/payment-owned objects.
- Currency is a parameter; **USD is the current price book**, with NGN/USD provider capabilities seeded. All amounts are integer minor units with currency-specific `minor_unit_digits`; no floating-point money.
- Original plans preserved (STARTER/TEAM/BUSINESS; USD 2000/5000/12000; 5/15/40 included seats; 0/300/200 extra-seat cents).
- **USD sandbox proof remains on HOLD.** No real Flutterwave calls and no credentials in this repository.

## Worktree Consolidation Summary (Milestone A2)

| Area | Legacy Primary State (pre-B1.3) | Separate Payments Worktree (`payments/flutterwave`) | Consolidated State (`Rota` post-A2) |
|---|---|---|---|
| Provider | `POST /api/webhooks/paystack`, HMAC-SHA512, `paystack_*` team columns, `paystack.ts` | `PaymentProvider` + `FlutterwaveV3Adapter`, no route mounted | `POST /api/webhooks/paystack` removed (B1.3); `paystack.ts` `@deprecated`; migration `018` retires Paystack capabilities; `PaymentProvider` + `FlutterwaveV3Adapter` ported cleanly (checkout/webhook routes still deferred to Phase B). |
| Plans/proration | `proration.ts` (8 unit tests) | Enhanced `proration.ts` (18 unit tests): day-count fix, mixed-change rules, `evaluateScheduledDowngradeSafety` | Enhanced `proration.ts` + 18 tests ported into `Rota`. |
| Checkout & legacy activate | Local Zustand `activatePlan()` only; legacy `/billing/activate` | `createCheckout()` adapter only; no intent service/router | `POST /api/teams/:teamId/billing/activate` disabled (`410 BILLING_CHANGE_REQUIRES_SCHEDULED_FLOW`); checkout deferred to Phase B. |
| Webhook | Legacy Paystack signature check | `verif-hash` exact compare, parser, dedupe helper; no route/inbox applied | Adapter/tests ported; `POST /api/webhooks/flutterwave` + `webhook_events` + worker deferred to Phase B. |
| Ledger | Table exists, mutable grants | `014` append-only trigger + `016`/`017` least privilege & immutability | `014`, `016`, `017`, `018` present in `Rota`; full DB replay verified via `db-payment-integration` (`5441`). |
| Seat enforcement | Plan hard cap only (`assertSeatCapacityAllowed`); client checks | Docs request Agent 1 `checkSeatCapacity`; proration adds pure `evaluateScheduledDowngradeSafety` | `checkSeatCapacity` transactional enforcement pending post-Milestone A. |
| Failed renewal | `GRACE_PERIOD` set, never expires | Subscription projection + adjustment references; no scheduler | Open; dunning/expiry job deferred to Phase B+. |
| Migrations | Stage 3 `011, 012, 013, 015` + `014, 016, 017, 018` | `014, 016, 017` | Unified chain `002..021` preserved in `Rota`; full isolated DB replay verified via `vitest.db.config.ts`. |

**Consolidation note (post-A2 / A4.1):** work from `payments/flutterwave` (`PaymentProvider`, `FlutterwaveV3Adapter`, enhanced `proration.ts`, migrations `014`/`016`/`017`/`018`, `flutterwave-migration.test.ts`, and `payments-db-guard` harness) is consolidated directly in `Rota` alongside Stage 3/B1.3/A3 work. Nothing was stashed, committed, or discarded across worktrees.

## Step 1 files

- `server/src/modules/billing/providers/PaymentProvider.ts`
- `server/src/modules/billing/providers/FlutterwaveV3Adapter.ts`
- `server/tests/flutterwave-adapter.test.ts`
- this document

## Provider adapter interface

```ts
PaymentProvider {
  createCheckout(input): Promise<...>
  verifyTransaction(input): Promise<...>
  verifyWebhook(input): boolean
  parseEvent(raw): ProviderEvent
}
```

Flutterwave v3 endpoints:
- checkout `POST https://api.flutterwave.com/v3/payments`, `Authorization: Bearer FLUTTERWAVE_SECRET_KEY`
- verification `GET https://api.flutterwave.com/v3/transactions/{id}/verify`
- webhook verifies `verif-hash` exact match with `FLUTTERWAVE_WEBHOOK_SECRET`, `crypto.timingSafeEqual`
- server-generated `tx_ref`
- exact major-unit amount string from integer minor units (`2000 -> "20.00"`, `5000 -> "50.00"`, `201 -> "2.01"`), `BigInt`, no floating point
- `verifyTransaction()` now **requires** server-owned expectations (`txRef`, `expectedAmountMinorUnits`, `expectedCurrency`, `expectedPaymentId`, optional `expectedTeamId`) and calls the provider-independent `assertTransactionMatchesExpectations()`, which fails closed on **every** mismatch (status, provider transaction id, amount, currency, tx_ref, internal payment id, team id). No webhook/redirect metadata is authoritative; the adapter never grants a subscription.

## Environment (approved later; no secrets committed)

`FLUTTERWAVE_SECRET_KEY`, `FLUTTERWAVE_PUBLIC_KEY`, `FLUTTERWAVE_ENCRYPTION_KEY`, `FLUTTERWAVE_WEBHOOK_SECRET`, `FLUTTERWAVE_ENV`, optional `FLUTTERWAVE_CALLBACK_URL`; no insecure defaults; missing required secrets fail closed. `.env` in isolated worktree only; no real calls in step 1.

## Shared files touched

**None in step 1.** No `server/src/index.ts`, `server/src/db/init.sql`, `server/src/db/types.ts`, `app/store/schedule.ts`, `app/app/billing.tsx`, workplace/membership/RBAC/scheduling, invite flow edits. No shared-file change requested from Agent 1 for step 1.

## Migrations

**Step 3 `014_flutterwave_payment_infrastructure.sql` created.** Payment-owned only; inspect applied `schema_migrations`; Agent 1 `011`, `012`, `013`, `015` not edited; primary-only; no persistent DB migration. `rota_payments_dev` isolated Docker only; no `--all`. Existing `ledger` gets nullable additions; no shared `teams`/`init.sql` change. `processed_webhooks` retained. **`webhook_events` complements `processed_webhooks`, does not replace it:** inbox provider+event_id/unique, sanitized payload, received/processing/processed/failed, attempts,last_error,received/processed timestamps, retry/recovery; `processed_webhooks` existing provider event dedupe retained. **Privileges `webhook_events` (global no RLS):** `PUBLIC`,`rota_app` no access; **`rota_app_user` ONLY `SELECT,INSERT,UPDATE`, no `rota_app`, no PUBLIC; no `DELETE/TRUNCATE`. route/worker base login no `SET ROLE` until `payment_intent` loaded. `payment_jobs` same `rota_app_user` only. `rota_app` no. `processed_webhooks` separate.** **Sanitized minimal PII** no card; sanitizer strips customer/PII; allowlisted payload recommended. **subscriptions.status** exactly `TRIALING/ACTIVE/EXPIRED/GRACE_PERIOD/SUSPENDED`, matching `teams.subscription_status VARCHAR(50)` (no DB CHECK) + `SubscriptionStatus`; 014 adds CHECK; `subscriptions.default=TRIALING`. **Migration order `014` sits between Agent 1 `013_membership_workplaces` and `015_workplace_legacy_reconciliation_m2b`; `015` reserves `014` Agent2. No edits to 011/012/013/015. After merge test full chain fresh DB `init.sql` + `002...015`. `rota_payments_dev` isolated baseline applies `002...010` then `014`; combined fresh DB not tested here. **Shared-schema dependency:** step 4 must sync `subscriptions` to existing `teams(plan,seats_limit,extra_seats,subscription_status,grace_period_end)` in same transaction; 014 does not ALTER teams.

## Agent 1 seat-capacity reconciliation (HEAD `9fa9af5...`; no invite edits)

**Already exists at HEAD:**
- `assertSeatCapacityAllowed(planType, requestedSeats)`, `server/src/modules/billing/proration.ts:176-184`; plan-level hard cap (`STARTER` max 5) and unknown-plan rejection. **It does NOT receive `teams.seats_limit`, `active`, or `pending`.**
- `server/src/modules/auth/authService.ts:71-81`, `createTeamInvite(teamId,email,role,currentSeatsCount,plan,meta)`; `currentSeatsCount + 1`, plan passed; no `seats_limit` or DB transaction inside.
- `teams.seats_limit` schema `server/src/db/init.sql` + `server/src/db/types.ts`; set/read/update; billing summary returns `seatsLimit`.
- `team_memberships.membership_status IN ('ACTIVE','PENDING')`, `COUNT(*)` active+pending at `server/src/index.ts:1678-1681`, `2943-2947`, `4821-4824`; summary active+pending `5574-5589`; `POST /api/teams/:teamId/invites` at `2912` uses `requireActiveWorkspace` at `2912`.
- `POST /api/teams/:teamId/invites` `server/src/index.ts:2912-3081`: counts `team_memberships` active+pending before inserting `team_invitations`; **reads `plan`, not `seats_limit`; does not call checked `seats_limit` occupancy; not clearly one transaction around count+invite insert.**
- `POST /api/auth/join-team` `server/src/index.ts:4811-4824` counts active+pending +1 and `assertSeatCapacityAllowed(plan,...)`; **not `seats_limit`; separate from invite count.**
- `requireActiveWorkspace` `server/src/index.ts:1147-1185`, called on `/api/teams/:teamId/invites` `2912`; `evaluateTrialStatus` `server/src/modules/billing/proration.ts:157-213`; `EXPIRED`/`SUSPENDED` read-only **402 `TRIAL_EXPIRED`**; **`GRACE_PERIOD` not read-only**; `/api/auth/join-team` path not shown using `requireActiveWorkspace`.
- **`SEAT_LIMIT_REACHED` is NOT present at HEAD** (`git grep SEAT_LIMIT_REACHED` no match). Server emits **403 `Seat limit reached...` / `Fixed cap...`** via `assertSeatCapacityAllowed`; app `app/store/schedule.ts` uses **`Seat limit reached...`**, `app/app/invite-staff.tsx` `Seat Limit Reached`; code `TRIAL_EXPIRED`, `DUPLICATE_COMPANY_STAFF_ID`, `503`, `403`. 
- `team_memberships` unique `(user_id,team_id)`; no DB seat-count constraint/reservation; `PENDING` `team_invitations` aren't uniformly counted everywhere; **no `SEAT_LIMIT_REACHED` stable code; no `seats_limit` + active + pending transaction lock.** `app/store/schedule.ts` client checks `occupiedSeats/activeCount` but **not authoritative**.
- `mvp-hardening` test **`2. counts seats from team_memberships (including multi-organization workers) on billing summary & invites`** (`server/tests/mvp-hardening.test.ts` ~200-230) verifies `seats_limit`, active+pending, `SEAT_LIMIT_REACHED`? NO, verifies **403 seat-limit message** and `pendingSeats`. It does **not prove `SEAT_LIMIT_REACHED` code or concurrency.**

**Real gaps only (requested from Agent 1; payments will not edit invite/membership/RBAC):**
1. **Lowering `seats_limit` below current usage:** no check `occupiedSeats = active + pending + reserved` <= new `seats_limit`. `assertSeatCapacityAllowed(plan, requestedSeats)` checks plan cap, not current `teams.seats_limit`; payment plan-change path must call `checkSeatCapacity` before lowering. `GET billing summary` doesn't enforce.
2. **Race safety / concurrency:** `COUNT(active+pending)+1` then insert isn't atomic; concurrent invites/joins at limit can both pass; no DB seat-count constraint/reservation; `withTenantTransaction` doesn't lock `teams` row/serialize seat consumption. Need `SELECT ... FOR UPDATE` on team (or equivalent seat reservation) + recheck inside same transaction; stable `SEAT_LIMIT_REACHED`.
3. **Tie invites to subscription status:** `requireActiveWorkspace` protects `/api/teams/:teamId/invites`, but `POST /api/auth/join-team` and acceptance paths aren't uniformly `requireActiveWorkspace`, and `GRACE_PERIOD` isn't restricted. Need `subscriptionStatus` check inside `checkSeatCapacity`: `EXPIRED/SUSPENDED/CANCELLED/PAST_DUE` blocked; `GRACE_PERIOD` policy; `TRIALING/ACTIVE` allowed; fail closed on DB error.
4. (Implementation detail, not core change requested) **uniform `seats_limit` check**: `checkSeatCapacity` should check `occupiedSeats + requestedAdditionalSeats <= seatsLimit`, not just plan hard cap.

**Minimal `checkSeatCapacity` interface requested from Agent 1** (not implemented in payments):
```ts
checkSeatCapacity(input: {
  teamId: string; organisationId: string; actorUserId: string;
  plan: string; seatsLimit: number; requestedAdditionalSeats: number;
  targetSeats?: number; ignoreMembershipId?: string; dbClient?: unknown;
  source: 'INVITE'|'JOIN'|'ACCEPT'|'ASSIGN'|'PLAN_CHANGE';
}): Promise<{ ok: boolean; allowed: boolean; reason?: 'SEAT_LIMIT_REACHED'|'DB_UNAVAILABLE'|'ORG_NOT_FOUND'|'FORBIDDEN'|'INVALID_REQUEST'|'SUBSCRIPTION_RESTRICTED'|string; message?: string; seatsLimit:number; activeSeats:number; pendingSeats:number; occupiedSeats:number; availableSeats:number; subscriptionStatus:string }>
```
Fail closed; no in-memory fallback; same DB transaction; called after auth/tenant checks and before seat-consuming action and before lowering `seats_limit`; `SEAT_LIMIT_REACHED` when `occupiedSeats + requestedAdditionalSeats > seatsLimit`; `SUBSCRIPTION_RESTRICTED` for restricted/expired. **No invite edit in payment work.**

## DB safety & isolated test harnesses

In the consolidated `Rota` workspace, three strictly separated Vitest configurations prevent accidental writes to shared or development databases (`5432/rota_primary`, `5433/rota_replica`, `5434/rota_shard2`):

1. **Non-DB unit/contract suite (`npm test` -> `server/vitest.config.ts`):** excludes all DB suites (`DB_SUITES`) and the payments DB harness (`flutterwave-migration.test.ts`, `payments-db-guard.test.ts`).
2. **Core isolated DB suite (`npm run test:db` -> `server/vitest.db.config.ts` + `tests/setup/test-isolation.ts`):**
   - Stable suites run against `127.0.0.1:5435/rota_test_local` (or another `rota_test*` database configured in `server/.env.test`) as non-superuser `rota_test_user`.
   - Disposable migration replay suites (`workplaces`, `membership`, `legacy-reconciliation`, `core-integration`, `payment-integration`, `stage3-1-hardening`, `stage3-2-workplaces`, `stage3-2-reconciliation`, `availability`) automatically manage per-suite Docker containers/volumes via `tests/support/disposable-suite-lifecycle.ts` on `127.0.0.1:5436`–`5439` and `5441`–`5444` (`rota_test_local` / `rota_test_user`), tearing down containers, temp DBs, volumes, and locks after both passing and failing runs, and failing closed on occupied ports, unknown containers/volumes, or unexpected DB/role identity.
3. **Payments isolated DB suite (`npm run test:payments-db` -> `server/vitest.payments.config.ts` + `tests/setupPaymentsDb.ts`):**
   - Targets **only** `127.0.0.1:5440/rota_payments_dev` with `payments.sandbox = 'rota_payments_dev'`; forbids ports `5432`/`5433`/`5434` and shared DB names (`rota_primary`, `rota_replica`, `rota_shard2`, `postgres`, `template0`, `template1`); requires `AUTO_MIGRATE=false REQUIRE_DATABASE=true ALLOW_IN_MEMORY_FALLBACK=false DATABASE_REPLICA_ENABLED=false`.
   - `loadPaymentsEnv()` in `server/tests/helpers/assertPaymentsDb.ts` resolves env files in order: explicit `PAYMENTS_ENV_FILE` (fails closed if missing on disk) -> dedicated `server/.env.payments` (if present) -> `server/.env` (default fallback). Because `server/.env` in consolidated `Rota` points to `localhost:5432/rota_primary` and **must not be modified**, copy [server/.env.payments.example](server/.env.payments.example) to gitignored `server/.env.payments` (or pass `PAYMENTS_ENV_FILE=<path>`) before running `npm run test:payments-db`. Shell environment variables take precedence (`override: false`) and are checked before any connection is opened.
   - Every runtime check validates client `host=127.0.0.1/localhost`, `port=5440`, `database=rota_payments_dev`, plus `SELECT current_database(), current_setting('payments.sandbox', true), current_schema()` returning `rota_payments_dev`, `rota_payments_dev`, `public` (not `inet_server_port()`, since Docker maps host `5440` -> container `5432`).
   - **No Redis dependency**: payment jobs are DB-backed (`payment_jobs`, `FOR UPDATE ... SKIP LOCKED`); the guard does not require Redis, and `assertPaymentsRedisSafe()` confines optional standalone Redis usage to `127.0.0.1:6380`.

> [!IMPORTANT]
> Never run bare `npm run db:migrate` against `server/.env` expecting `rota_payments_dev` — in `Rota`, `server/.env` targets `5432/rota_primary`. Keep `test:db` (`5435`–`5439`, `5441`–`5444`) and `test:payments-db` (`5440`) strictly separate.

## Baseline

### Test fidelity / DB role setup
Original baseline used `rota_user` superuser which bypasses RLS; corrected to **migrations/admin `rota_user`; app/test `rota_app_user` `NOSUPERUSER NOBYPASSRLS`, `rota_app` granted**. `rota_user` remains isolated-container admin only. `rota_app_user` `<REDACTED>`; `rota_app` `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`. 
Exact SQL run inside `rota-payments-pg` only (no password changes in this SQL):
```sql
ALTER ROLE rota_app_user WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT;
GRANT rota_app TO rota_app_user;
GRANT USAGE ON SCHEMA public TO rota_app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO rota_app_user;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO rota_app_user;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE schema_migrations FROM rota_app_user;
GRANT SELECT ON TABLE schema_migrations TO rota_app_user;
```

**Sandbox marker (part of sandbox setup, not a migration; inside `rota-payments-pg`, host `127.0.0.1:5440` only, `psql -d postgres` or `-d rota_payments_dev`, never shared DBs):**
```sql
ALTER DATABASE rota_payments_dev SET payments.sandbox = 'rota_payments_dev';
```
No `schema_migrations` entry.
```
`app=rota_app_user`; `DATABASE_APP_URL/DATABASE_PRIMARY_URL/DATABASE_SHARD*` app; `DATABASE_ADMIN_URL/MIGRATION_*` `rota_user`; replica disabled; all target `127.0.0.1:5440/rota_payments_dev`. (Local throwaway `rota_user` password reset inside isolated container; not printed.) `rota_app_user` `SET LOCAL ROLE rota_app` per `withTenant...`.

### Historical baseline commands (pre-merge `payments/flutterwave` branch only)
The log below records the historical baseline run captured inside the isolated `payments/flutterwave` worktree before A2 consolidation (do not copy these verbatim in `Rota` without `PAYMENTS_ENV_FILE` / `vitest.db.config.ts`):
- safe non-DB `npm test -- tests/proration.test.ts tests/security.test.ts` => **12 passed** (earlier; no DB).
- isolated migrations `npm run db:migrate` (primary only no `--all`) applied `002...010`, `initializedBaseline=true`.
- `npm run db:check` standalone => **pending=[], checksumMismatches=[]**.
- DB baseline `npm test -- --exclude tests/flutterwave-adapter.test.ts --silent` (original 21 tests on untouched HEAD/source, only step1 committed separate files excluded) against `rota_payments_dev`, `rota_app_user`, `REQUIRE_DATABASE=true`, `ALLOW_IN_MEMORY_FALLBACK=false`, `AUTO_MIGRATE=false`, `DATABASE_REPLICA_ENABLED=false`. 
**Final result `9 failed test files | 12 passed; 5 failed tests | 80 passed (85)`.** Original first `rota_user` run `8 failed/13 passed;6 failed/79 passed` recorded then corrected. **No app `npm ci` (no `expo`)**.

### Exact failing tests + reason + classification (final run)
**Failed suites (0 tests; no tests ran):**
- `server/tests/account-type-acceptance.test.ts` — `TSConfckParseError cannot resolve expo/tsconfig.base`; **environmental (app dependency not installed); pre-existing, not payment change; no app npm ci without asking**.
- `server/tests/company-onboarding-acceptance.test.ts` — same; **environmental/pre-existing**.
- `server/tests/onboarding-acceptance.test.ts` — same; **environmental/pre-existing**.
- `server/tests/employee-identity.test.ts` — same `app/store/schedule.ts` `expo/tsconfig.base`; **environmental/pre-existing**.
- `server/tests/saas-acceptance.test.ts` — same `app/store/schedule.ts`; **environmental/pre-existing**.
**Failed tests:**
1. `server/tests/availability-timeoff-absences.test.ts` `8,9,10 role separation...` `server/tests/availability-timeoff-absences.test.ts:351` expected **200 got 503**; **pre-existing/environmental non-payment availability/RLS; not payment change; persists on `rota_app_user`**.
2. `server/tests/availability-timeoff-absences.test.ts` `12,13,14,15...` `...:629` expected **200 got 503**; **pre-existing/environmental non-payment**.
3. `server/tests/mvp-hardening.test.ts` `1. isolates staff_availability...` `server/tests/mvp-hardening.test.ts:130` expected **200 got 503**; **pre-existing/environmental non-payment; payment seat tests in same file pass**.
4. `server/tests/db-architecture.test.ts` `applies tracked SQL migrations idempotently...` `...:71` `checksumMismatches=[]`, got 9; **baseline migration/run state issue; standalone `npm run db:check` passes; not payment change**. (Earlier `rota_user` admin-password variant had `password authentication failed for user "rota_user"`, **role setup artifact; corrected `.env` restored `rota_user` admin; not RLS change**.)
5. `server/tests/security-audit.test.ts` `1...rota_app_user...` `...:51` `checksumMismatches=9`, pending none; **baseline migration checksum rerun/concurrency + no payment change; standalone DB check passes**. (Earlier `rota_user` superuser variants `rota_user vs rota_app_user`, RLS superuser, tenant-leak, `password authentication failed`, **caused by initial `rota_user` superuser/role setup; corrected `rota_app_user` makes those RLS tests pass**.)
**Original `rota_user` superuser caused** `rota_user vs rota_app_user`, superuser/RLS, tenant-leak baseline failures; **not product bugs.** Current final list is authoritative. `npm test` full has **also** `Redis` `Stream isn't writeable... enableOfflineQueue=false` logs (non-failure) and app expo env; no Redis changes. Payment `proration` `8`, `security` `4`, `mvp` seat `2`, `email-verification` `2` pass. 

## Webhook event identity (`parseEvent`)
- `parseEvent` is pure and **does not itself drop events**; use `dedupeProviderEvents(events)`.
- provider `eventId`/`dedupeKey`: provider event id if present (`event.id`, `event.event_id`, `event.eventId`, `event.webhook_id`, `event.webhookId`, `data.event_id`) => `flutterwave:event:<id>`; otherwise composite `flutterwave:<event.type/event.event>:<providerTransactionId>:<txRef>:<status>`.
- `providerTransactionId`: `data.id`, `data.transaction_id`, `data.transactionId`, `event.id`. `txRef`: `data.tx_ref`, `data.txRef`, `data.reference`. `status`: `data.status`. `type`: `event.event`, `event.type`. `organisation/team`: `meta/metadata.team_id`, `teamId`, `organisation_id`, `organisationId`, `data.team_id`. `paymentId`: `meta.payment_id`, `paymentId`, `internal_payment_id`. `currency`,`amount` normalized.
- **exact redelivery**: same `eventId/dedupeKey`, no duplicate after `dedupeProviderEvents`. **legitimate later status change** same `providerTransactionId`+`txRef`, changed `status` (and no same provider event id) => different `eventId/dedupeKey`, **not discarded**. Tested `flutterwave-adapter.test.ts`. Durable webhook inbox later must dedupe by provider+event id and still process new event ids/status changes; then re-verify transaction before fulfilment.
- raw sanitized; no card number/CVV/sensitive card credentials/token stored. `webhook_events.sanitized_payload`: no card data; minimal PII; `customer`,`email`,`name`,`phone`,`address`,`customer_id/code`,`billing_email`, secrets/tokens stripped; prefer allowlisted `event/type`,`provider id`,`tx_ref`,`status`,`amount`,`currency`,`team/org`,`payment`,`plan`,`period`; `sanitized_payload` itself does not prove sanitization.

## Proration rules

See **[docs/payments/PRORATION.md](docs/payments/PRORATION.md)**. `server/src/modules/billing/proration.ts`, tested `server/tests/proration.test.ts`. Unchanged USD plans; total-period-price classification; mixed changes; scheduled downgrade safety `evaluateScheduledDowngradeSafety`; original formula/day/policy.

## Webhook processing: idempotency and concurrency safety (Phase B design, not implemented)

1. **Authenticate**: compare `verif-hash` to `FLUTTERWAVE_WEBHOOK_SECRET` with `timingSafeEqual` (v3 has no body signature). Missing secret/header → discard. Never trust body values.
2. **Inbox atomically**: `INSERT INTO webhook_events (id, provider, event_id, event_type, sanitized_payload) VALUES (...) ON CONFLICT (provider, event_id) DO NOTHING RETURNING id`. Zero rows returned means exact redelivery → respond `200` and stop. Use `parseEvent().dedupeKey` when the provider gives no event id; a later status change is a new key and is processed.
3. **Respond 200 immediately** (<60s limit), before any network call or fulfilment.
4. **Enqueue once**: `INSERT INTO payment_jobs (id, webhook_event_id, provider, event_id) VALUES (...) ON CONFLICT (webhook_event_id) DO NOTHING` — the UNIQUE constraint is the concurrency guard.
5. **Claim with `SELECT ... FOR UPDATE SKIP LOCKED`** in `payment_jobs` (`status='ready' AND next_attempt_at <= now()`), conditional `UPDATE ... SET status='processing', locked_at=now(), locked_by=$worker WHERE id=$id AND status='ready'`; only a row-count of 1 proceeds. Bounded retries via `attempts/max_attempts`, `last_error`.
6. **Load authority**: find `payment_intents` by `tx_ref` from the event — plan, seats, amount, currency, team and internal payment id come **only** from this row, never from webhook metadata or redirect query params.
7. **Re-verify**: `GET /v3/transactions/{id}/verify` through the adapter with all server-owned expectations. A mismatch fails the job, not the subscription.
8. **Fulfil in ONE transaction**: set tenant GUC, conditionally move intent `PENDING|PROCESSING → SUCCEEDED` (row-count 1 wins; concurrent workers skip), insert the `ledger` charge with a unique `idempotency_key`, insert `processed_webhooks` for the event id, update `subscriptions`, then sync the existing `teams` columns. Any error rolls back the whole unit.
9. **Recovery**: `webhook_events.status` records `received/processing/processed/failed` with attempts/last_error; failed jobs are retried, and pending intents are polled by verification as the backup strategy the docs recommend.

Dual-write protection is layered: unique `(provider,event_id)`, unique `payment_jobs.webhook_event_id`, unique `ledger.idempotency_key`, unique `payment_intents.tx_ref/idempotency_key/provider_transaction_id`, and forward-only intent status.

## Required tenant context for RLS-protected payment operations

`payment_intents`, `subscriptions` and `ledger` have `FORCE ROW LEVEL SECURITY` keyed on `app.current_tenant_id` (014: RLS block). The webhook route/worker connects as the base login role `rota_app_user` and must:

1. Read `webhook_events` / `payment_jobs` (global, no RLS) **before** any tenant context exists.
2. Load the `payment_intent` by `tx_ref`; take `team_id` from that row only.
3. Inside the fulfilment transaction: `SELECT set_config('app.current_tenant_id', <intent.team_id>, true)` (transaction-local) **before** touching intents, ledger, subscriptions or `teams`.
4. Use `SET LOCAL ROLE` only where the app role is required by existing helpers; never use the migration/admin role for fulfilment. A missing or wrong GUC fails closed — this is intentional.
5. Cross-tenant reads/writes are impossible because the GUC comes from the intent, not from the webhook payload.

## Organisation deletion vs append-only ledger

- `ledger` has `team_id REFERENCES teams(id) ON DELETE CASCADE`, but `BEFORE UPDATE OR DELETE` and `BEFORE TRUNCATE` triggers raise `ledger is append-only`. Deleting an organisation that has any ledger row therefore **fails** (asserted by `flutterwave-migration.test.ts`).
- This is a deliberate immutability/audit trade-off, not a payment-route bug. No trigger bypass, `session_replication_role`, or DELETE path was added, and test cleanup only best-effort-deletes non-ledger rows.
- **Decision required before org-deletion work**: either (a) soft-delete/anonymise the organisation and retain the ledger (recommended for financial audit), (b) move ledger to a separate retention store with an explicit legal policy, or (c) define a controlled "close and archive" workflow. Payments will not change membership/org deletion code.

## International / provider-independent payment architecture

- **Provider registry, not provider branches**: `PaymentProviderName` is an open union; a new provider implements `createCheckout / verifyTransaction / verifyWebhook / parseEvent`. No entitlement or ledger code switches on provider.
- **Multiple currencies**: `payment_intents.currency` (ISO 4217) + `minor_unit_digits` (0–4) + integer `amount_cents`; the adapter converts with `BigInt`, never floats. `plan_prices` and `payment_provider_capabilities` are data-driven.
- **Market-aware pricing**: `plan_prices(plan, country_code, currency, effective_from, ...)` holds base and extra-seat amounts per market; USD rows mirror current plans. Checkout resolves the price from the market, not from client input.
- **Provider-specific support**: `payment_provider_capabilities(provider, country_code, currency)` is seeded with Flutterwave and Paystack USD/NGN rows; a provider is selected per market from this table. Adding a market/provider is a data change, not a new migration version.
- **Provider-independent entitlements**: `subscriptions` has no provider column; it is synced to the existing `teams(plan, seats_limit, extra_seats, subscription_status, grace_period_end)` columns. Rights derive from `subscriptions`/`teams`, never from a provider payload.
- **Consistent financial records**: one append-only `ledger` shape (`amount_cents`, `currency`, `entry_type`, `plan`, `seats`, `period_start/end`, `reverses_entry_id`, `provider` provenance) for every provider. Rebuild is deterministic from shared `teams` baseline + effective charges + adjustments/reversals; `refund`/`credit` with `reverses_entry_id` remove entitlement only when no effective charge remains.
- **Paystack retired cleanly**: `POST /api/webhooks/paystack` was removed in B1.3, `paystack.ts` is marked `@deprecated`, and migration `018` deactivates Paystack in `payment_provider_capabilities`, while legacy columns and `processed_webhooks` remain intact for historical auditability.

## Agent 1 integration dependencies

See **[docs/payments/AGENT1-INTEGRATION.md](docs/payments/AGENT1-INTEGRATION.md)**. Payments must not edit org/workplace/membership/invitation/RBAC/auth/scheduling code.

## Mobile and web billing decision

See **[docs/payments/MOBILE-WEB-BILLING.md](docs/payments/MOBILE-WEB-BILLING.md)**. Checkout implementation remains deferred.

## Outstanding

- No webhook route, worker, intent service, entitlement sync or Billing wiring exists yet (Phase B, needs USD sandbox evidence).
- Migrations `014`, `016`, `017`, and `018` are consolidated within the unified `002..021` chain in `Rota` and verified via isolated disposable DB replay (`npm run test:db`, including `db-payment-integration` on port `5441`).
- `verif-hash` is exact-match and does not sign the body; every webhook and redirect must still be re-verified through the transaction verify endpoint (now enforced by the adapter).
- Failed-renewal expiry/dunning job is not implemented in either tree.

### Observed (read-only, 2026-11-30)
Shared Redis `rota-redis` has **749 waiting push-notifications jobs** (active/delayed/failed/completed 0). They are from existing absence/time-off tests, have no worker, are not payment-related, and are not attributable to either agent. **Do not remove anything; shared Redis untouched.** Payments uses no Redis.
