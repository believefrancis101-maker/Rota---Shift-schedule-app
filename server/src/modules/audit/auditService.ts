import crypto from 'crypto';
import type { PoolClient } from 'pg';
import { sql, type Transaction } from 'kysely';
import type { RotaDatabase } from '../../db/types.js';

export type AuditOutcome = 'SUCCESS' | 'FAILURE' | 'DENIED' | 'PARTIAL' | 'INFO';
export type AuditVisibility = 'PERSONAL_AND_ADMIN' | 'PERSONAL_ONLY' | 'ADMIN_ONLY';
export type AuditDatePreset = 'this_week' | 'last_week' | 'this_month' | 'last_month';

export const AUDIT_OUTCOMES: readonly AuditOutcome[] = [
  'SUCCESS',
  'FAILURE',
  'DENIED',
  'PARTIAL',
  'INFO',
];

export const AUDIT_VISIBILITIES: readonly AuditVisibility[] = [
  'PERSONAL_AND_ADMIN',
  'PERSONAL_ONLY',
  'ADMIN_ONLY',
];

/**
 * Canonical Stage 3.3 event taxonomy (Design Lock §9.2, §9.3, §9.4 + Stage 3.1/3.2 governance).
 */
export const AUDIT_EVENT_TYPES = [
  // §9.2 Member shift activity events
  'SHIFT_CREATED',
  'SHIFT_EDITED',
  'SHIFT_DELETED',
  'SHIFT_ASSIGNED',
  'SHIFT_ASSIGNMENT_CHANGED',
  'SHIFT_UNASSIGNED',
  'SHIFT_REASSIGNED',
  'OPEN_SHIFT_VIEWED',
  'SHIFT_CLAIMED',
  'SHIFT_CLAIM_REJECTED',
  'SHIFT_CLAIM_FAILED',
  'SCHEDULE_OPENED',
  'SCHEDULE_ACKNOWLEDGED',
  'PREVIOUS_SHIFTS_ACCESSED',
  'PREVIOUS_SHIFTS_SEARCHED',
  'SWAP_REQUESTED',
  'SWAP_ACCEPTED',
  'SWAP_DECLINED',
  'AVAILABILITY_SUBMITTED',
  'TIME_OFF_REQUESTED',
  'REQUEST_APPROVED',
  'REQUEST_REJECTED',
  'REQUEST_WITHDRAWN',
  'REQUEST_CLARIFICATION_REQUESTED',
  'TIME_OFF_CANCELLATION_REQUESTED',
  'TIME_OFF_CANCELLATION_APPROVED',
  'TIME_OFF_CANCELLATION_REJECTED',
  'SCHEDULE_CHANGED',
  // §9.3 Administrative audit events
  'INVITATION_CREATED',
  'INVITATION_RESENT',
  'INVITATION_ACCEPTED',
  'INVITATION_DECLINED',
  'INVITATION_CANCELLED',
  'MEMBER_PROFILE_CHANGED',
  'WORKPLACE_ACCESS_GRANTED',
  'WORKPLACE_ACCESS_REVOKED',
  'ROLE_CHANGED',
  'MANAGER_PERMISSIONS_UPDATED',
  'WORKPLACE_CREATED',
  'WORKPLACE_RENAMED',
  'WORKPLACE_DEACTIVATED',
  'WORKPLACE_ACTIVATED',
  'WORKPLACE_DEACTIVATION_DECISION_APPLIED',
  'STAFFING_REQUIREMENT_UPDATED',
  'MEMBER_SUSPENDED',
  'MEMBER_REINSTATED',
  'MEMBER_REMOVED',
  'DISPUTE_CREATED',
  'DISPUTE_REVIEWED',
  'MEMBER_ACTIVITY_HISTORY_RETRIEVED',
  'ACTIVITY_HISTORY_EXPORT_REQUESTED',
  'ACTIVITY_HISTORY_EXPORTED',
  // §9.4 PD-3.0-001 lifecycle & impact events
  'MEMBER_SUSPENSION_INITIATED',
  'MEMBER_REMOVAL_INITIATED',
  'MEMBER_IMPACT_PREVIEW_GENERATED',
  'FUTURE_SHIFT_DECISION_RECORDED',
  'FUTURE_SHIFT_TEMPORARILY_RETAINED',
  'FUTURE_SHIFT_UNASSIGNED',
  'FUTURE_SHIFT_REASSIGNED',
  'FUTURE_SHIFT_CANCELLED',
  'MEMBER_LIFECYCLE_OPERATION_FAILED',
  // Correction event
  'AUDIT_EVENT_CORRECTED',
] as const;

