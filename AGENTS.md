# Rota — Project Agent Guide (`AGENTS.md`)

Authoritative, verified engineering reference for AI agents working in `Rota`. Keep changes focused, preserve existing work, and verify facts against source before acting.

---

## 1. Product & Technology Stack

**Rota** is a multi-organisation workforce management and shift scheduling SaaS platform targeting mobile (Android/iOS) and web from a single Expo codebase backed by a Node.js/PostgreSQL/Redis API.

- **Workspace root:** `package.json` (`rota-workspace`)
- **Backend (`server/`):** Node.js, Express 4, TypeScript 5.5 (`tsx`), PostgreSQL 16 (`pg`, `kysely`), Redis 7 (`ioredis`), BullMQ (push notifications only), `jsonwebtoken`, `bcryptjs`, `zod`, `nodemailer`, Vitest + Supertest.
- **Client (`app/`):** Expo (`^58.0.26`), Expo Router, React 19, React Native 0.88 + `react-native-web`, TanStack Query, Zustand, `@shopify/flash-list`, `expo-secure-store`, `expo-auth-session`, `expo-notifications`, TypeScript 6.
- **Data Topology:** PostgreSQL Primary (`5432`), Read Replica (`5433`), Shard 2 (`5434`) with SHA-256 deterministic team routing and Redis 5-second Read-Your-Own-Writes (RYOW) pinning (`ryow:<userId>`). See `ARCHITECTURE.md` and `SHARDING.md`.

---

## 2. Global Identity, Memberships & Onboarding Invariants

- **Single global identity:** `users` is global across web, desktop, and mobile. Never create duplicate user accounts per platform.
- **Org-scoped memberships:** `team_memberships` (`UNIQUE(user_id, team_id)`) is authoritative for org role, status, and scope — `users.membership_status` is non-authoritative. A single user may hold independent roles across organisations (`OWNER` in Org A grants zero privileges in Org B).
- **Onboarding role safety:** A role chosen on an onboarding screen never overrides an existing authenticated user's real membership. Existing Owners signing in as Employee restore Owner access; Managers/Staff selecting Owner never gain Owner privileges; Owners cannot independently self-demote/switch roles.
- **Join requests vs. personal invitations:**
  - Universal organisation join codes create a `PENDING` join request only — they never grant active membership, workplace access, schedules, or open-shift visibility until reviewed and approved by an authorised Owner/Manager.
  - Personal invitations are token-bound and verified-identity-bound (`019`–`020`). Email knowledge alone never grants access.

---

## 3. Authentication & Database-Authoritative Authorisation

- **Tokens:** Short-lived (`15m`) JWT access tokens and single-use rotating refresh tokens with family revocation on reuse. JWT `role` is a claim only, never proof of current authority.
- **Authoritative checks:** All org-scoped routes use `requireOrgAccess` backed by `server/src/modules/auth/authorization.ts` (`authorizeActiveOrgMembership`, plus transactional `SELECT ... FOR UPDATE` locks in protected mutations). Active routes do **not** use JWT-only `requireRole()`.
- **RBAC v1 (`PD-3.0-007`..`PD-3.0-011`):**
  - 27 canonical permissions in `MANAGER_PERMISSION_CATALOGUE`.
  - Owners configure each Manager's permissions individually (`membership_permission_grants` + `team_memberships.manager_permissions_configured`).
  - Unconfigured Managers fail closed (`403 MANAGER_NOT_CONFIGURED`). Managers have no implicit org-wide authority, cannot grant permissions beyond their own, and cannot access Owner-only actions (`ORG.MEMBERS.MANAGE_LIFECYCLE`, `ORG.WORKPLACES.MANAGE`, `ORG.SETTINGS.MANAGE`, `ORG.PERMISSIONS.MANAGE`, `ORG.OWNERSHIP.MANAGE`).
  - Missing/inactive memberships and DB verification errors fail closed (`403` / `503`).

---

## 4. PostgreSQL RLS & Tenant Transactions

