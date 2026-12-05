import type { Express, Request, Response, RequestHandler } from 'express';
import crypto from 'crypto';
import type { Pool } from 'pg';
import { sql } from 'kysely';
import { withTenantPgClient, withTenantTransaction } from '../../config/db.js';
import { canAccessBranch, type WorkplaceScope } from '../auth/authorization.js';
import { recordAuditEvent, recordAuditEventInKysely } from '../audit/auditService.js';
import {
  doesShiftConflictWithAvailability,
  doesShiftOverlapTimeOff,
  parseTimeToMinutes,
  type AvailabilityRecord,
} from '../shifts/conflicts.js';

export type NotificationVisibility = 'ALL' | 'MANAGERS' | 'MANAGERS_AND_TARGET';

export interface ActivityNotificationPayload {
  teamId: string;
  actorId: string;
  type: string;
  visibility: NotificationVisibility;
  targetUserId?: string | null;
  idempotencyKey?: string;
  details: Record<string, any>;
  pushTitle?: string;
  pushBody?: string;
  pushEventType?:
    | 'AVAILABILITY_REQUEST'
    | 'TIME_OFF_REQUEST'
    | 'ABSENCE_REPORT'
    | 'REQUEST_DECISION';
  isUrgent?: boolean;
  recipientUserIds?: string[];
}