export type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];
export const AUDIT_EVENT_TYPE_SET = new Set<string>(AUDIT_EVENT_TYPES);

export interface AuditEventRecord {
  id: string;
  teamId: string;
  eventType: string;
  schemaVersion: number;
  occurredAt: string;
  recordedAt: string;
  visibility: AuditVisibility;
  actorUserId: string | null;
  actorMembershipId: string | null;
  actorRole: string | null;
  subjectUserId: string | null;
  subjectMembershipId: string | null;
  workplaceId: string | null;
  workplaceName: string | null;
  shiftId: string | null;
  resourceType: string | null;
  resourceId: string | null;
  outcome: AuditOutcome;
  reasonCode: string | null;
  reasonText: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  metadata: Record<string, unknown>;
  correlationId: string | null;
  requestId: string | null;
  idempotencyKey: string | null;
  correctsEventId: string | null;
}

export interface RecordAuditEventInput {
  teamId: string;
  eventType: AuditEventType | string;
  visibility?: AuditVisibility;
  actorUserId?: string | null;
  actorMembershipId?: string | null;
  actorRole?: string | null;
  subjectUserId?: string | null;
  subjectMembershipId?: string | null;
  workplaceId?: string | null;
  workplaceName?: string | null;
  shiftId?: string | null;
  resourceType?: string | null;
  resourceId?: string | null;
  outcome?: AuditOutcome;
  reasonCode?: string | null;
  reasonText?: string | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
  correlationId?: string | null;
  requestId?: string | null;
  idempotencyKey?: string | null;
  correctsEventId?: string | null;
  schemaVersion?: number;
}

export class AuditServiceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'AuditServiceError';
  }
}

const REDACTED_KEYS = new Set([
  'password',
  'password_hash',
  'passwordhash',
  'secret',
  'token',
  'rawtoken',
  'raw_token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'tokenhash',
  'token_hash',
  'authorization',
  'cookie',
  'apikey',
  'api_key',
  'privatekey',
  'private_key',
  'cvv',
  'cvv2',
  'cvc',
  'pin',
  'card',
  'card_number',
  'cardnumber',
  'pan',
  'maskedpan',
  'masked_pan',
  'otp',
  'verificationcode',
  'verification_code',
  'ssn',
  'social_security',
  'tax_id',
  'taxid',
  'bank_account',
  'bankaccount',
  'iban',
  'routing_number',
  'routingnumber',
  'passcode',
  'credential',
  'credentials',
  'bearer',
  'jwt',
  'session_id',
  'sessionid',
]);

/**
 * Recursively strips secret/credential/PII/sensitive-card keys from audit payloads (§8.3).
 */
export function sanitizeAuditPayload(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet()
): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);
    return value.slice(0, 100).map((item) => sanitizeAuditPayload(item, depth + 1, seen));
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (seen.has(obj)) return '[CIRCULAR]';
    seen.add(obj);
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(obj)) {
      const normalized = key.toLowerCase();
      if (
        REDACTED_KEYS.has(normalized) ||
        normalized.includes('password') ||
        normalized.includes('secret') ||
        normalized.includes('token') ||
        normalized.includes('credential') ||
        normalized.includes('private_key') ||
        normalized.includes('privatekey')
      ) {
        continue;
      }
      out[key] = sanitizeAuditPayload(val, depth + 1, seen);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 2000) {
    return `${value.slice(0, 2000)}...[TRUNCATED]`;
  }
  return value;
}

