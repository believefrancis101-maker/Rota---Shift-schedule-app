import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { Pool, PoolClient } from 'pg';
import { primaryPool, withTenantPgClient } from '../../config/db.js';
import {
  assertBranchAccess,
  authorizeActiveOrgMembership,
  canAccessBranch,
  normalizeBranchList,
  toAuthorizationHttpFailure,
  type WorkplaceScope,
} from '../auth/authorization.js';
import {
  AUDIT_OUTCOMES,
  AuditServiceError,
  queryAuditEventsForExport,
  recordAuditEvent,
  resolveDateRange,
  sanitizeJsonObject,
  type AuditDatePreset,
  type AuditEventRecord,
  type AuditOutcome,
  type AuditQueryFilters,
} from './auditService.js';

export type AuditExportFormat = 'CSV' | 'PDF';
export type AuditExportScope = 'ADMIN_AUDIT' | 'MEMBER_HISTORY';
export type AuditExportStatus = 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'EXPIRED';

export const AUDIT_EXPORT_FORMATS: readonly AuditExportFormat[] = ['CSV', 'PDF'];
export const AUDIT_EXPORT_SCOPES: readonly AuditExportScope[] = ['ADMIN_AUDIT', 'MEMBER_HISTORY'];

export const DEFAULT_EXPORT_RETENTION_HOURS = 24;
export const DEFAULT_MAX_EXPORT_ROWS = 5000;
export const DEFAULT_EXPORT_RETRY_DELAY_MS = 15_000;
export const DEFAULT_STALE_LOCK_MS = 10 * 60 * 1000;

export interface AuditExportFilters {
  from?: string;
  to?: string;
  preset?: AuditDatePreset;
  types?: string[];
  workplaceId?: string;
  workplaceName?: string;
  shiftId?: string;
  outcome?: AuditOutcome;
  subjectUserId?: string;
  actorUserId?: string;
}

export interface AuditExportJobSummary {
  id: string;
  teamId: string;
  requestedByUserId: string;
  requestedByRole: string;
  exportScope: AuditExportScope;
  targetUserId: string | null;
  format: AuditExportFormat;
  status: AuditExportStatus;
  filters: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
  rowCount: number | null;
  fileName: string | null;
  contentType: string | null;
  fileSizeBytes: number | null;
  fileSha256: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  failedAt: string | null;
  expiresAt: string | null;
  purgedAt: string | null;
  updatedAt: string;
}

export interface CreateAuditExportJobInput {
  teamId: string;
  actorUserId: string;
  exportScope: AuditExportScope;
  targetUserId?: string | null;
  format: string;
  filters?: AuditExportFilters;
  idempotencyKey?: string;
  correlationId?: string | null;
  requestId?: string | null;
  maxAttempts?: number;
}

export interface AuditExportWorkerOptions {
  workerId?: string;
  storageDir?: string;
  retentionHours?: number;
  retryDelayMs?: number;
  staleLockMs?: number;
  maxRows?: number;
  writeFileImpl?: (targetPath: string, data: Buffer) => Promise<void>;
}

export interface ProcessNextExportResult {
  processed: boolean;
  jobId?: string;
  teamId?: string;
  status?: AuditExportStatus;
  duplicateSkipped?: boolean;
  retrying?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

export class AuditExportNonRecoverableError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'AuditExportNonRecoverableError';
  }
}

export function resolveExportStorageDir(overrideDir?: string): string {
  const configured = overrideDir || process.env.AUDIT_EXPORT_DIR;
  if (configured && configured.trim()) {
    return path.resolve(configured.trim());
  }
  return path.resolve(os.tmpdir(), 'rota-audit-exports');
}

function normalizeIdempotencyKey(actorUserId: string, rawKey?: string): string | null {
  const clean = rawKey?.trim();
  if (!clean) return null;
  const scoped = `audit_export:${actorUserId}:${clean}`;
  if (scoped.length <= 120) return scoped;
  const hash = crypto.createHash('sha256').update(scoped, 'utf8').digest('hex');
  return `audit_export:${hash}`;
}