- **Roles:** Runtime queries use least-privilege `rota_app_user` / `rota_app` (`NOSUPERUSER NOBYPASSRLS`). Migrations run under `rota_user` (or non-superuser `CREATEROLE` `rota_test_user` in tests). Never bypass RLS or use a superuser for ordinary runtime traffic.
- **Tenant context:** Tenant tables enforce `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` keyed on `NULLIF(current_setting('app.current_tenant_id', true), '')`. Always use `withTenantTransaction` or `withTenantPgClient` from `server/src/config/db.ts` (transaction-local `set_config(..., true)`).
- **Invitation lookup definer (`019`–`020`):** `resolve_pending_invite_by_token(TEXT)` and `find_pending_invites_by_email(TEXT)` are `SECURITY DEFINER` owned by `rota_invite_lookup_definer` (`NOLOGIN NOSUPERUSER NOBYPASSRLS`) with `SELECT` only on `team_invitations` and `teams`. On non-superuser `CREATEROLE` migration paths (PostgreSQL 16+), a superuser must run `REVOKE rota_invite_lookup_definer FROM <migration_runner> CASCADE;` immediately after migration `020` (see `SECURITY.md` §3.2).
- **Known open gaps (`SECURITY.md` §3.3):**
  - `membership_permission_grants` enforces `FORCE ROW LEVEL SECURITY` via migration `023` (aligned in `init.sql`).
  - `team_memberships` still lacks DB-level `FORCE RLS` (requires a separate cross-org auth/login/me resolver design).
  - `server/src/db/init.sql` grants/policies for `workplaces`, `audit_events`, `membership_permission_grants`, `audit_export_jobs`, and `audit_export_dispatch_queue` are aligned with migrations `021`–`024`; migrations remain authoritative.

---

## 5. Database Migration Rules

- **Forward-only & immutable:** Applied migrations in `server/src/db/migrations/` (`002` through `024` currently) must **never** be edited, deleted, or manually reversed. Fix defects with a new numbered forward migration (`025+`).
- **Runner:** `npm --prefix server run db:migrate` / `npm --prefix server run db:check` (`server/src/db/migrator.ts`, advisory-locked with SHA-256 checksums in `schema_migrations`).
- **Never reset production or dev databases** without explicit approval. Never claim a migration is applied to a target environment unless verified.

---

## 6. Commands & Test Isolation

### Build & Typecheck
- Server build: `npm --prefix server run build` (`tsc`)
- App typecheck: `cd app && .\node_modules\.bin\tsc.cmd --noEmit` (Windows) / `npx tsc --noEmit`

### Strictly Separated Test Suites
Development DBs (`5432/rota_primary`, `5433/rota_replica`, `5434/rota_shard2`) and shared Redis (`6379`) are strictly forbidden in tests (`server/tests/support/test-env-guard.ts`).

1. **Unit & contract suite (no DB, mocked Redis/BullMQ):**
   - `npm --prefix server test` (`server/vitest.config.ts`)
2. **Core & disposable PostgreSQL 16 DB suites (26 projects):**
   - `npm --prefix server run test:db` (`server/vitest.db.config.ts`, sequential `--no-file-parallelism`)
   - Stable test DB (`server/.env.test`, `rota-postgres-test`): `127.0.0.1:5435/rota_test_local` as `rota_test_user` (`NOSUPERUSER NOBYPASSRLS`).
   - Full-replay suites dynamically start/verify/teardown isolated `postgres:16-alpine` containers on `127.0.0.1:5436`–`5439` and `5441`–`5445` via `server/tests/support/disposable-suite-lifecycle.ts`.
   - Run a single DB project: `cd server && npx vitest run --workspace vitest.db.config.ts --project <project-name>`
3. **Standalone payments sandbox DB suite:**
   - `npm --prefix server run test:payments-db` (`server/vitest.payments.config.ts`)
   - Targets **only** `127.0.0.1:5440/rota_payments_dev` with `payments.sandbox = 'rota_payments_dev'` (requires `server/.env.payments` or `PAYMENTS_ENV_FILE`, copied from `server/.env.payments.example`).

---

## 7. Mobile & Web Client Architecture

- **State boundaries (`STATE.md`):** TanStack Query for server/cached state, Zustand (`app/store/auth.ts`, `app/store/schedule.ts`) for auth/session and client workflows, `expo-secure-store` for tokens (never `AsyncStorage`).
- **Session isolation:** `app/store/auth.ts` uses session-generation counters, serialized credential storage operations, and org/query lifecycle handlers to prevent cross-account or stale-org leakage.
- **Billing UI:** `app/app/billing.tsx` is read-only / web-checkout-directed; it never activates paid plans locally or ships payment secrets (`EXPO_PUBLIC_*` contains no private keys).

---

## 8. Payment Provider Architecture (Flutterwave)