export function sanitizeJsonObject(
  input: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  return sanitizeAuditPayload(input) as Record<string, unknown>;
}

function mapAuditRow(row: any, opts: { personalProjection?: boolean } = {}): AuditEventRecord {
  const base: AuditEventRecord = {
    id: String(row.id),
    teamId: String(row.team_id),
    eventType: String(row.event_type),
    schemaVersion: Number(row.schema_version ?? 1),
    occurredAt: new Date(row.occurred_at).toISOString(),
    recordedAt: new Date(row.recorded_at).toISOString(),
    visibility: String(row.visibility) as AuditVisibility,
    actorUserId: row.actor_user_id ? String(row.actor_user_id) : null,
    actorMembershipId: row.actor_membership_id ? String(row.actor_membership_id) : null,
    actorRole: row.actor_role ? String(row.actor_role) : null,
    subjectUserId: row.subject_user_id ? String(row.subject_user_id) : null,
    subjectMembershipId: row.subject_membership_id ? String(row.subject_membership_id) : null,
    workplaceId: row.workplace_id ? String(row.workplace_id) : null,
    workplaceName: row.workplace_name ? String(row.workplace_name) : null,
    shiftId: row.shift_id ? String(row.shift_id) : null,
    resourceType: row.resource_type ? String(row.resource_type) : null,
    resourceId: row.resource_id ? String(row.resource_id) : null,
    outcome: String(row.outcome) as AuditOutcome,
    reasonCode: row.reason_code ? String(row.reason_code) : null,
    reasonText: row.reason_text ? String(row.reason_text) : null,
    before: row.before_json && typeof row.before_json === 'object' ? row.before_json : null,
    after: row.after_json && typeof row.after_json === 'object' ? row.after_json : null,
    metadata: row.metadata_json && typeof row.metadata_json === 'object' ? row.metadata_json : {},
    correlationId: row.correlation_id ? String(row.correlation_id) : null,
    requestId: row.request_id ? String(row.request_id) : null,
    idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
    correctsEventId: row.corrects_event_id ? String(row.corrects_event_id) : null,
  };

  if (opts.personalProjection) {
    // Personal read projection excludes internal request/idempotency tracing keys
    return {
      ...base,
      requestId: null,
      idempotencyKey: null,
    };
  }

  return base;
}

/**
 * Append a canonical immutable audit event inside the caller's tenant transaction.
 * Supports idempotent deduplication when idempotencyKey is provided.
 */
