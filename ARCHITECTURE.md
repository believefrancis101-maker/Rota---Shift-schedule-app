# Rota: System Architecture & Design Specification (`ARCHITECTURE.md`)

## 1. High-Level Architecture Diagram

```mermaid
flowchart TD
    subgraph Client_Tier["Client Tier (React Native / Expo Mobile)"]
        RN["Rota Expo App\n(FlashList + TanStack Query + Zustand)"]
        SEC["expo-secure-store\n(Encrypted Tokens: KeyStore / Keychain)"]
        OFF["MMKV Local Shift Store\n(Offline Persistence + Last-Updated Time)"]
        RN --- SEC
        RN --- OFF
    end

    subgraph Gateway_Tier["API Gateway & Middleware Tier (Node.js / Express)"]
        WAF["Redis Sliding Window Rate Limiter\n(Strict on /auth, /swaps, /billing)"]
        AUTH["JWT Authentication Guard\n(Short-Lived 15m Access Token)"]
        RBAC["Role-Based Access Control Guard\n(Owner, Manager, Staff Permissions)"]
        TENANT["Multi-Tenant Isolation Filter\n(req.user.team_id == resource.team_id)"]
        RYOW_ROUTER["Read/Write Splitter\n(5s 'Read Your Own Writes' Window)"]
        
        RN -->|HTTP / JSON + Bearer JWT| WAF
        WAF --> AUTH --> RBAC --> TENANT --> RYOW_ROUTER
    end

    subgraph Data_Tier["Data & Cache Tier"]
        REDIS["Redis 7 (In-Memory Data Store)\n- Session & Rate Limit State\n- RYOW Flags (ryow:userId)\n- Shift / Activity Caching"]
        PG_PRI["PostgreSQL Primary (Port 5432)\n- Master Writes\n- Critical Read Routing (RYOW)\n- Append-Only Ledger Table"]
        PG_REP["PostgreSQL Read Replica (Port 5433)\n- Offloaded Read Queries\n- Paginated Activity Feed Queries"]
        PG_SHARD2["PostgreSQL Shard 2 (Port 5434)\n- Horizontal Partition for Odd Team Hashes"]
        
        RYOW_ROUTER -->|Recent Write Exists in Redis| PG_PRI
        RYOW_ROUTER -->|Default Read Query| PG_REP
        RYOW_ROUTER -->|Write Query| PG_PRI
        RYOW_ROUTER -->|Team Hash Routing| PG_SHARD2
        Gateway_Tier <--> REDIS
    end

    subgraph Async_Worker_Tier["Asynchronous Queue Tier"]
        BULL["BullMQ Job Queue (Redis Engine)\n- notifications only"]
        W_NOTIF["Push Notification Worker\n- Enforces Quiet Hours (e.g. 22:00-06:00)\n- Timezone Calculation\n- Expo Push API Dispatch\n- Invalid Token Pruning"]
        W_PAY["Flutterwave v3 Payment Worker (DB-backed payment_jobs) — DESIGNED, NOT MOUNTED\n- verif-hash exact shared secret + transaction re-verification\n- webhook_events inbox + processed_webhooks terminal dedupe\n- Immutable Ledger Insertion\n- Paystack is historical; no active route"]
        
        Gateway_Tier -->|Non-payment jobs| BULL
        BULL --> W_NOTIF
        Gateway_Tier -->|Payment jobs: PostgreSQL SKIP LOCKED| W_PAY
    end
```

> **Current status note:** The Flutterwave provider adapter, payment migrations, and DB test harness exist, but no `/api/webhooks/flutterwave` route, checkout/intent service, payment worker, or entitlement sync is mounted yet. The `W_PAY` node above is the target Phase B design, not a running component.

---

## 2. Key Architecture Standards Implemented

### 2.1 Connection Pooling
- **Configuration**: 20 pooled connections per server instance with `max: 20`, `idleTimeoutMillis: 30000`, `connectionTimeoutMillis: 3000`.
- **Reasoning**: PostgreSQL defaults to 100 max connections per cluster. Uncontrolled connections cause connection starvation and memory thrashing. 20 connections multiplexed over Node.js non-blocking event loops comfortably handle >1,000 req/sec while reserving database overhead for background workers and replication slots.

### 2.2 Replication Lag & "Read Your Own Writes" (RYOW)
- **The Problem**: Read replicas lag milliseconds behind the primary. When an employee posts a shift swap, reading from the replica immediately causes the app to display stale state.
- **The Solution**: On any write mutation, the server sets `ryow:<userId>` in Redis with a 5-second TTL. Any read request for that user within 5 seconds routes directly to the PostgreSQL Primary; all other background and non-writing users read from the Read Replica.

### 2.3 Horizontal Sharding Simulation
- **Configuration**: Dual-database partitioning using deterministic hash routing:
  $$\text{shardId} = \text{int}(\text{SHA-256}(\text{team\_id})[0..8]) \pmod 2$$
- **Colocation**: All team-specific data (`users`, `shifts`, `shift_swaps`, `activity_feed`) reside in the identical shard, preventing multi-shard distributed transactions for 99.9% of user activity.

### 2.4 Cursor Pagination Engine
- **Implementation**: Base64 encoded `(created_at, id)` tuple cursors.
- **Index**: `CREATE INDEX idx_activity_feed_cursor ON activity_feed (team_id, created_at DESC, id DESC)`.
- **EXPLAIN ANALYZE**: Verified at 10,000 seeded rows. Eliminates offset performance degradation ($O(N)$ scan reduced to $O(\log N)$ index scan).