export interface RequestRoutesDeps {
  authenticate: RequestHandler;
  enforceTenantIsolation: RequestHandler;
  requireRole: (roles: Array<'OWNER' | 'MANAGER' | 'STAFF'>) => RequestHandler;
  requireActiveWorkspace: RequestHandler;
  requireOrgAccess?: (opts?: {
    allowedRoles?: Array<'OWNER' | 'MANAGER' | 'STAFF'>;
    requiredPermissions?: string[];
    requiredAnyPermissions?: string[];
    requireManagerConfigured?: boolean;
  }) => RequestHandler;
  primaryPool: Pool;
  getDbClientForRead: (userId?: string) => Promise<Pool>;
  isInMemoryFallbackAllowed: () => boolean;
  markUserWrite: (userId: string) => Promise<void>;
  getMemberWorkplaceScope: (
    teamId: string,
    userId: string
  ) => Promise<{
    exists: boolean;
    membershipStatus?: string;
    role?: string;
    assignedBranch?: string | null;
    authorizedBranches?: string[] | null;
    dbUnavailable?: boolean;
    isOrgWide?: boolean;
  }>;
  inMemoryAvailabilityByTeamUser: Map<string, { teamId: string; userId: string; days: any[] }>;
  inMemoryAvailabilityHistoryByTeam: Map<string, any[]>;
  inMemoryAvailabilityRequestsByTeam: Map<string, any[]>;
  inMemoryTimeOffByTeam: Map<string, any[]>;
  inMemoryAbsenceReportsByTeam: Map<string, any[]>;
  inMemoryShiftsByTeam: Map<string, any[]>;
  inMemoryMembersByTeam: Map<string, any[]>;
  inMemoryMembershipsByUser: Map<string, any[]>;
  inMemoryActivityFeedByTeam: Map<string, any[]>;
  notificationQueue: {
    add: (name: string, data: any, opts?: any) => Promise<any>;
  };
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const VALID_WINDOWS = new Set(['ALL', 'MORNING', 'AFTERNOON', 'NIGHT', 'CUSTOM']);
const VALID_LEAVE_TYPES = new Set(['ANNUAL', 'SICK', 'PERSONAL', 'UNPAID', 'MEDICAL', 'OTHER']);
const VALID_ABSENCE_CATEGORIES = new Set([
  'SICK_UNABLE',
  'URGENT_INCIDENT',
  'LATE_ARRIVAL',
  'FAMILY_CARE',
  'OTHER',
]);

export function isValidIsoDate(val?: string | null): val is string {
  if (!val || typeof val !== 'string' || !ISO_DATE_RE.test(val)) return false;
  const [y, m, d] = val.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function isValidHhmm(val?: string | null): val is string {
  return typeof val === 'string' && HHMM_RE.test(val.trim());
}

function getIdempotencyKey(req: Request): string | undefined {
  const hdr = req.headers['idempotency-key'];
  const headerVal = Array.isArray(hdr) ? hdr[0] : hdr;
  const bodyVal = req.body?.idempotencyKey;
  const clean = String(headerVal || bodyVal || '').trim();
  return clean ? clean.slice(0, 128) : undefined;
}

function resolveRequestedMemberInfo(
  teamId: string,
  userId: string,
  fallbackEmail: string | undefined,
  deps: RequestRoutesDeps
) {
  const members = deps.inMemoryMembersByTeam.get(teamId) || [];
  const member = members.find((m) => m.id === userId || m.userId === userId);
  const userMems = deps.inMemoryMembershipsByUser.get(userId) || [];
  const uMem = userMems.find((m: any) => m.teamId === teamId);
  return {
    staffName: member?.name || fallbackEmail?.split('@')[0] || 'Team Member',
    membershipId: member?.membershipId || uMem?.membershipId,
    rotaEmployeeId: member?.rotaEmployeeId || uMem?.rotaEmployeeId,
    companyStaffId: member?.companyStaffId ?? uMem?.companyStaffId ?? null,
    role: (member?.role || uMem?.role) as 'OWNER' | 'MANAGER' | 'STAFF' | undefined,
  };
}

function getActorWorkplaceScope(req: Request): WorkplaceScope | null {
  const scope = (req as any).orgScope as WorkplaceScope | undefined;
  if (!scope || typeof scope !== 'object') return null;
  if (String(scope.teamId || '') !== String(req.params.teamId || '')) return null;
  return scope;
}

type TargetAccessResult =
  | { ok: true }
  | { ok: false; status: number; body: { error: string; code?: string; details?: any } };

type TxOrClient = {
  query?: (text: string, params?: any[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
  selectFrom?: (...args: any[]) => any;
  executeQuery?: (...args: any[]) => any;
};

function normalizeBranchValue(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t : null;
}

function normalizeBranchArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const b of v) {
    const n = normalizeBranchValue(b);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

function computeCompleteTargetWorkplaceSet(assignedBranch: unknown, authorizedBranches: unknown): { ok: true; branches: string[] } | { ok: false; reason: string } {
  const assigned = normalizeBranchValue(assignedBranch);
  const authorized = normalizeBranchArray(authorizedBranches);
  // IMPL-3.1-002: assigned_branch and authorized_branches have inconsistent legacy semantics.
  // An inconsistent mapping is quarantined/fail-closed rather than broadened into a grant.
  if (authorized.length > 0 && assigned && !authorized.some((b) => b.toLowerCase() === assigned.toLowerCase())) {
    return { ok: false, reason: 'INCONSISTENT_WORKPLACE_MAPPING' };
  }
  // Preserve distinction: do not silently merge DB semantics. The union below is used only as a
  // fail-closed authorization set and supports the "every workplace" PD-3.0-013 check.
  const all = Array.from(new Set([...(assigned ? [assigned] : []), ...authorized]));
  if (all.length === 0) {
    return { ok: false, reason: 'TARGET_WORKPLACE_SCOPE_UNVERIFIABLE' };
  }
  if (all.some((b) => !b || typeof b !== 'string')) {
    return { ok: false, reason: 'TARGET_WORKPLACE_SCOPE_UNVERIFIABLE' };
  }
  return { ok: true, branches: all };
}

async function getScopeFromDb(db: TxOrClient, teamId: string, userId: string): Promise<{
  exists: boolean;
  membershipId?: string;
  membershipStatus?: string;
  role?: string;
  assignedBranch?: string | null;
  authorizedBranches?: string[] | null;
  isOrgWide?: boolean;
  dbUnavailable?: boolean;
}> {
  let row: any;
  if (typeof db.query === 'function') {
    const res = await db.query(
      `SELECT id, role, membership_status, assigned_branch, authorized_branches
       FROM team_memberships
       WHERE team_id = $1 AND user_id = $2
       LIMIT 1`,
      [teamId, userId]
    );
    row = res.rows?.[0];
  } else {
    const res: any = await sql<any>`
      SELECT id, role, membership_status, assigned_branch, authorized_branches
      FROM team_memberships
      WHERE team_id = ${teamId} AND user_id = ${userId}
      LIMIT 1
    `.execute(db as any);
    row = Array.isArray(res?.rows) ? res.rows[0] : Array.isArray(res) ? res[0] : undefined;
  }
  if (!row) return { exists: false };
  const role = String(row.role || '').toUpperCase();
  const status = String(row.membership_status || '').toUpperCase();
  const assigned = normalizeBranchValue(row.assigned_branch);
  const authorized = normalizeBranchArray(row.authorized_branches);
  const isOrgWide = role === 'OWNER' && authorized.length === 0 && !assigned;
  return {
    exists: true,
    membershipId: row.id ? String(row.id) : undefined,
    membershipStatus: status,
    role,
    assignedBranch: row.assigned_branch ?? null,
    authorizedBranches: Array.isArray(row.authorized_branches) ? row.authorized_branches : (row.authorized_branches == null ? null : []),
    isOrgWide,
  };
}

async function hasPermissionGrantInTx(db: TxOrClient, teamId: string, membershipId: string, permissionId: string): Promise<boolean> {
  let row: any;
  if (typeof db.query === 'function') {
    const res = await db.query(
      `SELECT 1 AS ok FROM membership_permission_grants
       WHERE team_id = $1 AND membership_id = $2 AND permission_id = $3
       LIMIT 1`,
      [teamId, membershipId, permissionId]
    );
    row = res.rows?.[0];
  } else {
    const res: any = await sql<any>`
      SELECT 1 AS ok
      FROM membership_permission_grants
      WHERE team_id = ${teamId} AND membership_id = ${membershipId} AND permission_id = ${permissionId}
      LIMIT 1
    `.execute(db as any);
    row = Array.isArray(res?.rows) ? res.rows[0] : Array.isArray(res) ? res[0] : undefined;
  }
  return Boolean(row);
}

function toDateOnly(v: unknown): string | null {
  if (v == null || v === '') return null;
  if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString().slice(0, 10);
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  const d = new Date(s);
  if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return null;
}

async function getAffectedShiftBranchesInPeriod(
  db: TxOrClient,
  teamId: string,
  targetUserId: string,
  period: { start: string; end?: string | null }
): Promise<{ ok: true; branches: string[] } | { ok: false; dbUnavailable?: boolean; reason: string }> {
  const start = toDateOnly(period.start);
  const end = toDateOnly(period.end);
  if (!start) {
    return { ok: false, reason: 'INVALID_RELEVANT_PERIOD' };
  }
  if (period.end != null && period.end !== '' && !end) {
    return { ok: false, reason: 'INVALID_RELEVANT_PERIOD' };
  }
  // Existing affected shifts must be checked (PD-3.0-013 rule 6). Include shifts overlapping the
  // relevant period. Open-ended end means from start onward.
  let rows: any[] = [];
  if (typeof db.query === 'function') {
    const res = await db.query(
      `SELECT DISTINCT COALESCE(NULLIF(TRIM(branch), ''), NULL) AS branch
       FROM shifts
       WHERE team_id = $1
         AND user_id = $2
         AND start_time::date <= COALESCE($4::date, 'infinity'::date)
         AND end_time::date >= $3::date`,
      [teamId, targetUserId, start, end]
    );
    rows = Array.isArray(res?.rows) ? res.rows : [];
  } else {
    const res: any = await sql<any>`
      SELECT DISTINCT COALESCE(NULLIF(TRIM(branch), ''), NULL) AS branch
      FROM shifts
      WHERE team_id = ${teamId}
        AND user_id = ${targetUserId}
        AND start_time::date <= COALESCE(${end}::date, 'infinity'::date)
        AND end_time::date >= ${start}::date
    `.execute(db as any);
    rows = Array.isArray(res?.rows) ? res.rows : Array.isArray(res) ? res : [];
  }
  const branches: string[] = [];
  for (const r of rows) {
    const b = normalizeBranchValue(r.branch);
    if (!b) {
      return { ok: false, reason: 'AFFECTED_SHIFT_WORKPLACE_UNVERIFIABLE' };
    }
    if (!branches.includes(b)) branches.push(b);
  }
  return { ok: true, branches };
}

async function ensureActorCanManageTargetMember(
  req: Request,
  teamId: string,
  targetUserId: string,
  deps: RequestRoutesDeps,
  resourceLabel: string,
  opts?: {
    db?: TxOrClient;
    relevantPeriod?: { start: string; end?: string | null };
    requiredPermission?: string;
  }
): Promise<TargetAccessResult> {
  const reqActorScope = getActorWorkplaceScope(req);
  if (!reqActorScope) {
    return { ok: false, status: 403, body: { error: 'Organisation authorization scope is missing.', code: 'MEMBERSHIP_NOT_FOUND' } };
  }

  const db = opts?.db;
  let actorScope: WorkplaceScope = reqActorScope;
  let targetScope: {
    exists: boolean;
    membershipStatus?: string;
    role?: string;
    assignedBranch?: string | null;
    authorizedBranches?: string[] | null;
    isOrgWide?: boolean;
    dbUnavailable?: boolean;
  };

  if (db) {
    try {
      const actorDb = await getScopeFromDb(db, teamId, req.user!.id);
      if (!actorDb.exists || String(actorDb.membershipStatus || '').toUpperCase() !== 'ACTIVE') {
        return { ok: false, status: 403, body: { error: 'Active organisation membership required.', code: 'MEMBERSHIP_NOT_FOUND' } };
      }
      const actorRole = String(actorDb.role || '').toUpperCase();
      let actorBranches: string[] = [];
      if (!actorDb.isOrgWide) {
        const actorWorkplaces = computeCompleteTargetWorkplaceSet(actorDb.assignedBranch, actorDb.authorizedBranches);
        if (!actorWorkplaces.ok) {
          return {
            ok: false,
            status: 403,
            body: { error: 'Organisation authorization scope is ambiguous or incomplete.', code: 'WORKPLACE_SCOPE_UNVERIFIABLE', details: { reason: actorWorkplaces.reason } },
          };
        }
        actorBranches = actorWorkplaces.branches;
      }

      const actorMembershipId = actorDb.membershipId || reqActorScope.membershipId;
      if (opts?.requiredPermission && actorRole !== 'OWNER') {
        if (!actorMembershipId || !(await hasPermissionGrantInTx(db, teamId, actorMembershipId, opts.requiredPermission))) {
          return {
            ok: false,
            status: 403,
            body: {
              error: 'Required Manager permission is not granted.',
              code: 'PERMISSION_REQUIRED',
              details: { missingPermissions: [opts.requiredPermission] },
            },
          };
        }
      }

      actorScope = {
        ...reqActorScope,
        teamId,
        userId: req.user!.id,
        membershipId: actorMembershipId,
        role: (actorRole === 'OWNER' || actorRole === 'MANAGER' || actorRole === 'STAFF') ? actorRole : reqActorScope.role,
        membershipStatus: String(actorDb.membershipStatus || reqActorScope.membershipStatus || '').toUpperCase(),
        assignedBranch: actorDb.assignedBranch ?? null,
        authorizedBranches: actorBranches,
        isOrgWide: Boolean(actorDb.isOrgWide),
      };
      targetScope = await getScopeFromDb(db, teamId, targetUserId);
    } catch {
      return { ok: false, status: 503, body: { error: 'Database unavailable while verifying workplace authorization.', code: 'DB_UNAVAILABLE' } };
    }
  } else {
    targetScope = await deps.getMemberWorkplaceScope(teamId, targetUserId);
  }

  if (targetScope.dbUnavailable) {
    return { ok: false, status: 503, body: { error: 'Database unavailable while verifying workplace authorization.', code: 'DB_UNAVAILABLE' } };
  }
  if (!targetScope.exists || String(targetScope.membershipStatus || '').toUpperCase() !== 'ACTIVE') {
    return { ok: false, status: 404, body: { error: `${resourceLabel} not found.` } };
  }

  // PD-3.0-013 rule 9: Owner org-wide authority remains subject to existing org membership/permission architecture.
  if (actorScope.role === 'OWNER' && actorScope.isOrgWide) return { ok: true };

  const complete = computeCompleteTargetWorkplaceSet(targetScope.assignedBranch, targetScope.authorizedBranches);
  if (!complete.ok) {
    // Rule 4: if complete relevant workplace scope cannot be established reliably, approval is Owner-only.
    return {
      ok: false,
      status: 403,
      body: { error: `Complete workplace scope for this ${resourceLabel} cannot be verified. Owner review is required.`, code: 'WORKPLACE_SCOPE_UNVERIFIABLE', details: { reason: complete.reason } },
    };
  }

  const relevantBranches = new Set<string>(complete.branches);
  if (opts?.relevantPeriod) {
    if (db) {
      try {
        const affected = await getAffectedShiftBranchesInPeriod(db, teamId, targetUserId, opts.relevantPeriod);
        if (!affected.ok) {
          return {
            ok: false,
            status: 403,
            body: { error: `Complete workplace scope for this ${resourceLabel} cannot be verified. Owner review is required.`, code: 'WORKPLACE_SCOPE_UNVERIFIABLE', details: { reason: affected.reason } },
          };
        }
        for (const b of affected.branches) relevantBranches.add(b);
      } catch {
        return { ok: false, status: 503, body: { error: 'Database unavailable while verifying workplace authorization.', code: 'DB_UNAVAILABLE' } };
      }
    } else if (deps.isInMemoryFallbackAllowed()) {
      // Dev/test in-memory fallback only: check in-memory shifts for affected period.
      const start = String(opts.relevantPeriod.start || '').slice(0, 10);
      const end = opts.relevantPeriod.end ? String(opts.relevantPeriod.end).slice(0, 10) : null;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || (end && !/^\d{4}-\d{2}-\d{2}$/.test(end))) {
        return {
          ok: false,
          status: 403,
          body: { error: `Complete workplace scope for this ${resourceLabel} cannot be verified. Owner review is required.`, code: 'WORKPLACE_SCOPE_UNVERIFIABLE', details: { reason: 'INVALID_RELEVANT_PERIOD' } },
        };
      }
      const shifts = deps.inMemoryShiftsByTeam.get(teamId) || [];
      for (const s of shifts) {
        if (String(s.assignedUserId || s.assigned_user_id || '') !== String(targetUserId)) continue;
        const sStart = String(s.startTime || s.start_time || '').slice(0, 10);
        const sEnd = String(s.endTime || s.end_time || '').slice(0, 10);
        if (!sStart || !sEnd) {
          return { ok: false, status: 403, body: { error: `Complete workplace scope for this ${resourceLabel} cannot be verified. Owner review is required.`, code: 'WORKPLACE_SCOPE_UNVERIFIABLE', details: { reason: 'AFFECTED_SHIFT_TIME_UNVERIFIABLE' } } };
        }
        const overlaps = sStart <= (end || '9999-12-31') && sEnd >= start;
        if (!overlaps) continue;
        const b = normalizeBranchValue(s.branch);
        if (!b) {
          return { ok: false, status: 403, body: { error: `Complete workplace scope for this ${resourceLabel} cannot be verified. Owner review is required.`, code: 'WORKPLACE_SCOPE_UNVERIFIABLE', details: { reason: 'AFFECTED_SHIFT_WORKPLACE_UNVERIFIABLE' } } };
        }
        relevantBranches.add(b);
      }
    } else {
      // No tx/db and no in-memory fallback: cannot reliably verify affected shifts. Fail closed.
      if (!(actorScope.role === 'OWNER' && actorScope.isOrgWide)) {
        return {
          ok: false,
          status: 403,
          body: { error: `Complete workplace scope for this ${resourceLabel} cannot be verified. Owner review is required.`, code: 'WORKPLACE_SCOPE_UNVERIFIABLE', details: { reason: 'NO_DB_FOR_PERIOD_SCOPE' } },
        };
      }
    }
  }

  if (actorScope.isOrgWide) return { ok: true };

  // PD-3.0-013 rule 2/3: Manager must have authority over EVERY relevant workplace.
  for (const branch of relevantBranches) {
    if (!canAccessBranch(actorScope, branch)) {
      return {
        ok: false,
        status: 403,
        body: { error: `You do not have workplace access to every relevant workplace for this ${resourceLabel}.`, code: 'WORKPLACE_FORBIDDEN' },
      };
    }
  }

  return { ok: true };
}

async function resolveDbMemberInfo(
  teamId: string,
  userId: string,
  reqUser: Express.Request['user'],
  deps: RequestRoutesDeps
) {
  const fallback = resolveRequestedMemberInfo(teamId, userId, reqUser?.email, deps);
  try {
    const res = await deps.primaryPool.query<{
      name: string;
      membershipId: string;
      rotaEmployeeId: string;
      companyStaffId: string | null;
      role: string;
      membershipStatus: string;
      assignedBranch: string | null;
    }>(
      `SELECT u.name,
              tm.id as "membershipId",
              tm.rota_employee_id as "rotaEmployeeId",
              tm.company_staff_id as "companyStaffId",
              tm.role,
              tm.membership_status as "membershipStatus",
              tm.assigned_branch as "assignedBranch"
       FROM users u
       JOIN team_memberships tm ON tm.user_id = u.id AND tm.team_id = $1
       WHERE u.id = $2
       LIMIT 1`,
      [teamId, userId]
    );
    if (res.rows[0]) {
      return {
        exists: res.rows[0].membershipStatus !== 'REJECTED',
        membershipStatus: res.rows[0].membershipStatus,
        role: res.rows[0].role as 'OWNER' | 'MANAGER' | 'STAFF',
        staffName: res.rows[0].name,
        membershipId: res.rows[0].membershipId,
        rotaEmployeeId: res.rows[0].rotaEmployeeId,
        companyStaffId: res.rows[0].companyStaffId,
        assignedBranch: res.rows[0].assignedBranch ?? null,
      };
    }
  } catch {
    // Fall back to in-memory membership inspection when DB unavailable
  }

  const scope = await deps.getMemberWorkplaceScope(teamId, userId);
  return {
    exists: scope.exists,
    membershipStatus: scope.membershipStatus || 'ACTIVE',
    role: (scope.role || fallback.role || reqUser?.role) as 'OWNER' | 'MANAGER' | 'STAFF',
    staffName: fallback.staffName,
    membershipId: fallback.membershipId,
    rotaEmployeeId: fallback.rotaEmployeeId,
    companyStaffId: fallback.companyStaffId,
    assignedBranch: scope.assignedBranch ?? null,
  };
}

async function listOrgManagerUserIds(teamId: string, deps: RequestRoutesDeps): Promise<string[]> {
  const ids = new Set<string>();
  try {
    const dbRes = await deps.primaryPool.query<{ user_id: string }>(
      `SELECT user_id FROM team_memberships
       WHERE team_id = $1 AND role IN ('OWNER', 'MANAGER') AND membership_status <> 'REJECTED'`,
      [teamId]
    );
    for (const r of dbRes.rows) ids.add(r.user_id);
  } catch { }

  for (const m of deps.inMemoryMembersByTeam.get(teamId) || []) {
    if ((m.role === 'OWNER' || m.role === 'MANAGER') && m.membershipStatus !== 'REJECTED') {
      ids.add(m.id || m.userId);
    }
  }
  for (const [uid, memberships] of deps.inMemoryMembershipsByUser.entries()) {
    if (
      memberships.some(
        (m: any) =>
          m.teamId === teamId &&
          (m.role === 'OWNER' || m.role === 'MANAGER') &&
          m.membershipStatus !== 'REJECTED'
      )
    ) {
      ids.add(uid);
    }
  }
  return Array.from(ids);
}

async function emitScopedNotification(
  payload: ActivityNotificationPayload,
  deps: RequestRoutesDeps
): Promise<void> {
  const feedId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const idempKey = payload.idempotencyKey || `${payload.type}:${feedId}`;

  const memFeed = deps.inMemoryActivityFeedByTeam.get(payload.teamId) || [];
  if (!memFeed.some((item) => item.idempotencyKey && item.idempotencyKey === idempKey)) {
    deps.inMemoryActivityFeedByTeam.set(payload.teamId, [
      {
        id: feedId,
        teamId: payload.teamId,
        actorId: payload.actorId,
        type: payload.type,
        visibility: payload.visibility,
        targetUserId: payload.targetUserId || null,
        idempotencyKey: idempKey,
        details: payload.details,
        createdAt,
      },
      ...memFeed,
    ]);
  }

  try {
    await withTenantPgClient(payload.teamId, (client) =>
      client.query(
        `INSERT INTO activity_feed (id, team_id, actor_id, type, details, visibility, target_user_id, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (team_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
        [
          feedId,
          payload.teamId,
          payload.actorId,
          payload.type,
          JSON.stringify(payload.details),
          payload.visibility,
          payload.targetUserId || null,
          idempKey,
        ]
      )
    );
  } catch { }

  if (payload.pushTitle && payload.pushBody && payload.pushEventType) {
    const recipients =
      payload.recipientUserIds && payload.recipientUserIds.length > 0
        ? payload.recipientUserIds
        : payload.visibility === 'MANAGERS'
          ? await listOrgManagerUserIds(payload.teamId, deps)
          : payload.targetUserId
            ? [payload.targetUserId]
            : [];

    for (const targetUid of recipients) {
      if (!targetUid) continue;
      const safeJobId = `${idempKey}:${targetUid}`.replace(/[:]/g, '_').slice(0, 120);
      void deps.notificationQueue
        .add(
          payload.pushEventType,
          {
            teamId: payload.teamId,
            targetUserId: targetUid,
            title: payload.pushTitle,
            body: payload.pushBody,
            eventType: payload.pushEventType,
            isUrgent: Boolean(payload.isUrgent),
            data: payload.details,
          },
          { jobId: safeJobId }
        )
        .catch(() => { });
    }
  }
}

function normalizeAvailabilityDaysInput(rawDays: any[]): {
  ok: true;
  days: Array<{
    dayIndex: number;
    isAvailable: boolean;
    preferredWindow: string;
    startTime: string | null;
    endTime: string | null;
  }>;
} | { ok: false; error: string } {
  if (!Array.isArray(rawDays) || rawDays.length === 0) {
    return { ok: false, error: 'At least one weekday availability entry is required.' };
  }
  const seen = new Set<number>();
  const normalized: Array<{
    dayIndex: number;
    isAvailable: boolean;
    preferredWindow: string;
    startTime: string | null;
    endTime: string | null;
  }> = [];

  for (const item of rawDays) {
    const dayIndex = Number(item?.dayIndex);
    if (!Number.isInteger(dayIndex) || dayIndex < 0 || dayIndex > 6) {
      return { ok: false, error: 'Each weekday entry requires dayIndex integer between 0 and 6.' };
    }
    if (seen.has(dayIndex)) {
      return { ok: false, error: `Duplicate weekday entry for dayIndex ${dayIndex}.` };
    }
    seen.add(dayIndex);

    const isAvailable = Boolean(item?.isAvailable);
    const preferredWindow = String(item?.preferredWindow || 'ALL').toUpperCase();
    if (!VALID_WINDOWS.has(preferredWindow)) {
      return { ok: false, error: `Invalid preferredWindow "${item?.preferredWindow}".` };
    }

    const startTime = item?.startTime ? String(item.startTime).trim() : null;
    const endTime = item?.endTime ? String(item.endTime).trim() : null;
    if ((startTime && !endTime) || (!startTime && endTime)) {
      return { ok: false, error: 'Both startTime and endTime are required when specifying custom hours.' };
    }
    if (startTime && endTime) {
      if (!isValidHhmm(startTime) || !isValidHhmm(endTime)) {
        return { ok: false, error: 'Time range must use 24-hour HH:MM format.' };
      }
      if (startTime === endTime) {
        return { ok: false, error: 'Availability startTime and endTime cannot be identical.' };
      }
    }

    normalized.push({
      dayIndex,
      isAvailable,
      preferredWindow,
      startTime: isAvailable ? startTime : null,
      endTime: isAvailable ? endTime : null,
    });
  }

  normalized.sort((a, b) => a.dayIndex - b.dayIndex);
  return { ok: true, days: normalized };
}

function mergeWeeklyDays(
  existing: AvailabilityRecord[],
  updates: Array<{
    dayIndex: number;
    isAvailable: boolean;
    preferredWindow: string;
    startTime: string | null;
    endTime: string | null;
  }>,
  effectiveFrom: string,
  effectiveTo: string | null
): AvailabilityRecord[] {
  const byDay = new Map<number, AvailabilityRecord>();
  for (let d = 0; d < 7; d++) {
    const prev = existing.find((e) => e.dayIndex === d);
    byDay.set(d, {
      dayIndex: d,
      isAvailable: prev ? Boolean(prev.isAvailable) : true,
      preferredWindow: (prev?.preferredWindow as any) || 'ALL',
      startTime: prev?.startTime ?? null,
      endTime: prev?.endTime ?? null,
      effectiveFrom: prev?.effectiveFrom ?? null,
      effectiveTo: prev?.effectiveTo ?? null,
    });
  }
  for (const upd of updates) {
    byDay.set(upd.dayIndex, {
      dayIndex: upd.dayIndex,
      isAvailable: upd.isAvailable,
      preferredWindow: upd.preferredWindow as any,
      startTime: upd.startTime,
      endTime: upd.endTime,
      effectiveFrom,
      effectiveTo,
    });
  }
  return Array.from(byDay.values()).sort((a, b) => a.dayIndex - b.dayIndex);
}

async function getCurrentApprovedAvailabilityForUser(
  teamId: string,
  userId: string,
  deps: RequestRoutesDeps
): Promise<AvailabilityRecord[]> {
  try {
    const dbRes = await withTenantPgClient(
      teamId,
      (client) =>
        client.query<{
          dayIndex: number;
          isAvailable: boolean;
          preferredWindow: string;
          startTime: string | null;
          endTime: string | null;
          effectiveFrom: string | null;
          effectiveTo: string | null;
        }>(
          `SELECT day_of_week as "dayIndex",
                  is_available as "isAvailable",
                  preferred_window as "preferredWindow",
                  start_time as "startTime",
                  end_time as "endTime",
                  effective_from::text as "effectiveFrom",
                  effective_to::text as "effectiveTo"
           FROM staff_availability
           WHERE team_id = $1 AND user_id = $2
           ORDER BY day_of_week ASC`,
          [teamId, userId]
        ),
      await deps.getDbClientForRead(userId)
    );
    if (dbRes.rows.length > 0) {
      return dbRes.rows.map((r) => ({
        dayIndex: Number(r.dayIndex),
        isAvailable: Boolean(r.isAvailable),
        preferredWindow: (r.preferredWindow || 'ALL') as any,
        startTime: r.startTime,
        endTime: r.endTime,
        effectiveFrom: r.effectiveFrom,
        effectiveTo: r.effectiveTo,
      }));
    }
  } catch { }

  const mem = deps.inMemoryAvailabilityByTeamUser.get(`${teamId}::${userId}`);
  if (mem?.days?.length) {
    return mem.days.map((d: any) => ({
      dayIndex: Number(d.dayIndex),
      isAvailable: Boolean(d.isAvailable),
      preferredWindow: (d.preferredWindow || 'ALL') as any,
      startTime: d.startTime ?? null,
      endTime: d.endTime ?? null,
      effectiveFrom: d.effectiveFrom ?? null,
      effectiveTo: d.effectiveTo ?? null,
    }));
  }

  return [];
}

async function listMemberShiftsInTeam(
  teamId: string,
  userId: string,
  deps: RequestRoutesDeps
): Promise<Array<{ id: string; startTime: string; endTime: string; roleRequired: string; department: string; branch?: string | null; status: string }>> {
  const byId = new Map<string, any>();
  try {
    const dbRes = await withTenantPgClient(
      teamId,
      (client) =>
        client.query<{
          id: string;
          startTime: Date;
          endTime: Date;
          roleRequired: string;
          department: string;
          branch: string | null;
          status: string;
        }>(
          `SELECT id, start_time as "startTime", end_time as "endTime", role_required as "roleRequired",
                  department, branch, status
           FROM shifts
           WHERE team_id = $1 AND user_id = $2 AND status IN ('PUBLISHED', 'SWAP_REQUESTED', 'DISPUTED')
           ORDER BY start_time ASC`,
          [teamId, userId]
        ),
      await deps.getDbClientForRead(userId)
    );
    for (const r of dbRes.rows) {
      byId.set(r.id, {
        id: r.id,
        startTime: new Date(r.startTime).toISOString(),
        endTime: new Date(r.endTime).toISOString(),
        roleRequired: r.roleRequired,
        department: r.department,
        branch: r.branch,
        status: r.status,
      });
    }
  } catch { }

  for (const s of deps.inMemoryShiftsByTeam.get(teamId) || []) {
    if (
      (s.assignedUserId === userId || s.userId === userId) &&
      s.status !== 'DRAFT' &&
      s.status !== 'OPEN' &&
      !byId.has(s.id)
    ) {
      byId.set(s.id, {
        id: s.id,
        startTime: s.startTime,
        endTime: s.endTime,
        roleRequired: s.roleRequired,
        department: s.department,
        branch: s.branch,
        status: s.status,
      });
    }
  }

  return Array.from(byId.values());
}

function findTimeOffConflictsForShifts(
  shifts: Array<{ id: string; startTime: string; endTime: string; roleRequired: string; department: string; branch?: string | null; status: string }>,
  leave: {
    startDate: string;
    endDate: string;
    isPartialDay?: boolean;
    startTime?: string | null;
    endTime?: string | null;
  }
) {
  return shifts.filter((s) => doesShiftOverlapTimeOff(s, leave));
}

function findAvailabilityConflictsForShifts(
  shifts: Array<{ id: string; startTime: string; endTime: string; roleRequired: string; department: string; branch?: string | null; status: string }>,
  rules: AvailabilityRecord[]
) {
  const conflicts: Array<typeof shifts[number] & { conflictReason: string }> = [];
  for (const s of shifts) {
    const chk = doesShiftConflictWithAvailability(s, rules);
    if (chk.conflicts) {
      conflicts.push({
        ...s,
        conflictReason: chk.reason || 'Conflicts with updated recurring availability',
      });
    }
  }
  return conflicts;
}

async function flagConflictingShifts(
  teamId: string,
  shiftConflicts: Array<{ id: string; conflictReason?: string }>,
  defaultReason: string,
  markNeedsCoverage: boolean,
  deps: RequestRoutesDeps
): Promise<void> {
  if (shiftConflicts.length === 0) return;
  const reasonById = new Map<string, string>();
  for (const sc of shiftConflicts) {
    reasonById.set(sc.id, sc.conflictReason || defaultReason);
  }

  const currentMem = deps.inMemoryShiftsByTeam.get(teamId) || [];
  if (currentMem.length > 0) {
    deps.inMemoryShiftsByTeam.set(
      teamId,
      currentMem.map((s) =>
        reasonById.has(s.id)
          ? {
              ...s,
              conflictFlag: true,
              conflictReason: reasonById.get(s.id),
              needsCoverage: markNeedsCoverage ? true : Boolean(s.needsCoverage),
            }
          : s
      )
    );
  }

  try {
    await withTenantPgClient(teamId, async (client) => {
      for (const [shiftId, reason] of reasonById.entries()) {
        await client.query(
          `UPDATE shifts
           SET conflict_flag = TRUE,
               conflict_reason = $1,
               needs_coverage = CASE WHEN $2::boolean THEN TRUE ELSE needs_coverage END,
               updated_at = NOW()
           WHERE id = $3 AND team_id = $4`,
          [reason, markNeedsCoverage, shiftId, teamId]
        );
      }
    });
  } catch { }
}

function doTimeRangesOverlap(
  aStart: string,
  aEnd: string,
  bStart: string,
  bEnd: string
): boolean {
  const as = parseTimeToMinutes(aStart);
  const ae = parseTimeToMinutes(aEnd);
  const bs = parseTimeToMinutes(bStart);
  const be = parseTimeToMinutes(bEnd);
  if (as === null || ae === null || bs === null || be === null) return true;
  return as < be && bs < ae;
}

function doLeaveRequestsOverlap(
  a: { startDate: string; endDate: string; isPartialDay?: boolean; startTime?: string | null; endTime?: string | null },
  b: { startDate: string; endDate: string; isPartialDay?: boolean; startTime?: string | null; endTime?: string | null }
): boolean {
  if (a.endDate < b.startDate || b.endDate < a.startDate) return false;
  if (!a.isPartialDay || !b.isPartialDay) return true;
  if (!a.startTime || !a.endTime || !b.startTime || !b.endTime) return true;
  return doTimeRangesOverlap(a.startTime, a.endTime, b.startTime, b.endTime);
}

/**
 * Checks whether assigning a shift to (teamId, userId) violates approved time off or availability
 * (strictly blocking APPROVED time off; and during self-claim also blocking PENDING requests).
 */
export async function checkShiftAssignmentRestrictions(
  params: {
    teamId: string;
    userId: string;
    startTime: string;
    endTime: string;
    includePendingRequests: boolean;
    /** When true, database read failures throw instead of falling back to in-memory state. */
    strictDb?: boolean;
  },
  deps: Pick<
    RequestRoutesDeps,
    | 'getDbClientForRead'
    | 'inMemoryTimeOffByTeam'
    | 'inMemoryAvailabilityByTeamUser'
    | 'inMemoryAvailabilityRequestsByTeam'
  >
): Promise<{ conflict: boolean; reason?: string }> {
  const { teamId, userId, startTime, endTime, includePendingRequests, strictDb = false } = params;
  const targetStatuses = includePendingRequests
    ? ['APPROVED', 'PENDING', 'CLARIFICATION_REQUESTED']
    : ['APPROVED'];

  const leaveMap = new Map<string, any>();
  try {
    const dbRes = await withTenantPgClient(
      teamId,
      (client) =>
        client.query<{
          id: string;
          startDate: string;
          endDate: string;
          isPartialDay: boolean;
          startTime: string | null;
          endTime: string | null;
          status: string;
        }>(
          `SELECT id, start_date::text as "startDate", end_date::text as "endDate",
                  COALESCE(is_partial_day, false) as "isPartialDay",
                  start_time as "startTime", end_time as "endTime", status
           FROM time_off_requests
           WHERE team_id = $1 AND user_id = $2 AND status = ANY($3::text[])`,
          [teamId, userId, targetStatuses]
        ),
      await deps.getDbClientForRead(userId)
    );
    for (const r of dbRes.rows) {
      leaveMap.set(r.id, r);
    }
  } catch (err) {
    if (strictDb) throw err;
  }

  for (const r of deps.inMemoryTimeOffByTeam.get(teamId) || []) {
    if (r.userId === userId && targetStatuses.includes(r.status) && !leaveMap.has(r.id)) {
      leaveMap.set(r.id, r);
    }
  }

  for (const leave of leaveMap.values()) {
    if (doesShiftOverlapTimeOff({ startTime, endTime }, leave)) {
      const label = leave.status === 'APPROVED' ? 'approved time off' : 'a pending time-off request';
      return {
        conflict: true,
        reason: `Shift overlaps employee's ${label} (${leave.startDate} to ${leave.endDate}).`,
      };
    }
  }

  if (includePendingRequests) {
    const pendingAvailMap = new Map<string, any>();
    try {
      const dbAvailReq = await withTenantPgClient(
        teamId,
        (client) =>
          client.query<{
            id: string;
            effectiveFrom: string;
            effectiveTo: string | null;
            requestedDays: any[];
          }>(
            `SELECT id, effective_from::text as "effectiveFrom", effective_to::text as "effectiveTo",
                    requested_days as "requestedDays"
             FROM availability_change_requests
             WHERE team_id = $1 AND user_id = $2 AND status IN ('PENDING', 'CLARIFICATION_REQUESTED')`,
            [teamId, userId]
          ),
        await deps.getDbClientForRead(userId)
      );
      for (const r of dbAvailReq.rows) pendingAvailMap.set(r.id, r);
    } catch (err) {
      if (strictDb) throw err;
    }

    for (const r of deps.inMemoryAvailabilityRequestsByTeam.get(teamId) || []) {
      if (
        r.userId === userId &&
        (r.status === 'PENDING' || r.status === 'CLARIFICATION_REQUESTED') &&
        !pendingAvailMap.has(r.id)
      ) {
        pendingAvailMap.set(r.id, r);
      }
    }

    for (const reqItem of pendingAvailMap.values()) {
      const rules: AvailabilityRecord[] = (reqItem.requestedDays || []).map((d: any) => ({
        dayIndex: Number(d.dayIndex),
        isAvailable: Boolean(d.isAvailable),
        preferredWindow: d.preferredWindow || 'ALL',
        startTime: d.startTime ?? null,
        endTime: d.endTime ?? null,
        effectiveFrom: reqItem.effectiveFrom,
        effectiveTo: reqItem.effectiveTo ?? null,
      }));
      const chk = doesShiftConflictWithAvailability({ startTime, endTime }, rules);
      if (chk.conflicts) {
        return {
          conflict: true,
          reason: `Shift conflicts with a pending availability change request: ${chk.reason}`,
        };
      }
    }
  }

  // Also check approved recurring availability rules
  const approvedRules: AvailabilityRecord[] = [];
  try {
    const dbSa = await withTenantPgClient(
      teamId,
      (client) =>
        client.query<AvailabilityRecord>(
          `SELECT day_of_week as "dayIndex", is_available as "isAvailable",
                  preferred_window as "preferredWindow", start_time as "startTime", end_time as "endTime",
                  effective_from::text as "effectiveFrom", effective_to::text as "effectiveTo"
           FROM staff_availability
           WHERE team_id = $1 AND user_id = $2`,
          [teamId, userId]
        ),
      await deps.getDbClientForRead(userId)
    );
    approvedRules.push(...dbSa.rows);
  } catch (err) {
    if (strictDb) throw err;
  }

  if (approvedRules.length === 0) {
    const mem = deps.inMemoryAvailabilityByTeamUser.get(`${teamId}::${userId}`);
    if (mem?.days?.length) {
      approvedRules.push(...mem.days);
    }
  }

  if (approvedRules.length > 0 && includePendingRequests) {
    const chk = doesShiftConflictWithAvailability({ startTime, endTime }, approvedRules);
    if (chk.conflicts) {
      return { conflict: true, reason: chk.reason };
    }
  }

  return { conflict: false };
}

export function registerAvailabilityAndTimeOffRoutes(app: Express, deps: RequestRoutesDeps): void {
  const {
    authenticate,
    enforceTenantIsolation,
    requireRole,
    requireActiveWorkspace,
    primaryPool,
    getDbClientForRead,
    isInMemoryFallbackAllowed,
    markUserWrite,
  } = deps;
  const requireOrgAccess = deps.requireOrgAccess || (() => (_req: Request, _res: Response, next: any) => next());

  // -----------------------------------------------------------------
  // 1. APPROVED AVAILABILITY READ (Role-Scoped: STAFF sees own only; MANAGER/OWNER sees org)
  // -----------------------------------------------------------------
  app.get(
    '/api/teams/:teamId/availability',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess(),
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const memberInfo = await resolveDbMemberInfo(teamId, req.user!.id, req.user, deps);
      if (!memberInfo.exists) {
        res.status(403).json({ error: 'Active membership in this organization is required.' });
        return;
      }

      const isManager = memberInfo.role === 'OWNER' || memberInfo.role === 'MANAGER';
      const targetFilterUserId = isManager
        ? (typeof req.query.userId === 'string' && req.query.userId.trim() ? req.query.userId.trim() : null)
        : req.user!.id;

      // Also guard non-managers requesting someone else's userId explicitly
      if (!isManager && typeof req.query.userId === 'string' && req.query.userId.trim() && req.query.userId.trim() !== req.user!.id) {
        res.status(403).json({ error: 'Employees may only view their own availability.' });
        return;
      }

      try {
        const dbRes = await withTenantPgClient(
          teamId,
          (client) =>
            client.query(
              `SELECT sa.team_id as "teamId", u.id as "userId", tm.id as "membershipId",
                      tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId",
                      tm.role as "memberRole", tm.assigned_branch as "assignedBranch",
                      u.name as "staffName", sa.day_of_week as "dayIndex",
                      sa.is_available as "isAvailable", sa.preferred_window as "preferredWindow",
                      sa.start_time as "startTime", sa.end_time as "endTime",
                      sa.effective_from::text as "effectiveFrom", sa.effective_to::text as "effectiveTo",
                      sa.source_request_id as "sourceRequestId",
                      sa.approved_by as "approvedBy", sa.approved_at as "approvedAt", sa.updated_at as "updatedAt"
               FROM staff_availability sa
               JOIN users u ON sa.user_id = u.id
               LEFT JOIN team_memberships tm ON tm.user_id = sa.user_id AND tm.team_id = sa.team_id
               WHERE sa.team_id = $1
                 AND ($2::uuid IS NULL OR sa.user_id = $2::uuid)
               ORDER BY u.name ASC, sa.day_of_week ASC`,
              [teamId, targetFilterUserId]
            ),
          await getDbClientForRead(req.user!.id)
        );

        let approvedTimeOff: any[] = [];
        let history: any[] = [];
        if (isManager || targetFilterUserId === req.user!.id) {
          try {
            const leaveRes = await withTenantPgClient(
              teamId,
              (client) =>
                client.query(
                  `SELECT tor.id, tor.user_id as "userId", u.name as "staffName",
                          tm.rota_employee_id as "rotaEmployeeId",
                          tor.start_date::text as "startDate", tor.end_date::text as "endDate",
                          COALESCE(tor.is_partial_day, false) as "isPartialDay",
                          tor.start_time as "startTime", tor.end_time as "endTime",
                          tor.leave_type as "leaveType", tor.status
                   FROM time_off_requests tor
                   JOIN users u ON u.id = tor.user_id
                   LEFT JOIN team_memberships tm ON tm.user_id = tor.user_id AND tm.team_id = tor.team_id
                   WHERE tor.team_id = $1 AND tor.status = 'APPROVED'
                     AND ($2::uuid IS NULL OR tor.user_id = $2::uuid)
                   ORDER BY tor.start_date ASC`,
                  [teamId, targetFilterUserId]
                ),
              await getDbClientForRead(req.user!.id)
            );
            approvedTimeOff = leaveRes.rows;

            const histRes = await withTenantPgClient(
              teamId,
              (client) =>
                client.query(
                  `SELECT sah.id, sah.user_id as "userId", sah.effective_from::text as "effectiveFrom",
                          sah.effective_to::text as "effectiveTo", sah.snapshot,
                          sah.source_request_id as "sourceRequestId", sah.approved_by as "approvedBy",
                          sah.approved_at as "approvedAt", sah.archived_at as "archivedAt"
                   FROM staff_availability_history sah
                   WHERE sah.team_id = $1 AND ($2::uuid IS NULL OR sah.user_id = $2::uuid)
                   ORDER BY sah.archived_at DESC
                   LIMIT 25`,
                  [teamId, targetFilterUserId]
                ),
              await getDbClientForRead(req.user!.id)
            );
            history = histRes.rows;
          } catch { }
        }

        if (dbRes.rows.length > 0 || !isInMemoryFallbackAllowed()) {
          res.json({
            availability: dbRes.rows,
            approvedTimeOff,
            history,
          });
          return;
        }
      } catch {
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.' });
          return;
        }
      }

      const teamAvail: any[] = [];
      for (const entry of deps.inMemoryAvailabilityByTeamUser.values()) {
        if (entry.teamId !== teamId) continue;
        if (targetFilterUserId && entry.userId !== targetFilterUserId) continue;
        const info = resolveRequestedMemberInfo(teamId, entry.userId, undefined, deps);
        for (const day of entry.days || []) {
          teamAvail.push({
            teamId: entry.teamId,
            userId: entry.userId,
            membershipId: info.membershipId,
            rotaEmployeeId: info.rotaEmployeeId,
            companyStaffId: info.companyStaffId,
            staffName: info.staffName,
            dayIndex: day.dayIndex,
            isAvailable: Boolean(day.isAvailable),
            preferredWindow: day.preferredWindow || 'ALL',
            startTime: day.startTime ?? null,
            endTime: day.endTime ?? null,
            effectiveFrom: day.effectiveFrom ?? null,
            effectiveTo: day.effectiveTo ?? null,
            sourceRequestId: day.sourceRequestId ?? null,
          });
        }
      }

      const memApprovedTimeOff = (deps.inMemoryTimeOffByTeam.get(teamId) || []).filter(
        (t) =>
          t.status === 'APPROVED' &&
          (!targetFilterUserId || t.userId === targetFilterUserId)
      );
      const memHistory = (deps.inMemoryAvailabilityHistoryByTeam.get(teamId) || []).filter(
        (h) => !targetFilterUserId || h.userId === targetFilterUserId
      );

      res.json({
        availability: teamAvail,
        approvedTimeOff: memApprovedTimeOff,
        history: memHistory,
      });
    }
  );

  // Legacy PUT endpoints preserved for backward compatibility with existing hardening tests
  // (Employee UI MUST submit via POST /availability-requests instead of calling these directly)
  async function handleSaveUserAvailability(
    req: Request,
    res: Response,
    explicitTeamId?: string
  ): Promise<void> {
    const { availability, teamId: bodyTeamId } = req.body || {};
    const targetTeamId = (
      explicitTeamId ||
      (typeof bodyTeamId === 'string' ? bodyTeamId.trim() : '') ||
      req.user!.team_id ||
      ''
    ).trim();
    if (!targetTeamId) {
      res.status(400).json({ error: 'teamId is required to store organization availability.' });
      return;
    }
    if (!Array.isArray(availability)) {
      res.status(400).json({ error: 'availability array is required.' });
      return;
    }
    for (const day of availability) {
      if (
        typeof day?.dayIndex !== 'number' ||
        !Number.isInteger(day.dayIndex) ||
        day.dayIndex < 0 ||
        day.dayIndex > 6
      ) {
        res.status(400).json({ error: 'Each availability entry requires dayIndex integer between 0 and 6.' });
        return;
      }
    }

    const scope = await deps.getMemberWorkplaceScope(targetTeamId, req.user!.id);
    if (!scope.exists) {
      res.status(403).json({
        error: 'Cannot set availability for an organization without an active membership.',
      });
      return;
    }

    try {
      await withTenantPgClient(targetTeamId, async (client) => {
        for (const day of availability) {
          await client.query(
            `INSERT INTO staff_availability (id, user_id, team_id, day_of_week, is_available, preferred_window, start_time, end_time, effective_from, effective_to, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
             ON CONFLICT (team_id, user_id, day_of_week) DO UPDATE
             SET is_available = EXCLUDED.is_available,
                 preferred_window = EXCLUDED.preferred_window,
                 start_time = EXCLUDED.start_time,
                 end_time = EXCLUDED.end_time,
                 effective_from = EXCLUDED.effective_from,
                 effective_to = EXCLUDED.effective_to,
                 updated_at = NOW()`,
            [
              crypto.randomUUID(),
              req.user!.id,
              targetTeamId,
              day.dayIndex,
              Boolean(day.isAvailable),
              day.preferredWindow || 'ALL',
              day.startTime || null,
              day.endTime || null,
              day.effectiveFrom || null,
              day.effectiveTo || null,
            ]
          );
        }
      });
      await markUserWrite(req.user!.id);
    } catch {
      if (!isInMemoryFallbackAllowed()) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }
    }
    deps.inMemoryAvailabilityByTeamUser.set(`${targetTeamId}::${req.user!.id}`, {
      teamId: targetTeamId,
      userId: req.user!.id,
      days: availability,
    });

    const saved =
      deps.inMemoryAvailabilityByTeamUser.get(`${targetTeamId}::${req.user!.id}`)?.days || [];
    res.json({ success: true, teamId: targetTeamId, availability: saved });
  }