export async function recordAuditEvent(
  client: PoolClient,
  input: RecordAuditEventInput
): Promise<{ event: AuditEventRecord; idempotentReplay: boolean }> {
  const eventType = String(input.eventType || '').trim();
  if (!eventType || eventType.length > 80) {
    throw new AuditServiceError(400, 'INVALID_EVENT_TYPE', 'Audit event_type is required.');
  }

  const visibility: AuditVisibility = input.visibility || 'ADMIN_ONLY';
  if (!AUDIT_VISIBILITIES.includes(visibility)) {
    throw new AuditServiceError(400, 'INVALID_VISIBILITY', 'Unsupported audit visibility.');
  }

  const outcome: AuditOutcome = input.outcome || 'SUCCESS';
  if (!AUDIT_OUTCOMES.includes(outcome)) {
    throw new AuditServiceError(400, 'INVALID_OUTCOME', 'Unsupported audit outcome.');
  }

  const idempotencyKey = input.idempotencyKey ? input.idempotencyKey.trim() || null : null;
  const beforeJson = sanitizeJsonObject(input.before);
  const afterJson = sanitizeJsonObject(input.after);
  const metadataJson = sanitizeJsonObject(input.metadata) || {};

  const eventId = crypto.randomUUID();
  const res = await client.query(
    `INSERT INTO audit_events (
       id, team_id, event_type, schema_version, visibility,
       actor_user_id, actor_membership_id, actor_role,
       subject_user_id, subject_membership_id,
       workplace_id, workplace_name, shift_id,
       resource_type, resource_id,
       outcome, reason_code, reason_text,
       before_json, after_json, metadata_json,
       correlation_id, request_id, idempotency_key, corrects_event_id
     )
     VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8,
       $9, $10,
       $11, $12, $13,
       $14, $15,
       $16, $17, $18,
       $19::jsonb, $20::jsonb, $21::jsonb,
       $22, $23, $24, $25
     )
     ON CONFLICT (team_id, idempotency_key) WHERE idempotency_key IS NOT NULL
     DO NOTHING
     RETURNING *`,
    [
      eventId,
      input.teamId,
      eventType,
      input.schemaVersion ?? 1,
      visibility,
      input.actorUserId ?? null,
      input.actorMembershipId ?? null,
      input.actorRole ?? null,
      input.subjectUserId ?? null,
      input.subjectMembershipId ?? null,
      input.workplaceId ?? null,
      input.workplaceName ? input.workplaceName.trim() : null,
      input.shiftId ?? null,
      input.resourceType ?? null,
      input.resourceId ?? null,
      outcome,
      input.reasonCode ?? null,
      input.reasonText ?? null,
      beforeJson ? JSON.stringify(beforeJson) : null,
      afterJson ? JSON.stringify(afterJson) : null,
      JSON.stringify(metadataJson),
      input.correlationId ?? null,
      input.requestId ?? null,
      idempotencyKey,
      input.correctsEventId ?? null,
    ]
  );

  if ((res.rowCount ?? 0) === 1) {
    return { event: mapAuditRow(res.rows[0]), idempotentReplay: false };
  }

  if (idempotencyKey) {
    const existing = await client.query(
      `SELECT * FROM audit_events WHERE team_id = $1 AND idempotency_key = $2 LIMIT 1`,
      [input.teamId, idempotencyKey]
    );
    if ((existing.rowCount ?? 0) === 1) {
      if (String(existing.rows[0].event_type) !== eventType) {
        throw new AuditServiceError(
          409,
          'AUDIT_IDEMPOTENCY_CONFLICT',
          'Idempotency key was already used for a different audit event type.'
        );
      }
      return { event: mapAuditRow(existing.rows[0]), idempotentReplay: true };
    }
  }

  throw new AuditServiceError(500, 'AUDIT_WRITE_FAILED', 'Failed to persist immutable audit event.');
}

/**
 * Append a canonical immutable audit event inside an existing Kysely tenant transaction.
 * Shares exact validation, sanitization, and idempotency semantics with recordAuditEvent().
 */
