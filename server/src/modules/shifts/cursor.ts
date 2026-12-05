import pg from 'pg';
import { withTenantPgClient } from '../../config/db.js';

export interface ActivityFeedItem {
  id: string;
  team_id: string;
  actor_id: string | null;
  type: string;
  details: Record<string, any>;
  created_at: string;
}

export interface PaginatedResult<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
  limit: number;
}

/**
 * Encodes timestamp and unique ID into an opaque Base64 cursor string.
 * Format: "2026-05-15T12:00:00.000Z_uuid-1234"
 */
export function encodeCursor(createdAt: string | Date, id: string): string {
  const iso = typeof createdAt === 'string' ? createdAt : createdAt.toISOString();
  return Buffer.from(`${iso}_${id}`, 'utf8').toString('base64');
}

/**
 * Decodes base64 cursor into timestamp and id components.
 */
export function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  try {
    const raw = Buffer.from(cursor, 'base64').toString('utf8');
    const separatorIndex = raw.lastIndexOf('_');
    if (separatorIndex === -1) throw new Error('Invalid cursor format');

    const isoStr = raw.substring(0, separatorIndex);
    const id = raw.substring(separatorIndex + 1);
    const createdAt = new Date(isoStr);

    if (isNaN(createdAt.getTime()) || !id) {
      throw new Error('Invalid date or id inside cursor');
    }

    return { createdAt, id };
  } catch (err) {
    throw new Error('Invalid cursor token provided');
  }
}

/**
 * Executes a high-performance cursor-paginated query on the activity feed.
 * Utilizes composite tuple comparison `(created_at, id) < ($2, $3)` supported by the
 * composite index `(team_id, created_at DESC, id DESC)`.
 */
export async function getActivityFeedCursorPaginated(
  dbPool: pg.Pool,
  teamId: string,
  options: {
    cursor?: string;
    limit?: number;
    viewerRole?: string;
    viewerUserId?: string;
    allowedBranches?: string[] | null;
  } = {}
): Promise<PaginatedResult<ActivityFeedItem>> {
  const numericLimit = typeof options.limit === 'number' && Number.isFinite(options.limit) ? options.limit : 20;
  const limit = Math.min(Math.max(numericLimit, 1), 100);
  // Fetch limit + 1 to reliably determine hasMore without a separate COUNT query
  const fetchLimit = limit + 1;

  const conditions: string[] = ['team_id = $1'];
  const params: any[] = [teamId];

  if (options.viewerRole === 'STAFF' && options.viewerUserId) {
    params.push(options.viewerUserId);
    conditions.push(`(COALESCE(visibility, 'ALL') = 'ALL' OR target_user_id = $${params.length})`);
  }

  if (Array.isArray(options.allowedBranches)) {
    const normalized = Array.from(
      new Set(options.allowedBranches.map((b) => String(b || '').trim().toLowerCase()).filter(Boolean))
    );
    if (normalized.length === 0) {
      return { items: [], nextCursor: null, hasMore: false, limit };
    }
    params.push(normalized);
    if (options.viewerUserId) {
      params.push(options.viewerUserId);
      conditions.push(
        `(LOWER(BTRIM(details->>'branch')) = ANY($${params.length - 1}) OR ((details->>'branch' IS NULL OR BTRIM(details->>'branch') = '') AND (actor_id = $${params.length} OR target_user_id = $${params.length})))`
      );
    } else {
      conditions.push(`LOWER(BTRIM(details->>'branch')) = ANY($${params.length})`);
    }
  }

  if (options.cursor) {
    const { createdAt, id } = decodeCursor(options.cursor);
    params.push(createdAt.toISOString(), id);
    conditions.push(`(created_at, id) < ($${params.length - 1}, $${params.length})`);
  }

  params.push(fetchLimit);
  const queryText = `
    SELECT id, team_id, actor_id, type, details, created_at
    FROM activity_feed
    WHERE ${conditions.join('\n      AND ')}
    ORDER BY created_at DESC, id DESC
    LIMIT $${params.length};
  `;

  const result = await withTenantPgClient(
    teamId,
    (client) => client.query(queryText, params),
    dbPool
  );
  const rows = result.rows as ActivityFeedItem[];

  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;

  let nextCursor: string | null = null;
  if (items.length > 0 && hasMore) {
    const lastItem = items[items.length - 1];
    nextCursor = encodeCursor(lastItem.created_at, lastItem.id);
  }

  return {
    items,
    nextCursor,
    hasMore,
    limit,
  };
}
