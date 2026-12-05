# Rota: Comprehensive Security Specification (`SECURITY.md`)

This document outlines the security architecture, threat model, authorization controls, and secret management policies for the **Rota** mobile shift scheduling platform.

---

## 1. Client Bundle Secrets Audit (`EXPO_PUBLIC_` Exposure Proof)

Mobile applications are public client binaries. Anyone can unzip an `.apk` or `.ipa` bundle and inspect assets or strings. Therefore, **no private API keys, payment secret keys, or database credentials exist in the client repository or bundle**.

### Whitelisted Public Variables:
| Variable Name | Value Type | Purpose | Why It Is Safe to Expose |
|---|---|---|---|
| `EXPO_PUBLIC_API_URL` | Base URL (e.g. `https://api.rota.work`) | Specifies backend gateway destination | Public DNS endpoint; all endpoints require JWT authentication. |
| `EXPO_PUBLIC_PAYSTACK_PUBLIC_KEY` | Legacy public key (unused) | Previously initialized Paystack SDK checkout; **no active route or app dependency remains** | Retained here only for historical documentation. Flutterwave uses a hosted web checkout; no payment SDK key is shipped in the app. |
| `EXPO_PUBLIC_APP_SCHEME` | URI Scheme (`rota://`) | Deep linking configuration | Public scheme registered with mobile OS for routing to shift swap screens. |
| `EXPO_PUBLIC_GOOGLE_CLIENT_ID` | Client ID (`*.apps.googleusercontent.com`) | Identifies Rota to Google's OAuth consent screen | Public OAuth 2.0 client identifier. Cannot sign tokens, access private scopes, or read database records without user consent. |
| `EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID` | Android Client ID (`*.apps.googleusercontent.com`) | Identifies Android Expo Go app to Google's native OAuth | Public OAuth 2.0 client identifier bound to Expo Go's SHA-1 fingerprint. |

> **Audit Proof**: Running `grep -r "SECRET" app/` returns 0 hits. Active secrets (`FLUTTERWAVE_SECRET_KEY`, `FLUTTERWAVE_WEBHOOK_SECRET`, `DATABASE_PRIMARY_URL`, `JWT_ACCESS_SECRET`, `REDIS_URL`) reside solely on the isolated Node.js backend. `PAYSTACK_SECRET_KEY` is legacy-only; no default-secret fallback remains in any active route.

---

## 2. Threat Model: 8 Core Vulnerabilities & Defenses

```mermaid
flowchart LR
    A["Attacker Vector"] -->|BOLA / IDOR| B["Tenant Isolation Guard"]
    A -->|Token Theft| C["Refresh Token Rotation + Family Revocation"]
    A -->|Fake Webhook| D["verif-hash + Tx Re-Verification"]
    A -->|Credential Stuffing| E["Redis Rate Limiter"]
    B --> DB["PostgreSQL Multi-Tenant DB"]
    C --> DB
    D --> DB
    E --> DB
```

### Threat 1: Broken Object-Level Authorization (BOLA / IDOR)
- **Threat Vector**: An authenticated user changes `team_id` or `shift_id` in Postman to access another company's staff list or delete a competitor's shifts.
- **Defense**: Server-side tenant isolation middleware (`enforceTenantIsolation`). The user's `team_id` is derived strictly from the cryptographically verified JWT payload, not the client's request payload. Every database query enforces `WHERE team_id = $authTeamId`. Staff attempting to delete shifts receive `403 Forbidden` verified by automated integration tests.

### Threat 2: Refresh Token Theft & Session Replay
- **Threat Vector**: A refresh token is stolen from a compromised device or network transit and reused by an adversary.
- **Defense**: **Refresh Token Rotation (RTR) with Family Tracking**. Each refresh token is single-use. When used, it is revoked and a new token in the same family is issued. If a revoked token is ever presented again, the backend detects theft, invalidates the **entire family**, and forces an immediate re-login across all sessions.

