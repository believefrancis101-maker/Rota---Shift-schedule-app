# Task A: Rota Interview Preparation Master Guide (`INTERVIEW-PREP.md`)

This guide provides deep, precise, and practical answers to the 8 core interview questions for **Task A: Rota**.

---

### Question 1: Why cursor pagination instead of offset? Show me what breaks with offset.
**Answer**:
Offset pagination (`LIMIT 20 OFFSET 20`) relies on counting rows from the beginning of the table. In an active application like Rota where shifts and activities are constantly being published, offset pagination breaks in two ways:
1. **Duplicate Items**: A user loads Page 1 (items 1–20). While reading, a manager publishes 3 new shifts at the top. When the user scrolls to Page 2 (`OFFSET 20`), the 3 items at the bottom of Page 1 have now shifted down into positions 21, 22, and 23. The user sees those 3 items a second time.
2. **Skipped Items**: If items are deleted or archived at the top of the feed while scrolling, rows shift upwards, causing items to be skipped completely.
3. **Database Performance Degrades Linearly ($O(N)$)**: With `OFFSET 100,000`, PostgreSQL must still scan and sort 100,020 rows, discarding the first 100,000.
**How Cursor Fixes It**: Cursor pagination asks: *"Give me 20 items where `(created_at, id) < ($lastSeenTime, $lastSeenId)`"*. Because the query seeks directly to the last seen record using a composite B-tree index, newly inserted items at the top of the table do not alter the position of older items. Execution is $O(\log N)$ regardless of how deep the user scrolls.

---

### Question 2: A Staff user calls your delete shift endpoint with Postman. Walk me through what stops them.
**Answer**:
1. **Step 1 - Authentication & JWT Extraction**: The request arrives with a Bearer JWT. The `authenticate` middleware verifies the cryptographic signature with `ACCESS_TOKEN_SECRET`. It extracts `req.user = { id, team_id, email, role: 'STAFF' }`.
2. **Step 2 - Multi-Tenant Isolation Check**: The `enforceTenantIsolation` middleware compares `req.params.teamId` against `req.user.team_id`. If the Staff user tries to target another company's shift, they are immediately halted with `403 Forbidden`.
3. **Step 3 - Role-Based Access Control (RBAC Guard)**: The route is guarded by `requireRole(['OWNER', 'MANAGER'])`. The middleware inspects `req.user.role`. Because the role is `'STAFF'`, the middleware halts request processing immediately and responds with:
   `HTTP 403 Forbidden: {"error": "Forbidden: Insufficient permissions for this action", "requiredRoles": ["OWNER", "MANAGER"], "userRole": "STAFF"}`
4. **Step 4 - Database Defense**: The execution never reaches the database or ORM layer. This is verified by an automated integration test in `tests/security.test.ts`.

---

### Question 3: Your access token is stolen. What can the attacker do, and for how long?
**Answer**:
1. **Scope of Action**: The access token is a stateless, signed Bearer JWT. With it, the attacker can impersonate that user for read and write actions permitted by that user's role (e.g. view shifts, request swaps) within their `team_id`.
2. **Duration (Blast Radius)**: The access token has a strict **15-minute expiration window** (`ACCESS_TOKEN_EXPIRY = '15m'`). After 15 minutes, the token becomes cryptographically invalid and cannot be used.
3. **What the Attacker CANNOT Do**:
   - The attacker cannot refresh the token unless they also stole the refresh token.
   - If they stole the refresh token, our **Refresh Token Rotation (RTR)** with **Family Revocation** stops them: when either the legitimate user or the attacker uses a rotated token a second time, the server flags the reuse as token theft and immediately revokes all tokens across that entire device family.
   - The user or an admin can trigger `/api/auth/logout-all`, which revokes all active refresh tokens in the database immediately.

---

### Question 4: Calculate the charge if a Team customer adds 3 seats with 12 days left in a 30-day period.
**Answer**:
- **Plan Specs**:
  - Team plan: $50.00/mo (5,000 cents), includes 15 seats. Extra seats cost $3.00/mo (300 cents) each.
  - Adding 3 seats means total seats = 18.
- **Costs**:
  - Current monthly cost (15 seats) = 5,000 cents.
  - New monthly cost (18 seats) = $5,000 + (3 \times 300) = 5,900$ cents.
- **Proration Formula**:
  - Days remaining = 12. Total cycle days = 30.
  - Credit for unused current time: $\lfloor 5000 \times 12 \div 30 \rfloor = 2000$ cents ($20.00).
  - Cost of new plan for remaining time: $\lfloor 5900 \times 12 \div 30 \rfloor = 2360$ cents ($23.60).
  - **Net charge today**: $2360 - 2000 = \mathbf{360\text{ cents (\$3.60)}}$.