function mapExportJobRow(row: any): AuditExportJobSummary {
  return {
    id: String(row.id),
    teamId: String(row.team_id),
    requestedByUserId: String(row.requested_by_user_id),
    requestedByRole: String(row.requested_by_role),
    exportScope: String(row.export_scope) as AuditExportScope,
    targetUserId: row.target_user_id ? String(row.target_user_id) : null,
    format: String(row.format) as AuditExportFormat,
    status: String(row.status) as AuditExportStatus,
    filters: (row.filters_json && typeof row.filters_json === 'object' ? row.filters_json : {}) as Record<
      string,
      unknown
    >,
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? 3),
    rowCount: row.row_count === null || row.row_count === undefined ? null : Number(row.row_count),
    fileName: row.file_name ? String(row.file_name) : null,
    contentType: row.content_type ? String(row.content_type) : null,
    fileSizeBytes:
      row.file_size_bytes === null || row.file_size_bytes === undefined ? null : Number(row.file_size_bytes),
    fileSha256: row.file_sha256 ? String(row.file_sha256) : null,
    errorCode: row.error_code ? String(row.error_code) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    createdAt: new Date(row.created_at).toISOString(),
    startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
    completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
    failedAt: row.failed_at ? new Date(row.failed_at).toISOString() : null,
    expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    purgedAt: row.purged_at ? new Date(row.purged_at).toISOString() : null,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function isMemberVisibleToScope(
  actorScope: WorkplaceScope,
  targetAssignedBranch: string | null,
  targetAuthorizedBranches: string[] | null
): boolean {
  if (actorScope.isOrgWide) return true;
  const targetBranches = normalizeBranchList(targetAssignedBranch, targetAuthorizedBranches);
  if (targetBranches.length === 0) return false;
  return targetBranches.some((b) => canAccessBranch(actorScope, b));
}

async function assertExportFiltersWithinScope(
  client: PoolClient,
  teamId: string,
  scope: WorkplaceScope,
  filters: AuditExportFilters
): Promise<void> {
  if (scope.isOrgWide) return;
  if (filters.workplaceName) {
    const denial = assertBranchAccess(scope, filters.workplaceName, { resourceLabel: 'workplace filter' });
    if (denial) {
      throw new AuditServiceError(denial.status, denial.code, denial.error, denial.details);
    }
  }
  if (filters.workplaceId) {
    const wpRes = await client.query<{ name: string }>(
      `SELECT name FROM workplaces WHERE id = $1 AND team_id = $2 LIMIT 1`,
      [filters.workplaceId, teamId]
    );
    if ((wpRes.rowCount ?? 0) === 0 || !canAccessBranch(scope, wpRes.rows[0].name)) {
      throw new AuditServiceError(
        403,
        'WORKPLACE_FORBIDDEN',
        'You do not have workplace scope to export this workplace.'
      );
    }
  }
}

function validateAndNormalizeExportFilters(raw?: AuditExportFilters): {
  normalized: AuditExportFilters;
  resolvedRange: { from: string | null; to: string | null; preset: AuditDatePreset | null };
} {
  const f = raw || {};
  const DATE_PRESETS = new Set<AuditDatePreset>(['this_week', 'last_week', 'this_month', 'last_month']);
  let preset: AuditDatePreset | undefined;
  if (f.preset !== undefined && f.preset !== null && String(f.preset).trim() !== '') {
    const cleanPreset = String(f.preset).trim().toLowerCase() as AuditDatePreset;
    if (!DATE_PRESETS.has(cleanPreset)) {
      throw new AuditServiceError(
        400,
        'INVALID_PRESET',
        'preset must be one of this_week, last_week, this_month, last_month.'
      );
    }
    preset = cleanPreset;
  }

  let outcome: AuditOutcome | undefined;
  if (f.outcome !== undefined && f.outcome !== null && String(f.outcome).trim() !== '') {
    const cleanOutcome = String(f.outcome).trim().toUpperCase() as AuditOutcome;
    if (!AUDIT_OUTCOMES.includes(cleanOutcome)) {
      throw new AuditServiceError(400, 'INVALID_OUTCOME', 'Unsupported outcome filter.');
    }
    outcome = cleanOutcome;
  }

  const types = Array.isArray(f.types)
    ? Array.from(new Set(f.types.map((t) => String(t || '').trim()).filter(Boolean)))
    : undefined;
  if (types && types.length > 50) {
    throw new AuditServiceError(400, 'INVALID_FILTERS', 'Too many event types specified (max 50).');
  }

  const from = typeof f.from === 'string' && f.from.trim() ? f.from.trim() : undefined;
  const to = typeof f.to === 'string' && f.to.trim() ? f.to.trim() : undefined;
  const resolvedRange = resolveDateRange({ from, to, preset });

  const normalized: AuditExportFilters = {
    ...(resolvedRange.from ? { from: resolvedRange.from } : {}),
    ...(resolvedRange.to ? { to: resolvedRange.to } : {}),
    ...(resolvedRange.preset ? { preset: resolvedRange.preset } : {}),
    ...(types && types.length > 0 ? { types } : {}),
    ...(typeof f.workplaceId === 'string' && f.workplaceId.trim() ? { workplaceId: f.workplaceId.trim() } : {}),
    ...(typeof f.workplaceName === 'string' && f.workplaceName.trim()
      ? { workplaceName: f.workplaceName.trim() }
      : {}),
    ...(typeof f.shiftId === 'string' && f.shiftId.trim() ? { shiftId: f.shiftId.trim() } : {}),
    ...(outcome ? { outcome } : {}),
    ...(typeof f.subjectUserId === 'string' && f.subjectUserId.trim()
      ? { subjectUserId: f.subjectUserId.trim() }
      : {}),
    ...(typeof f.actorUserId === 'string' && f.actorUserId.trim() ? { actorUserId: f.actorUserId.trim() } : {}),
  };

  return { normalized, resolvedRange };
}

/**
 * Formula-injection safe RFC 4180 CSV escaping.
 * Prefixes leading formula triggers (=, +, -, @, TAB, CR) with a single quote.
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = typeof value === 'string' ? value : JSON.stringify(value);
  const trimmedStart = str.replace(/^[\s\u0000-\u001F]+/, '');
  if (
    /^[=+\-@]/.test(str) ||
    /^[\t\r]/.test(str) ||
    (trimmedStart.length > 0 && /^[=+\-@]/.test(trimmedStart))
  ) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export const CSV_EXPORT_COLUMNS = [
  'id',
  'occurred_at',
  'recorded_at',
  'event_type',
  'visibility',
  'outcome',
  'actor_user_id',
  'actor_role',
  'subject_user_id',
  'workplace_id',
  'workplace_name',
  'shift_id',
  'resource_type',
  'resource_id',
  'reason_code',
  'reason_text',
  'before_json',
  'after_json',
  'metadata_json',
  'correlation_id',
  'request_id',
  'corrects_event_id',
] as const;

export function formatAuditEventsCsv(events: readonly AuditEventRecord[]): Buffer {
  const lines: string[] = [CSV_EXPORT_COLUMNS.join(',')];
  for (const ev of events) {
    const safeBefore = sanitizeJsonObject(ev.before);
    const safeAfter = sanitizeJsonObject(ev.after);
    const safeMeta = sanitizeJsonObject(ev.metadata) || {};
    const cells = [
      ev.id,
      ev.occurredAt,
      ev.recordedAt,
      ev.eventType,
      ev.visibility,
      ev.outcome,
      ev.actorUserId ?? '',
      ev.actorRole ?? '',
      ev.subjectUserId ?? '',
      ev.workplaceId ?? '',
      ev.workplaceName ?? '',
      ev.shiftId ?? '',
      ev.resourceType ?? '',
      ev.resourceId ?? '',
      ev.reasonCode ?? '',
      ev.reasonText ?? '',
      safeBefore ? JSON.stringify(safeBefore) : '',
      safeAfter ? JSON.stringify(safeAfter) : '',
      JSON.stringify(safeMeta),
      ev.correlationId ?? '',
      ev.requestId ?? '',
      ev.correctsEventId ?? '',
    ];
    lines.push(cells.map(escapeCsvCell).join(','));
  }
  return Buffer.from(lines.join('\r\n') + '\r\n', 'utf8');
}

function escapePdfText(input: string): string {
  // Keep printable ASCII 0x20..0x7E and escape PDF literal string delimiters.
  const ascii = input.replace(/[^\x20-\x7E]/g, '?');
  return ascii.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function truncateLine(input: string, maxLen: number): string {
  if (input.length <= maxLen) return input;
  return `${input.slice(0, Math.max(0, maxLen - 3))}...`;
}

/**
 * Pure-Node valid PDF 1.4 generator for audit history exports (zero external binary deps).
 */
export function formatAuditEventsPdf(
  events: readonly AuditEventRecord[],
  meta: {
    teamId: string;
    exportJobId: string;
    exportScope: AuditExportScope;
    targetUserId?: string | null;
    generatedAt: string;
    appliedRange?: { from: string | null; to: string | null; preset: AuditDatePreset | null };
    truncated?: boolean;
  }
): Buffer {
  const headerLines = [
    `Rota Immutable Audit History Export (${meta.exportScope})`,
    `Export ID: ${meta.exportJobId} | Org ID: ${meta.teamId}`,
    `Generated: ${meta.generatedAt} | Total Events: ${events.length}${meta.truncated ? ' (capped)' : ''}`,
    `Date Range: ${meta.appliedRange?.from || 'ALL'} to ${meta.appliedRange?.to || 'ALL'}${
      meta.targetUserId ? ` | Target Member: ${meta.targetUserId}` : ''
    }`,
    '----------------------------------------------------------------------------------------------------',
  ];

  const bodyLines: string[] = [];
  if (events.length === 0) {
    bodyLines.push('No audit events matched the authorised export scope and filters.');
  } else {
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      const safeMeta = sanitizeJsonObject(ev.metadata) || {};
      const line1 = `${i + 1}. [${ev.occurredAt}] ${ev.eventType} (${ev.outcome}) | vis=${ev.visibility}`;
      const line2 = `   actor=${ev.actorUserId || '-'} (${ev.actorRole || '-'}) subject=${
        ev.subjectUserId || '-'
      } wp=${ev.workplaceName || '-'} shift=${ev.shiftId || '-'}`;
      const detailParts: string[] = [];
      if (ev.resourceType || ev.resourceId) {
        detailParts.push(`res=${ev.resourceType || ''}:${ev.resourceId || ''}`);
      }
      if (ev.reasonCode) detailParts.push(`reason=${ev.reasonCode}`);
      if (ev.reasonText) detailParts.push(`note=${ev.reasonText}`);
      if (Object.keys(safeMeta).length > 0) {
        detailParts.push(`meta=${JSON.stringify(safeMeta)}`);
      }
      bodyLines.push(truncateLine(line1, 108));
      bodyLines.push(truncateLine(line2, 108));
      if (detailParts.length > 0) {
        bodyLines.push(truncateLine(`   ${detailParts.join(' | ')}`, 108));
      }
    }
  }

  const linesPerPage = 48;
  const pages: string[][] = [];
  for (let i = 0; i < bodyLines.length; i += linesPerPage) {
    pages.push(bodyLines.slice(i, i + linesPerPage));
  }
  if (pages.length === 0) pages.push([]);

  // PDF Object layout:
  // 1: Catalog
  // 2: Pages
  // 3: Font (Courier)
  // For page idx p (0..N-1):
  //   pageObj = 4 + p * 2
  //   contentObj = 5 + p * 2
  const objects: string[] = [];
  const pageObjNums: number[] = [];

  for (let p = 0; p < pages.length; p += 1) {
    pageObjNums.push(4 + p * 2);
  }

  objects.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${
      pageObjNums.length
    } >>\nendobj\n`
  );
  objects.push(`3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n`);

  for (let p = 0; p < pages.length; p += 1) {
    const pageObjNum = 4 + p * 2;
    const contentObjNum = 5 + p * 2;
    const pageLines = [
      ...headerLines,
      ...pages[p],
      '----------------------------------------------------------------------------------------------------',
      `Page ${p + 1} of ${pages.length}`,
    ];

    const streamCommands: string[] = ['BT', '/F1 8 Tf', '36 760 Td', '13 TL'];
    for (let li = 0; li < pageLines.length; li += 1) {
      const escaped = escapePdfText(pageLines[li]);
      if (li === 0) {
        streamCommands.push(`(${escaped}) Tj`);
      } else {
        streamCommands.push(`T* (${escaped}) Tj`);
      }
    }
    streamCommands.push('ET');
    const streamBody = streamCommands.join('\n') + '\n';
    const streamLen = Buffer.byteLength(streamBody, 'utf8');

    objects.push(
      `${pageObjNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjNum} 0 R >>\nendobj\n`
    );
    objects.push(
      `${contentObjNum} 0 obj\n<< /Length ${streamLen} >>\nstream\n${streamBody}endstream\nendobj\n`
    );
  }

  const header = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const chunks: Buffer[] = [Buffer.from(header, 'binary')];
  const offsets: number[] = [0];
  let bytePos = chunks[0].length;

  for (const obj of objects) {
    offsets.push(bytePos);
    const buf = Buffer.from(obj, 'utf8');
    chunks.push(buf);
    bytePos += buf.length;
  }

  const xrefStart = bytePos;
  const xrefLines: string[] = [`xref`, `0 ${objects.length + 1}`, `0000000000 65535 f `];
  for (let i = 1; i < offsets.length; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n `);
  }
  xrefLines.push(`trailer`);
  xrefLines.push(`<< /Size ${objects.length + 1} /Root 1 0 R >>`);
  xrefLines.push(`startxref`);
  xrefLines.push(`${xrefStart}`);
  xrefLines.push(`%%EOF\n`);

  chunks.push(Buffer.from(xrefLines.join('\n'), 'utf8'));
  return Buffer.concat(chunks);
}