### Threat 3: Insecure Client-Side Token Storage
- **Threat Vector**: Storing JWTs in React Native `AsyncStorage` (unencrypted SQLite file on the device filesystem) allows root users or backup malware to extract tokens.
- **Defense**: All authentication tokens are stored exclusively using `expo-secure-store`, which interfaces directly with Android KeyStore (AES-256 GCM) and iOS Keychain (hardware Secure Enclave).

### Threat 4: Webhook Signature Forgery & Subscription Spoofing
- **Status**: The Paystack webhook route is retired; no active Paystack processing exists. Historical Paystack records are preserved.
- **Active provider adapter**: Flutterwave v3 sends `verif-hash`, an exact shared secret (not an HMAC over the body). The adapter compares it with `FLUTTERWAVE_WEBHOOK_SECRET` using `crypto.timingSafeEqual`; missing secret or header fails closed. The adapter also requires `GET /v3/transactions/{id}/verify` and enforces exact status, amount, currency, `tx_ref`, internal payment id and optional team id before returning a verified transaction. **No Flutterwave webhook/checkout route is mounted yet**; when Phase B wires one, it must use this gate and must never trust client state or an unverified redirect.

### Threat 5: Payment Replay & Duplicate Billing Attacks
- **Threat Vector**: Intermittent mobile network connections cause the user or client app to retry payment initiation requests, resulting in double charges.
- **Defense**: Internal DB idempotency keys and server-generated `tx_ref` on payment intents, plus atomic webhook dedupe (`webhook_events` unique `(provider,event_id)` and `processed_webhooks` primary key) with append-only protections. Flutterwave v3 has no documented provider idempotency header. Payments uses DB-backed jobs, not Redis. (The previously documented Redis `Idempotency-Key` mechanism was not implemented.)

### Billing authorization (B1.3)
- All billing routes (`GET /billing/summary`, `POST /billing/proration-preview`, `POST /billing/activate`) require DB-authoritative `ORG.OWNERSHIP.MANAGE` via `requireOrgAccess({ allowedRoles: ['OWNER'], requiredPermissions: ['ORG.OWNERSHIP.MANAGE'] })`. Managers have no billing route access; JWT-only `requireRole()` is not used for billing.
- The legacy `POST /billing/activate` mutation path is disabled and returns `410 BILLING_CHANGE_REQUIRES_SCHEDULED_FLOW`. It does not change plan, seats, subscription status, memberships or `billing_cycle_anchor`. Plan/seat reductions require the separately approved scheduled-downgrade flow with transactional capacity recheck; no downgrade is scheduled by this endpoint.

### Threat 6: Credential Stuffing & Rate Exhaustion
- **Threat Vector**: Distributed botnets target `/api/auth/login` and `/api/auth/forgot-password` with dictionary attacks.
- **Defense**: Redis sliding window rate limiting. Authentication endpoints are throttled to a maximum of 5 attempts per 15 minutes per IP/email tuple. Exceeding limits triggers an immediate `429 Too Many Requests`.

### Threat 7: Database Connection Exhaustion (Valentine's Day Outage)
- **Threat Vector**: Traffic spikes cause each incoming request to open an unmanaged PostgreSQL connection, exceeding database connection caps and causing system-wide cascading failure.
- **Defense**: Explicit connection pooling capped at 20 clients with a 3,000ms acquisition timeout. Overloaded requests wait briefly in queue rather than crashing the database instance.

### Threat 8: Financial Ledger Tampering
- **Threat Vector**: Bugs or malicious database updates alter historical subscription charges or credit balances.
- **Defense**: Append-only immutable ledger table (`ledger`). The database user permissions disallow `UPDATE` and `DELETE` on the ledger table. Corrections are strictly inserted as new compensatory rows.

---

## 3. PostgreSQL Migration & Invitation Definer Role Security

