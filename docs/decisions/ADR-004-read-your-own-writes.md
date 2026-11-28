# ADR-004: Read-Your-Own-Writes with Redis Pinning

## Context
In a read-replica setup, asynchronous replication introduces a propagation delay (replication lag) between the Primary and Read Replicas. When a user submits an action (e.g. requesting a shift swap), immediately reloading the page from a read replica can show the previous state, causing user confusion and duplicate submissions.

## Decision
We implemented a Redis-backed 5-second session pinning rule:
1. Whenever an authenticated user performs a write mutation (`POST`, `PUT`, `DELETE`, `PATCH`), the server sets a key `ryow:<userId>` in Redis with a 5-second TTL.
2. When routing subsequent read queries, if `ryow:<userId>` exists, the request routes to the PostgreSQL Primary.
3. If no key exists, the request routes to the PostgreSQL Read Replica.

## Consequences
- **Positive**: Complete data consistency for the acting user without sacrificing read offloading for all other system readers.
- **Positive**: Low memory overhead (single boolean flag in Redis).