/**
 * Create a new asynchronous audit export job, enqueue dispatch work, and record
 * ACTIVITY_HISTORY_EXPORT_REQUESTED atomically in a single tenant transaction.
 */
export async function createAuditExportJob(
  input: CreateAuditExportJobInput,
  pool: Pool = primaryPool
): Promise<{ job: AuditExportJobSummary; idempotentReplay: boolean }> {
  const cleanFormat = String(input.format || '').trim().toUpperCase();
  if (!AUDIT_EXPORT_FORMATS.includes(cleanFormat as AuditExportFormat)) {
    throw new AuditServiceError(
      400,
      'INVALID_EXPORT_FORMAT',
      'Unsupported export format. Supported formats are CSV and PDF.'
    );
  }
  const format = cleanFormat as AuditExportFormat;

  const cleanScope = String(input.exportScope || '').trim().toUpperCase();
  if (!AUDIT_EXPORT_SCOPES.includes(cleanScope as AuditExportScope)) {
    throw new AuditServiceError(
      400,
      'INVALID_EXPORT_SCOPE',
      'exportScope must be ADMIN_AUDIT or MEMBER_HISTORY.'
    );
  }
  const exportScope = cleanScope as AuditExportScope;

  const targetUserId = input.targetUserId ? String(input.targetUserId).trim() : null;
  if (exportScope === 'MEMBER_HISTORY' && !targetUserId) {
    throw new AuditServiceError(400, 'TARGET_USER_REQUIRED', 'targetUserId is required for MEMBER_HISTORY exports.');
  }
  if (exportScope === 'ADMIN_AUDIT' && targetUserId) {
    throw new AuditServiceError(
      400,
      'TARGET_USER_NOT_ALLOWED',
      'targetUserId is only valid for MEMBER_HISTORY exports; use filters.subjectUserId for ADMIN_AUDIT.'
    );
  }

  const { normalized: normalizedFilters } = validateAndNormalizeExportFilters(input.filters);
  const maxAttempts = Math.min(Math.max(Number(input.maxAttempts ?? 3), 1), 10);
  const scopedIdempotencyKey = normalizeIdempotencyKey(input.actorUserId, input.idempotencyKey);

  return withTenantPgClient(
    input.teamId,
    async (client) => {
      const authz = await authorizeActiveOrgMembership(client, input.teamId, input.actorUserId, {
        allowedRoles: ['OWNER', 'MANAGER'],
        requiredPermissions: ['REPORTS.EXPORT'],
      });
      if (!authz.ok) {
        const failure = toAuthorizationHttpFailure(authz);
        throw new AuditServiceError(authz.status, failure.code, failure.error, failure.details);
      }

      if (!authz.value.isOrgWide && authz.value.authorizedBranches.length === 0) {
        throw new AuditServiceError(
          403,
          'WORKPLACE_FORBIDDEN',
          'Manager has no authorized workplaces configured for history export.'
        );
      }

      await assertExportFiltersWithinScope(client, input.teamId, authz.value, normalizedFilters);

      let targetMembershipBranch: string | null = null;
      if (exportScope === 'MEMBER_HISTORY' && targetUserId) {
        const targetRes = await client.query<{
          id: string;
          assigned_branch: string | null;
          authorized_branches: string[] | null;
        }>(
          `SELECT id, assigned_branch, authorized_branches
           FROM team_memberships
           WHERE team_id = $1 AND user_id = $2
           LIMIT 1`,
          [input.teamId, targetUserId]
        );
        if ((targetRes.rowCount ?? 0) === 0) {
          throw new AuditServiceError(404, 'MEMBER_NOT_FOUND', 'Target organisation member not found.');
        }
        const target = targetRes.rows[0];
        targetMembershipBranch = target.assigned_branch ?? null;
        if (!isMemberVisibleToScope(authz.value, target.assigned_branch, target.authorized_branches)) {
          throw new AuditServiceError(
            403,
            'WORKPLACE_FORBIDDEN',
            'You do not have workplace scope to export this member history.'
          );
        }
      }

      const jobId = crypto.randomUUID();
      const dispatchId = crypto.randomUUID();

      const insertRes = await client.query(
        `INSERT INTO audit_export_jobs (
           id, team_id, requested_by_user_id, requested_by_membership_id, requested_by_role,
           export_scope, target_user_id, format, status,
           filters_json, authorized_branches, is_org_wide,
           correlation_id, request_id, idempotency_key, max_attempts
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING', $9::jsonb, $10::text[], $11, $12, $13, $14, $15)
         ON CONFLICT (team_id, idempotency_key) WHERE idempotency_key IS NOT NULL
         DO NOTHING
         RETURNING *`,
        [
          jobId,
          input.teamId,
          input.actorUserId,
          authz.value.membershipId,
          authz.value.role,
          exportScope,
          targetUserId,
          format,
          JSON.stringify(normalizedFilters),
          authz.value.isOrgWide ? null : authz.value.authorizedBranches,
          authz.value.isOrgWide,
          input.correlationId ?? null,
          input.requestId ?? null,
          scopedIdempotencyKey,
          maxAttempts,
        ]
      );

      if ((insertRes.rowCount ?? 0) === 0 && scopedIdempotencyKey) {
        const existingRes = await client.query(
          `SELECT * FROM audit_export_jobs WHERE team_id = $1 AND idempotency_key = $2 LIMIT 1`,
          [input.teamId, scopedIdempotencyKey]
        );
        if ((existingRes.rowCount ?? 0) === 1) {
          const existing = existingRes.rows[0];
          if (
            String(existing.export_scope) !== exportScope ||
            String(existing.format) !== format ||
            (existing.target_user_id || null) !== targetUserId
          ) {
            throw new AuditServiceError(
              409,
              'EXPORT_IDEMPOTENCY_CONFLICT',
              'Idempotency key was already used for a different export request.'
            );
          }
          return { job: mapExportJobRow(existing), idempotentReplay: true };
        }
        throw new AuditServiceError(500, 'EXPORT_CREATE_FAILED', 'Failed to create audit export job.');
      }

      await client.query(
        `INSERT INTO audit_export_dispatch_queue (id, job_id, team_id, status, max_attempts)
         VALUES ($1, $2, $3, 'PENDING', $4)`,
        [dispatchId, jobId, input.teamId, maxAttempts]
      );

      await recordAuditEvent(client, {
        teamId: input.teamId,
        eventType: 'ACTIVITY_HISTORY_EXPORT_REQUESTED',
        visibility: 'ADMIN_ONLY',
        actorUserId: input.actorUserId,
        actorMembershipId: authz.value.membershipId,
        actorRole: authz.value.role,
        subjectUserId: targetUserId,
        workplaceName: normalizedFilters.workplaceName ?? targetMembershipBranch ?? null,
        resourceType: 'audit_export_job',
        resourceId: jobId,
        outcome: 'INFO',
        correlationId: input.correlationId ?? null,
        requestId: input.requestId ?? null,
        idempotencyKey: `audit_export_requested:${jobId}`,
        metadata: {
          exportJobId: jobId,
          exportScope,
          format,
          filters: normalizedFilters,
        },
      });

      return { job: mapExportJobRow(insertRes.rows[0]), idempotentReplay: false };
    },
    pool
  );
}