export async function recordAuditEventInKysely(
  trx: Transaction<RotaDatabase>,
  input: RecordAuditEventInput
): Promise<{ event: AuditEventRecord; idempotentReplay: boolean }> {
  const eventType = String(input.eventType || '').trim();
  if (!eventType || eventType.length > 80) {
    throw new AuditServiceError(400, 'INVALID_EVENT_TYPE', 'Audit event_type is required.');
  }

  const visibility: AuditVisibility = input.visibility || 'ADMIN_ONLY';
  if (!AUDIT_VISIBILITIES.includes(visibility)) {
    throw new AuditServiceError(400, 'INVALID_VISIBILITY', 'Unsupported audit visibility.');
  }

  const outcome: AuditOutcome = input.outcome || 'SUCCESS';
  if (!AUDIT_OUTCOMES.includes(outcome)) {
    throw new AuditServiceError(400, 'INVALID_OUTCOME', 'Unsupported audit outcome.');
  }

  const idempotencyKey = input.idempotencyKey ? input.idempotencyKey.trim() || null : null;
  const beforeJson = sanitizeJsonObject(input.before);
  const afterJson = sanitizeJsonObject(input.after);
  const metadataJson = sanitizeJsonObject(input.metadata) || {};
  const eventId = crypto.randomUUID();

  const inserted = await sql<any>`
    INSERT INTO audit_events (
      id, team_id, event_type, schema_version, visibility,
      actor_user_id, actor_membership_id, actor_role,
      subject_user_id, subject_membership_id,
      workplace_id, workplace_name, shift_id,
      resource_type, resource_id,
      outcome, reason_code, reason_text,
      before_json, after_json, metadata_json,
      correlation_id, request_id, idempotency_key, corrects_event_id
    )
    VALUES (
      ${eventId}, ${input.teamId}, ${eventType}, ${input.schemaVersion ?? 1}, ${visibility},
      ${input.actorUserId ?? null}, ${input.actorMembershipId ?? null}, ${input.actorRole ?? null},
      ${input.subjectUserId ?? null}, ${input.subjectMembershipId ?? null},
      ${input.workplaceId ?? null}, ${input.workplaceName ? input.workplaceName.trim() : null}, ${input.shiftId ?? null},
      ${input.resourceType ?? null}, ${input.resourceId ?? null},
      ${outcome}, ${input.reasonCode ?? null}, ${input.reasonText ?? null},
      ${beforeJson ? JSON.stringify(beforeJson) : null}::jsonb,
      ${afterJson ? JSON.stringify(afterJson) : null}::jsonb,
      ${JSON.stringify(metadataJson)}::jsonb,
      ${input.correlationId ?? null}, ${input.requestId ?? null}, ${idempotencyKey}, ${input.correctsEventId ?? null}
    )
    ON CONFLICT (team_id, idempotency_key) WHERE idempotency_key IS NOT NULL
    DO NOTHING
    RETURNING *
  `.execute(trx);

  if (inserted.rows.length === 1) {
    return { event: mapAuditRow(inserted.rows[0]), idempotentReplay: false };
  }

  if (idempotencyKey) {
    const existing = await sql<any>`
      SELECT * FROM audit_events WHERE team_id = ${input.teamId} AND idempotency_key = ${idempotencyKey} LIMIT 1
    `.execute(trx);
    if (existing.rows.length === 1) {
      if (String(existing.rows[0].event_type) !== eventType) {
        throw new AuditServiceError(
          409,
          'AUDIT_IDEMPOTENCY_CONFLICT',
          'Idempotency key was already used for a different audit event type.'
        );
      }
      return { event: mapAuditRow(existing.rows[0]), idempotentReplay: true };
    }
  }

  throw new AuditServiceError(500, 'AUDIT_WRITE_FAILED', 'Failed to persist immutable audit event.');
}

/**
 * Append a superseding/correcting audit event without mutating the original (§8.3).
 */
export async function recordAuditCorrection(
  client: PoolClient,
  input: Omit<RecordAuditEventInput, 'correctsEventId'> & { correctsEventId: string }
): Promise<{ event: AuditEventRecord; idempotentReplay: boolean }> {
  const targetId = String(input.correctsEventId || '').trim();
  if (!targetId) {
    throw new AuditServiceError(400, 'INVALID_CORRECTION_TARGET', 'correctsEventId is required.');
  }

  const orig = await client.query(
    `SELECT id, team_id, event_type, visibility, subject_user_id, subject_membership_id,
            workplace_id, workplace_name, shift_id, resource_type, resource_id
     FROM audit_events
     WHERE id = $1 AND team_id = $2
     LIMIT 1`,
    [targetId, input.teamId]
  );
  if ((orig.rowCount ?? 0) === 0) {
    throw new AuditServiceError(404, 'AUDIT_EVENT_NOT_FOUND', 'Original audit event not found in this organisation.');
  }

  const row = orig.rows[0];
  return recordAuditEvent(client, {
    ...input,
    eventType: input.eventType || 'AUDIT_EVENT_CORRECTED',
    visibility: input.visibility || (String(row.visibility) as AuditVisibility),
    subjectUserId: input.subjectUserId ?? (row.subject_user_id ? String(row.subject_user_id) : null),
    subjectMembershipId:
      input.subjectMembershipId ?? (row.subject_membership_id ? String(row.subject_membership_id) : null),
    workplaceId: input.workplaceId ?? (row.workplace_id ? String(row.workplace_id) : null),
    workplaceName: input.workplaceName ?? (row.workplace_name ? String(row.workplace_name) : null),
    shiftId: input.shiftId ?? (row.shift_id ? String(row.shift_id) : null),
    resourceType: input.resourceType ?? (row.resource_type ? String(row.resource_type) : null),
    resourceId: input.resourceId ?? (row.resource_id ? String(row.resource_id) : null),
    correctsEventId: targetId,
  });
}