  app.put('/api/users/me/availability', authenticate, async (req: Request, res: Response): Promise<void> => {
    await handleSaveUserAvailability(req, res);
  });

  app.put(
    '/api/teams/:teamId/availability/me',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess(),
    async (req: Request, res: Response): Promise<void> => {
      await handleSaveUserAvailability(req, res, req.params.teamId);
    }
  );

  // -----------------------------------------------------------------
  // 2. RECURRING AVAILABILITY CHANGE REQUESTS
  // -----------------------------------------------------------------
  app.get(
    '/api/teams/:teamId/availability-requests',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess(),
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const memberInfo = await resolveDbMemberInfo(teamId, req.user!.id, req.user, deps);
      if (!memberInfo.exists) {
        res.status(403).json({ error: 'Active membership in this organization is required.' });
        return;
      }
      const isManager = memberInfo.role === 'OWNER' || memberInfo.role === 'MANAGER';
      const statusFilter = typeof req.query.status === 'string' && req.query.status.trim()
        ? req.query.status.trim().toUpperCase()
        : null;
      const requestedUserFilter = typeof req.query.userId === 'string' && req.query.userId.trim()
        ? req.query.userId.trim()
        : null;

      if (!isManager && requestedUserFilter && requestedUserFilter !== req.user!.id) {
        res.status(403).json({ error: 'Employees can only view their own availability change requests.' });
        return;
      }
      const userIdFilter = isManager ? requestedUserFilter : req.user!.id;

      let rows: any[] = [];
      try {
        const dbRes = await withTenantPgClient(
          teamId,
          (client) =>
            client.query(
              `SELECT acr.id, acr.team_id as "teamId", acr.user_id as "userId",
                      COALESCE(acr.membership_id, tm.id) as "membershipId",
                      tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId",
                      u.name as "staffName",
                      acr.effective_from::text as "effectiveFrom",
                      acr.effective_to::text as "effectiveTo",
                      acr.requested_days as "requestedDays",
                      acr.previous_snapshot as "previousSnapshot",
                      acr.reason, acr.status,
                      acr.manager_comment as "managerComment",
                      acr.clarification_prompt as "clarificationPrompt",
                      acr.reviewed_by as "reviewedBy",
                      rev.name as "reviewedByName",
                      acr.decision_at as "decisionAt",
                      acr.created_at as "createdAt",
                      acr.updated_at as "updatedAt"
               FROM availability_change_requests acr
               JOIN users u ON u.id = acr.user_id
               LEFT JOIN users rev ON rev.id = acr.reviewed_by
               LEFT JOIN team_memberships tm ON tm.user_id = acr.user_id AND tm.team_id = acr.team_id
               WHERE acr.team_id = $1
                 AND ($2::uuid IS NULL OR acr.user_id = $2::uuid)
                 AND ($3::text IS NULL OR acr.status = $3::text)
               ORDER BY acr.created_at DESC`,
              [teamId, userIdFilter, statusFilter]
            ),
          await getDbClientForRead(req.user!.id)
        );
        rows = dbRes.rows;
      } catch {
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.' });
          return;
        }
      }