/**
 * List audit export jobs. Owners see all org jobs; Managers see only their own requests.
 */
export async function listAuditExportJobs(
  teamId: string,
  actorUserId: string,
  opts: { limit?: number } = {},
  pool: Pool = primaryPool
): Promise<AuditExportJobSummary[]> {
  const limit = Math.min(Math.max(Number(opts.limit ?? 25), 1), 100);
  return withTenantPgClient(
    teamId,
    async (client) => {
      const authz = await authorizeActiveOrgMembership(client, teamId, actorUserId, {
        allowedRoles: ['OWNER', 'MANAGER'],
        requiredPermissions: ['REPORTS.EXPORT'],
      });
      if (!authz.ok) {
        const failure = toAuthorizationHttpFailure(authz);
        throw new AuditServiceError(authz.status, failure.code, failure.error, failure.details);
      }

      if (authz.value.role === 'OWNER') {
        const res = await client.query(
          `SELECT * FROM audit_export_jobs
           WHERE team_id = $1
           ORDER BY created_at DESC, id DESC
           LIMIT $2`,
          [teamId, limit]
        );
        return res.rows.map(mapExportJobRow);
      }

      const res = await client.query(
        `SELECT * FROM audit_export_jobs
         WHERE team_id = $1 AND requested_by_user_id = $2
         ORDER BY created_at DESC, id DESC
         LIMIT $3`,
        [teamId, actorUserId, limit]
      );
      return res.rows.map(mapExportJobRow);
    },
    pool
  );
}