export interface AuditQueryFilters {
  from?: string;
  to?: string;
  preset?: AuditDatePreset;
  types?: string[];
  workplaceId?: string;
  workplaceName?: string;
  allowedWorkplaceNames?: string[]; // Non-org-wide manager branch constraint
  shiftId?: string;
  outcome?: AuditOutcome;
  subjectUserId?: string;
  actorUserId?: string;
  cursor?: string;
  limit?: number;
}

export interface AuditPageResult {
  events: AuditEventRecord[];
  nextCursor: string | null;
  hasMore: boolean;
  appliedRange: { from: string | null; to: string | null; preset: AuditDatePreset | null };
}

export function encodeAuditCursor(occurredAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ occurredAt, id }), 'utf8').toString('base64url');
}

export function decodeAuditCursor(cursor: string): { occurredAt: string; id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      parsed &&
      typeof parsed.occurredAt === 'string' &&
      !Number.isNaN(Date.parse(parsed.occurredAt)) &&
      typeof parsed.id === 'string' &&
      parsed.id.length > 0
    ) {
      return { occurredAt: parsed.occurredAt, id: parsed.id };
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveDateRange(filters: {
  from?: string;
  to?: string;
  preset?: AuditDatePreset;
}): { from: string | null; to: string | null; preset: AuditDatePreset | null } {
  if (filters.preset) {
    const now = new Date();
    const utcDay = now.getUTCDay();
    const daysSinceMonday = utcDay === 0 ? 6 : utcDay - 1;
    const startOfThisWeek = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysSinceMonday, 0, 0, 0, 0)
    );

    if (filters.preset === 'this_week') {
      return { from: startOfThisWeek.toISOString(), to: now.toISOString(), preset: 'this_week' };
    }
    if (filters.preset === 'last_week') {
      const start = new Date(startOfThisWeek.getTime() - 7 * 86400_000);
      const end = new Date(startOfThisWeek.getTime() - 1);
      return { from: start.toISOString(), to: end.toISOString(), preset: 'last_week' };
    }
    if (filters.preset === 'this_month') {
      const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
      return { from: start.toISOString(), to: now.toISOString(), preset: 'this_month' };
    }
    if (filters.preset === 'last_month') {
      const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1, 0, 0, 0, 0));
      const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0) - 1);
      return { from: start.toISOString(), to: end.toISOString(), preset: 'last_month' };
    }
  }

  let fromIso: string | null = null;
  let toIso: string | null = null;
  if (filters.from) {
    const d = new Date(filters.from);
    if (Number.isNaN(d.getTime())) {
      throw new AuditServiceError(400, 'INVALID_DATE_RANGE', 'Invalid "from" timestamp.');
    }
    fromIso = d.toISOString();
  }
  if (filters.to) {
    const d = new Date(filters.to);
    if (Number.isNaN(d.getTime())) {
      throw new AuditServiceError(400, 'INVALID_DATE_RANGE', 'Invalid "to" timestamp.');
    }
    toIso = d.toISOString();
  }
  if (fromIso && toIso && fromIso > toIso) {
    throw new AuditServiceError(400, 'INVALID_DATE_RANGE', '"from" must be earlier than or equal to "to".');
  }
  return { from: fromIso, to: toIso, preset: null };
}

