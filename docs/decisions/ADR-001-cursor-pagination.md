# ADR-001: Cursor-Based Pagination for Activity Feed

## Context
Rota's activity feed is real-time and heavily updated as shifts are published, modified, and swapped.
If the client uses traditional offset pagination (`OFFSET 20 LIMIT 20`), inserting new rows at the head of the table causes items to shift downward, leading to:
1. Users viewing duplicate items on page transitions.
2. In other cases, items slipping between pages unread.
3. Severe PostgreSQL performance degradation at large offsets ($O(N)$ row scans).

## Decision
We implemented cursor-based pagination using a base64-encoded composite cursor `(created_at, id)`.
- Query: `WHERE team_id = $1 AND (created_at, id) < ($2, $3) ORDER BY created_at DESC, id DESC LIMIT $4`
- Index: `CREATE INDEX idx_activity_feed_cursor ON activity_feed (team_id, created_at DESC, id DESC)`

## Consequences
- **Positive**: Consistent page boundaries regardless of new items inserted at the head of the feed.
- **Positive**: $O(\log N)$ index scan execution time even with 100,000+ records.
- **Negative**: Random page jumping (e.g. "jump to page 45") is not supported; infinite scrolling with FlashList is required.