/**
 * Get a single export job's status/metadata. Owners or the requesting Manager only.
 */
export async function getAuditExportJob(
  teamId: string,
  exportId: string,
  actorUserId: string,
  pool: Pool = primaryPool
): Promise<AuditExportJobSummary> {
  return withTenantPgClient(
    teamId,
    async (client) => {
      const authz = await authorizeActiveOrgMembership(client, teamId, actorUserId, {
        allowedRoles: ['OWNER', 'MANAGER'],
        requiredPermissions: ['REPORTS.EXPORT'],
      });
      if (!authz.ok) {
        const failure = toAuthorizationHttpFailure(authz);
        throw new AuditServiceError(authz.status, failure.code, failure.error, failure.details);
      }

      const res = await client.query(
        `SELECT * FROM audit_export_jobs WHERE id = $1 AND team_id = $2 LIMIT 1`,
        [exportId, teamId]
      );
      if ((res.rowCount ?? 0) === 0) {
        throw new AuditServiceError(404, 'EXPORT_NOT_FOUND', 'Audit export job not found.');
      }

      const row = res.rows[0];
      if (authz.value.role !== 'OWNER' && String(row.requested_by_user_id) !== actorUserId) {
        throw new AuditServiceError(
          403,
          'EXPORT_ACCESS_FORBIDDEN',
          'You do not have permission to access another user export job.'
        );
      }
      return mapExportJobRow(row);
    },
    pool
  );
}

/**
 * Authorize and load a completed export artifact from disk with path-traversal and SHA-256 verification.
 */
export async function readCompletedExportFile(
  teamId: string,
  exportId: string,
  actorUserId: string,
  opts: { storageDir?: string; pool?: Pool } = {}
): Promise<{
  buffer: Buffer;
  fileName: string;
  contentType: string;
  fileSha256: string;
  fileSizeBytes: number;
}> {
  const pool = opts.pool ?? primaryPool;
  const storageRoot = resolveExportStorageDir(opts.storageDir);

  const row = await withTenantPgClient(
    teamId,
    async (client) => {
      const authz = await authorizeActiveOrgMembership(client, teamId, actorUserId, {
        allowedRoles: ['OWNER', 'MANAGER'],
        requiredPermissions: ['REPORTS.EXPORT'],
      });
      if (!authz.ok) {
        const failure = toAuthorizationHttpFailure(authz);
        throw new AuditServiceError(authz.status, failure.code, failure.error, failure.details);
      }

      const res = await client.query(
        `SELECT * FROM audit_export_jobs WHERE id = $1 AND team_id = $2 LIMIT 1`,
        [exportId, teamId]
      );
      if ((res.rowCount ?? 0) === 0) {
        throw new AuditServiceError(404, 'EXPORT_NOT_FOUND', 'Audit export job not found.');
      }

      const job = res.rows[0];
      if (authz.value.role !== 'OWNER' && String(job.requested_by_user_id) !== actorUserId) {
        throw new AuditServiceError(
          403,
          'EXPORT_ACCESS_FORBIDDEN',
          'You do not have permission to download another user export.'
        );
      }

      return job;
    },
    pool
  );

  const status = String(row.status) as AuditExportStatus;
  if (status === 'PENDING' || status === 'PROCESSING') {
    throw new AuditServiceError(409, 'EXPORT_NOT_READY', 'Export is still being generated.');
  }
  if (status === 'FAILED') {
    throw new AuditServiceError(409, 'EXPORT_FAILED', 'Export failed and cannot be downloaded.');
  }
  if (
    status === 'EXPIRED' ||
    row.purged_at ||
    !row.storage_path ||
    (row.expires_at && new Date(row.expires_at).getTime() <= Date.now())
  ) {
    throw new AuditServiceError(410, 'EXPORT_EXPIRED', 'Export file has expired and is no longer available.');
  }

  const resolvedTarget = path.resolve(String(row.storage_path));
  const safePrefix = storageRoot.endsWith(path.sep) ? storageRoot : `${storageRoot}${path.sep}`;
  if (!resolvedTarget.startsWith(safePrefix)) {
    throw new AuditServiceError(500, 'EXPORT_STORAGE_ERROR', 'Export storage path failed safety check.');
  }

  let buffer: Buffer;
  try {
    buffer = await fs.readFile(resolvedTarget);
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      throw new AuditServiceError(410, 'EXPORT_EXPIRED', 'Export file has expired or been purged.');
    }
    throw new AuditServiceError(500, 'EXPORT_READ_FAILED', 'Unable to read export artifact.');
  }

  const actualHash = crypto.createHash('sha256').update(buffer).digest('hex');
  if (row.file_sha256 && actualHash !== String(row.file_sha256)) {
    throw new AuditServiceError(500, 'EXPORT_INTEGRITY_ERROR', 'Export artifact checksum verification failed.');
  }

  return {
    buffer,
    fileName: String(row.file_name || `audit-export-${exportId}.${String(row.format).toLowerCase()}`),
    contentType: String(
      row.content_type || (String(row.format) === 'PDF' ? 'application/pdf' : 'text/csv; charset=utf-8')
    ),
    fileSha256: actualHash,
    fileSizeBytes: buffer.length,
  };
}

async function defaultWriteFileAtomic(targetPath: string, data: Buffer): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmpPath, data);
  await fs.rename(tmpPath, targetPath);
}

