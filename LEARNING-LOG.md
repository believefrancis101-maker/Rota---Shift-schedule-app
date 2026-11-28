# Rota: Engineering Decision Log & Learning Journal (`LEARNING-LOG.md`)

This log documents the technical choices, trade-offs, and unexpected engineering challenges encountered while designing and implementing **Task A: Rota**.

---

## 1. Summary of Architecture Decisions (ADR Index)

| ADR ID | Decision Title | Status | Core Trade-Off & Choice |
|---|---|---|---|
| **ADR-001** | [Cursor-Based vs Offset Pagination](../../docs/decisions/ADR-001-cursor-pagination.md) | Accepted | Chose base64 `(created_at, id)` tuple cursor over `OFFSET / LIMIT` to prevent duplicated/skipped items under concurrent feed insertions. |
| **ADR-002** | [Proration Calculation & Rounding Rule](../../docs/decisions/ADR-002-proration-rounding.md) | Accepted | Chose integer-floor `Math.floor()` on minor units (cents) and scheduled downgrades to cycle end. |
| **ADR-004** | [Read-Your-Own-Writes with Redis Pinning](../../docs/decisions/ADR-004-read-your-own-writes.md) | Accepted | Implemented 5-second `ryow:<userId>` Redis key to route recent authors to Primary while preserving read offloading on replicas. |
| **ADR-005** | [Database Shard Key Selection](../../docs/decisions/ADR-005-sharding-strategy.md) | Accepted | Selected `team_id` as horizontal shard key to eliminate distributed cross-shard joins for workforce scheduling. |

---

## 2. Key Engineering Challenges & Solutions

### Challenge 1: The Identical Timestamp Trap in Cursor Pagination
- **Problem**: When a manager posts multiple shifts or bulk invites employees, records can share the exact same microsecond timestamp. A cursor querying only `WHERE created_at < $cursor` skips records that share the timestamp boundary.
- **Solution**: Implemented composite tuple ordering `(created_at, id) < ($cursorTime, $cursorId) ORDER BY created_at DESC, id DESC`. The globally unique UUID `id` acts as a deterministic tie-breaker. Backed by PostgreSQL composite B-tree index `(team_id, created_at DESC, id DESC)`.

### Challenge 2: Floating Point Precision in Financial Proration
- **Problem**: Calculating proration using standard JavaScript floating point numbers ($20.00 / 30 \times 20 = 13.333333333333334$) creates round-off drift over multiple plan transitions.
- **Solution**: All financial math operates strictly on integer cents. Applied deterministic `Math.floor()` rounding rule and recorded every charge, credit, and adjustment in an immutable, append-only `ledger` table.

### Challenge 3: Push Notification Disturbances Across Global Timezones
- **Problem**: A team member working in Lagos (UTC+1) swaps a shift with a remote colleague in New York (UTC-5). Sending instant push notifications at 2:00 AM violates quiet hours.
- **Solution**: Shifted push notification dispatch entirely to BullMQ background workers. The worker looks up the user's registered timezone and quiet hour window (`user_settings`). If quiet hours are active, the worker calculates the delay until the user's local morning and re-queues the job.