      if (rows.length === 0) {
        const memList = deps.inMemoryAvailabilityRequestsByTeam.get(teamId) || [];
        rows = memList.filter((r) => {
          if (userIdFilter && r.userId !== userIdFilter) return false;
          if (statusFilter && r.status !== statusFilter) return false;
          return true;
        });
      }

      // Enrich pending/clarification items for manager review with current availability & conflicting shifts
      const enriched = await Promise.all(
        rows.map(async (row) => {
          const currentAvailability =
            row.previousSnapshot ||
            (await getCurrentApprovedAvailabilityForUser(teamId, row.userId, deps));
          const memberShifts = await listMemberShiftsInTeam(teamId, row.userId, deps);
          const rulesForCheck: AvailabilityRecord[] = (row.requestedDays || []).map((d: any) => ({
            dayIndex: Number(d.dayIndex),
            isAvailable: Boolean(d.isAvailable),
            preferredWindow: d.preferredWindow || 'ALL',
            startTime: d.startTime ?? null,
            endTime: d.endTime ?? null,
            effectiveFrom: row.effectiveFrom,
            effectiveTo: row.effectiveTo ?? null,
          }));
          const conflictingShifts = findAvailabilityConflictsForShifts(memberShifts, rulesForCheck);
          return {
            ...row,
            currentAvailability,
            conflictingShifts,
          };
        })
      );

