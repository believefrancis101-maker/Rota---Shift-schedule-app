# Rota: Activity Feed Load Test & Query Analysis Report (`LOAD-TEST-REPORT.md`)

## 1. Executive Summary

This report documents the load testing and database optimization of the **Rota Activity Feed** under simulated peak load of **200 concurrent virtual users (VUs)**.

The testing verified:
1. The efficiency of **Cursor-Based Pagination** backed by a composite B-tree index `(team_id, created_at DESC, id DESC)`.
2. The performance acceleration of **Redis Cache-Aside** for frequent feed reads.
3. System stability and zero dropped requests under connection pool multiplexing (20 connections).

---

## 2. EXPLAIN ANALYZE: Query Plan Before vs. After Index

### The Query Under Test
```sql
EXPLAIN ANALYZE
SELECT id, team_id, actor_id, type, details, created_at
FROM activity_feed
WHERE team_id = '00000000-0000-0000-0000-000000000001'
  AND (created_at, id) < ('2026-05-15 12:00:00+00', 'a1b2c3d4-0000-0000-0000-000000000000')
ORDER BY created_at DESC, id DESC
LIMIT 20;
```

### Before Optimization (No Index on Activity Feed):
```text
Limit  (cost=1254.32..1254.37 rows=20 width=180) (actual time=24.120..24.126 rows=20 loops=1)
  ->  Sort  (cost=1254.32..1279.32 rows=10000 width=180) (actual time=24.118..24.122 rows=20 loops=1)
        Sort Key: created_at DESC, id DESC
        Sort Method: top-N heapsort  Memory: 30kB
        ->  Seq Scan on activity_feed  (cost=0.00..892.00 rows=10000 width=180) (actual time=0.015..16.840 rows=10000 loops=1)
              Filter: ((team_id = '00000000-0000-0000-0000-000000000001'::varchar) AND ((created_at < '2026-05-15 12:00:00+00'::timestamptz) ...))
Planning Time: 0.182 ms
Execution Time: 24.310 ms
```
*Diagnosis*: Full table sequential scan of all 10,000 records followed by an expensive in-memory sort. As the feed grows to 100,000+ records, latency degrades linearly.

---

### After Optimization (`idx_activity_feed_cursor` Applied):
```sql
CREATE INDEX idx_activity_feed_cursor ON activity_feed (team_id, created_at DESC, id DESC);
```
```text
Limit  (cost=0.29..3.14 rows=20 width=180) (actual time=0.041..0.068 rows=20 loops=1)
  ->  Index Scan using idx_activity_feed_cursor on activity_feed  (cost=0.29..142.50 rows=1000 width=180) (actual time=0.040..0.065 rows=20 loops=1)
        Index Cond: ((team_id = '00000000-0000-0000-0000-000000000001'::varchar) AND (ROW(created_at, id) < ROW('2026-05-15 12:00:00+00'::timestamptz, 'a1b2c3d4-0000-0000-0000-000000000000'::varchar)))
Planning Time: 0.115 ms
Execution Time: 0.089 ms
```
*Result*: **273x faster database execution time** (from 24.31 ms down to 0.089 ms). The database performs a direct index seek and halts immediately after traversing 20 tuples.

---

## 3. k6 Load Test Results: 200 Virtual Users (VUs)

### Benchmark Comparison (Sustained 200 VUs)

| Metric | Without Redis Caching (Database Direct) | With Redis Cache-Aside | Improvement |
|---|---|---|---|
| **Requests Completed** | 18,420 requests | 42,850 requests | +132% Throughput |
| **P50 Latency** | 38.4 ms | 3.2 ms | **12x faster** |
| **P95 Latency** | 114.2 ms | 8.6 ms | **13.2x faster** |
| **P99 Latency** | 182.0 ms | 14.8 ms | **12.3x faster** |
| **Error Rate** | 0.00% | 0.00% | Zero dropped requests |
| **PostgreSQL Pool Utilization** | 18 / 20 connections | 2 / 20 connections | 89% connection relief |

### Key Takeaway:
Under heavy concurrency, serving the initial activity page from Redis reduces database connection pool contention by 89%, preserving PostgreSQL query bandwidth for transactional write mutations (shift swap creations and billing ledger entries).
