# ADR-005: Database Sharding Strategy & Key Selection

## Context
As the business customer base scales across thousands of clinics, restaurants, and retail franchises, a single monolithic PostgreSQL database eventually exhausts CPU and connection limits.

## Decision
We partitioned the system horizontally using `team_id` as the primary shard key across two PostgreSQL instances:
- Partitioning algorithm: `SHA-256(team_id) % 2`
- Co-located data: `users`, `shifts`, `shift_swaps`, `activity_feed`, `teams`

## Consequences
- **Positive**: 99.9% of user requests query a single database shard; zero cross-shard joins or two-phase commits required for daily shift scheduling.
- **Trade-off**: Multi-tenant hot shards can emerge if a large enterprise joins. Handled by migrating enterprise tenants (>500 users) to dedicated single-tenant database instances.
- **Trade-off**: Global user login requires a routing directory lookup (`email -> team_id`).
