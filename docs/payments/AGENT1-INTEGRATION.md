# Agent 1 integration dependencies (payments ⇄ core)

**Boundary:** this document only records integration contracts. No organisation, workplace, membership, invitation, RBAC, authentication or scheduling file was edited by the payment worktree. Shared-file changes require separate approval and coordination with Agent 1.

## 1. Server-side seat-limit enforcement (Agent 1 owns)

Current primary tree enforces only the plan hard cap (`assertSeatCapacityAllowed(plan, count+1)`, STARTER max 5). Client-side checks in `app/store/schedule.ts` are not authoritative. Required contract (already specified in `PAYMENTS_INTEGRATION.md`, not implemented here):

```ts
checkSeatCapacity(input: {
  teamId: string; organisationId: string; actorUserId: string;
  plan: string; seatsLimit: number; requestedAdditionalSeats: number;
  targetSeats?: number; ignoreMembershipId?: string; dbClient?: unknown;
  source: 'INVITE' | 'JOIN' | 'ACCEPT' | 'ASSIGN' | 'PLAN_CHANGE';
}): Promise<{
  ok: boolean; allowed: boolean; reason?: 'SEAT_LIMIT_REACHED' | 'DB_UNAVAILABLE'
    | 'ORG_NOT_FOUND' | 'FORBIDDEN' | 'INVALID_REQUEST' | 'SUBSCRIPTION_RESTRICTED';
  seatsLimit: number; activeSeats: number; pendingSeats: number;
  occupiedSeats: number; availableSeats: number; subscriptionStatus: string;
}>
```

- `occupiedSeats = ACTIVE + PENDING (+ reserved)`; check `occupiedSeats + requestedAdditionalSeats <= seatsLimit`, **not** only the plan cap.
- Run in the **same DB transaction** as the seat-consuming action, with `SELECT … FOR UPDATE` (or equivalent) on the team row, after auth/tenant checks. No in-memory fallback; fail closed on DB error.
- Also required before **lowering** `seats_limit` on a downgrade/seat reduction. Payments' `evaluateScheduledDowngradeSafety()` is pure and only rejects/supports the decision; it does not replace this DB check.
- Stable machine code `SEAT_LIMIT_REACHED` must be returned (primary tree currently emits only message text).

**Payment-side obligation:** the fulfilment/plan-change path must call `checkSeatCapacity(..., source: 'PLAN_CHANGE')` before applying any purchased seat count or scheduled reduction, and never remove members when usage exceeds the target.

## 2. Organisation subscription entitlements

- Payment-owned `subscriptions` is a projection; the authoritative shared fields remain `teams(plan, seats_limit, extra_seats, subscription_status, grace_period_end, billing_cycle_anchor)`. Fulfilment syncs them in one transaction and must **not** reset `billing_cycle_anchor` on an upgrade.
- Core route guards (e.g. `requireActiveWorkspace`) should read these columns for entitlement decisions. `EXPIRED`/`SUSPENDED` are read-only; `GRACE_PERIOD` policy needs an explicit Agent 1 decision (currently not read-only).
- All entitlement checks must be server-side; client flags are display-only.
- Provider payloads/redirects never grant entitlements — only verified intents do.

## 3. Manager and Owner permissions

- Plan purchase, seat purchase, cancellation, billing summary, proration preview and payment-method actions are **Owner-only** (`ORG.OWNERSHIP.MANAGE` is owner-only and non-delegable under the Stage 3 design lock; verified in B1.3 on `GET /billing/summary`, `POST /billing/activate`, and `POST /billing/proration-preview`).
- Managers must not be admitted to Billing screens or APIs; hiding UI is not authorization — the server enforces `OWNER` + `ORG.OWNERSHIP.MANAGE`.
- Payment events and webhook workers are system actors, not user roles; do not map them to Manager permissions.

## 4. Organisation-level payment isolation

- API routes derive `team_id` from the verified JWT and `enforceTenantIsolation` — unchanged.
- Webhook/fulfilment derive `team_id` **only** from the `payment_intent` found by `tx_ref`; never from event metadata.
- `payment_intents`, `subscriptions` and `ledger` use FORCE RLS on `app.current_tenant_id`; fulfilment sets it transaction-locally from the intent. Global `webhook_events`/`payment_jobs` are read/written before tenant context by the base role only.
- Add no payment columns to shared `teams`; 014 stays payment-owned.

## 5. Shared files that will need coordinated edits (NOT done here)

| File | Proposed edit | Approval needed |
|---|---|---|
| `server/src/index.ts` | mount the payments router in Phase B (Note: B1.3 already removed `POST /api/webhooks/paystack`, disabled `POST /api/teams/:teamId/billing/activate` with HTTP `410`, and restricted `/billing/*` to `OWNER` + `ORG.OWNERSHIP.MANAGE`) | Yes — separate approval |
| `server/src/db/types.ts` | add Kysely interfaces for 014 tables/columns if the runtime uses typed queries | Yes — coordinate with Agent 1 |
| `app/store/schedule.ts`, `app/app/billing.tsx` | A3 implemented Owner-only gating and `ProrationResult.breakdown` contract parsing, and A4.0 hardened org-switch/logout invalidation across `auth.ts`/`schedule.ts`; checkout/fulfilment wiring deferred to Phase B | Phase B, after USD evidence and final review |

No edit to Agent 1's migrations `011`–`013`, `015`, `authorization.ts`, invite/join/membership/RBAC/scheduling routes or their tests is proposed or made.