### 3.1 `rota_invite_lookup_definer` Ownership & RLS Isolation (`019`–`020`)
- Pre-signup token resolution (`resolve_pending_invite_by_token(TEXT)`) and email-based pending invitation discovery (`find_pending_invites_by_email(TEXT)`) execute as `SECURITY DEFINER` owned by a dedicated unprivileged role: `rota_invite_lookup_definer` (`NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`), holding `USAGE` on `schema public` and `SELECT` exclusively on `team_invitations` and `teams`.
- On `team_invitations` (which enforces `FORCE ROW LEVEL SECURITY`), the `rota_invite_token_lookup` and `rota_invite_email_lookup` policies require `current_user = 'rota_invite_lookup_definer'`, preventing `rota_app` and `rota_app_user` from reading cross-tenant rows directly by setting `app.invite_token_hash` or `app.invite_lookup_email` via `SET` / `set_config`.
- **Remaining API-layer boundary (`AF-03`):** `find_pending_invites_by_email(TEXT)` remains executable (`EXECUTE`) by `rota_app` and `rota_app_user` and accepts arbitrary email inputs at the SQL level. Verified-email enforcement (`users.email_verified === true`), cross-email rejection (`403 INVITE_LOOKUP_FORBIDDEN`), and response minimization (omitting `inviteCode`, PII, and branch scope) are enforced at the authenticated API layer (`GET /api/invites/lookup`).

### 3.2 Migration Runner Deployment Paths (`SUPERUSER` vs. Non-Superuser `CREATEROLE`)
1. **`SUPERUSER` migration path (`docker-compose.yml` `POSTGRES_USER: rota_user` / default `migrator.ts`):**
   - Migration `020` detects `rolsuper = TRUE`, creates `rota_invite_lookup_definer`, transfers ownership of both lookup functions to `rota_invite_lookup_definer`, and skips granting `pg_auth_members` membership to `rota_user`. No persistent migration-runner membership exists or needs cleanup.
   - Runtime queries run as least-privilege `rota_app_user` / `rota_app` (`NOSUPERUSER NOBYPASSRLS`), which hold zero membership or `ADMIN`/`SET`/`INHERIT` rights on `rota_invite_lookup_definer`. (`rota_user` itself still holds cluster-wide `SUPERUSER` privileges by design and should only be used for administrative/migration tasks, never application traffic.)