      res.json({ requests: enriched });
    }
  );

  app.post(
    '/api/teams/:teamId/availability-requests',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess(),
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const memberInfo = await resolveDbMemberInfo(teamId, req.user!.id, req.user, deps);
      if (!memberInfo.exists) {
        res.status(403).json({ error: 'Active membership in this organization is required.' });
        return;
      }

      const { effectiveFrom, effectiveTo, requestedDays, reason } = req.body || {};
      if (!isValidIsoDate(effectiveFrom)) {
        res.status(400).json({ error: 'Valid effectiveFrom date (YYYY-MM-DD) is required.' });
        return;
      }
      const cleanEffectiveTo =
        effectiveTo && String(effectiveTo).trim() ? String(effectiveTo).trim() : null;
      if (cleanEffectiveTo && !isValidIsoDate(cleanEffectiveTo)) {
        res.status(400).json({ error: 'effectiveTo must be a valid YYYY-MM-DD date.' });
        return;
      }
      if (cleanEffectiveTo && cleanEffectiveTo < effectiveFrom) {
        res.status(400).json({ error: 'effectiveTo cannot be before effectiveFrom.' });
        return;
      }

      const cleanReason = typeof reason === 'string' ? reason.trim() : '';
      if (cleanReason.length < 3) {
        res.status(400).json({ error: 'A brief reason (at least 3 characters) is required.' });
        return;
      }

      const dayCheck = normalizeAvailabilityDaysInput(requestedDays);
      if (!dayCheck.ok) {
        res.status(400).json({ error: dayCheck.error });
        return;
      }

      const idempotencyKey = getIdempotencyKey(req);

      // Idempotency short-circuit in memory / DB
      if (idempotencyKey) {
        try {
          const existingDb = await withTenantPgClient(
            teamId,
            (client) =>
              client.query(
                `SELECT id, team_id as "teamId", user_id as "userId", effective_from::text as "effectiveFrom",
                        effective_to::text as "effectiveTo", requested_days as "requestedDays",
                        previous_snapshot as "previousSnapshot", reason, status, created_at as "createdAt"
                 FROM availability_change_requests
                 WHERE team_id = $1 AND idempotency_key = $2
                 LIMIT 1`,
                [teamId, idempotencyKey]
              ),
            await getDbClientForRead(req.user!.id)
          );
          if (existingDb.rows[0]) {
            res.status(200).json({
              success: true,
              deduplicated: true,
              request: {
                ...existingDb.rows[0],
                staffName: memberInfo.staffName,
                rotaEmployeeId: memberInfo.rotaEmployeeId,
                companyStaffId: memberInfo.companyStaffId,
              },
            });
            return;
          }
        } catch { }

        const memExisting = (deps.inMemoryAvailabilityRequestsByTeam.get(teamId) || []).find(
          (r) => r.idempotencyKey === idempotencyKey
        );
        if (memExisting) {
          res.status(200).json({ success: true, deduplicated: true, request: memExisting });
          return;
        }
      }

      const currentSnapshot = await getCurrentApprovedAvailabilityForUser(teamId, req.user!.id, deps);
      const mergedPreview = mergeWeeklyDays(
        currentSnapshot,
        dayCheck.days,
        effectiveFrom,
        cleanEffectiveTo
      );

      // Conflict preview with already published shifts (never unassigns!)
      const memberShifts = await listMemberShiftsInTeam(teamId, req.user!.id, deps);
      const conflictingShifts = findAvailabilityConflictsForShifts(memberShifts, mergedPreview);

      const requestId = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      const record = {
        id: requestId,
        teamId,
        userId: req.user!.id,
        membershipId: memberInfo.membershipId || null,
        rotaEmployeeId: memberInfo.rotaEmployeeId,
        companyStaffId: memberInfo.companyStaffId,
        staffName: memberInfo.staffName,
        effectiveFrom,
        effectiveTo: cleanEffectiveTo,
        requestedDays: mergedPreview,
        previousSnapshot: currentSnapshot,
        reason: cleanReason,
        status: 'PENDING',
        managerComment: null,
        clarificationPrompt: null,
        reviewedBy: null,
        decisionAt: null,
        idempotencyKey: idempotencyKey || null,
        conflictingShifts,
        createdAt,
        updatedAt: createdAt,
      };

      try {
        await withTenantPgClient(teamId, async (client) => {
          await client.query(
            `INSERT INTO availability_change_requests
               (id, team_id, user_id, membership_id, effective_from, effective_to, requested_days,
                previous_snapshot, reason, status, idempotency_key)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING', $10)`,
            [
              requestId,
              teamId,
              req.user!.id,
              memberInfo.membershipId || null,
              effectiveFrom,
              cleanEffectiveTo,
              JSON.stringify(mergedPreview),
              JSON.stringify(currentSnapshot),
              cleanReason,
              idempotencyKey || null,
            ]
          );
          await recordAuditEvent(client, {
            teamId,
            eventType: 'AVAILABILITY_SUBMITTED',
            visibility: 'PERSONAL_AND_ADMIN',
            actorUserId: req.user!.id,
            actorMembershipId: memberInfo.membershipId || null,
            actorRole: memberInfo.role,
            subjectUserId: req.user!.id,
            subjectMembershipId: memberInfo.membershipId || null,
            workplaceName: memberInfo.assignedBranch ?? null,
            resourceType: 'availability_change_request',
            resourceId: requestId,
            outcome: 'SUCCESS',
            reasonText: cleanReason || null,
            after: {
              status: 'PENDING',
              effectiveFrom,
              effectiveTo: cleanEffectiveTo,
              conflictingShiftCount: conflictingShifts.length,
            },
            correlationId: (req.headers['x-correlation-id'] as string) || null,
            requestId: (req as any).requestId || null,
            idempotencyKey: idempotencyKey
              ? `avail_submit:${req.user!.id}:${idempotencyKey}`
              : `avail_submit:${requestId}`,
          });
        });
        await markUserWrite(req.user!.id);
      } catch (err: any) {
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.' });
          return;
        }
      }

      const currentMem = deps.inMemoryAvailabilityRequestsByTeam.get(teamId) || [];
      deps.inMemoryAvailabilityRequestsByTeam.set(teamId, [record, ...currentMem]);

      await emitScopedNotification(
        {
          teamId,
          actorId: req.user!.id,
          type: 'AVAILABILITY_CHANGE_REQUESTED',
          visibility: 'MANAGERS',
          idempotencyKey: `avail_req_submit_${idempotencyKey || requestId}`,
          details: {
            requestId,
            userId: req.user!.id,
            staffName: memberInfo.staffName,
            rotaEmployeeId: memberInfo.rotaEmployeeId,
            effectiveFrom,
            effectiveTo: cleanEffectiveTo,
            conflictingShiftCount: conflictingShifts.length,
            message: `${memberInfo.staffName} requested an availability change starting ${effectiveFrom}`,
          },
          pushEventType: 'AVAILABILITY_REQUEST',
          pushTitle: 'Availability Change Request',
          pushBody: `${memberInfo.staffName} (${memberInfo.rotaEmployeeId || 'Staff'}) requested a recurring availability change from ${effectiveFrom}.`,
        },
        deps
      );

      res.status(201).json({ success: true, request: record, conflictingShifts });
    }
  );

  app.post(
    '/api/teams/:teamId/availability-requests/:requestId/withdraw',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess(),
    async (req: Request, res: Response): Promise<void> => {
      const { teamId, requestId } = req.params;
      let existing: any = null;
      try {
        const dbRes = await withTenantPgClient(
          teamId,
          (client) =>
            client.query(
              `SELECT id, user_id as "userId", status FROM availability_change_requests WHERE id = $1 AND team_id = $2 LIMIT 1`,
              [requestId, teamId]
            ),
          await getDbClientForRead(req.user!.id)
        );
        existing = dbRes.rows[0] || null;
      } catch { }

      if (!existing) {
        existing = (deps.inMemoryAvailabilityRequestsByTeam.get(teamId) || []).find(
          (r) => r.id === requestId
        );
      }
      if (!existing) {
        res.status(404).json({ error: 'Availability change request not found.' });
        return;
      }
      if (existing.userId !== req.user!.id) {
        res.status(403).json({ error: 'You may only withdraw your own availability request.' });
        return;
      }
      if (existing.status === 'WITHDRAWN') {
        res.json({ success: true, alreadyProcessed: true, status: 'WITHDRAWN' });
        return;
      }
      if (existing.status !== 'PENDING' && existing.status !== 'CLARIFICATION_REQUESTED') {
        res.status(409).json({
          error: `Cannot withdraw request with status "${existing.status}". Submit a new change request instead.`,
        });
        return;
      }

      try {
        await withTenantPgClient(teamId, async (client) => {
          const upd = await client.query(
            `UPDATE availability_change_requests SET status = 'WITHDRAWN', updated_at = NOW()
             WHERE id = $1 AND team_id = $2 AND status IN ('PENDING', 'CLARIFICATION_REQUESTED')
             RETURNING id, user_id, membership_id`,
            [requestId, teamId]
          );
          if ((upd.rowCount ?? 0) === 1) {
            const memRes = await client.query(
              `SELECT assigned_branch FROM team_memberships WHERE team_id = $1 AND user_id = $2 LIMIT 1`,
              [teamId, req.user!.id]
            );
            await recordAuditEvent(client, {
              teamId,
              eventType: 'REQUEST_WITHDRAWN',
              visibility: 'PERSONAL_AND_ADMIN',
              actorUserId: req.user!.id,
              actorMembershipId: upd.rows[0].membership_id ?? (req as any).orgScope?.membershipId ?? null,
              actorRole: (req as any).orgScope?.role ?? req.user!.role,
              subjectUserId: req.user!.id,
              subjectMembershipId: upd.rows[0].membership_id ?? null,
              workplaceName: memRes.rows[0]?.assigned_branch ?? null,
              resourceType: 'availability_change_request',
              resourceId: requestId,
              outcome: 'SUCCESS',
              before: { status: existing.status },
              after: { status: 'WITHDRAWN' },
              correlationId: (req.headers['x-correlation-id'] as string) || null,
              requestId: (req as any).requestId || null,
              idempotencyKey: `avail_withdraw:${requestId}`,
            });
          }
        });
        await markUserWrite(req.user!.id);
      } catch {
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.' });
          return;
        }
      }

      const memList = deps.inMemoryAvailabilityRequestsByTeam.get(teamId) || [];
      deps.inMemoryAvailabilityRequestsByTeam.set(
        teamId,
        memList.map((r) => (r.id === requestId ? { ...r, status: 'WITHDRAWN' } : r))
      );

      res.json({ success: true, requestId, status: 'WITHDRAWN' });
    }
  );

  app.post(
    '/api/teams/:teamId/availability-requests/:requestId/review',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess({ allowedRoles: ['OWNER', 'MANAGER'], requiredPermissions: ['REQ.AVAILABILITY.REVIEW'] }),
    requireActiveWorkspace,
    async (req: Request, res: Response): Promise<void> => {
      const { teamId, requestId } = req.params;
      const { decision, managerComment, clarificationPrompt } = req.body || {};
      const cleanDecision = String(decision || '').toUpperCase();
      if (!['APPROVE', 'REJECT', 'REQUEST_CLARIFICATION'].includes(cleanDecision)) {
        res.status(400).json({ error: 'decision must be APPROVE, REJECT, or REQUEST_CLARIFICATION.' });
        return;
      }

      const reviewerInfo = await resolveDbMemberInfo(teamId, req.user!.id, req.user, deps);

      const commentText = typeof managerComment === 'string' ? managerComment.trim() : '';
      const promptText =
        typeof clarificationPrompt === 'string' ? clarificationPrompt.trim() : commentText;

      if (cleanDecision === 'REJECT' && commentText.length < 2) {
        res.status(400).json({ error: 'A manager comment is required when rejecting an availability request.' });
        return;
      }
      if (cleanDecision === 'REQUEST_CLARIFICATION' && promptText.length < 2) {
        res.status(400).json({ error: 'A clarification message is required.' });
        return;
      }

      const targetStatus =
        cleanDecision === 'APPROVE'
          ? 'APPROVED'
          : cleanDecision === 'REJECT'
            ? 'REJECTED'
            : 'CLARIFICATION_REQUESTED';

      let targetRequest: any = null;
      let alreadyProcessed = false;
      let conflictingShifts: any[] = [];

      // Attempt transactional DB review with row locking
      let dbHandled = false;
      try {
        await withTenantTransaction(teamId, async (trx) => {
          const clientRes = await (trx as any)
            .selectFrom('availability_change_requests')
            .selectAll()
            .where('id', '=', requestId)
            .where('team_id', '=', teamId)
            .forUpdate()
            .executeTakeFirst();

          if (!clientRes) return;
          dbHandled = true;
          targetRequest = clientRes;

          const targetAccess = await ensureActorCanManageTargetMember(
            req,
            teamId,
            String(clientRes.user_id),
            deps,
            'availability request',
            {
              db: trx as any,
              requiredPermission: 'REQ.AVAILABILITY.REVIEW',
              relevantPeriod: {
                start: String(clientRes.effective_from ?? '').slice(0, 10),
                end: clientRes.effective_to ? String(clientRes.effective_to).slice(0, 10) : null,
              },
            }
          );
          if (!targetAccess.ok) {
            throw Object.assign(new Error(targetAccess.body.error), {
              httpStatus: targetAccess.status,
              code: targetAccess.body.code,
              ...(targetAccess.body.details ? { details: targetAccess.body.details } : {}),
            });
          }

          if (clientRes.user_id === req.user!.id) {
            throw Object.assign(new Error('Employees and managers cannot approve their own availability request.'), {
              httpStatus: 403,
            });
          }

          if (clientRes.status === targetStatus && targetStatus !== 'CLARIFICATION_REQUESTED') {
            alreadyProcessed = true;
            return;
          }
          if (clientRes.status === 'APPROVED' || clientRes.status === 'REJECTED' || clientRes.status === 'WITHDRAWN') {
            throw Object.assign(
              new Error(`Availability request is already ${clientRes.status}.`),
              { httpStatus: 409 }
            );
          }

          const now = new Date();
          if (targetStatus === 'APPROVED') {
            const currentRows = await trx
              .selectFrom('staff_availability')
              .select([
                'day_of_week',
                'is_available',
                'preferred_window',
                'start_time',
                'end_time',
                'effective_from',
                'effective_to',
                'source_request_id',
                'approved_by',
                'approved_at',
              ])
              .where('team_id', '=', teamId)
              .where('user_id', '=', clientRes.user_id)
              .execute();

            if (currentRows.length > 0) {
              await trx
                .insertInto('staff_availability_history')
                .values({
                  id: crypto.randomUUID(),
                  team_id: teamId,
                  user_id: clientRes.user_id,
                  effective_from: currentRows[0].effective_from,
                  effective_to: currentRows[0].effective_to,
                  snapshot: JSON.stringify(currentRows) as any,
                  source_request_id: currentRows[0].source_request_id,
                  approved_by: currentRows[0].approved_by,
                  approved_at: currentRows[0].approved_at,
                })
                .execute();
            }

            const days: any[] = Array.isArray(clientRes.requested_days) ? clientRes.requested_days : [];
            for (const d of days) {
              const dayIdx = Number(d.dayIndex);
              const existingDay = currentRows.find((r) => Number(r.day_of_week) === dayIdx);
              if (existingDay) {
                await trx
                  .updateTable('staff_availability')
                  .set({
                    is_available: Boolean(d.isAvailable),
                    preferred_window: d.preferredWindow || 'ALL',
                    start_time: d.startTime || null,
                    end_time: d.endTime || null,
                    effective_from: clientRes.effective_from,
                    effective_to: clientRes.effective_to || null,
                    source_request_id: requestId,
                    approved_by: req.user!.id,
                    approved_at: now,
                    updated_at: now,
                  })
                  .where('team_id', '=', teamId)
                  .where('user_id', '=', clientRes.user_id)
                  .where('day_of_week', '=', dayIdx)
                  .execute();
              } else {
                await trx
                  .insertInto('staff_availability')
                  .values({
                    id: crypto.randomUUID(),
                    team_id: teamId,
                    user_id: clientRes.user_id,
                    day_of_week: dayIdx,
                    is_available: Boolean(d.isAvailable),
                    preferred_window: d.preferredWindow || 'ALL',
                    start_time: d.startTime || null,
                    end_time: d.endTime || null,
                    effective_from: clientRes.effective_from,
                    effective_to: clientRes.effective_to || null,
                    source_request_id: requestId,
                    approved_by: req.user!.id,
                    approved_at: now,
                    updated_at: now,
                  })
                  .execute();
              }
            }
          }

          await trx
            .updateTable('availability_change_requests')
            .set({
              status: targetStatus,
              manager_comment: commentText || null,
              clarification_prompt: targetStatus === 'CLARIFICATION_REQUESTED' ? promptText : clientRes.clarification_prompt,
              reviewed_by: req.user!.id,
              decision_at: targetStatus === 'CLARIFICATION_REQUESTED' ? null : now,
              updated_at: now,
            })
            .where('id', '=', requestId)
            .where('team_id', '=', teamId)
            .execute();

          const subjectMem = await trx
            .selectFrom('team_memberships')
            .select(['id', 'assigned_branch'])
            .where('team_id', '=', teamId)
            .where('user_id', '=', clientRes.user_id)
            .executeTakeFirst();

          const reviewEventType =
            targetStatus === 'APPROVED'
              ? 'REQUEST_APPROVED'
              : targetStatus === 'REJECTED'
                ? 'REQUEST_REJECTED'
                : 'REQUEST_CLARIFICATION_REQUESTED';

          await recordAuditEventInKysely(trx, {
            teamId,
            eventType: reviewEventType,
            visibility: 'PERSONAL_AND_ADMIN',
            actorUserId: req.user!.id,
            actorMembershipId: reviewerInfo.membershipId || (req as any).orgScope?.membershipId || null,
            actorRole: reviewerInfo.role || (req as any).orgScope?.role || req.user!.role,
            subjectUserId: String(clientRes.user_id),
            subjectMembershipId: subjectMem?.id ?? clientRes.membership_id ?? null,
            workplaceName: subjectMem?.assigned_branch ?? null,
            resourceType: 'availability_change_request',
            resourceId: requestId,
            outcome: targetStatus === 'REJECTED' ? 'DENIED' : 'SUCCESS',
            reasonText: (targetStatus === 'CLARIFICATION_REQUESTED' ? promptText : commentText) || null,
            before: { status: clientRes.status },
            after: { status: targetStatus },
            metadata: {
              requestKind: 'AVAILABILITY',
              decision: cleanDecision,
            },
            correlationId: (req.headers['x-correlation-id'] as string) || null,
            requestId: (req as any).requestId || null,
            idempotencyKey:
              targetStatus !== 'CLARIFICATION_REQUESTED'
                ? `avail_review:${requestId}:${targetStatus}`
                : null,
          });
        });
        await markUserWrite(req.user!.id);
      } catch (err: any) {
        if (err?.httpStatus) {
          res.status(err.httpStatus).json({
            error: err.message,
            ...(err.code ? { code: err.code } : {}),
            ...(err.details ? { details: err.details } : {}),
          });
          return;
        }
        if (err?.code) {
          console.error('[AVAIL REVIEW DB ERROR]', err.code, err.message);
        }
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.' });
          return;
        }
      }

      // Sync or handle in-memory store
      const memList = deps.inMemoryAvailabilityRequestsByTeam.get(teamId) || [];
      const memReq = memList.find((r) => r.id === requestId);
      if (!dbHandled) {
        if (!memReq) {
          res.status(404).json({ error: 'Availability change request not found.' });
          return;
        }
        const targetAccess = await ensureActorCanManageTargetMember(
          req,
          teamId,
          String(memReq.userId),
          deps,
          'availability request',
          {
            relevantPeriod: {
              start: (memReq.effectiveFrom || memReq.effective_from || '') as any,
              end: ((memReq.effectiveTo || memReq.effective_to) ?? null) as any,
            },
          }
        );
        if (!targetAccess.ok) {
          res.status(targetAccess.status).json(targetAccess.body);
          return;
        }
        if (memReq.userId === req.user!.id) {
          res.status(403).json({ error: 'Employees and managers cannot approve their own availability request.' });
          return;
        }
        if (memReq.status === targetStatus && targetStatus !== 'CLARIFICATION_REQUESTED') {
          res.json({ success: true, alreadyProcessed: true, request: memReq, conflictingShifts: [] });
          return;
        }
        if (memReq.status === 'APPROVED' || memReq.status === 'REJECTED' || memReq.status === 'WITHDRAWN') {
          res.status(409).json({ error: `Availability request is already ${memReq.status}.` });
          return;
        }
        targetRequest = memReq;
      }

      const targetUserId = targetRequest?.user_id || targetRequest?.userId;
      const effectiveFrom = targetRequest?.effective_from || targetRequest?.effectiveFrom;
      const effectiveTo = targetRequest?.effective_to ?? targetRequest?.effectiveTo ?? null;
      const requestedDays = targetRequest?.requested_days || targetRequest?.requestedDays || [];
      const nowIso = new Date().toISOString();

      if (!alreadyProcessed && targetStatus === 'APPROVED') {
        const prevMem = deps.inMemoryAvailabilityByTeamUser.get(`${teamId}::${targetUserId}`);
        if (prevMem?.days?.length) {
          const hist = deps.inMemoryAvailabilityHistoryByTeam.get(teamId) || [];
          deps.inMemoryAvailabilityHistoryByTeam.set(teamId, [
            {
              id: crypto.randomUUID(),
              teamId,
              userId: targetUserId,
              snapshot: prevMem.days,
              sourceRequestId: prevMem.days[0]?.sourceRequestId || null,
              archivedAt: nowIso,
            },
            ...hist,
          ]);
        }

        const updatedDays = requestedDays.map((d: any) => ({
          dayIndex: Number(d.dayIndex),
          isAvailable: Boolean(d.isAvailable),
          preferredWindow: d.preferredWindow || 'ALL',
          startTime: d.startTime ?? null,
          endTime: d.endTime ?? null,
          effectiveFrom,
          effectiveTo,
          sourceRequestId: requestId,
        }));
        deps.inMemoryAvailabilityByTeamUser.set(`${teamId}::${targetUserId}`, {
          teamId,
          userId: targetUserId,
          days: updatedDays,
        });

        // Flag any conflicting published shifts without deleting or unassigning
        const shifts = await listMemberShiftsInTeam(teamId, targetUserId, deps);
        conflictingShifts = findAvailabilityConflictsForShifts(
          shifts,
          updatedDays
        );
        await flagConflictingShifts(
          teamId,
          conflictingShifts,
          `Schedule conflicts with approved availability change starting ${effectiveFrom}.`,
          false,
          deps
        );
      }

      const updatedMemRecord = memReq
        ? {
            ...memReq,
            status: targetStatus,
            managerComment: commentText || memReq.managerComment || null,
            clarificationPrompt:
              targetStatus === 'CLARIFICATION_REQUESTED' ? promptText : memReq.clarificationPrompt,
            reviewedBy: req.user!.id,
            reviewedByName: reviewerInfo.staffName,
            decisionAt: targetStatus === 'CLARIFICATION_REQUESTED' ? null : nowIso,
            updatedAt: nowIso,
          }
        : null;

      if (!alreadyProcessed && memReq) {
        deps.inMemoryAvailabilityRequestsByTeam.set(
          teamId,
          memList.map((r) => (r.id === requestId ? updatedMemRecord : r))
        );
      }

      if (!alreadyProcessed) {
        await emitScopedNotification(
          {
            teamId,
            actorId: req.user!.id,
            type:
              targetStatus === 'APPROVED'
                ? 'AVAILABILITY_REQUEST_APPROVED'
                : targetStatus === 'REJECTED'
                  ? 'AVAILABILITY_REQUEST_REJECTED'
                  : 'AVAILABILITY_CLARIFICATION_REQUESTED',
            visibility: 'MANAGERS_AND_TARGET',
            targetUserId,
            idempotencyKey: `avail_req_decision_${requestId}_${targetStatus}`,
            details: {
              requestId,
              status: targetStatus,
              effectiveFrom,
              managerComment: commentText || undefined,
              clarificationPrompt:
                targetStatus === 'CLARIFICATION_REQUESTED' ? promptText : undefined,
              conflictingShiftCount: conflictingShifts.length,
              message:
                targetStatus === 'APPROVED'
                  ? `Availability change from ${effectiveFrom} approved`
                  : targetStatus === 'REJECTED'
                    ? `Availability change declined: ${commentText}`
                    : `Clarification requested on availability change: ${promptText}`,
            },
            pushEventType: 'REQUEST_DECISION',
            pushTitle:
              targetStatus === 'APPROVED'
                ? 'Availability Change Approved'
                : targetStatus === 'REJECTED'
                  ? 'Availability Change Declined'
                  : 'Clarification Requested',
            pushBody:
              targetStatus === 'APPROVED'
                ? `Your recurring availability starting ${effectiveFrom} has been approved.`
                : targetStatus === 'REJECTED'
                  ? `Your availability request was declined: ${commentText}`
                  : `Manager asked: ${promptText}`,
          },
          deps
        );
      }

      res.json({
        success: true,
        alreadyProcessed,
        requestId,
        status: targetStatus,
        request: updatedMemRecord,
        conflictingShifts,
      });
    }
  );

  // -----------------------------------------------------------------
  // 3. SPECIFIC TIME-OFF REQUESTS
  // -----------------------------------------------------------------
  app.get(
    '/api/teams/:teamId/time-off',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess(),
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const memberInfo = await resolveDbMemberInfo(teamId, req.user!.id, req.user, deps);
      if (!memberInfo.exists) {
        res.status(403).json({ error: 'Active membership in this organization is required.' });
        return;
      }
      const isManager = memberInfo.role === 'OWNER' || memberInfo.role === 'MANAGER';
      const statusFilter = typeof req.query.status === 'string' && req.query.status.trim()
        ? req.query.status.trim().toUpperCase()
        : null;
      const reqUserFilter = typeof req.query.userId === 'string' && req.query.userId.trim()
        ? req.query.userId.trim()
        : null;
      if (!isManager && reqUserFilter && reqUserFilter !== req.user!.id) {
        res.status(403).json({ error: 'Employees may only view their own time-off requests.' });
        return;
      }
      const userIdFilter = isManager ? reqUserFilter : req.user!.id;

      let rows: any[] = [];
      try {
        const dbRes = await withTenantPgClient(
          teamId,
          (client) =>
            client.query(
              `SELECT tor.id, tor.team_id as "teamId", tor.user_id as "userId",
                      COALESCE(tor.membership_id, tm.id) as "membershipId",
                      tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId",
                      u.name as "staffName",
                      tor.start_date::text as "startDate", tor.end_date::text as "endDate",
                      COALESCE(tor.is_partial_day, false) as "isPartialDay",
                      tor.start_time as "startTime", tor.end_time as "endTime",
                      tor.leave_type as "leaveType", tor.reason, tor.explanation,
                      tor.status, tor.manager_comment as "managerComment",
                      tor.clarification_prompt as "clarificationPrompt",
                      tor.reviewed_by as "reviewedBy", rev.name as "reviewedByName",
                      tor.decision_at as "decisionAt",
                      tor.withdrawn_at as "withdrawnAt",
                      tor.cancellation_status as "cancellationStatus",
                      tor.cancellation_reason as "cancellationReason",
                      tor.cancellation_reviewed_by as "cancellationReviewedBy",
                      tor.cancellation_decision_at as "cancellationDecisionAt",
                      tor.created_at as "createdAt", tor.updated_at as "updatedAt"
               FROM time_off_requests tor
               JOIN users u ON u.id = tor.user_id
               LEFT JOIN users rev ON rev.id = tor.reviewed_by
               LEFT JOIN team_memberships tm ON tm.user_id = tor.user_id AND tm.team_id = tor.team_id
               WHERE tor.team_id = $1
                 AND ($2::uuid IS NULL OR tor.user_id = $2::uuid)
                 AND ($3::text IS NULL OR tor.status = $3::text)
               ORDER BY tor.created_at DESC`,
              [teamId, userIdFilter, statusFilter]
            ),
          await getDbClientForRead(req.user!.id)
        );
        rows = dbRes.rows;
      } catch {
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.' });
          return;
        }
      }

      if (rows.length === 0) {
        rows = (deps.inMemoryTimeOffByTeam.get(teamId) || []).filter((r) => {
          if (userIdFilter && r.userId !== userIdFilter) return false;
          if (statusFilter && r.status !== statusFilter) return false;
          return true;
        });
      }

      const enriched = await Promise.all(
        rows.map(async (row) => {
          const shifts = await listMemberShiftsInTeam(teamId, row.userId, deps);
          const conflictingShifts = findTimeOffConflictsForShifts(shifts, row);
          return { ...row, conflictingShifts };
        })
      );

      res.json({ requests: enriched });
    }
  );

  app.post(
    '/api/teams/:teamId/time-off',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess(),
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const memberInfo = await resolveDbMemberInfo(teamId, req.user!.id, req.user, deps);
      if (!memberInfo.exists) {
        res.status(403).json({ error: 'Active membership in this organization is required.' });
        return;
      }

      const {
        startDate,
        endDate,
        isPartialDay,
        startTime,
        endTime,
        leaveType,
        reason,
        explanation,
      } = req.body || {};

      if (!isValidIsoDate(startDate) || !isValidIsoDate(endDate)) {
        res.status(400).json({ error: 'Valid startDate and endDate (YYYY-MM-DD) are required.' });
        return;
      }
      if (endDate < startDate) {
        res.status(400).json({ error: 'endDate cannot be before startDate.' });
        return;
      }

      const partial = Boolean(isPartialDay);
      const cleanStartTime = partial && startTime ? String(startTime).trim() : null;
      const cleanEndTime = partial && endTime ? String(endTime).trim() : null;
      if (partial) {
        if (!isValidHhmm(cleanStartTime) || !isValidHhmm(cleanEndTime)) {
          res.status(400).json({ error: 'Partial-day time off requires startTime and endTime in HH:MM format.' });
          return;
        }
        const sMin = parseTimeToMinutes(cleanStartTime);
        const eMin = parseTimeToMinutes(cleanEndTime);
        if (sMin === null || eMin === null || eMin <= sMin) {
          res.status(400).json({ error: 'Partial-day endTime must be after startTime.' });
          return;
        }
      }

      const cleanLeaveType = VALID_LEAVE_TYPES.has(String(leaveType || '').toUpperCase())
        ? String(leaveType).toUpperCase()
        : 'ANNUAL';
      const cleanReason = typeof reason === 'string' ? reason.trim() : '';
      const cleanExplanation = typeof explanation === 'string' ? explanation.trim() : '';
      if (cleanReason.length < 2) {
        res.status(400).json({ error: 'A reason for the time-off request is required.' });
        return;
      }

      const idempotencyKey = getIdempotencyKey(req);
      if (idempotencyKey) {
        try {
          const existingDb = await withTenantPgClient(
            teamId,
            (client) =>
              client.query(
                `SELECT id, team_id as "teamId", user_id as "userId", start_date::text as "startDate",
                        end_date::text as "endDate", COALESCE(is_partial_day, false) as "isPartialDay",
                        start_time as "startTime", end_time as "endTime", leave_type as "leaveType",
                        reason, explanation, status, created_at as "createdAt"
                 FROM time_off_requests
                 WHERE team_id = $1 AND idempotency_key = $2 LIMIT 1`,
                [teamId, idempotencyKey]
              ),
            await getDbClientForRead(req.user!.id)
          );
          if (existingDb.rows[0]) {
            res.status(200).json({
              success: true,
              deduplicated: true,
              request: {
                ...existingDb.rows[0],
                staffName: memberInfo.staffName,
                rotaEmployeeId: memberInfo.rotaEmployeeId,
                companyStaffId: memberInfo.companyStaffId,
              },
            });
            return;
          }
        } catch { }

        const memExisting = (deps.inMemoryTimeOffByTeam.get(teamId) || []).find(
          (r) => r.idempotencyKey === idempotencyKey
        );
        if (memExisting) {
          res.status(200).json({ success: true, deduplicated: true, request: memExisting });
          return;
        }
      }

      // Check overlapping active requests (PENDING, CLARIFICATION_REQUESTED, APPROVED)
      const existingCandidates = new Map<string, any>();
      try {
        const dbExisting = await withTenantPgClient(
          teamId,
          (client) =>
            client.query(
              `SELECT id, start_date::text as "startDate", end_date::text as "endDate",
                      COALESCE(is_partial_day, false) as "isPartialDay",
                      start_time as "startTime", end_time as "endTime", status
               FROM time_off_requests
               WHERE team_id = $1 AND user_id = $2
                 AND status IN ('PENDING', 'CLARIFICATION_REQUESTED', 'APPROVED')`,
              [teamId, req.user!.id]
            ),
          await getDbClientForRead(req.user!.id)
        );
        for (const r of dbExisting.rows) existingCandidates.set(r.id, r);
      } catch { }
      for (const r of deps.inMemoryTimeOffByTeam.get(teamId) || []) {
        if (
          r.userId === req.user!.id &&
          ['PENDING', 'CLARIFICATION_REQUESTED', 'APPROVED'].includes(r.status) &&
          !existingCandidates.has(r.id)
        ) {
          existingCandidates.set(r.id, r);
        }
      }

      const candidateLeave = {
        startDate,
        endDate,
        isPartialDay: partial,
        startTime: cleanStartTime,
        endTime: cleanEndTime,
      };
      for (const existing of existingCandidates.values()) {
        if (doLeaveRequestsOverlap(candidateLeave, existing)) {
          res.status(409).json({
            error: `Overlaps an existing ${existing.status.toLowerCase()} time-off request (${existing.startDate} to ${existing.endDate}).`,
          });
          return;
        }
      }

      const shifts = await listMemberShiftsInTeam(teamId, req.user!.id, deps);
      const conflictingShifts = findTimeOffConflictsForShifts(shifts, candidateLeave);

      const reqId = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      const record = {
        id: reqId,
        teamId,
        userId: req.user!.id,
        membershipId: memberInfo.membershipId || null,
        rotaEmployeeId: memberInfo.rotaEmployeeId,
        companyStaffId: memberInfo.companyStaffId,
        staffName: memberInfo.staffName,
        startDate,
        endDate,
        isPartialDay: partial,
        startTime: cleanStartTime,
        endTime: cleanEndTime,
        leaveType: cleanLeaveType,
        reason: cleanReason,
        explanation: cleanExplanation || null,
        status: 'PENDING',
        managerComment: null,
        clarificationPrompt: null,
        reviewedBy: null,
        decisionAt: null,
        cancellationStatus: null,
        idempotencyKey: idempotencyKey || null,
        conflictingShifts,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      try {
        await withTenantPgClient(teamId, async (client) => {
          await client.query(
            `INSERT INTO time_off_requests
               (id, team_id, user_id, membership_id, start_date, end_date, is_partial_day,
                start_time, end_time, leave_type, reason, explanation, status, idempotency_key)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'PENDING', $13)`,
            [
              reqId,
              teamId,
              req.user!.id,
              memberInfo.membershipId || null,
              startDate,
              endDate,
              partial,
              cleanStartTime,
              cleanEndTime,
              cleanLeaveType,
              cleanReason,
              cleanExplanation || null,
              idempotencyKey || null,
            ]
          );
          await recordAuditEvent(client, {
            teamId,
            eventType: 'TIME_OFF_REQUESTED',
            visibility: 'PERSONAL_AND_ADMIN',
            actorUserId: req.user!.id,
            actorMembershipId: memberInfo.membershipId || null,
            actorRole: memberInfo.role,
            subjectUserId: req.user!.id,
            subjectMembershipId: memberInfo.membershipId || null,
            workplaceName: memberInfo.assignedBranch ?? null,
            resourceType: 'time_off_request',
            resourceId: reqId,
            outcome: 'SUCCESS',
            reasonCode: cleanLeaveType,
            reasonText: cleanReason || null,
            after: {
              status: 'PENDING',
              startDate,
              endDate,
              isPartialDay: partial,
              leaveType: cleanLeaveType,
              conflictingShiftCount: conflictingShifts.length,
            },
            correlationId: (req.headers['x-correlation-id'] as string) || null,
            requestId: (req as any).requestId || null,
            idempotencyKey: idempotencyKey
              ? `timeoff_submit:${req.user!.id}:${idempotencyKey}`
              : `timeoff_submit:${reqId}`,
          });
        });
        await markUserWrite(req.user!.id);
      } catch {
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.' });
          return;
        }
      }

      const list = deps.inMemoryTimeOffByTeam.get(teamId) || [];
      deps.inMemoryTimeOffByTeam.set(teamId, [record, ...list]);

      await emitScopedNotification(
        {
          teamId,
          actorId: req.user!.id,
          type: 'TIME_OFF_REQUESTED',
          visibility: 'MANAGERS',
          idempotencyKey: `timeoff_submit_${idempotencyKey || reqId}`,
          details: {
            requestId: reqId,
            userId: req.user!.id,
            staffName: memberInfo.staffName,
            rotaEmployeeId: memberInfo.rotaEmployeeId,
            startDate,
            endDate,
            isPartialDay: partial,
            leaveType: cleanLeaveType,
            conflictingShiftCount: conflictingShifts.length,
            message: `${memberInfo.staffName} requested ${cleanLeaveType.toLowerCase()} time off (${startDate} to ${endDate})`,
          },
          pushEventType: 'TIME_OFF_REQUEST',
          pushTitle: 'Time-Off Request',
          pushBody: `${memberInfo.staffName} (${memberInfo.rotaEmployeeId || 'Staff'}) requested ${cleanLeaveType.toLowerCase()} leave from ${startDate} to ${endDate}.`,
        },
        deps
      );

      res.status(201).json({ success: true, request: record, conflictingShifts });
    }
  );

  app.post(
    '/api/teams/:teamId/time-off/:requestId/withdraw',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess(),
    async (req: Request, res: Response): Promise<void> => {
      const { teamId, requestId } = req.params;
      let existing: any = null;
      try {
        const dbRes = await withTenantPgClient(
          teamId,
          (client) =>
            client.query(
              `SELECT id, user_id as "userId", status FROM time_off_requests WHERE id = $1 AND team_id = $2 LIMIT 1`,
              [requestId, teamId]
            ),
          await getDbClientForRead(req.user!.id)
        );
        existing = dbRes.rows[0] || null;
      } catch { }
      if (!existing) {
        existing = (deps.inMemoryTimeOffByTeam.get(teamId) || []).find((r) => r.id === requestId);
      }
      if (!existing) {
        res.status(404).json({ error: 'Time-off request not found.' });
        return;
      }
      if (existing.userId !== req.user!.id) {
        res.status(403).json({ error: 'You may only withdraw your own time-off request.' });
        return;
      }
      if (existing.status === 'WITHDRAWN') {
        res.json({ success: true, alreadyProcessed: true, status: 'WITHDRAWN' });
        return;
      }
      if (existing.status === 'APPROVED') {
        res.status(409).json({
          error: 'Approved leave cannot be withdrawn directly. Submit a cancellation request instead.',
        });
        return;
      }
      if (existing.status !== 'PENDING' && existing.status !== 'CLARIFICATION_REQUESTED') {
        res.status(409).json({ error: `Cannot withdraw request with status "${existing.status}".` });
        return;
      }

      try {
        await withTenantPgClient(teamId, async (client) => {
          const upd = await client.query(
            `UPDATE time_off_requests SET status = 'WITHDRAWN', withdrawn_at = NOW(), updated_at = NOW()
             WHERE id = $1 AND team_id = $2 AND status IN ('PENDING', 'CLARIFICATION_REQUESTED')
             RETURNING id, user_id, membership_id`,
            [requestId, teamId]
          );
          if ((upd.rowCount ?? 0) === 1) {
            const memRes = await client.query(
              `SELECT assigned_branch FROM team_memberships WHERE team_id = $1 AND user_id = $2 LIMIT 1`,
              [teamId, req.user!.id]
            );
            await recordAuditEvent(client, {
              teamId,
              eventType: 'REQUEST_WITHDRAWN',
              visibility: 'PERSONAL_AND_ADMIN',
              actorUserId: req.user!.id,
              actorMembershipId: upd.rows[0].membership_id ?? (req as any).orgScope?.membershipId ?? null,
              actorRole: (req as any).orgScope?.role ?? req.user!.role,
              subjectUserId: req.user!.id,
              subjectMembershipId: upd.rows[0].membership_id ?? null,
              workplaceName: memRes.rows[0]?.assigned_branch ?? null,
              resourceType: 'time_off_request',
              resourceId: requestId,
              outcome: 'SUCCESS',
              before: { status: existing.status },
              after: { status: 'WITHDRAWN' },
              correlationId: (req.headers['x-correlation-id'] as string) || null,
              requestId: (req as any).requestId || null,
              idempotencyKey: `timeoff_withdraw:${requestId}`,
            });
          }
        });
        await markUserWrite(req.user!.id);
      } catch {
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.' });
          return;
        }
      }

      const list = deps.inMemoryTimeOffByTeam.get(teamId) || [];
      deps.inMemoryTimeOffByTeam.set(
        teamId,
        list.map((r) =>
          r.id === requestId ? { ...r, status: 'WITHDRAWN', withdrawnAt: new Date().toISOString() } : r
        )
      );
      res.json({ success: true, requestId, status: 'WITHDRAWN' });
    }
  );

  app.post(
    '/api/teams/:teamId/time-off/:requestId/request-cancellation',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess(),
    async (req: Request, res: Response): Promise<void> => {
      const { teamId, requestId } = req.params;
      const reasonText = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
      if (reasonText.length < 2) {
        res.status(400).json({ error: 'A brief reason is required to request leave cancellation.' });
        return;
      }

      let existing: any = null;
      try {
        const dbRes = await withTenantPgClient(
          teamId,
          (client) =>
            client.query(
              `SELECT id, user_id as "userId", status, cancellation_status as "cancellationStatus",
                      start_date::text as "startDate", end_date::text as "endDate"
               FROM time_off_requests WHERE id = $1 AND team_id = $2 LIMIT 1`,
              [requestId, teamId]
            ),
          await getDbClientForRead(req.user!.id)
        );
        existing = dbRes.rows[0] || null;
      } catch { }
      if (!existing) {
        existing = (deps.inMemoryTimeOffByTeam.get(teamId) || []).find((r) => r.id === requestId);
      }
      if (!existing) {
        res.status(404).json({ error: 'Time-off request not found.' });
        return;
      }
      if (existing.userId !== req.user!.id) {
        res.status(403).json({ error: 'You may only cancel your own approved time off.' });
        return;
      }
      if (existing.status !== 'APPROVED') {
        res.status(409).json({ error: 'Only approved time-off requests require a cancellation request.' });
        return;
      }

      try {
        await withTenantPgClient(teamId, async (client) => {
          const upd = await client.query(
            `UPDATE time_off_requests
             SET cancellation_status = 'REQUESTED', cancellation_reason = $1, updated_at = NOW()
             WHERE id = $2 AND team_id = $3 AND status = 'APPROVED'
             RETURNING id, membership_id`,
            [reasonText, requestId, teamId]
          );
          if ((upd.rowCount ?? 0) === 1) {
            const memRes = await client.query(
              `SELECT assigned_branch FROM team_memberships WHERE team_id = $1 AND user_id = $2 LIMIT 1`,
              [teamId, req.user!.id]
            );
            await recordAuditEvent(client, {
              teamId,
              eventType: 'TIME_OFF_CANCELLATION_REQUESTED',
              visibility: 'PERSONAL_AND_ADMIN',
              actorUserId: req.user!.id,
              actorMembershipId: upd.rows[0].membership_id ?? (req as any).orgScope?.membershipId ?? null,
              actorRole: (req as any).orgScope?.role ?? req.user!.role,
              subjectUserId: req.user!.id,
              subjectMembershipId: upd.rows[0].membership_id ?? null,
              workplaceName: memRes.rows[0]?.assigned_branch ?? null,
              resourceType: 'time_off_request',
              resourceId: requestId,
              outcome: 'SUCCESS',
              reasonText,
              before: { status: existing.status, cancellationStatus: existing.cancellationStatus ?? null },
              after: { status: existing.status, cancellationStatus: 'REQUESTED' },
              correlationId: (req.headers['x-correlation-id'] as string) || null,
              requestId: (req as any).requestId || null,
              idempotencyKey: `timeoff_cancel_req:${requestId}`,
            });
          }
        });
        await markUserWrite(req.user!.id);
      } catch {
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.' });
          return;
        }
      }

      const list = deps.inMemoryTimeOffByTeam.get(teamId) || [];
      deps.inMemoryTimeOffByTeam.set(
        teamId,
        list.map((r) =>
          r.id === requestId
            ? { ...r, cancellationStatus: 'REQUESTED', cancellationReason: reasonText }
            : r
        )
      );

      const memberInfo = await resolveDbMemberInfo(teamId, req.user!.id, req.user, deps);
      await emitScopedNotification(
        {
          teamId,
          actorId: req.user!.id,
          type: 'TIME_OFF_CANCELLATION_REQUESTED',
          visibility: 'MANAGERS',
          idempotencyKey: `timeoff_cancel_req_${requestId}`,
          details: {
            requestId,
            staffName: memberInfo.staffName,
            startDate: existing.startDate,
            endDate: existing.endDate,
            reason: reasonText,
            message: `${memberInfo.staffName} requested to cancel approved leave (${existing.startDate} to ${existing.endDate})`,
          },
          pushEventType: 'TIME_OFF_REQUEST',
          pushTitle: 'Leave Cancellation Requested',
          pushBody: `${memberInfo.staffName} wants to cancel approved time off (${existing.startDate} – ${existing.endDate}).`,
        },
        deps
      );

      res.json({ success: true, requestId, cancellationStatus: 'REQUESTED' });
    }
  );

  app.post(
    '/api/teams/:teamId/time-off/:requestId/review',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess({ allowedRoles: ['OWNER', 'MANAGER'], requiredPermissions: ['REQ.TIMEOFF.REVIEW'] }),
    requireActiveWorkspace,
    async (req: Request, res: Response): Promise<void> => {
      const { teamId, requestId } = req.params;
      const { decision, managerComment, clarificationPrompt } = req.body || {};
      const cleanDecision = String(decision || '').toUpperCase();
      if (
        !['APPROVE', 'REJECT', 'REQUEST_CLARIFICATION', 'APPROVE_CANCELLATION', 'REJECT_CANCELLATION'].includes(
          cleanDecision
        )
      ) {
        res.status(400).json({ error: 'Invalid review decision.' });
        return;
      }

      const reviewerInfo = await resolveDbMemberInfo(teamId, req.user!.id, req.user, deps);

      const commentText = typeof managerComment === 'string' ? managerComment.trim() : '';
      const promptText =
        typeof clarificationPrompt === 'string' ? clarificationPrompt.trim() : commentText;

      if ((cleanDecision === 'REJECT' || cleanDecision === 'REJECT_CANCELLATION') && commentText.length < 2) {
        res.status(400).json({ error: 'A manager comment is required when rejecting a time-off request.' });
        return;
      }
      if (cleanDecision === 'REQUEST_CLARIFICATION' && promptText.length < 2) {
        res.status(400).json({ error: 'A clarification message is required.' });
        return;
      }

      const isCancellationReview =
        cleanDecision === 'APPROVE_CANCELLATION' || cleanDecision === 'REJECT_CANCELLATION';
      const targetStatus =
        cleanDecision === 'APPROVE'
          ? 'APPROVED'
          : cleanDecision === 'REJECT'
            ? 'REJECTED'
            : cleanDecision === 'REQUEST_CLARIFICATION'
              ? 'CLARIFICATION_REQUESTED'
              : cleanDecision === 'APPROVE_CANCELLATION'
                ? 'CANCELLED'
                : 'APPROVED';

      let targetRequest: any = null;
      let alreadyProcessed = false;
      let dbHandled = false;

      try {
        await withTenantTransaction(teamId, async (trx) => {
          const row = await (trx as any)
            .selectFrom('time_off_requests')
            .selectAll()
            .where('id', '=', requestId)
            .where('team_id', '=', teamId)
            .forUpdate()
            .executeTakeFirst();

          if (!row) return;
          dbHandled = true;
          targetRequest = row;

          const targetAccess = await ensureActorCanManageTargetMember(
            req,
            teamId,
            String(row.user_id),
            deps,
            'time-off request',
            {
              db: trx as any,
              requiredPermission: 'REQ.TIMEOFF.REVIEW',
              relevantPeriod: {
                start: row.start_date as any,
                end: (row.end_date ?? null) as any,
              },
            }
          );
          if (!targetAccess.ok) {
            throw Object.assign(new Error(targetAccess.body.error), {
              httpStatus: targetAccess.status,
              code: targetAccess.body.code,
              ...(targetAccess.body.details ? { details: targetAccess.body.details } : {}),
            });
          }

          if (row.user_id === req.user!.id) {
            throw Object.assign(new Error('Employees and managers cannot approve their own time-off request.'), {
              httpStatus: 403,
            });
          }

          if (isCancellationReview) {
            if (row.status === 'CANCELLED' && cleanDecision === 'APPROVE_CANCELLATION') {
              alreadyProcessed = true;
              return;
            }
            if (row.status !== 'APPROVED' || row.cancellation_status !== 'REQUESTED') {
              throw Object.assign(new Error('No pending cancellation request exists on this time-off record.'), {
                httpStatus: 409,
              });
            }
            const now = new Date();
            const nextStatus = cleanDecision === 'APPROVE_CANCELLATION' ? 'CANCELLED' : 'APPROVED';
            const nextCancellationStatus = cleanDecision === 'APPROVE_CANCELLATION' ? 'APPROVED' : 'REJECTED';
            await trx
              .updateTable('time_off_requests')
              .set({
                status: nextStatus,
                cancellation_status: nextCancellationStatus,
                cancellation_reviewed_by: req.user!.id,
                cancellation_decision_at: now,
                manager_comment: commentText || row.manager_comment,
                updated_at: now,
              })
              .where('id', '=', requestId)
              .where('team_id', '=', teamId)
              .execute();

            const subjectMem = await trx
              .selectFrom('team_memberships')
              .select(['id', 'assigned_branch'])
              .where('team_id', '=', teamId)
              .where('user_id', '=', row.user_id)
              .executeTakeFirst();

            await recordAuditEventInKysely(trx, {
              teamId,
              eventType:
                cleanDecision === 'APPROVE_CANCELLATION'
                  ? 'TIME_OFF_CANCELLATION_APPROVED'
                  : 'TIME_OFF_CANCELLATION_REJECTED',
              visibility: 'PERSONAL_AND_ADMIN',
              actorUserId: req.user!.id,
              actorMembershipId: reviewerInfo.membershipId || (req as any).orgScope?.membershipId || null,
              actorRole: reviewerInfo.role || (req as any).orgScope?.role || req.user!.role,
              subjectUserId: String(row.user_id),
              subjectMembershipId: subjectMem?.id ?? row.membership_id ?? null,
              workplaceName: subjectMem?.assigned_branch ?? null,
              resourceType: 'time_off_request',
              resourceId: requestId,
              outcome: cleanDecision === 'APPROVE_CANCELLATION' ? 'SUCCESS' : 'DENIED',
              reasonText: commentText || null,
              before: { status: row.status, cancellationStatus: row.cancellation_status },
              after: { status: nextStatus, cancellationStatus: nextCancellationStatus },
              metadata: { requestKind: 'TIME_OFF_CANCELLATION', decision: cleanDecision },
              correlationId: (req.headers['x-correlation-id'] as string) || null,
              requestId: (req as any).requestId || null,
              idempotencyKey: `timeoff_cancel_review:${requestId}:${cleanDecision}`,
            });
            return;
          }

          if (row.status === targetStatus && targetStatus !== 'CLARIFICATION_REQUESTED') {
            alreadyProcessed = true;
            return;
          }
          if (['APPROVED', 'REJECTED', 'WITHDRAWN', 'CANCELLED'].includes(row.status)) {
            throw Object.assign(new Error(`Time-off request is already ${row.status}.`), {
              httpStatus: 409,
            });
          }

          const now = new Date();
          await trx
            .updateTable('time_off_requests')
            .set({
              status: targetStatus,
              reviewed_by: req.user!.id,
              manager_comment: commentText || null,
              clarification_prompt:
                targetStatus === 'CLARIFICATION_REQUESTED' ? promptText : row.clarification_prompt,
              decision_at: targetStatus === 'CLARIFICATION_REQUESTED' ? null : now,
              updated_at: now,
            })
            .where('id', '=', requestId)
            .where('team_id', '=', teamId)
            .execute();

          const subjectMem = await trx
            .selectFrom('team_memberships')
            .select(['id', 'assigned_branch'])
            .where('team_id', '=', teamId)
            .where('user_id', '=', row.user_id)
            .executeTakeFirst();

          const reviewEventType =
            targetStatus === 'APPROVED'
              ? 'REQUEST_APPROVED'
              : targetStatus === 'REJECTED'
                ? 'REQUEST_REJECTED'
                : 'REQUEST_CLARIFICATION_REQUESTED';

          await recordAuditEventInKysely(trx, {
            teamId,
            eventType: reviewEventType,
            visibility: 'PERSONAL_AND_ADMIN',
            actorUserId: req.user!.id,
            actorMembershipId: reviewerInfo.membershipId || (req as any).orgScope?.membershipId || null,
            actorRole: reviewerInfo.role || (req as any).orgScope?.role || req.user!.role,
            subjectUserId: String(row.user_id),
            subjectMembershipId: subjectMem?.id ?? row.membership_id ?? null,
            workplaceName: subjectMem?.assigned_branch ?? null,
            resourceType: 'time_off_request',
            resourceId: requestId,
            outcome: targetStatus === 'REJECTED' ? 'DENIED' : 'SUCCESS',
            reasonText: (targetStatus === 'CLARIFICATION_REQUESTED' ? promptText : commentText) || null,
            before: { status: row.status },
            after: { status: targetStatus },
            metadata: { requestKind: 'TIME_OFF', decision: cleanDecision },
            correlationId: (req.headers['x-correlation-id'] as string) || null,
            requestId: (req as any).requestId || null,
            idempotencyKey:
              targetStatus !== 'CLARIFICATION_REQUESTED'
                ? `timeoff_review:${requestId}:${targetStatus}`
                : null,
          });
        });
        await markUserWrite(req.user!.id);
      } catch (err: any) {
        if (err?.httpStatus) {
          res.status(err.httpStatus).json({
            error: err.message,
            ...(err.code ? { code: err.code } : {}),
            ...(err.details ? { details: err.details } : {}),
          });
          return;
        }
        if (err?.code) {
          console.error('[AVAIL REVIEW DB ERROR]', err.code, err.message);
        }
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.' });
          return;
        }
      }

      const list = deps.inMemoryTimeOffByTeam.get(teamId) || [];
      const memReq = list.find((r) => r.id === requestId);
      if (!dbHandled) {
        if (!memReq) {
          res.status(404).json({ error: 'Time-off request not found.' });
          return;
        }
        const targetAccess = await ensureActorCanManageTargetMember(
          req,
          teamId,
          String(memReq.userId),
          deps,
          'time-off request',
          {
            relevantPeriod: {
              start: (memReq.startDate || memReq.start_date || '') as any,
              end: ((memReq.endDate || memReq.end_date) ?? null) as any,
            },
          }
        );
        if (!targetAccess.ok) {
          res.status(targetAccess.status).json(targetAccess.body);
          return;
        }
        if (memReq.userId === req.user!.id) {
          res.status(403).json({ error: 'Employees and managers cannot approve their own time-off request.' });
          return;
        }
        if (isCancellationReview) {
          if (memReq.status === 'CANCELLED' && cleanDecision === 'APPROVE_CANCELLATION') {
            res.json({ success: true, alreadyProcessed: true, request: memReq, conflictingShifts: [] });
            return;
          }
          if (memReq.status !== 'APPROVED' || memReq.cancellationStatus !== 'REQUESTED') {
            res.status(409).json({ error: 'No pending cancellation request exists on this time-off record.' });
            return;
          }
        } else {
          if (memReq.status === targetStatus && targetStatus !== 'CLARIFICATION_REQUESTED') {
            res.json({ success: true, alreadyProcessed: true, request: memReq, conflictingShifts: [] });
            return;
          }
          if (['APPROVED', 'REJECTED', 'WITHDRAWN', 'CANCELLED'].includes(memReq.status)) {
            res.status(409).json({ error: `Time-off request is already ${memReq.status}.` });
            return;
          }
        }
        targetRequest = memReq;
      }

      const targetUserId = targetRequest?.user_id || targetRequest?.userId;
      const startDate = targetRequest?.start_date
        ? String(targetRequest.start_date).slice(0, 10)
        : targetRequest?.startDate;
      const endDate = targetRequest?.end_date
        ? String(targetRequest.end_date).slice(0, 10)
        : targetRequest?.endDate;
      const isPartialDay = Boolean(targetRequest?.is_partial_day ?? targetRequest?.isPartialDay);
      const startTime = targetRequest?.start_time ?? targetRequest?.startTime ?? null;
      const endTime = targetRequest?.end_time ?? targetRequest?.endTime ?? null;

      let conflictingShifts: any[] = [];
      if (!alreadyProcessed && targetStatus === 'APPROVED' && !isCancellationReview) {
        const shifts = await listMemberShiftsInTeam(teamId, targetUserId, deps);
        conflictingShifts = findTimeOffConflictsForShifts(shifts, {
          startDate,
          endDate,
          isPartialDay,
          startTime,
          endTime,
        });
        await flagConflictingShifts(
          teamId,
          conflictingShifts,
          `Conflicts with approved time off (${startDate} to ${endDate}). Coverage required.`,
          true,
          deps
        );
      }

      const nowIso = new Date().toISOString();
      const updatedMem = memReq
        ? {
            ...memReq,
            status: targetStatus,
            reviewedBy: req.user!.id,
            reviewedByName: reviewerInfo.staffName,
            managerComment: commentText || memReq.managerComment || null,
            clarificationPrompt:
              targetStatus === 'CLARIFICATION_REQUESTED' ? promptText : memReq.clarificationPrompt,
            decisionAt: targetStatus === 'CLARIFICATION_REQUESTED' ? null : nowIso,
            ...(isCancellationReview
              ? {
                  cancellationStatus:
                    cleanDecision === 'APPROVE_CANCELLATION' ? 'APPROVED' : 'REJECTED',
                  cancellationDecisionAt: nowIso,
                }
              : {}),
            updatedAt: nowIso,
          }
        : null;

      if (!alreadyProcessed && memReq) {
        deps.inMemoryTimeOffByTeam.set(
          teamId,
          list.map((r) => (r.id === requestId ? updatedMem : r))
        );
      }

      if (!alreadyProcessed) {
        await emitScopedNotification(
          {
            teamId,
            actorId: req.user!.id,
            type:
              cleanDecision === 'APPROVE_CANCELLATION'
                ? 'TIME_OFF_CANCELLED'
                : targetStatus === 'APPROVED'
                  ? 'TIME_OFF_APPROVED'
                  : targetStatus === 'REJECTED'
                    ? 'TIME_OFF_REJECTED'
                    : 'TIME_OFF_CLARIFICATION_REQUESTED',
            visibility: 'MANAGERS_AND_TARGET',
            targetUserId,
            idempotencyKey: `timeoff_decision_${requestId}_${cleanDecision}`,
            details: {
              requestId,
              status: targetStatus,
              startDate,
              endDate,
              managerComment: commentText || undefined,
              clarificationPrompt:
                targetStatus === 'CLARIFICATION_REQUESTED' ? promptText : undefined,
              conflictingShiftCount: conflictingShifts.length,
              message:
                targetStatus === 'APPROVED'
                  ? `Time-off request (${startDate} to ${endDate}) approved`
                  : targetStatus === 'CANCELLED'
                    ? `Leave cancellation (${startDate} to ${endDate}) approved`
                    : targetStatus === 'REJECTED'
                      ? `Time-off request declined: ${commentText}`
                      : `Clarification requested on time-off request: ${promptText}`,
            },
            pushEventType: 'REQUEST_DECISION',
            pushTitle:
              targetStatus === 'APPROVED'
                ? 'Time Off Approved'
                : targetStatus === 'REJECTED'
                  ? 'Time Off Declined'
                  : 'Time Off Update',
            pushBody:
              targetStatus === 'APPROVED'
                ? `Your time-off request (${startDate} – ${endDate}) has been approved.`
                : targetStatus === 'REJECTED'
                  ? `Your time-off request was declined: ${commentText}`
                  : targetStatus === 'CANCELLED'
                    ? `Your approved time-off (${startDate} – ${endDate}) was cancelled.`
                    : `Manager asked: ${promptText}`,
          },
          deps
        );
      }

      res.json({
        success: true,
        alreadyProcessed,
        requestId,
        status: targetStatus,
        request: updatedMem,
        conflictingShifts,
      });
    }
  );

  // -----------------------------------------------------------------
  // 4. URGENT ABSENCE REPORTS
  // -----------------------------------------------------------------
  app.get(
    '/api/teams/:teamId/absences',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess(),
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const memberInfo = await resolveDbMemberInfo(teamId, req.user!.id, req.user, deps);
      if (!memberInfo.exists) {
        res.status(403).json({ error: 'Active membership in this organization is required.' });
        return;
      }
      const isManager = memberInfo.role === 'OWNER' || memberInfo.role === 'MANAGER';
      const statusFilter = typeof req.query.status === 'string' && req.query.status.trim()
        ? req.query.status.trim().toUpperCase()
        : null;
      const reqUserFilter = typeof req.query.userId === 'string' && req.query.userId.trim()
        ? req.query.userId.trim()
        : null;
      if (!isManager && reqUserFilter && reqUserFilter !== req.user!.id) {
        res.status(403).json({ error: 'Employees may only view their own absence reports.' });
        return;
      }
      const userIdFilter = isManager ? reqUserFilter : req.user!.id;

      let rows: any[] = [];
      try {
        const dbRes = await withTenantPgClient(
          teamId,
          (client) =>
            client.query(
              `SELECT ar.id, ar.team_id as "teamId", ar.user_id as "userId",
                      COALESCE(ar.membership_id, tm.id) as "membershipId",
                      tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId",
                      u.name as "staffName", ar.shift_id as "shiftId",
                      s.role_required as "shiftRoleRequired", s.department as "shiftDepartment",
                      s.branch as "shiftBranch", s.start_time as "shiftStartTime", s.end_time as "shiftEndTime",
                      s.needs_coverage as "shiftNeedsCoverage",
                      ar.absence_date::text as "absenceDate", ar.absence_time as "absenceTime",
                      ar.category, ar.explanation, ar.status,
                      ar.flagged_for_coverage as "flaggedForCoverage",
                      ar.acknowledged_by as "acknowledgedBy", ar.acknowledged_at as "acknowledgedAt",
                      ar.manager_notes as "managerNotes",
                      ar.resolved_by as "resolvedBy", ar.resolved_at as "resolvedAt",
                      ar.created_at as "createdAt", ar.updated_at as "updatedAt"
               FROM absence_reports ar
               JOIN users u ON u.id = ar.user_id
               LEFT JOIN team_memberships tm ON tm.user_id = ar.user_id AND tm.team_id = ar.team_id
               LEFT JOIN shifts s ON s.id = ar.shift_id AND s.team_id = ar.team_id
               WHERE ar.team_id = $1
                 AND ($2::uuid IS NULL OR ar.user_id = $2::uuid)
                 AND ($3::text IS NULL OR ar.status = $3::text)
               ORDER BY ar.created_at DESC`,
              [teamId, userIdFilter, statusFilter]
            ),
          await getDbClientForRead(req.user!.id)
        );
        rows = dbRes.rows;
      } catch {
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.' });
          return;
        }
      }

      if (rows.length === 0) {
        rows = (deps.inMemoryAbsenceReportsByTeam.get(teamId) || []).filter((r) => {
          if (userIdFilter && r.userId !== userIdFilter) return false;
          if (statusFilter && r.status !== statusFilter) return false;
          return true;
        });
      }

      res.json({ reports: rows });
    }
  );

  app.post(
    '/api/teams/:teamId/absences',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess(),
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const memberInfo = await resolveDbMemberInfo(teamId, req.user!.id, req.user, deps);
      if (!memberInfo.exists) {
        res.status(403).json({ error: 'Active membership in this organization is required.' });
        return;
      }

      const { shiftId, absenceDate, absenceTime, category, explanation } = req.body || {};
      const dateStr = isValidIsoDate(absenceDate)
        ? absenceDate
        : new Date().toISOString().slice(0, 10);
      const timeStr = absenceTime ? String(absenceTime).trim() : null;
      if (timeStr && !isValidHhmm(timeStr)) {
        res.status(400).json({ error: 'absenceTime must use HH:MM format.' });
        return;
      }
      const cleanCategory = VALID_ABSENCE_CATEGORIES.has(String(category || '').toUpperCase())
        ? String(category).toUpperCase()
        : 'SICK_UNABLE';
      const cleanExplanation = typeof explanation === 'string' ? explanation.trim() : '';
      if (cleanExplanation.length < 3) {
        res.status(400).json({ error: 'Please explain your urgent absence (at least 3 characters).' });
        return;
      }

      const idempotencyKey = getIdempotencyKey(req);
      if (idempotencyKey) {
        try {
          const existingDb = await withTenantPgClient(
            teamId,
            (client) =>
              client.query(
                `SELECT id, team_id as "teamId", user_id as "userId", shift_id as "shiftId",
                        absence_date::text as "absenceDate", absence_time as "absenceTime",
                        category, explanation, status, flagged_for_coverage as "flaggedForCoverage",
                        created_at as "createdAt"
                 FROM absence_reports WHERE team_id = $1 AND idempotency_key = $2 LIMIT 1`,
                [teamId, idempotencyKey]
              ),
            await getDbClientForRead(req.user!.id)
          );
          if (existingDb.rows[0]) {
            res.status(200).json({
              success: true,
              deduplicated: true,
              report: {
                ...existingDb.rows[0],
                staffName: memberInfo.staffName,
                rotaEmployeeId: memberInfo.rotaEmployeeId,
                companyStaffId: memberInfo.companyStaffId,
              },
            });
            return;
          }
        } catch { }

        const memExisting = (deps.inMemoryAbsenceReportsByTeam.get(teamId) || []).find(
          (r) => r.idempotencyKey === idempotencyKey
        );
        if (memExisting) {
          res.status(200).json({ success: true, deduplicated: true, report: memExisting });
          return;
        }
      }

      // Resolve linked shift (if provided or infer matching shift on absenceDate without modifying assignee)
      const memberShifts = await listMemberShiftsInTeam(teamId, req.user!.id, deps);
      let linkedShift = shiftId
        ? memberShifts.find((s) => s.id === shiftId) || null
        : memberShifts.find((s) => s.startTime.slice(0, 10) === dateStr) || null;

      if (shiftId && !linkedShift) {
        res.status(404).json({ error: 'Affected shift not found for your account in this organization.' });
        return;
      }

      const reportId = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      const record = {
        id: reportId,
        teamId,
        userId: req.user!.id,
        membershipId: memberInfo.membershipId || null,
        rotaEmployeeId: memberInfo.rotaEmployeeId,
        companyStaffId: memberInfo.companyStaffId,
        staffName: memberInfo.staffName,
        shiftId: linkedShift?.id || null,
        shiftRoleRequired: linkedShift?.roleRequired || null,
        shiftDepartment: linkedShift?.department || null,
        shiftBranch: linkedShift?.branch || null,
        shiftStartTime: linkedShift?.startTime || null,
        shiftEndTime: linkedShift?.endTime || null,
        shiftNeedsCoverage: Boolean(linkedShift),
        absenceDate: dateStr,
        absenceTime: timeStr,
        category: cleanCategory,
        explanation: cleanExplanation,
        status: 'REPORTED',
        flaggedForCoverage: Boolean(linkedShift),
        acknowledgedBy: null,
        acknowledgedAt: null,
        managerNotes: null,
        resolvedBy: null,
        resolvedAt: null,
        idempotencyKey: idempotencyKey || null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      try {
        await withTenantPgClient(teamId, (client) =>
          client.query(
            `INSERT INTO absence_reports
               (id, team_id, user_id, membership_id, shift_id, absence_date, absence_time,
                category, explanation, status, flagged_for_coverage, idempotency_key)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'REPORTED', $10, $11)`,
            [
              reportId,
              teamId,
              req.user!.id,
              memberInfo.membershipId || null,
              linkedShift?.id || null,
              dateStr,
              timeStr,
              cleanCategory,
              cleanExplanation,
              Boolean(linkedShift),
              idempotencyKey || null,
            ]
          )
        );
        await markUserWrite(req.user!.id);
      } catch {
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.' });
          return;
        }
      }

      if (linkedShift) {
        // Flag affected shift for manager coverage WITHOUT removing assignee!
        await flagConflictingShifts(
          teamId,
          [
            {
              id: linkedShift.id,
              conflictReason: `Urgent absence reported by ${memberInfo.staffName}: ${cleanExplanation}`,
            },
          ],
          `Urgent absence reported by ${memberInfo.staffName}`,
          true,
          deps
        );
      }

      const list = deps.inMemoryAbsenceReportsByTeam.get(teamId) || [];
      deps.inMemoryAbsenceReportsByTeam.set(teamId, [record, ...list]);

      await emitScopedNotification(
        {
          teamId,
          actorId: req.user!.id,
          type: 'ABSENCE_REPORTED',
          visibility: 'MANAGERS',
          idempotencyKey: `absence_report_${idempotencyKey || reportId}`,
          details: {
            reportId,
            userId: req.user!.id,
            staffName: memberInfo.staffName,
            rotaEmployeeId: memberInfo.rotaEmployeeId,
            shiftId: linkedShift?.id || null,
            absenceDate: dateStr,
            absenceTime: timeStr,
            category: cleanCategory,
            explanation: cleanExplanation,
            message: `URGENT ABSENCE: ${memberInfo.staffName} reported inability to work on ${dateStr}`,
          },
          pushEventType: 'ABSENCE_REPORT',
          pushTitle: 'Urgent Absence Alert',
          pushBody: `${memberInfo.staffName} (${memberInfo.rotaEmployeeId || 'Staff'}) reported an absence for ${dateStr}: ${cleanExplanation}`,
          isUrgent: true,
        },
        deps
      );

      res.status(201).json({ success: true, report: record, affectedShift: linkedShift });
    }
  );

  app.post(
    '/api/teams/:teamId/absences/:reportId/manage',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess({ allowedRoles: ['OWNER', 'MANAGER'], requiredPermissions: ['ATTENDANCE.MANAGE'] }),
    requireActiveWorkspace,
    async (req: Request, res: Response): Promise<void> => {
      const { teamId, reportId } = req.params;
      const { action, managerNotes } = req.body || {};
      const cleanAction = String(action || '').toUpperCase();
      if (!['ACKNOWLEDGE', 'FLAG_COVERAGE', 'RESOLVE'].includes(cleanAction)) {
        res.status(400).json({ error: 'action must be ACKNOWLEDGE, FLAG_COVERAGE, or RESOLVE.' });
        return;
      }

      const notesText = typeof managerNotes === 'string' ? managerNotes.trim() : null;
      const actorScope = getActorWorkplaceScope(req);
      if (!actorScope) {
        res.status(403).json({ error: 'Organisation authorization scope is missing.', code: 'MEMBERSHIP_NOT_FOUND' });
        return;
      }

      let dbAuthoritative = false;
      let updatedRecord: any = null;
      let updatedForNotification: { userId: string; absenceDate: string; status: string; flaggedForCoverage: boolean } | null = null;

      try {
        await withTenantPgClient(teamId, async (client) => {
          const reportRes = await client.query(
            `SELECT id, team_id as "teamId", user_id as "userId", membership_id as "membershipId",
                    shift_id as "shiftId", absence_date::text as "absenceDate", status,
                    flagged_for_coverage as "flaggedForCoverage", acknowledged_by as "acknowledgedBy",
                    acknowledged_at as "acknowledgedAt", resolved_by as "resolvedBy", resolved_at as "resolvedAt",
                    manager_notes as "managerNotes"
             FROM absence_reports
             WHERE id = $1 AND team_id = $2
             FOR UPDATE`,
            [reportId, teamId]
          );
          const report = reportRes?.rows?.[0] || null;
          if (!report) {
            throw Object.assign(new Error('Absence report not found.'), { httpStatus: 404 });
          }
          dbAuthoritative = true;

          const targetUserId = String(report.userId || '');
          if (!targetUserId) {
            throw Object.assign(new Error('Absence report not found.'), { httpStatus: 404 });
          }

          const targetMemRes = await client.query(
            `SELECT id, user_id, team_id, role, membership_status, assigned_branch, authorized_branches
             FROM team_memberships
             WHERE team_id = $1 AND user_id = $2
             FOR UPDATE`,
            [teamId, targetUserId]
          );
          const targetMem = targetMemRes?.rows?.[0] || null;
          if (!targetMem || String(targetMem.membership_status || '').toUpperCase() !== 'ACTIVE') {
            throw Object.assign(new Error('Absence report not found.'), { httpStatus: 404 });
          }

          const actorMemRes = await client.query(
            `SELECT id, user_id, team_id, role, membership_status, assigned_branch, authorized_branches, manager_permissions_configured
             FROM team_memberships
             WHERE team_id = $1 AND user_id = $2
             FOR UPDATE`,
            [teamId, req.user!.id]
          );
          const actorMem = actorMemRes?.rows?.[0] || null;
          if (!actorMem || String(actorMem.membership_status || '').toUpperCase() !== 'ACTIVE') {
            throw Object.assign(new Error('Active organisation membership required.'), { httpStatus: 403, code: 'MEMBERSHIP_NOT_FOUND' });
          }
          const actorRole = String(actorMem.role || '').toUpperCase();
          const actorAssigned = typeof actorMem.assigned_branch === 'string' ? actorMem.assigned_branch.trim() : '';
          const actorAuthorized = Array.isArray(actorMem.authorized_branches)
            ? actorMem.authorized_branches.map((b: any) => String(b || '').trim()).filter(Boolean)
            : [];
          const actorBranches = Array.from(new Set([...(actorAssigned ? [actorAssigned] : []), ...actorAuthorized]));
          const actorIsOrgWideOwner = actorRole === 'OWNER' && actorBranches.length === 0;
          const actorManagerPermissionsConfigured = actorMem.manager_permissions_configured === true;
          const txActorScope: WorkplaceScope = {
            teamId,
            userId: String(actorMem.user_id),
            membershipId: actorMem.id ? String(actorMem.id) : undefined,
            role: (actorRole === 'OWNER' || actorRole === 'MANAGER' || actorRole === 'STAFF') ? actorRole : 'STAFF',
            membershipStatus: String(actorMem.membership_status || '').toUpperCase(),
            assignedBranch: actorMem.assigned_branch ?? null,
            authorizedBranches: actorBranches,
            isOrgWide: actorIsOrgWideOwner,
            managerPermissionsConfigured: actorRole === 'MANAGER' ? actorManagerPermissionsConfigured : false,
            permissions: [],
          };

          // Transactional permission revalidation (PD-3.0-012 / Step 1 hardening).
          // Do not trust middleware/JWT as final decision; revalidate manager permission in same tx.
          if (actorRole === 'MANAGER') {
            if (!actorManagerPermissionsConfigured) {
              throw Object.assign(new Error('Manager permissions must be configured by an Owner before protected Manager operations are allowed.'), {
                httpStatus: 403,
                code: 'MANAGER_NOT_CONFIGURED',
              });
            }
            const permRes = await client.query(
              `SELECT 1
               FROM membership_permission_grants
               WHERE team_id = $1 AND membership_id = $2 AND permission_id = $3
               LIMIT 1`,
              [teamId, actorMem.id, 'ATTENDANCE.MANAGE']
            );
            if ((permRes.rowCount ?? 0) < 1) {
              throw Object.assign(new Error('Required Manager permission is not granted.'), {
                httpStatus: 403,
                code: 'PERMISSION_REQUIRED',
                details: { missingPermissions: ['ATTENDANCE.MANAGE'] },
              });
            }
          }

          // PD-3.0-013 absence rule: linked shift => authorize by actual shifts.branch.
          if (report.shiftId) {
            const shiftRes = await client.query(
              `SELECT id, team_id, branch
               FROM shifts
               WHERE id = $1
               FOR UPDATE`,
              [report.shiftId]
            );
            const shift = shiftRes?.rows?.[0] || null;
            if (!shift || String(shift.team_id) !== String(teamId)) {
              throw Object.assign(new Error('Absence report not found.'), { httpStatus: 404 });
            }
            const shiftBranch = typeof shift.branch === 'string' ? shift.branch.trim() : '';
            if (!shiftBranch) {
              throw Object.assign(new Error('Workplace scope is missing or unverifiable for this absence report.'), {
                httpStatus: 403,
                code: 'WORKPLACE_SCOPE_UNVERIFIABLE',
              });
            }

            if (!actorIsOrgWideOwner) {
              if (!canAccessBranch(txActorScope, shiftBranch)) {
                throw Object.assign(new Error('You do not have workplace access to this absence report.'), {
                  httpStatus: 403,
                  code: 'WORKPLACE_FORBIDDEN',
                });
              }
            }
          } else {
            // No shift_id: branch-scoped managers cannot manage. Org-wide Owner permitted.
            if (!actorIsOrgWideOwner) {
              throw Object.assign(new Error('Branch-scoped managers cannot manage absence reports without a linked shift workplace.'), {
                httpStatus: 403,
                code: 'WORKPLACE_SCOPE_UNVERIFIABLE',
              });
            }
          }

          const nextStatus =
            cleanAction === 'RESOLVE'
              ? 'RESOLVED'
              : cleanAction === 'ACKNOWLEDGE' && report.status === 'REPORTED'
                ? 'ACKNOWLEDGED'
                : report.status;
          const flagCoverage = cleanAction === 'FLAG_COVERAGE' ? true : Boolean(report.flaggedForCoverage);

          const updateRes = await client.query(
            `UPDATE absence_reports
             SET status = $1,
                 flagged_for_coverage = $2,
                 acknowledged_by = CASE WHEN $3::boolean THEN COALESCE(acknowledged_by, $4::text) ELSE acknowledged_by END,
                 acknowledged_at = CASE WHEN $3::boolean THEN COALESCE(acknowledged_at, NOW()) ELSE acknowledged_at END,
                 resolved_by = CASE WHEN $5::boolean THEN $4::text ELSE resolved_by END,
                 resolved_at = CASE WHEN $5::boolean THEN NOW() ELSE resolved_at END,
                 manager_notes = COALESCE($6, manager_notes),
                 updated_at = NOW()
             WHERE id = $7 AND team_id = $8
             RETURNING id, team_id as "teamId", user_id as "userId", shift_id as "shiftId",
                       absence_date::text as "absenceDate", status, flagged_for_coverage as "flaggedForCoverage",
                       acknowledged_by as "acknowledgedBy", acknowledged_at as "acknowledgedAt",
                       resolved_by as "resolvedBy", resolved_at as "resolvedAt", manager_notes as "managerNotes",
                       updated_at as "updatedAt"`,
            [
              nextStatus,
              flagCoverage,
              cleanAction === 'ACKNOWLEDGE' || cleanAction === 'FLAG_COVERAGE' || cleanAction === 'RESOLVE',
              req.user!.id,
              cleanAction === 'RESOLVE',
              notesText,
              reportId,
              teamId,
            ]
          );
          const updatedRow = updateRes?.rows?.[0] || null;
          if (!updatedRow) {
            throw Object.assign(new Error('Absence report update failed.'), { httpStatus: 409, code: 'ABSENCE_UPDATE_FAILED' });
          }

          // Keep shift coverage flags consistent with existing behavior in same tx where possible.
          if (report.shiftId && cleanAction === 'FLAG_COVERAGE') {
            const shiftUpdate = await client.query(
              `UPDATE shifts
               SET conflict_flag = TRUE,
                   conflict_reason = COALESCE(conflict_reason, $1),
                   needs_coverage = TRUE,
                   updated_at = NOW()
               WHERE id = $2 AND team_id = $3
               RETURNING id`,
              ['Flagged for shift coverage due to reported absence', report.shiftId, teamId]
            );
            if ((shiftUpdate.rowCount ?? 0) < 1) {
              throw Object.assign(new Error('Linked shift update failed.'), { httpStatus: 409, code: 'SHIFT_SIDE_EFFECT_FAILED' });
            }
          } else if (report.shiftId && cleanAction === 'RESOLVE') {
            const shiftUpdate = await client.query(
              `UPDATE shifts
               SET needs_coverage = FALSE, conflict_flag = FALSE, conflict_reason = NULL, updated_at = NOW()
               WHERE id = $1 AND team_id = $2
               RETURNING id`,
              [report.shiftId, teamId]
            );
            if ((shiftUpdate.rowCount ?? 0) < 1) {
              throw Object.assign(new Error('Linked shift update failed.'), { httpStatus: 409, code: 'SHIFT_SIDE_EFFECT_FAILED' });
            }
          }

          updatedRecord = updatedRow;
          updatedForNotification = {
            userId: String(updatedRow.userId),
            absenceDate: String(updatedRow.absenceDate),
            status: String(updatedRow.status),
            flaggedForCoverage: Boolean(updatedRow.flaggedForCoverage),
          };
        });

        await markUserWrite(req.user!.id);
      } catch (err: any) {
        if (err?.httpStatus) {
          res.status(err.httpStatus).json({
            error: err.message,
            ...(err.code ? { code: err.code } : {}),
            ...(err.details ? { details: err.details } : {}),
          });
          return;
        }
        if (dbAuthoritative) {
          res.status(503).json({ error: 'Database unavailable.', code: 'DB_UNAVAILABLE' });
          return;
        }
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.', code: 'DB_UNAVAILABLE' });
          return;
        }
        // Fallback only when DB was unavailable before any authoritative DB lookup result.
      }

      if (!updatedRecord) {
        // In-memory fallback path (dev/test only) - no DB authoritative result obtained.
        const list = deps.inMemoryAbsenceReportsByTeam.get(teamId) || [];
        const memItem = list.find((r) => r.id === reportId);
        if (!memItem) {
          res.status(404).json({ error: 'Absence report not found.' });
          return;
        }

        const targetUserId = String(memItem.userId || memItem.user_id || '');
        if (!targetUserId) {
          res.status(404).json({ error: 'Absence report not found.' });
          return;
        }

        const targetScope = await deps.getMemberWorkplaceScope(teamId, targetUserId);
        if (targetScope.dbUnavailable) {
          res.status(503).json({ error: 'Database unavailable.', code: 'DB_UNAVAILABLE' });
          return;
        }
        if (!targetScope.exists || String(targetScope.membershipStatus || '').toUpperCase() !== 'ACTIVE') {
          res.status(404).json({ error: 'Absence report not found.' });
          return;
        }

        const shiftId = memItem.shiftId || memItem.shift_id || null;
        if (shiftId) {
          const memShifts = deps.inMemoryShiftsByTeam.get(teamId) || [];
          const shift = memShifts.find((s: any) => String(s.id) === String(shiftId));
          const shiftBranch = typeof shift?.branch === 'string' ? shift.branch.trim() : '';
          if (!shift || !shiftBranch) {
            res.status(403).json({ error: 'Workplace scope is missing or unverifiable for this absence report.', code: 'WORKPLACE_SCOPE_UNVERIFIABLE' });
            return;
          }
          if (!(actorScope.role === 'OWNER' && actorScope.isOrgWide) && !canAccessBranch(actorScope, shiftBranch)) {
            res.status(403).json({ error: 'You do not have workplace access to this absence report.', code: 'WORKPLACE_FORBIDDEN' });
            return;
          }
        } else {
          if (!(actorScope.role === 'OWNER' && actorScope.isOrgWide)) {
            res.status(403).json({ error: 'Branch-scoped managers cannot manage absence reports without a linked shift workplace.', code: 'WORKPLACE_SCOPE_UNVERIFIABLE' });
            return;
          }
        }

        const nextStatus =
          cleanAction === 'RESOLVE'
            ? 'RESOLVED'
            : cleanAction === 'ACKNOWLEDGE' && memItem.status === 'REPORTED'
              ? 'ACKNOWLEDGED'
              : memItem.status;
        const flagCoverage = cleanAction === 'FLAG_COVERAGE' ? true : Boolean(memItem.flaggedForCoverage);
        const nowIso = new Date().toISOString();
        const updated = {
          ...memItem,
          status: nextStatus,
          flaggedForCoverage: flagCoverage,
          acknowledgedBy: memItem.acknowledgedBy || req.user!.id,
          acknowledgedAt: memItem.acknowledgedAt || nowIso,
          ...(cleanAction === 'RESOLVE' ? { resolvedBy: req.user!.id, resolvedAt: nowIso } : {}),
          ...(notesText ? { managerNotes: notesText } : {}),
          updatedAt: nowIso,
        };
        deps.inMemoryAbsenceReportsByTeam.set(teamId, list.map((r) => (r.id === reportId ? updated : r)));

        if (shiftId && cleanAction === 'FLAG_COVERAGE') {
          await flagConflictingShifts(
            teamId,
            [{ id: shiftId, conflictReason: 'Flagged for shift coverage due to reported absence' }],
            'Flagged for shift coverage',
            true,
            deps
          );
        } else if (shiftId && cleanAction === 'RESOLVE') {
          const currentMemShifts = deps.inMemoryShiftsByTeam.get(teamId) || [];
          deps.inMemoryShiftsByTeam.set(
            teamId,
            currentMemShifts.map((s) => (s.id === shiftId ? { ...s, needsCoverage: false, conflictFlag: false, conflictReason: null } : s))
          );
        }

        updatedRecord = { id: reportId, status: nextStatus, flaggedForCoverage: flagCoverage };
        updatedForNotification = {
          userId: targetUserId,
          absenceDate: String(memItem.absenceDate || ''),
          status: nextStatus,
          flaggedForCoverage: flagCoverage,
        };
      } else {
        // Sync in-memory record if present (keeps dev/test behavior consistent)
        const list = deps.inMemoryAbsenceReportsByTeam.get(teamId) || [];
        const memItem = list.find((r) => r.id === reportId);
        if (memItem) {
          const nowIso = new Date().toISOString();
          deps.inMemoryAbsenceReportsByTeam.set(
            teamId,
            list.map((r) => (r.id === reportId ? {
              ...memItem,
              status: updatedRecord.status,
              flaggedForCoverage: updatedRecord.flaggedForCoverage,
              acknowledgedBy: updatedRecord.acknowledgedBy || memItem.acknowledgedBy,
              acknowledgedAt: updatedRecord.acknowledgedAt || memItem.acknowledgedAt,
              resolvedBy: updatedRecord.resolvedBy || memItem.resolvedBy,
              resolvedAt: updatedRecord.resolvedAt || memItem.resolvedAt,
              managerNotes: updatedRecord.managerNotes ?? memItem.managerNotes,
              updatedAt: updatedRecord.updatedAt || nowIso,
            } : r))
          );
        }
      }

      if (updatedForNotification) {
        try {
          await emitScopedNotification(
            {
              teamId,
              actorId: req.user!.id,
              type: 'ABSENCE_REPORT_UPDATED',
              visibility: 'MANAGERS_AND_TARGET',
              targetUserId: updatedForNotification.userId,
              idempotencyKey: `absence_manage_${reportId}_${cleanAction}`,
              details: {
                reportId,
                action: cleanAction,
                status: updatedForNotification.status,
                managerNotes: notesText || undefined,
                message:
                  cleanAction === 'RESOLVE'
                    ? `Absence report for ${updatedForNotification.absenceDate} resolved`
                    : cleanAction === 'FLAG_COVERAGE'
                      ? `Absence for ${updatedForNotification.absenceDate} flagged for coverage`
                      : `Absence report for ${updatedForNotification.absenceDate} acknowledged`,
              },
              pushEventType: 'REQUEST_DECISION',
              pushTitle: 'Absence Report Update',
              pushBody:
                cleanAction === 'RESOLVE'
                  ? `Your absence report for ${updatedForNotification.absenceDate} was marked resolved.`
                  : `Manager acknowledged your absence report for ${updatedForNotification.absenceDate}.`,
            },
            deps
          );
        } catch (notificationErr) {
          console.error('[absence-manage] post-commit notification failed', {
            teamId,
            reportId,
            action: cleanAction,
            error: notificationErr instanceof Error ? notificationErr.message : String(notificationErr),
          });
        }
      }

      res.json({ success: true, report: updatedRecord });
    }
  );
}