- On the next renewal, the customer will be billed the full $59.00 (5,900 cents).

---

### Question 5: The payment provider sends the same webhook three times. What happens?
**Note**: This worked example is **legacy Paystack** and is retained for reasoning only; the Paystack webhook route is retired. In the active Flutterwave v3 design, `verif-hash` is an exact shared secret (not an HMAC), every event is re-verified with `GET /v3/transactions/{id}/verify`, receipt is stored in `webhook_events`, and `processed_webhooks` is written only after successful transactional fulfilment.
**Answer (legacy example)**:
1. **Verification**: All three requests pass HMAC-SHA512 signature verification.
2. **First Webhook**:
   - The server inspects `processed_webhooks` for `event_id = paystack_REF123`.
   - Record does not exist. Inside an atomic database transaction, the server:
     - Inserts `paystack_REF123` into `processed_webhooks`.
     - Updates `teams.subscription_status = 'ACTIVE'`.
     - Inserts a new row into the immutable `ledger` table for 5,000 cents.
     - Commits the transaction and returns `HTTP 200 OK`.
3. **Second and Third Webhooks**:
   - The server queries `processed_webhooks` for `event_id = paystack_REF123`.
   - The record is found. The server recognizes the event as an idempotent duplicate, skips all database mutations and ledger inserts, and immediately returns `HTTP 200 OK: {"status": "DUPLICATE", "message": "Event already processed"}`.
4. **Outcome**: The customer is charged once, the ledger contains exactly one row, and no duplicate notifications are enqueued.

---

### Question 6: The user changes quiet hours on their phone while offline, then changes them on their tablet. Which wins and why?
**Answer**:
- **The Winner**: The tablet's change wins.
- **Why**:
  - Rota follows a **Server-Canonical Last-Write-Wins (LWW)** model.
  - When the user is offline on their phone, the change is queued locally with a client timestamp.
  - While still offline, the user changes quiet hours on their connected tablet. The tablet's request reaches the server immediately and updates `user_settings` with the server's canonical `updated_at = T_server1`.
  - When the phone reconnects later, it transmits its cached mutation. The server compares the phone's mutation base timestamp against the record's `updated_at`. Because the server state has advanced, the older offline mutation is discarded or overridden.
- **Documented Weakness**: LWW can silently overwrite user intent if an offline edit was deliberate but submitted after an earlier online edit. However, for non-destructive preference toggles like quiet hours, LWW avoids complex multi-device merge conflicts.

---

### Question 7: Why did you pick `team_id` as your shard key? When does it fail?
**Answer**:
- **Why `team_id`**:
  - In workforce scheduling SaaS, 99.9% of all queries are bounded by the organization: viewing this week's roster, requesting a shift swap, or viewing the activity feed.
  - Colocating all data for a single team in one shard allows standard PostgreSQL foreign keys, indexes, and transactions to run locally at maximum speed with zero distributed cross-shard locks.
- **When It Fails (The Hot Shard Vulnerability)**:
  - If a large healthcare network with 15,000 nurses signs up, all of their writes and reads hit the same physical shard. That shard suffers high CPU and connection saturation, while the other shard sits at 5% utilization.
- **How to Mitigate**:
  - Monitor shard throughput in Redis.
  - Provide an **Enterprise VIP Sharding Tier**: When a team grows beyond 500 active staff, their data is migrated to a dedicated single-tenant PostgreSQL instance, isolating their heavy traffic from the multi-tenant shards.

---

### Question 8: Why are push notifications sent from a job instead of the request?
**Answer**:
1. **Network Latency & HTTP Timeouts**: Dispatching push notifications requires making an external HTTP API call to Apple APNs, Google FCM, or Expo Push Service. External network round-trips can take 200ms to 2,000ms, or time out entirely. Blocking the user's shift swap HTTP request on an external push service makes the mobile app feel sluggish.
2. **Resilience & Exponential Backoff**: Third-party push services experience transient network errors and rate limits. BullMQ queues retry failed notification jobs with exponential backoff (`delay: 2000, attempts: 5`) without affecting the user.
3. **Quiet Hours & Timezone Scheduling**: When a user's quiet hours are active, the notification worker delays delivery until morning. An HTTP request handler cannot remain suspended for 6 hours waiting for morning.
4. **Decoupling Failure Domains**: If the Expo Push API experiences a global outage, Rota's core scheduling features (creating shifts, approving swaps) continue operating with zero disruption.
