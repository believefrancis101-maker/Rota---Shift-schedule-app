# Rota: Database Sharding Architecture (`SHARDING.md`)

This document details the database sharding architecture, shard key selection, concurrency trade-offs, and multi-tenant scaling strategies for **Rota**.

---

## 1. Sharding Topology & The Simulation

Rota simulates a two-shard horizontal partitioning setup:
- **Shard 0**: `rota_primary` (PostgreSQL instance on Port 5432)
- **Shard 1**: `rota_shard2` (PostgreSQL instance on Port 5434)

```mermaid
flowchart TD
    API["Rota API Server Gateway"] --> ROUTER["Shard Key Router\nSHA-256(team_id) % 2"]
    ROUTER -->|Shard 0| S0["PostgreSQL Shard 0 (Port 5432)\nTeams Hashing to Even"]
    ROUTER -->|Shard 1| S1["PostgreSQL Shard 1 (Port 5434)\nTeams Hashing to Odd"]
    
    subgraph Data_Colocation["Shard 0 Co-located Data"]
        S0 --> T0["teams"]
        S0 --> U0["users"]
        S0 --> SH0["shifts"]
        S0 --> SW0["shift_swaps"]
        S0 --> AF0["activity_feed"]
    end
```

---

## 2. Choosing the Shard Key: `team_id`

### Why `team_id` is the Ideal Shard Key:
1. **Data Co-location**: In a B2B SaaS workforce platform, 99.9% of all queries operate strictly within the context of a single business entity (fetching a team roster, viewing this week's shift calendar, approving a swap). By partitioning on `team_id`, all related records (`shifts`, `users`, `swaps`, `activity_feed`) reside in the exact same physical database shard.
2. **Elimination of Distributed Transactions**: ACID transactions (e.g., swapping a shift, updating roster limits, and appending to the activity feed) execute locally without requiring costly two-phase commit (2PC) distributed locking protocols.

---

## 3. The Hot Shard Problem & Enterprise Mitigation

### The Amaka's Bakery Scenario:
If 2,000 small cafes are evenly distributed across shards, traffic is balanced. However, if a massive hospital network or retail chain with 10,000 nurses signs up and runs a rapid scheduling reorganization, their shard experiences heavy CPU and connection saturation while other shards remain idle.

### Mitigation Strategy:
1. **Capacity Monitoring**: Redis tracks real-time operations per shard (`HINCRBY shard_ops:<shardId> <minute> 1`).
2. **Dedicated VIP Shards**: When a team exceeds 500 active staff members, the routing layer marks them as an Enterprise Tenant (`tenants.is_dedicated = true`). They are migrated to a dedicated single-tenant PostgreSQL instance, bypassing the hash ring.
3. **Consistent Hashing**: For multi-tenant shards, virtual nodes (vnodes) smooth out distribution variance, preventing hash clustering.

---

## 4. Which Queries Became Harder?

| Query Type | Why It Became Harder | Solution Implemented |
|---|---|---|
| **User Login by Email** | At login, the user provides only `email` and `password`. The system does not yet know their `team_id`, so it cannot determine which shard holds their account. | **Global Routing Directory**: A lightweight global lookup table (or Redis cache `HSET email_to_team <email> <teamId>`) resolves the user's `team_id` before querying the shard. |
| **Platform-Wide Admin Metrics (MRR, Total Shifts)** | An executive dashboard requesting "total shifts worked this month across all customers" cannot execute a single `SELECT COUNT(*) FROM shifts`. | **Scatter-Gather (Fan-Out) Querying**: The backend executes queries in parallel across all shards (`executeCrossShardQuery`) and merges the counts in Node.js memory. |
| **Global Email Uniqueness** | A standard PostgreSQL `UNIQUE(email)` constraint only enforces uniqueness within a single shard database. An attacker could register the same email on Shard 0 and Shard 1. | Handled at the application registration boundary using a Redis distributed lock on `lock:user_registration:<email>` plus global directory validation. |