2. **Non-superuser `CREATEROLE` migration path (PostgreSQL 16+ hardened DBA / disposable `rota_test_user`):**
   - Migration `020` creates `rota_invite_lookup_definer` through its `CREATE ROLE` path (note: in PostgreSQL 16, pre-creating `rota_invite_lookup_definer` under a superuser before `020` causes `020`'s `ELSE ALTER ROLE ... NOSUPERUSER NOBYPASSRLS` branch to fail with `42501 permission denied to alter role` under a non-superuser runner). When `020` creates the role, PostgreSQL 16 records a bootstrap-granted `ADMIN` membership row and `020` adds a temporary `SET` grant so `ALTER FUNCTION ... OWNER TO rota_invite_lookup_definer` succeeds.
   - **Mandatory post-migration superuser cleanup (outside migrations):** Because PostgreSQL 16 prevents a `NOSUPERUSER CREATEROLE` role from revoking a bootstrap-granted `ADMIN` row in `pg_auth_members` on its own, the DBA / cluster superuser **must** execute immediately after migration `020` completes:
     ```sql
     REVOKE rota_invite_lookup_definer FROM <migration_runner> CASCADE;
     ```
     (followed by revoking any remaining `pg_auth_members` entries for `rota_invite_lookup_definer` and confirming `COUNT(*) = 0`) before opening application or migration-role sessions.
   - In disposable PostgreSQL 16 testing, `revokeDisposableDefinerMigrationMembership()` executes this fatal superuser cleanup automatically right after `runMigrationsForPool()` succeeds (tearing down the disposable cluster on any failure).

### 3.3 Known follow-up gaps (verified 2026-12-05)

- `membership_permission_grants` enforces fail-closed `FORCE ROW LEVEL SECURITY` via migration `023_membership_permission_grants_force_rls.sql` (and aligned in `init.sql`), with all runtime reads/writes wrapped in `withTenantPgClient`.
- `team_memberships` is **not** in the migration `005` RLS table list. Runtime queries currently filter by `team_id` / `user_id`, and cross-org authentication paths (login, Google auth, refresh token rotation, `/api/me/organizations`, `/api/me/shifts`) read across organisations by `user_id`; adding DB-level `FORCE RLS` requires a dedicated user-scoped GUC or narrow `SECURITY DEFINER` resolver design.
- `init.sql` grants, triggers, and RLS policies for `workplaces`, `audit_events`, `membership_permission_grants`, `audit_export_jobs`, and `audit_export_dispatch_queue` are aligned with migrations `021`–`024`; migrations remain authoritative.
- Stage 3.2 `membership_workplaces` relationships are stored, but authorization still reads legacy `assigned_branch` / `authorized_branches` text. Setting workplace relationships does not yet change access until the ID-based cutover lands.
- Availability approval coverage consistency remains intentionally unchanged in Stage 3.3.2: `requestRoutes.ts` passes `markNeedsCoverage = false` on availability approval (unlike absence reporting); tracked separately.

### 3.4 Stage 3.3.2 Domain Audit & Asynchronous Export Security (`024`)

- **Transactional domain audit atomicity:** All covered domain mutations (invitations create/accept/cancel; shifts create/edit/assign/reassign/unassign/delete/open-claim; availability submit/withdraw/review; time-off submit/withdraw/request-cancellation/review; swaps create/peer-respond/review; disputes create/review) record canonical immutable `audit_events` inside the **same database transaction** (`withTenantPgClient` / `withTenantTransaction`). A failure to persist the audit event rolls back the business mutation; database errors fail closed (`503`) whenever `ALLOW_IN_MEMORY_FALLBACK` is false.
- **Export job & dispatch queue isolation (`024_stage3_3_audit_exports_and_outbox.sql`):**
  - `audit_export_jobs` enforces `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` keyed on `app.current_tenant_id`, forbids `DELETE` and `TRUNCATE` at privilege and trigger levels, and forbids mutation of request-identity columns (`id`, `team_id`, `requested_by_user_id`, `export_scope`, `target_user_id`, `format`, `created_at`).
  - `audit_export_dispatch_queue` stores zero PII, filters, or file contents; it links to `audit_export_jobs(id, team_id)` via composite FK `ON DELETE RESTRICT` so least-privilege workers claim jobs with `SELECT ... FOR UPDATE SKIP LOCKED` without bypassing RLS or using superuser connections.
- **Authorization, scope, and worker revalidation:**
  - Export creation (`POST /api/teams/:teamId/history-exports`), listing, status, and download require active DB-authoritative `OWNER` or configured `MANAGER` membership with `REPORTS.EXPORT`. Managers are restricted to their authorized workplaces and may only view/download their own export requests (cross-user returns `403 EXPORT_ACCESS_FORBIDDEN`).
  - Before generating an export file, the background worker revalidates the requester's current DB membership, `REPORTS.EXPORT` permission, and current workplace scope inside `withTenantPgClient(teamId, ...)`. Revoked permissions or narrowed scope fail permanently (`AUTHORIZATION_REVOKED` / `WORKPLACE_SCOPE_REVOKED`) without emitting `ACTIVITY_HISTORY_EXPORTED`.
- **Output safety, integrity & retention:**
  - CSV exports neutralize spreadsheet formula-injection triggers (`=`, `+`, `-`, `@`, TAB, CR) and recursively strip sensitive/secret fields (`sanitizeJsonObject`); PDF exports generate pure-Node valid PDF 1.4 documents with sanitized text.
  - Downloads enforce authenticated access, path-traversal confinement, SHA-256 checksum verification (`X-Export-SHA256`), `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store`.
  - Expired artifacts return `410 EXPORT_EXPIRED` and are purged from disk by `cleanupExpiredAuditExports()`, transitioning job status to `EXPIRED` with `purged_at` while preserving export history rows.
  - `ACTIVITY_HISTORY_EXPORT_REQUESTED` is emitted atomically on job creation; `ACTIVITY_HISTORY_EXPORTED` is emitted atomically **only** on successful completion (idempotently, never on failure, and without file paths or file contents).
