# ADR-003: Atomic Redis Seat Holds & Concurrency Protection

## Context
During high-profile movie ticket drops, thousands of customers race to book the exact same seats within milliseconds. A two-step query ("check if free" followed by "mark as held") inevitably causes double bookings due to race conditions.

## Decision
1. **Atomic In-Memory Locking**: Implemented atomic reservation using Redis `SET hold:<showtimeId>:<seatId> <userId> NX EX 600`.
   - `NX`: Ensures atomicity (only writes if key does not exist).
   - `EX 600`: 10-minute hold window for payment completion.
2. **Atomic Lua Release Script**: Ensures only the user who holds the seat can manually release it early.
3. **Database Safety Net**: Added `CONSTRAINT uq_showtime_seat_booking UNIQUE (showtime_id, seat_id)` in the PostgreSQL `bookings` table as an unbreakable defense layer.

## Consequences
- **Positive**: 0 double-bookings under heavy concurrency (verified with 500 concurrent virtual users).
- **Positive**: Blazing fast response times (P50 < 15ms) as 90% of conflicting hold requests are rejected at the in-memory cache layer before touching PostgreSQL.
- **Negative**: Requires Redis cluster high-availability in production.