async function queryAuditEvents(
  client: PoolClient,
  teamId: string,
  visibilities: readonly AuditVisibility[],
  filters: AuditQueryFilters,
  opts: { personalUserId?: string; personalProjection?: boolean } = {}
): Promise<AuditPageResult> {
  const limit = Math.min(Math.max(Number(filters.limit || 25), 1), 100);
  const range = resolveDateRange({ from: filters.from, to: filters.to, preset: filters.preset });

  const params: unknown[] = [teamId, Array.from(visibilities)];
  const where: string[] = ['team_id = $1', 'visibility = ANY($2::varchar[])'];

  if (opts.personalUserId) {
    params.push(opts.personalUserId);
    where.push(`(subject_user_id = $${params.length} OR (subject_user_id IS NULL AND actor_user_id = $${params.length}))`);
  }
  if (filters.subjectUserId) {
    params.push(filters.subjectUserId);
    where.push(`subject_user_id = $${params.length}`);
  }
  if (filters.actorUserId) {
    params.push(filters.actorUserId);
    where.push(`actor_user_id = $${params.length}`);
  }
  if (range.from) {
    params.push(range.from);
    where.push(`occurred_at >= $${params.length}::timestamptz`);
  }
  if (range.to) {
    params.push(range.to);
    where.push(`occurred_at <= $${params.length}::timestamptz`);
  }
  if (filters.types && filters.types.length > 0) {
    const cleanTypes = Array.from(new Set(filters.types.map((t) => String(t).trim()).filter(Boolean)));
    if (cleanTypes.length > 0) {
      params.push(cleanTypes);
      where.push(`event_type = ANY($${params.length}::varchar[])`);
    }
  }
  if (filters.workplaceId) {
    params.push(filters.workplaceId.trim());
    where.push(`workplace_id = $${params.length}`);
  }
  if (filters.workplaceName) {
    params.push(filters.workplaceName.trim().toLowerCase());
    where.push(`LOWER(btrim(COALESCE(workplace_name, ''))) = $${params.length}`);
  }
  if (filters.allowedWorkplaceNames) {
    const normalized = filters.allowedWorkplaceNames.map((b) => b.trim().toLowerCase()).filter(Boolean);
    if (normalized.length === 0) {
      return { events: [], nextCursor: null, hasMore: false, appliedRange: range };
    }
    params.push(normalized);
    where.push(`LOWER(btrim(COALESCE(workplace_name, ''))) = ANY($${params.length}::text[])`);
  }
  if (filters.shiftId) {
    params.push(filters.shiftId.trim());
    where.push(`shift_id = $${params.length}`);
  }
  if (filters.outcome) {
    if (!AUDIT_OUTCOMES.includes(filters.outcome)) {
      throw new AuditServiceError(400, 'INVALID_OUTCOME', 'Unsupported outcome filter.');
    }
    params.push(filters.outcome);
    where.push(`outcome = $${params.length}`);
  }
  if (filters.cursor) {
    const decoded = decodeAuditCursor(filters.cursor);
    if (!decoded) {
      throw new AuditServiceError(400, 'INVALID_CURSOR', 'Invalid pagination cursor.');
    }
    params.push(decoded.occurredAt, decoded.id);
    const tsParam = params.length - 1;
    const idParam = params.length;
    where.push(`(occurred_at < $${tsParam}::timestamptz OR (occurred_at = $${tsParam}::timestamptz AND id < $${idParam}))`);
  }

  params.push(limit + 1);
  const res = await client.query(
    `SELECT *
     FROM audit_events
     WHERE ${where.join(' AND ')}
     ORDER BY occurred_at DESC, id DESC
     LIMIT $${params.length}`,
    params
  );

  const hasMore = res.rows.length > limit;
  const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows;
  const events = pageRows.map((row) => mapAuditRow(row, { personalProjection: opts.personalProjection }));
  const last = events[events.length - 1];
  const nextCursor = hasMore && last ? encodeAuditCursor(last.occurredAt, last.id) : null;

  return { events, nextCursor, hasMore, appliedRange: range };
}

/**
 * Employee personal history read model (§8.2 / §13.4).
 */
export async function listPersonalActivityHistory(
  client: PoolClient,
  teamId: string,
  userId: string,
  filters: AuditQueryFilters
): Promise<AuditPageResult> {
  return queryAuditEvents(
    client,
    teamId,
    ['PERSONAL_AND_ADMIN', 'PERSONAL_ONLY'],
    filters,
    { personalUserId: userId, personalProjection: true }
  );
}