/**
 * Claim and process at most one pending audit export job using PostgreSQL
 * FOR UPDATE SKIP LOCKED on audit_export_dispatch_queue, then execute all
 * tenant reads, authorization revalidation, and audit event writes strictly
 * under withTenantPgClient(teamId, ..., pool) with least-privilege runtime roles.
 */
export async function processNextAuditExportJob(
  pool: Pool = primaryPool,
  opts: AuditExportWorkerOptions = {}
): Promise<ProcessNextExportResult> {
  const workerId = opts.workerId || `worker-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const storageDir = resolveExportStorageDir(opts.storageDir);
  const retentionHours = Number(opts.retentionHours ?? DEFAULT_EXPORT_RETENTION_HOURS);
  const retryDelayMs = Number(opts.retryDelayMs ?? DEFAULT_EXPORT_RETRY_DELAY_MS);
  const staleLockMs = Number(opts.staleLockMs ?? DEFAULT_STALE_LOCK_MS);
  const maxRows = Number(opts.maxRows ?? DEFAULT_MAX_EXPORT_ROWS);
  const writeFileImpl = opts.writeFileImpl ?? defaultWriteFileAtomic;

  // 1) Atomic claim from dispatch queue (zero PII / zero RLS bypass)
  let claimed: {
    dispatchId: string;
    jobId: string;
    teamId: string;
    attempts: number;
    maxAttempts: number;
  } | null = null;

  const claimClient = await pool.connect();
  try {
    await claimClient.query('BEGIN');

    // Recover stale PROCESSING locks from crashed workers
    await claimClient.query(
      `UPDATE audit_export_dispatch_queue
       SET status = CASE WHEN attempts < max_attempts THEN 'PENDING' ELSE 'FAILED' END,
           next_attempt_at = CASE WHEN attempts < max_attempts THEN NOW() ELSE next_attempt_at END,
           locked_at = NULL,
           locked_by = NULL,
           updated_at = NOW()
       WHERE status = 'PROCESSING'
         AND locked_at IS NOT NULL
         AND locked_at <= NOW() - ($1::bigint * INTERVAL '1 millisecond')`,
      [staleLockMs]
    );

    const pick = await claimClient.query<{
      id: string;
      job_id: string;
      team_id: string;
      attempts: number;
      max_attempts: number;
    }>(
      `SELECT id, job_id, team_id, attempts, max_attempts
       FROM audit_export_dispatch_queue
       WHERE status = 'PENDING' AND next_attempt_at <= NOW()
       ORDER BY next_attempt_at ASC, created_at ASC
       FOR UPDATE SKIP LOCKED
       LIMIT 1`
    );

    if ((pick.rowCount ?? 0) === 1) {
      const row = pick.rows[0];
      const nextAttempts = Number(row.attempts) + 1;
      await claimClient.query(
        `UPDATE audit_export_dispatch_queue
         SET status = 'PROCESSING',
             attempts = $1,
             locked_at = NOW(),
             locked_by = $2,
             updated_at = NOW()
         WHERE id = $3`,
        [nextAttempts, workerId, row.id]
      );
      claimed = {
        dispatchId: String(row.id),
        jobId: String(row.job_id),
        teamId: String(row.team_id),
        attempts: nextAttempts,
        maxAttempts: Number(row.max_attempts),
      };
    }

    await claimClient.query('COMMIT');
  } catch (err) {
    await claimClient.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    claimClient.release();
  }

  if (!claimed) {
    return { processed: false };
  }

  const { dispatchId, jobId, teamId, attempts, maxAttempts } = claimed;

  try {
    // 2) Load job, re-authorize requester from current DB state, and query authorised audit_events
    const extracted = await withTenantPgClient(
      teamId,
      async (client) => {
        const jobRes = await client.query(
          `SELECT * FROM audit_export_jobs WHERE id = $1 AND team_id = $2 FOR UPDATE`,
          [jobId, teamId]
        );
        if ((jobRes.rowCount ?? 0) === 0) {
          throw new AuditExportNonRecoverableError('EXPORT_JOB_MISSING', 'Audit export job not found in tenant.');
        }
        const job = jobRes.rows[0];

        // Idempotency guard: if already terminal COMPLETED or EXPIRED, sync dispatch queue and exit cleanly
        if (job.status === 'COMPLETED' || job.status === 'EXPIRED') {
          await client.query(
            `UPDATE audit_export_dispatch_queue
             SET status = $1, locked_at = NULL, locked_by = NULL, updated_at = NOW()
             WHERE id = $2`,
            [job.status, dispatchId]
          );
          return { duplicateSkipped: true as const, status: String(job.status) as AuditExportStatus };
        }

        await client.query(
          `UPDATE audit_export_jobs
           SET status = 'PROCESSING',
               attempts = $1,
               started_at = COALESCE(started_at, NOW()),
               locked_at = NOW(),
               locked_by = $2,
               error_code = NULL,
               error_message = NULL,
               updated_at = NOW()
           WHERE id = $3 AND team_id = $4`,
          [attempts, workerId, jobId, teamId]
        );

        const requesterUserId = String(job.requested_by_user_id);
        const exportScope = String(job.export_scope) as AuditExportScope;
        const targetUserId = job.target_user_id ? String(job.target_user_id) : null;
        const format = String(job.format) as AuditExportFormat;
        const filters = (job.filters_json && typeof job.filters_json === 'object'
          ? job.filters_json
          : {}) as AuditExportFilters;

        // Revalidate current DB membership + REPORTS.EXPORT + workplace scope (fail closed if revoked)
        const authz = await authorizeActiveOrgMembership(client, teamId, requesterUserId, {
          allowedRoles: ['OWNER', 'MANAGER'],
          requiredPermissions: ['REPORTS.EXPORT'],
        });
        if (!authz.ok) {
          throw new AuditExportNonRecoverableError(
            'AUTHORIZATION_REVOKED',
            `Requester no longer holds active export authorization (${authz.code}).`
          );
        }

        if (!authz.value.isOrgWide && authz.value.authorizedBranches.length === 0) {
          throw new AuditExportNonRecoverableError(
            'WORKPLACE_SCOPE_REVOKED',
            'Requester no longer has authorized workplaces.'
          );
        }

        try {
          await assertExportFiltersWithinScope(client, teamId, authz.value, filters);
        } catch (scopeErr: any) {
          throw new AuditExportNonRecoverableError(
            scopeErr?.code || 'WORKPLACE_SCOPE_REVOKED',
            scopeErr?.message || 'Requester no longer has workplace scope for export filters.'
          );
        }

        let targetWorkplaceName: string | null = null;
        if (exportScope === 'MEMBER_HISTORY') {
          if (!targetUserId) {
            throw new AuditExportNonRecoverableError('INVALID_EXPORT_SCOPE', 'Missing target user ID.');
          }
          const targetRes = await client.query<{
            id: string;
            assigned_branch: string | null;
            authorized_branches: string[] | null;
          }>(
            `SELECT id, assigned_branch, authorized_branches
             FROM team_memberships
             WHERE team_id = $1 AND user_id = $2
             LIMIT 1`,
            [teamId, targetUserId]
          );
          if ((targetRes.rowCount ?? 0) === 0) {
            throw new AuditExportNonRecoverableError('MEMBER_NOT_FOUND', 'Target member no longer exists.');
          }
          const target = targetRes.rows[0];
          targetWorkplaceName = target.assigned_branch ?? null;
          if (!isMemberVisibleToScope(authz.value, target.assigned_branch, target.authorized_branches)) {
            throw new AuditExportNonRecoverableError(
              'WORKPLACE_SCOPE_REVOKED',
              'Requester no longer has workplace scope over the target member.'
            );
          }
        }

        const queryFilters: AuditQueryFilters = {
          ...filters,
          ...(exportScope === 'MEMBER_HISTORY' && targetUserId ? { subjectUserId: targetUserId } : {}),
          ...(exportScope === 'ADMIN_AUDIT' && !authz.value.isOrgWide
            ? { allowedWorkplaceNames: authz.value.authorizedBranches }
            : {}),
        };

        const visibilities =
          exportScope === 'MEMBER_HISTORY'
            ? (['PERSONAL_AND_ADMIN', 'PERSONAL_ONLY'] as const)
            : (['PERSONAL_AND_ADMIN', 'ADMIN_ONLY'] as const);

        const queryResult = await queryAuditEventsForExport(client, teamId, visibilities, queryFilters, maxRows);

        return {
          duplicateSkipped: false as const,
          requesterUserId,
          actorMembershipId: authz.value.membershipId,
          actorRole: authz.value.role,
          exportScope,
          targetUserId,
          format,
          filters,
          targetWorkplaceName,
          correlationId: job.correlation_id ? String(job.correlation_id) : null,
          requestId: job.request_id ? String(job.request_id) : null,
          events: queryResult.events,
          truncated: queryResult.truncated,
          appliedRange: queryResult.appliedRange,
        };
      },
      pool
    );

    if (extracted.duplicateSkipped) {
      return { processed: true, jobId, teamId, status: extracted.status, duplicateSkipped: true };
    }

    // 3) Render CSV or PDF artifact and write atomically to isolated server directory
    const generatedAt = new Date().toISOString();
    const ext = extracted.format === 'PDF' ? 'pdf' : 'csv';
    const contentType = extracted.format === 'PDF' ? 'application/pdf' : 'text/csv; charset=utf-8';
    const fileName = `rota-audit-${extracted.exportScope.toLowerCase()}-${jobId.slice(0, 8)}.${ext}`;
    const targetPath = path.join(storageDir, teamId, `${jobId}.${ext}`);

    const buffer =
      extracted.format === 'PDF'
        ? formatAuditEventsPdf(extracted.events, {
            teamId,
            exportJobId: jobId,
            exportScope: extracted.exportScope,
            targetUserId: extracted.targetUserId,
            generatedAt,
            appliedRange: extracted.appliedRange,
            truncated: extracted.truncated,
          })
        : formatAuditEventsCsv(extracted.events);

    const fileSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    await writeFileImpl(targetPath, buffer);

    // 4) Atomically finalize COMPLETED status + dispatch queue + ACTIVITY_HISTORY_EXPORTED audit event
    const expiresAt = new Date(Date.now() + retentionHours * 3600_000);
    await withTenantPgClient(
      teamId,
      async (client) => {
        const lockRes = await client.query(
          `SELECT status FROM audit_export_jobs WHERE id = $1 AND team_id = $2 FOR UPDATE`,
          [jobId, teamId]
        );
        if ((lockRes.rowCount ?? 0) === 0 || lockRes.rows[0].status === 'COMPLETED' || lockRes.rows[0].status === 'EXPIRED') {
          return;
        }

        await client.query(
          `UPDATE audit_export_jobs
           SET status = 'COMPLETED',
               completed_at = NOW(),
               expires_at = $1,
               row_count = $2,
               file_name = $3,
               content_type = $4,
               file_size_bytes = $5,
               file_sha256 = $6,
               storage_path = $7,
               error_code = NULL,
               error_message = NULL,
               locked_at = NULL,
               locked_by = NULL,
               updated_at = NOW()
           WHERE id = $8 AND team_id = $9`,
          [
            expiresAt,
            extracted.events.length,
            fileName,
            contentType,
            buffer.length,
            fileSha256,
            targetPath,
            jobId,
            teamId,
          ]
        );

        await client.query(
          `UPDATE audit_export_dispatch_queue
           SET status = 'COMPLETED',
               expires_at = $1,
               locked_at = NULL,
               locked_by = NULL,
               updated_at = NOW()
           WHERE id = $2`,
          [expiresAt, dispatchId]
        );

        await recordAuditEvent(client, {
          teamId,
          eventType: 'ACTIVITY_HISTORY_EXPORTED',
          visibility: 'ADMIN_ONLY',
          actorUserId: extracted.requesterUserId,
          actorMembershipId: extracted.actorMembershipId,
          actorRole: extracted.actorRole,
          subjectUserId: extracted.targetUserId,
          workplaceName: extracted.filters.workplaceName ?? extracted.targetWorkplaceName ?? null,
          resourceType: 'audit_export_job',
          resourceId: jobId,
          outcome: 'SUCCESS',
          correlationId: extracted.correlationId,
          requestId: extracted.requestId,
          idempotencyKey: `audit_export_completed:${jobId}`,
          metadata: {
            exportJobId: jobId,
            exportScope: extracted.exportScope,
            format: extracted.format,
            rowCount: extracted.events.length,
            truncated: extracted.truncated,
            fileName,
            fileSizeBytes: buffer.length,
            fileSha256,
            expiresAt: expiresAt.toISOString(),
            appliedRange: extracted.appliedRange,
            filters: extracted.filters,
          },
        });
      },
      pool
    );

    return { processed: true, jobId, teamId, status: 'COMPLETED' };
  } catch (err: any) {
    const isNonRecoverable = err instanceof AuditExportNonRecoverableError;
    const errorCode = String(err?.code || 'EXPORT_PROCESSING_ERROR').slice(0, 80);
    const errorMessage = String(err?.message || 'Audit export generation failed.').slice(0, 500);
    const shouldFailPermanently = isNonRecoverable || attempts >= maxAttempts;

    await withTenantPgClient(
      teamId,
      async (client) => {
        if (shouldFailPermanently) {
          await client.query(
            `UPDATE audit_export_jobs
             SET status = 'FAILED',
                 failed_at = NOW(),
                 error_code = $1,
                 error_message = $2,
                 locked_at = NULL,
                 locked_by = NULL,
                 updated_at = NOW()
             WHERE id = $3 AND team_id = $4`,
            [errorCode, errorMessage, jobId, teamId]
          );
          await client.query(
            `UPDATE audit_export_dispatch_queue
             SET status = 'FAILED',
                 locked_at = NULL,
                 locked_by = NULL,
                 updated_at = NOW()
             WHERE id = $1`,
            [dispatchId]
          );
        } else {
          const backoffMs = Math.max(0, retryDelayMs * Math.pow(2, Math.max(0, attempts - 1)));
          const nextAttemptAt = new Date(Date.now() + backoffMs);
          await client.query(
            `UPDATE audit_export_jobs
             SET status = 'PENDING',
                 next_attempt_at = $1,
                 error_code = $2,
                 error_message = $3,
                 locked_at = NULL,
                 locked_by = NULL,
                 updated_at = NOW()
             WHERE id = $4 AND team_id = $5`,
            [nextAttemptAt, errorCode, errorMessage, jobId, teamId]
          );
          await client.query(
            `UPDATE audit_export_dispatch_queue
             SET status = 'PENDING',
                 next_attempt_at = $1,
                 locked_at = NULL,
                 locked_by = NULL,
                 updated_at = NOW()
             WHERE id = $2`,
            [nextAttemptAt, dispatchId]
          );
        }
      },
      pool
    );

    return {
      processed: true,
      jobId,
      teamId,
      status: shouldFailPermanently ? 'FAILED' : 'PENDING',
      retrying: !shouldFailPermanently,
      errorCode,
      errorMessage,
    };
  }
}

/**
 * Purge expired export artifacts from disk and transition export jobs to EXPIRED
 * without deleting historical export job records.
 */
export async function cleanupExpiredAuditExports(
  pool: Pool = primaryPool,
  opts: { batchSize?: number; storageDir?: string } = {}
): Promise<{ purgedCount: number; purgedJobIds: string[] }> {
  const batchSize = Math.min(Math.max(Number(opts.batchSize ?? 50), 1), 200);
  const storageRoot = resolveExportStorageDir(opts.storageDir);
  const safePrefix = storageRoot.endsWith(path.sep) ? storageRoot : `${storageRoot}${path.sep}`;

  const due = await pool.query<{ id: string; job_id: string; team_id: string }>(
    `SELECT id, job_id, team_id
     FROM audit_export_dispatch_queue
     WHERE status = 'COMPLETED'
       AND purged_at IS NULL
       AND expires_at IS NOT NULL
       AND expires_at <= NOW()
     ORDER BY expires_at ASC
     LIMIT $1`,
    [batchSize]
  );

  const purgedJobIds: string[] = [];

  for (const row of due.rows) {
    const dispatchId = String(row.id);
    const jobId = String(row.job_id);
    const teamId = String(row.team_id);

    await withTenantPgClient(
      teamId,
      async (client) => {
        const jobRes = await client.query<{ status: string; storage_path: string | null }>(
          `SELECT status, storage_path FROM audit_export_jobs WHERE id = $1 AND team_id = $2 FOR UPDATE`,
          [jobId, teamId]
        );
        if ((jobRes.rowCount ?? 0) === 0) return;

        const storagePath = jobRes.rows[0].storage_path;
        if (storagePath) {
          const resolved = path.resolve(storagePath);
          if (resolved.startsWith(safePrefix)) {
            await fs.unlink(resolved).catch((err: any) => {
              if (err?.code !== 'ENOENT') throw err;
            });
          }
        }

        await client.query(
          `UPDATE audit_export_jobs
           SET status = 'EXPIRED',
               purged_at = NOW(),
               storage_path = NULL,
               updated_at = NOW()
           WHERE id = $1 AND team_id = $2`,
          [jobId, teamId]
        );

        await client.query(
          `UPDATE audit_export_dispatch_queue
           SET status = 'EXPIRED',
               purged_at = NOW(),
               updated_at = NOW()
           WHERE id = $1`,
          [dispatchId]
        );

        purgedJobIds.push(jobId);
      },
      pool
    );
  }

  return { purgedCount: purgedJobIds.length, purgedJobIds };
}

/**
 * Lightweight background poller for non-test runtime processes.
 */
export function startAuditExportWorkerLoop(
  pool: Pool = primaryPool,
  opts: AuditExportWorkerOptions & { pollIntervalMs?: number; cleanupIntervalMs?: number } = {}
): { stop: () => void } {
  const pollIntervalMs = Number(opts.pollIntervalMs ?? 5_000);
  const cleanupIntervalMs = Number(opts.cleanupIntervalMs ?? 15 * 60 * 1000);
  let stopped = false;
  let running = false;

  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      let processedAny = true;
      let burst = 0;
      while (!stopped && processedAny && burst < 5) {
        const res = await processNextAuditExportJob(pool, opts);
        processedAny = res.processed;
        burst += 1;
      }
    } catch {
      // Worker errors are non-fatal to the HTTP process; next tick retries cleanly.
    } finally {
      running = false;
    }
  };

  const pollTimer = setInterval(() => {
    void tick();
  }, pollIntervalMs);
  pollTimer.unref?.();

  const cleanupTimer = setInterval(() => {
    if (!stopped) {
      void cleanupExpiredAuditExports(pool, { storageDir: opts.storageDir }).catch(() => {});
    }
  }, cleanupIntervalMs);
  cleanupTimer.unref?.();

  return {
    stop: () => {
      stopped = true;
      clearInterval(pollTimer);
      clearInterval(cleanupTimer);
    },
  };
}