- **Provider-independent design:** `server/src/modules/billing/providers/PaymentProvider.ts` defines an open provider contract; entitlements, `subscriptions`, and append-only `ledger` never branch on provider name. All money uses integer minor units (`BigInt` conversions, `Math.floor()` proration in `proration.ts`).
- **Flutterwave v3 is the sole active adapter** (`FlutterwaveV3Adapter.ts`): verifies `verif-hash` with `crypto.timingSafeEqual`, requires server-side `GET /v3/transactions/{id}/verify` matched against server-owned expectations, and strips PII/card fields.
- **Paystack is retired & historical-only:** `POST /api/webhooks/paystack` is removed, `paystack.ts` is `@deprecated`, migration `018` sets `paystack` capabilities `active = FALSE`, and all historical Paystack columns/ledger/`processed_webhooks` rows are preserved. Do not add Paystack as an active or fallback checkout provider.
- **Billing routes (B1.3):** `GET /billing/summary`, `POST /billing/proration-preview`, and `POST /billing/activate` require `OWNER` + `ORG.OWNERSHIP.MANAGE`. Legacy `POST /billing/activate` returns `410 BILLING_CHANGE_REQUIRES_SCHEDULED_FLOW`.
- **Deferred (Payments Phase B — NOT implemented yet):** `/api/webhooks/flutterwave` route, checkout/intent service, DB-backed `payment_jobs` worker, entitlement sync, transactional `checkSeatCapacity` (`SEAT_LIMIT_REACHED`), and failed-renewal dunning/expiry job. See `PAYMENTS_INTEGRATION.md` and `docs/payments/`.

---

## 9. Product Decisions & Deferred / Pending Scope

- **Future-shift protection (`PD-3.0-001`, `PD-3.2-004`, `PD-3.2-009`):** Never silently delete, unassign, reassign, or cancel future shifts during member suspension/removal or workplace deactivation. Explicit review and confirmation with stale-snapshot detection are mandatory.
- **Recently Deleted & audit history (`PD-3.0-002`):** Default 30-day user-facing recovery window without automatic DB erasure; audit events are append-only and restoration writes a new event.
- **Workplaces (Stage 3.2 status):**
  - *Implemented (`012`, `013`, `015`, `021` + `server/src/modules/workplaces/`):* canonical `workplaces`, `membership_workplaces` (`STAFF_PRIMARY`, `STAFF_AUTHORIZED`, `MANAGER_SCOPE`), Owner-only CRUD, deactivation-review workflow, and legacy reconciliation/quarantine API.
  - *Pending (`022+`):* `shifts.workplace_id`, workplace-scoped `weekly_staffing_requirements.workplace_id`, ID-based authorization cutover replacing legacy `assigned_branch` / `authorized_branches`, and legacy column deprecation.
- **Audit & history exports (Stage 3.3.1 & 3.3.2 implemented):**
  - Canonical append-only `audit_events` store (`022` + `server/src/modules/audit/auditService.ts`, `auditRoutes.ts`) with `FORCE RLS`, DB-level `UPDATE`/`DELETE`/`TRUNCATE` protection, recursive secret sanitization, personal/admin/manager-investigation history APIs, and transactional domain audit coverage across invitations, shifts, open-shift claims, availability, time-off, swaps, disputes, manager permissions, and workplace lifecycle changes.
  - PostgreSQL-backed asynchronous CSV & PDF audit exports (`024` + `server/src/modules/audit/auditExportService.ts`): `audit_export_jobs` (`FORCE RLS`, immutable request identity, no `DELETE`/`TRUNCATE`), zero-PII `audit_export_dispatch_queue` (`FOR UPDATE SKIP LOCKED`), worker DB authorization/workplace-scope revalidation, retry/terminal-failure handling, authenticated SHA-256-verified downloads, `ACTIVITY_HISTORY_EXPORT_REQUESTED` / `ACTIVITY_HISTORY_EXPORTED` lifecycle events, and expired-artifact retention cleanup.
- **Not started / open items:**
  - Stage 3.2 `workplace_id` cutover (`shifts.workplace_id`, workplace-scoped `weekly_staffing_requirements`, ID-based authorization cutover).
  - Stage 3.4 member suspension/reinstatement/removal lifecycle (`SUSPENDED`/`REMOVED`).
  - Availability approval coverage consistency: `requestRoutes.ts` currently passes `markNeedsCoverage = false` on availability approval (unlike absence reporting).
  - Payments Phase B (gated on Flutterwave USD sandbox evidence and `checkSeatCapacity`).

---

## 10. Git Safety & Engineering Rules

- **Preserve uncommitted work:** Never run `git reset`, `git clean`, `git checkout --`, or `git stash` to discard changes.
- **Never commit, amend, rewrite history, or push** unless explicitly instructed.
- **Never commit secrets:** Keep `.env`, `.env.test`, `.env.payments`, keys, and DB dumps untracked.
- **Never weaken security or delete failing tests** to make suites pass.
- **Authoritative design references:**
  - `docs/design/STAGE-3.0-MEMBER-MANAGEMENT-DESIGN-LOCK.md` (+ `PD-3.0-014` addendum)
  - `docs/design/STAGE-3.2-WORKPLACE-ENTITY-MODEL.md`
  - `SECURITY.md`, `ARCHITECTURE.md`, `PAYMENTS_INTEGRATION.md`, `STATE.md`, `docs/decisions/ADR-001..005`