/**
 * Manager/Owner scoped member personal activity investigation (§10.2).
 * Atomically records MEMBER_ACTIVITY_HISTORY_RETRIEVED in the same transaction.
 */
export async function listMemberActivityHistoryForManager(
  client: PoolClient,
  params: {
    teamId: string;
    actorUserId: string;
    actorMembershipId?: string;
    actorRole: 'OWNER' | 'MANAGER';
    targetUserId: string;
    targetMembershipId?: string;
    targetWorkplaceName?: string | null;
    requestId?: string | null;
    filters: AuditQueryFilters;
  }
): Promise<AuditPageResult & { retrievalAuditEventId: string }> {
  const page = await queryAuditEvents(
    client,
    params.teamId,
    ['PERSONAL_AND_ADMIN', 'PERSONAL_ONLY'],
    { ...params.filters, subjectUserId: params.targetUserId },
    { personalProjection: false }
  );

  const { event } = await recordAuditEvent(client, {
    teamId: params.teamId,
    eventType: 'MEMBER_ACTIVITY_HISTORY_RETRIEVED',
    visibility: 'ADMIN_ONLY',
    actorUserId: params.actorUserId,
    actorMembershipId: params.actorMembershipId ?? null,
    actorRole: params.actorRole,
    subjectUserId: params.targetUserId,
    subjectMembershipId: params.targetMembershipId ?? null,
    workplaceName: params.targetWorkplaceName ?? null,
    resourceType: 'member_activity_history',
    resourceId: params.targetUserId,
    outcome: 'INFO',
    requestId: params.requestId ?? null,
    metadata: {
      returnedCount: page.events.length,
      filters: {
        from: page.appliedRange.from,
        to: page.appliedRange.to,
        preset: page.appliedRange.preset,
        types: params.filters.types || null,
        workplaceId: params.filters.workplaceId || null,
        shiftId: params.filters.shiftId || null,
        outcome: params.filters.outcome || null,
      },
    },
  });

  return { ...page, retrievalAuditEventId: event.id };
}

/**
 * Administrative audit event stream (§8.2 / §13.4).
 */
export async function listAdminAuditEvents(
  client: PoolClient,
  teamId: string,
  filters: AuditQueryFilters
): Promise<AuditPageResult> {
  return queryAuditEvents(
    client,
    teamId,
    ['PERSONAL_AND_ADMIN', 'ADMIN_ONLY'],
    filters,
    { personalProjection: false }
  );
}

/**
 * Bounded full-range query for asynchronous audit history exports.
 * Reuses identical tenant, visibility, date-range, and workplace-scope rules.
 */
export async function queryAuditEventsForExport(
  client: PoolClient,
  teamId: string,
  visibilities: readonly AuditVisibility[],
  filters: AuditQueryFilters,
  maxRows = 5000
): Promise<{
  events: AuditEventRecord[];
  truncated: boolean;
  appliedRange: { from: string | null; to: string | null; preset: AuditDatePreset | null };
}> {
  const safeMax = Math.min(Math.max(Number(maxRows || 5000), 1), 10000);
  const collected: AuditEventRecord[] = [];
  let cursor: string | undefined = undefined;
  let appliedRange: { from: string | null; to: string | null; preset: AuditDatePreset | null } = {
    from: null,
    to: null,
    preset: null,
  };
  let truncated = false;

  while (collected.length < safeMax) {
    const remaining = safeMax - collected.length;
    const pageLimit = Math.min(100, remaining);
    const page = await queryAuditEvents(
      client,
      teamId,
      visibilities,
      { ...filters, cursor, limit: pageLimit },
      { personalProjection: false }
    );
    appliedRange = page.appliedRange;
    collected.push(...page.events);
    if (!page.hasMore || !page.nextCursor) {
      break;
    }
    if (collected.length >= safeMax) {
      truncated = true;
      break;
    }
    cursor = page.nextCursor;
  }

  return { events: collected, truncated, appliedRange };
}
