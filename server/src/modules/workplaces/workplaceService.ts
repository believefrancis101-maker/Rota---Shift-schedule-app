import crypto from 'crypto';
import type { PoolClient } from 'pg';
import { recordAuditEvent } from '../audit/auditService.js';

export type WorkplaceStatus = 'ACTIVE' | 'INACTIVE';
export type WorkplaceRelationshipType = 'STAFF_PRIMARY' | 'STAFF_AUTHORIZED' | 'MANAGER_SCOPE';
export type DeactivationShiftDecision =
  | 'KEEP_AS_HISTORICAL_FUTURE'
  | 'REASSIGN_TO_WORKPLACE'
  | 'CANCEL_SHIFT'
  | 'UNASSIGN_AND_REOPEN';

export const WORKPLACE_STATUSES: readonly WorkplaceStatus[] = ['ACTIVE', 'INACTIVE'];
export const WORKPLACE_RELATIONSHIP_TYPES: readonly WorkplaceRelationshipType[] = [
  'STAFF_PRIMARY',
  'STAFF_AUTHORIZED',
  'MANAGER_SCOPE',
];
export const DEACTIVATION_SHIFT_DECISIONS: readonly DeactivationShiftDecision[] = [
  'KEEP_AS_HISTORICAL_FUTURE',
  'REASSIGN_TO_WORKPLACE',
  'CANCEL_SHIFT',
  'UNASSIGN_AND_REOPEN',
];

export interface WorkplaceRecord {
  id: string;
  teamId: string;
  name: string;
  nameNormalized: string;
  status: WorkplaceStatus;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  updatedBy: string | null;
  deactivatedAt: string | null;
  deactivatedBy: string | null;
}

export interface MemberWorkplaceRelationshipItem {
  relationshipId: string;
  workplaceId: string;
  name: string;
  workplaceStatus: WorkplaceStatus;
  relationshipType: WorkplaceRelationshipType;
  status: 'ACTIVE' | 'INACTIVE';
  createdAt: string;
  updatedAt: string;
}

export interface MemberWorkplaceSummary {
  teamId: string;
  userId: string;
  membershipId: string;
  role: string;
  membershipStatus: string;
  primaryWorkplace: MemberWorkplaceRelationshipItem | null;
  additionalAuthorizedWorkplaces: MemberWorkplaceRelationshipItem[];
  managerScopeWorkplaces: MemberWorkplaceRelationshipItem[];
}

export interface DeactivationReviewRecord {
  id: string;
  teamId: string;
  workplaceId: string;
  status: 'PENDING_REVIEW' | 'APPROVED_FOR_DEACTIVATION' | 'APPLIED' | 'CANCELLED';
  requestedBy: string;
  requestedAt: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  appliedAt: string | null;
  snapshotHash: string;
  idempotencyKey: string | null;
  summary: Record<string, unknown>;
  decisionNotes: string | null;
}

export interface DeactivationShiftDecisionInput {
  shiftId: string;
  decision: DeactivationShiftDecision;
  targetWorkplaceId?: string | null;
  reason?: string | null;
}

/**
 * Explicit domain error mapped to HTTP responses by workplace route handlers.
 */
export class WorkplaceServiceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'WorkplaceServiceError';
  }
}

export function normalizeWorkplaceName(raw: unknown): { name: string; nameNormalized: string } {
  if (typeof raw !== 'string') {
    throw new WorkplaceServiceError(400, 'INVALID_WORKPLACE_NAME', 'Workplace name must be a string.');
  }
  const name = raw.trim();
  if (!name || name.length > 120) {
    throw new WorkplaceServiceError(
      400,
      'INVALID_WORKPLACE_NAME',
      'Workplace name must be between 1 and 120 characters.'
    );
  }
  return { name, nameNormalized: name.toLowerCase() };
}

function mapWorkplaceRow(row: any): WorkplaceRecord {
  return {
    id: String(row.id),
    teamId: String(row.team_id),
    name: String(row.name),
    nameNormalized: String(row.name_normalized),
    status: String(row.status) === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    createdBy: row.created_by ? String(row.created_by) : null,
    updatedBy: row.updated_by ? String(row.updated_by) : null,
    deactivatedAt: row.deactivated_at ? new Date(row.deactivated_at).toISOString() : null,
    deactivatedBy: row.deactivated_by ? String(row.deactivated_by) : null,
  };
}

function mapReviewRow(row: any): DeactivationReviewRecord {
  return {
    id: String(row.id),
    teamId: String(row.team_id),
    workplaceId: String(row.workplace_id),
    status: String(row.status) as DeactivationReviewRecord['status'],
    requestedBy: String(row.requested_by),
    requestedAt: new Date(row.requested_at).toISOString(),
    reviewedBy: row.reviewed_by ? String(row.reviewed_by) : null,
    reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
    appliedAt: row.applied_at ? new Date(row.applied_at).toISOString() : null,
    snapshotHash: String(row.snapshot_hash),
    idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
    summary: (row.summary && typeof row.summary === 'object' ? row.summary : {}) as Record<string, unknown>,
    decisionNotes: row.decision_notes ? String(row.decision_notes) : null,
  };
}

async function recordWorkplaceActivity(
  client: PoolClient,
  params: {
    teamId: string;
    actorId: string;
    type: string;
    details: Record<string, unknown>;
    targetUserId?: string | null;
    visibility?: 'ALL' | 'MANAGERS' | 'MANAGERS_AND_TARGET' | 'USER_ONLY';
  }
): Promise<void> {
  await client.query(
    `INSERT INTO activity_feed (id, team_id, actor_id, type, details, visibility, target_user_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
    [
      crypto.randomUUID(),
      params.teamId,
      params.actorId,
      params.type,
      JSON.stringify(params.details),
      params.visibility || 'ALL',
      params.targetUserId ?? null,
    ]
  );
}

export interface ResolvedWorkplaceResult {
  workplaceId: string | null;
  branchName: string | null;
  status: WorkplaceStatus | null;
}

export interface ResolvedInvitationWorkplaces {
  primaryWorkplace: { id: string; name: string } | null;
  additionalWorkplaces: Array<{ id: string; name: string }>;
  managerScopeWorkplaces: Array<{ id: string; name: string }>;
  legacyAssignedBranch: string | null;
  legacyAuthorizedBranches: string[] | null;
}

export interface ScopedWorkplaceActor {
  userId: string;
  membershipId?: string;
  role: 'OWNER' | 'MANAGER' | 'STAFF';
  managerPermissionsConfigured: boolean;
  permissions: string[];
}

function escapeSqlLikePattern(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/**
 * Resolve a workplace reference from an explicit workplaceId and/or legacy branch string.
 * - Explicit workplaceId: must exist in the same org; rejects cross-org/missing (404), inactive (409),
 *   and branch-name mismatch (400).
 * - Legacy branch only: resolves exact normalized match; rejects inactive (409) and ambiguous multi-match (409).
 *   Preserves legacy unmapped string when allowUnmappedLegacy !== false (for orgs without workplaces rows yet).
 */
export async function resolveWorkplaceInput(
  client: PoolClient,
  teamId: string,
  input: { workplaceId?: string | null; branch?: string | null },
  opts: { requireActive?: boolean; allowUnmappedLegacy?: boolean } = {}
): Promise<ResolvedWorkplaceResult> {
  const requireActive = opts.requireActive !== false;
  const allowUnmappedLegacy = opts.allowUnmappedLegacy !== false;
  const rawId = typeof input.workplaceId === 'string' ? input.workplaceId.trim() : '';
  const rawBranch = typeof input.branch === 'string' ? input.branch.trim() : '';

  if (!rawId && !rawBranch) {
    return { workplaceId: null, branchName: null, status: null };
  }

  if (rawId) {
    const res = await client.query<{
      id: string;
      name: string;
      name_normalized: string;
      status: string;
    }>(
      `SELECT id, name, name_normalized, status
       FROM workplaces
       WHERE team_id = $1 AND id = $2
       FOR SHARE`,
      [teamId, rawId]
    );
    if ((res.rowCount ?? 0) === 0) {
      throw new WorkplaceServiceError(404, 'WORKPLACE_NOT_FOUND', 'Workplace not found in this organisation.');
    }
    const row = res.rows[0];
    const status: WorkplaceStatus = String(row.status) === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
    if (requireActive && status !== 'ACTIVE') {
      throw new WorkplaceServiceError(
        409,
        'WORKPLACE_INACTIVE',
        `Workplace ${row.name} is inactive and cannot be assigned for operational use.`
      );
    }
    if (rawBranch && rawBranch.toLowerCase() !== String(row.name_normalized)) {
      throw new WorkplaceServiceError(
        400,
        'WORKPLACE_BRANCH_MISMATCH',
        'Provided branch name does not match the specified workplaceId.'
      );
    }
    return { workplaceId: String(row.id), branchName: String(row.name), status };
  }

  const normalized = rawBranch.toLowerCase();
  const exactRes = await client.query<{
    id: string;
    name: string;
    name_normalized: string;
    status: string;
  }>(
    `SELECT id, name, name_normalized, status
     FROM workplaces
     WHERE team_id = $1 AND name_normalized = $2
     FOR SHARE`,
    [teamId, normalized]
  );
  if ((exactRes.rowCount ?? 0) > 0) {
    const row = exactRes.rows[0];
    const status: WorkplaceStatus = String(row.status) === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
    if (requireActive && status !== 'ACTIVE') {
      throw new WorkplaceServiceError(
        409,
        'WORKPLACE_INACTIVE',
        `Workplace ${row.name} is inactive and cannot be assigned for operational use.`
      );
    }
    return { workplaceId: String(row.id), branchName: String(row.name), status };
  }

  // Never guess when a legacy branch token ambiguously matches multiple workplaces (e.g. "Ikeja" -> "Ikeja North" & "Ikeja South").
  const escaped = escapeSqlLikePattern(normalized);
  const ambiguousRes = await client.query<{ id: string; name: string }>(
    `SELECT id, name
     FROM workplaces
     WHERE team_id = $1
       AND (
         name_normalized LIKE $2 ESCAPE '\\'
         OR name_normalized LIKE $3 ESCAPE '\\'
         OR name_normalized LIKE $4 ESCAPE '\\'
         OR name_normalized LIKE $5 ESCAPE '\\'
         OR name_normalized LIKE $6 ESCAPE '\\'
       )
     LIMIT 5`,
    [teamId, `${escaped} %`, `% ${escaped}`, `% ${escaped} %`, `${escaped}-%`, `%-${escaped}`]
  );
  if ((ambiguousRes.rowCount ?? 0) >= 2) {
    throw new WorkplaceServiceError(
      409,
      'WORKPLACE_AMBIGUOUS',
      `Branch "${rawBranch}" ambiguously matches multiple workplaces. Specify an explicit workplaceId or exact workplace name.`,
      {
        branch: rawBranch,
        candidates: ambiguousRes.rows.map((r) => ({ id: String(r.id), name: String(r.name) })),
      }
    );
  }

  if (!allowUnmappedLegacy) {
    throw new WorkplaceServiceError(
      404,
      'WORKPLACE_NOT_FOUND',
      `No matching workplace found for "${rawBranch}" in this organisation.`
    );
  }

  return { workplaceId: null, branchName: rawBranch, status: null };
}

/**
 * List workplaces for a single organisation (including INACTIVE for history/admin visibility).
 */
export async function listTeamWorkplaces(
  client: PoolClient,
  teamId: string,
  opts: { status?: WorkplaceStatus } = {}
): Promise<{ workplaces: WorkplaceRecord[]; activeCount: number; inactiveCount: number }> {
  const params: unknown[] = [teamId];
  let whereSql = 'WHERE team_id = $1';
  if (opts.status) {
    params.push(opts.status);
    whereSql += ` AND status = $${params.length}`;
  }
  const res = await client.query(
    `SELECT id, team_id, name, name_normalized, status,
            created_at, updated_at, created_by, updated_by, deactivated_at, deactivated_by
     FROM workplaces
     ${whereSql}
     ORDER BY CASE WHEN status = 'ACTIVE' THEN 0 ELSE 1 END, LOWER(name) ASC, created_at ASC`,
    params
  );
  const workplaces = res.rows.map(mapWorkplaceRow);
  const activeCount = workplaces.filter((w) => w.status === 'ACTIVE').length;
  const inactiveCount = workplaces.filter((w) => w.status === 'INACTIVE').length;
  return { workplaces, activeCount, inactiveCount };
}

/**
 * Role-scoped workplace list (Stage 3.2 Phase 2 §9):
 * - OWNER: organisation-wide visibility.
 * - MANAGER: only explicit active MANAGER_SCOPE workplaces (requires configured manager + ORG.WORKPLACES.VIEW).
 * - STAFF: only explicit active STAFF_PRIMARY / STAFF_AUTHORIZED workplaces.
 */
export async function listScopedWorkplacesForActor(
  client: PoolClient,
  teamId: string,
  actor: ScopedWorkplaceActor,
  opts: { status?: WorkplaceStatus } = {}
): Promise<{ workplaces: WorkplaceRecord[]; activeCount: number; inactiveCount: number }> {
  if (actor.role === 'OWNER') {
    return listTeamWorkplaces(client, teamId, opts);
  }

  if (actor.role === 'MANAGER') {
    if (!actor.managerPermissionsConfigured) {
      throw new WorkplaceServiceError(
        403,
        'MANAGER_NOT_CONFIGURED',
        'Manager permissions have not been configured by an Organisation Owner.'
      );
    }
    if (!actor.permissions.includes('ORG.WORKPLACES.VIEW')) {
      throw new WorkplaceServiceError(
        403,
        'PERMISSION_REQUIRED',
        'ORG.WORKPLACES.VIEW permission is required to view workplaces.',
        { missingPermissions: ['ORG.WORKPLACES.VIEW'] }
      );
    }
    if (!actor.membershipId) {
      return { workplaces: [], activeCount: 0, inactiveCount: 0 };
    }
    const params: unknown[] = [teamId, actor.membershipId];
    let statusClause = '';
    if (opts.status) {
      params.push(opts.status);
      statusClause = ` AND w.status = $${params.length}`;
    }
    const res = await client.query(
      `SELECT w.id, w.team_id, w.name, w.name_normalized, w.status,
              w.created_at, w.updated_at, w.created_by, w.updated_by, w.deactivated_at, w.deactivated_by
       FROM workplaces w
       WHERE w.team_id = $1
         ${statusClause}
         AND EXISTS (
           SELECT 1
           FROM membership_workplaces mw
           WHERE mw.team_id = w.team_id
             AND mw.workplace_id = w.id
             AND mw.membership_id = $2
             AND mw.relationship_type = 'MANAGER_SCOPE'
             AND mw.status = 'ACTIVE'
         )
       ORDER BY CASE WHEN w.status = 'ACTIVE' THEN 0 ELSE 1 END, LOWER(w.name) ASC, w.created_at ASC`,
      params
    );
    const workplaces = res.rows.map(mapWorkplaceRow);
    return {
      workplaces,
      activeCount: workplaces.filter((w) => w.status === 'ACTIVE').length,
      inactiveCount: workplaces.filter((w) => w.status === 'INACTIVE').length,
    };
  }

  // STAFF: only STAFF_PRIMARY and STAFF_AUTHORIZED
  if (!actor.membershipId) {
    return { workplaces: [], activeCount: 0, inactiveCount: 0 };
  }
  const params: unknown[] = [teamId, actor.membershipId];
  let statusClause = '';
  if (opts.status) {
    params.push(opts.status);
    statusClause = ` AND w.status = $${params.length}`;
  }
  const res = await client.query(
    `SELECT w.id, w.team_id, w.name, w.name_normalized, w.status,
            w.created_at, w.updated_at, w.created_by, w.updated_by, w.deactivated_at, w.deactivated_by
     FROM workplaces w
     WHERE w.team_id = $1
       ${statusClause}
       AND EXISTS (
         SELECT 1
         FROM membership_workplaces mw
         WHERE mw.team_id = w.team_id
           AND mw.workplace_id = w.id
           AND mw.membership_id = $2
           AND mw.relationship_type IN ('STAFF_PRIMARY', 'STAFF_AUTHORIZED')
           AND mw.status = 'ACTIVE'
       )
     ORDER BY CASE WHEN w.status = 'ACTIVE' THEN 0 ELSE 1 END, LOWER(w.name) ASC, w.created_at ASC`,
    params
  );
  const workplaces = res.rows.map(mapWorkplaceRow);
  return {
    workplaces,
    activeCount: workplaces.filter((w) => w.status === 'ACTIVE').length,
    inactiveCount: workplaces.filter((w) => w.status === 'INACTIVE').length,
  };
}

/**
 * Synchronise legacy team_memberships.assigned_branch and authorized_branches from active
 * membership_workplaces rows inside the caller's active transaction.
 *
 * Security invariants:
 * - OWNER: never writes legacy branch restrictions (preserves organisation-wide authority).
 * - MANAGER: derives legacy scope strictly from active MANAGER_SCOPE rows (never from staff rows).
 * - STAFF: derives assigned_branch from STAFF_PRIMARY and authorized_branches from STAFF_PRIMARY + STAFF_AUTHORIZED.
 */
export async function syncMembershipLegacyBranchesFromCanonical(
  client: PoolClient,
  teamId: string,
  membershipId: string,
  memberRole: string
): Promise<{ assignedBranch: string | null; authorizedBranches: string[] | null }> {
  const role = String(memberRole || '').toUpperCase();
  if (role === 'OWNER') {
    return { assignedBranch: null, authorizedBranches: null };
  }

  const relRes = await client.query<{ relationship_type: string; name: string }>(
    `SELECT mw.relationship_type, w.name
     FROM membership_workplaces mw
     JOIN workplaces w
       ON w.id = mw.workplace_id
      AND w.team_id = mw.team_id
     WHERE mw.team_id = $1
       AND mw.membership_id = $2
       AND mw.status = 'ACTIVE'
     ORDER BY CASE mw.relationship_type
       WHEN 'STAFF_PRIMARY' THEN 0
       WHEN 'STAFF_AUTHORIZED' THEN 1
       WHEN 'MANAGER_SCOPE' THEN 2
       ELSE 3
     END, LOWER(w.name) ASC`,
    [teamId, membershipId]
  );

  const dedupe = (names: string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const n of names) {
      const clean = n.trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
    }
    return out;
  };

  let assignedBranch: string | null = null;
  let authorizedBranches: string[] | null = null;

  if (role === 'MANAGER') {
    const scopeNames = dedupe(
      relRes.rows.filter((r) => r.relationship_type === 'MANAGER_SCOPE').map((r) => String(r.name))
    );
    assignedBranch = scopeNames[0] ?? null;
    authorizedBranches = scopeNames.length > 0 ? scopeNames : null;
  } else {
    const primaryRow = relRes.rows.find((r) => r.relationship_type === 'STAFF_PRIMARY');
    const authNames = relRes.rows
      .filter((r) => r.relationship_type === 'STAFF_AUTHORIZED')
      .map((r) => String(r.name));
    const combined = dedupe([...(primaryRow ? [String(primaryRow.name)] : []), ...authNames]);
    assignedBranch = primaryRow ? String(primaryRow.name) : combined[0] ?? null;
    authorizedBranches = combined.length > 0 ? combined : null;
  }

  await client.query(
    `UPDATE team_memberships
     SET assigned_branch = $1, authorized_branches = $2
     WHERE id = $3 AND team_id = $4`,
    [assignedBranch, authorizedBranches, membershipId, teamId]
  );

  return { assignedBranch, authorizedBranches };
}

/**
 * Resolve structured workplace inputs (canonical IDs and/or legacy branch names) for invitations
 * or join-request approvals without conflating STAFF vs MANAGER_SCOPE relationships.
 */
export async function resolveInvitationWorkplacesInput(
  client: PoolClient,
  teamId: string,
  roleRaw: string,
  input: {
    primaryWorkplaceId?: string | null;
    additionalWorkplaceIds?: string[];
    managerScopeWorkplaceIds?: string[];
    assignedBranch?: string | null;
    authorizedBranches?: string[] | null;
  }
): Promise<ResolvedInvitationWorkplaces> {
  const role = String(roleRaw || 'STAFF').toUpperCase();
  const hasPrimaryId = input.primaryWorkplaceId !== undefined && input.primaryWorkplaceId !== null && String(input.primaryWorkplaceId).trim() !== '';
  const hasAdditionalIds = Array.isArray(input.additionalWorkplaceIds);
  const hasManagerScopeIds = Array.isArray(input.managerScopeWorkplaceIds);

  const cleanAdditionalIds = Array.from(
    new Set((input.additionalWorkplaceIds || []).map((id) => String(id || '').trim()).filter(Boolean))
  );
  const cleanManagerScopeIds = Array.from(
    new Set((input.managerScopeWorkplaceIds || []).map((id) => String(id || '').trim()).filter(Boolean))
  );

  if (cleanManagerScopeIds.length > 0 && role !== 'MANAGER') {
    throw new WorkplaceServiceError(
      400,
      'INVALID_MANAGER_SCOPE_ROLE',
      'MANAGER_SCOPE workplace authority may only be assigned to MANAGER memberships.'
    );
  }

  let primaryWorkplace: { id: string; name: string } | null = null;
  const additionalWorkplaces: Array<{ id: string; name: string }> = [];
  const managerScopeWorkplaces: Array<{ id: string; name: string }> = [];
  const seenAdditional = new Set<string>();
  const seenManagerScope = new Set<string>();

  if (hasPrimaryId) {
    const resolved = await resolveWorkplaceInput(
      client,
      teamId,
      { workplaceId: String(input.primaryWorkplaceId).trim() },
      { requireActive: true }
    );
    primaryWorkplace = { id: resolved.workplaceId!, name: resolved.branchName! };
  }

  for (const id of cleanAdditionalIds) {
    if (primaryWorkplace && id === primaryWorkplace.id) {
      throw new WorkplaceServiceError(
        400,
        'DUPLICATE_PRIMARY_WORKPLACE',
        'Primary workplace cannot also be listed in additionalWorkplaceIds.'
      );
    }
    const resolved = await resolveWorkplaceInput(client, teamId, { workplaceId: id }, { requireActive: true });
    if (!seenAdditional.has(resolved.workplaceId!)) {
      seenAdditional.add(resolved.workplaceId!);
      additionalWorkplaces.push({ id: resolved.workplaceId!, name: resolved.branchName! });
    }
  }

  for (const id of cleanManagerScopeIds) {
    const resolved = await resolveWorkplaceInput(client, teamId, { workplaceId: id }, { requireActive: true });
    if (!seenManagerScope.has(resolved.workplaceId!)) {
      seenManagerScope.add(resolved.workplaceId!);
      managerScopeWorkplaces.push({ id: resolved.workplaceId!, name: resolved.branchName! });
    }
  }

  const rawAssigned = typeof input.assignedBranch === 'string' && input.assignedBranch.trim() ? input.assignedBranch.trim() : null;
  const rawAuthorized = Array.isArray(input.authorizedBranches)
    ? input.authorizedBranches.map((b) => String(b || '').trim()).filter(Boolean)
    : [];

  let legacyAssignedBranch: string | null = null;
  const legacyAuthNames: string[] = [];
  const pushLegacyAuth = (name: string | null | undefined) => {
    if (!name) return;
    const clean = name.trim();
    if (!clean) return;
    if (!legacyAuthNames.some((x) => x.toLowerCase() === clean.toLowerCase())) {
      legacyAuthNames.push(clean);
    }
  };

  if (role === 'OWNER') {
    return {
      primaryWorkplace,
      additionalWorkplaces,
      managerScopeWorkplaces: [],
      legacyAssignedBranch: null,
      legacyAuthorizedBranches: null,
    };
  }

  if (role === 'MANAGER') {
    // If explicit managerScopeWorkplaceIds were provided, use those exclusively for Manager legacy scope.
    if (hasManagerScopeIds) {
      for (const w of managerScopeWorkplaces) pushLegacyAuth(w.name);
      legacyAssignedBranch = managerScopeWorkplaces[0]?.name ?? null;
    } else if (rawAssigned || rawAuthorized.length > 0) {
      // Legacy client path: resolve legacy branches strictly as MANAGER_SCOPE.
      const legacyInputs = [...(rawAssigned ? [rawAssigned] : []), ...rawAuthorized];
      for (const branchStr of legacyInputs) {
        const resolved = await resolveWorkplaceInput(client, teamId, { branch: branchStr }, { requireActive: true });
        if (resolved.workplaceId && !seenManagerScope.has(resolved.workplaceId)) {
          seenManagerScope.add(resolved.workplaceId);
          managerScopeWorkplaces.push({ id: resolved.workplaceId, name: resolved.branchName! });
        }
        pushLegacyAuth(resolved.branchName);
      }
      legacyAssignedBranch = legacyAuthNames[0] ?? null;
    }
    return {
      primaryWorkplace,
      additionalWorkplaces,
      managerScopeWorkplaces,
      legacyAssignedBranch,
      legacyAuthorizedBranches: legacyAuthNames.length > 0 ? legacyAuthNames : null,
    };
  }

  // STAFF role
  if (hasPrimaryId || hasAdditionalIds) {
    if (primaryWorkplace) {
      legacyAssignedBranch = primaryWorkplace.name;
      pushLegacyAuth(primaryWorkplace.name);
    }
    for (const w of additionalWorkplaces) {
      pushLegacyAuth(w.name);
    }
    if (!legacyAssignedBranch && legacyAuthNames.length > 0) {
      legacyAssignedBranch = legacyAuthNames[0];
    }
  } else if (rawAssigned || rawAuthorized.length > 0) {
    if (rawAssigned) {
      const resolvedPrimary = await resolveWorkplaceInput(client, teamId, { branch: rawAssigned }, { requireActive: true });
      if (resolvedPrimary.workplaceId) {
        primaryWorkplace = { id: resolvedPrimary.workplaceId, name: resolvedPrimary.branchName! };
      }
      legacyAssignedBranch = resolvedPrimary.branchName;
      pushLegacyAuth(resolvedPrimary.branchName);
    }
    for (const branchStr of rawAuthorized) {
      const resolved = await resolveWorkplaceInput(client, teamId, { branch: branchStr }, { requireActive: true });
      if (resolved.workplaceId) {
        if (!primaryWorkplace || resolved.workplaceId !== primaryWorkplace.id) {
          if (!seenAdditional.has(resolved.workplaceId)) {
            seenAdditional.add(resolved.workplaceId);
            additionalWorkplaces.push({ id: resolved.workplaceId, name: resolved.branchName! });
          }
        }
      }
      pushLegacyAuth(resolved.branchName);
    }
    if (!legacyAssignedBranch && legacyAuthNames.length > 0) {
      legacyAssignedBranch = legacyAuthNames[0];
    }
  }

  return {
    primaryWorkplace,
    additionalWorkplaces,
    managerScopeWorkplaces: [],
    legacyAssignedBranch,
    legacyAuthorizedBranches: legacyAuthNames.length > 0 ? legacyAuthNames : null,
  };
}

/**
 * Persist structured invitation_workplaces rows inside the invitation creation transaction.
 */
export async function syncInvitationWorkplacesInTx(
  client: PoolClient,
  teamId: string,
  invitationId: string,
  actorUserId: string | null,
  resolved: ResolvedInvitationWorkplaces
): Promise<void> {
  const rows: Array<{ workplaceId: string; relationshipType: WorkplaceRelationshipType }> = [];
  if (resolved.primaryWorkplace) {
    rows.push({ workplaceId: resolved.primaryWorkplace.id, relationshipType: 'STAFF_PRIMARY' });
  }
  for (const w of resolved.additionalWorkplaces) {
    rows.push({ workplaceId: w.id, relationshipType: 'STAFF_AUTHORIZED' });
  }
  for (const w of resolved.managerScopeWorkplaces) {
    rows.push({ workplaceId: w.id, relationshipType: 'MANAGER_SCOPE' });
  }

  for (const r of rows) {
    await client.query(
      `INSERT INTO invitation_workplaces
         (id, team_id, invitation_id, workplace_id, relationship_type, status, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6, $6)
       ON CONFLICT (invitation_id, workplace_id, relationship_type) DO UPDATE
         SET status = 'ACTIVE', updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [crypto.randomUUID(), teamId, invitationId, r.workplaceId, r.relationshipType, actorUserId]
    );
  }
}

/**
 * Copy active invitation_workplaces rows (or unambiguously resolved legacy invitation branches)
 * into membership_workplaces inside the invitation acceptance transaction, sync legacy columns,
 * and emit canonical WORKPLACE_ACCESS_GRANTED audit events.
 */
export async function copyInvitationWorkplacesToMembershipInTx(
  client: PoolClient,
  params: {
    teamId: string;
    invitationId: string;
    membershipId: string;
    userId: string;
    role: string;
    actorUserId: string | null;
    fallbackAssignedBranch?: string | null;
    fallbackAuthorizedBranches?: string[] | null;
  }
): Promise<{ workplaceId: string | null; workplaceName: string | null; copiedCount: number }> {
  const role = String(params.role || 'STAFF').toUpperCase();
  const invWpRes = await client.query<{
    workplace_id: string;
    relationship_type: WorkplaceRelationshipType;
    name: string;
    workplace_status: string;
  }>(
    `SELECT iw.workplace_id, iw.relationship_type, w.name, w.status AS workplace_status
     FROM invitation_workplaces iw
     JOIN workplaces w
       ON w.id = iw.workplace_id
      AND w.team_id = iw.team_id
     WHERE iw.team_id = $1
       AND iw.invitation_id = $2
       AND iw.status = 'ACTIVE'
     ORDER BY CASE iw.relationship_type
       WHEN 'STAFF_PRIMARY' THEN 0
       WHEN 'STAFF_AUTHORIZED' THEN 1
       WHEN 'MANAGER_SCOPE' THEN 2
       ELSE 3
     END, LOWER(w.name) ASC
     FOR SHARE`,
    [params.teamId, params.invitationId]
  );

  const toCopy: Array<{ workplaceId: string; workplaceName: string; relationshipType: WorkplaceRelationshipType }> = [];

  if ((invWpRes.rowCount ?? 0) > 0) {
    for (const row of invWpRes.rows) {
      if (String(row.workplace_status) !== 'ACTIVE') {
        throw new WorkplaceServiceError(
          409,
          'WORKPLACE_INACTIVE',
          `Workplace ${row.name} is inactive and cannot be assigned during invitation acceptance.`
        );
      }
      if (row.relationship_type === 'MANAGER_SCOPE' && role !== 'MANAGER') {
        throw new WorkplaceServiceError(
          400,
          'INVALID_MANAGER_SCOPE_ROLE',
          'MANAGER_SCOPE workplace authority requires a MANAGER membership.'
        );
      }
      toCopy.push({
        workplaceId: String(row.workplace_id),
        workplaceName: String(row.name),
        relationshipType: row.relationship_type,
      });
    }
  } else if (role !== 'OWNER' && (params.fallbackAssignedBranch || (params.fallbackAuthorizedBranches && params.fallbackAuthorizedBranches.length > 0))) {
    // Legacy pre-Phase-2 invitation: resolve any unambiguous active workplaces.
    const resolved = await resolveInvitationWorkplacesInput(client, params.teamId, role, {
      assignedBranch: params.fallbackAssignedBranch,
      authorizedBranches: params.fallbackAuthorizedBranches,
    });
    if (resolved.primaryWorkplace) {
      toCopy.push({
        workplaceId: resolved.primaryWorkplace.id,
        workplaceName: resolved.primaryWorkplace.name,
        relationshipType: 'STAFF_PRIMARY',
      });
    }
    for (const w of resolved.additionalWorkplaces) {
      toCopy.push({ workplaceId: w.id, workplaceName: w.name, relationshipType: 'STAFF_AUTHORIZED' });
    }
    for (const w of resolved.managerScopeWorkplaces) {
      toCopy.push({ workplaceId: w.id, workplaceName: w.name, relationshipType: 'MANAGER_SCOPE' });
    }
  }

  for (const item of toCopy) {
    if (item.relationshipType === 'STAFF_PRIMARY') {
      await client.query(
        `UPDATE membership_workplaces
         SET status = 'INACTIVE', updated_by = $1, updated_at = NOW()
         WHERE team_id = $2
           AND membership_id = $3
           AND relationship_type = 'STAFF_PRIMARY'
           AND status = 'ACTIVE'
           AND workplace_id <> $4`,
        [params.actorUserId, params.teamId, params.membershipId, item.workplaceId]
      );
    }
    await client.query(
      `INSERT INTO membership_workplaces
         (id, team_id, membership_id, workplace_id, relationship_type, status, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6, $6)
       ON CONFLICT (membership_id, workplace_id, relationship_type) DO UPDATE
         SET status = 'ACTIVE', updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [crypto.randomUUID(), params.teamId, params.membershipId, item.workplaceId, item.relationshipType, params.actorUserId]
    );
    await recordAuditEvent(client, {
      teamId: params.teamId,
      eventType: 'WORKPLACE_ACCESS_GRANTED',
      visibility: 'PERSONAL_AND_ADMIN',
      actorUserId: params.actorUserId,
      actorRole: role,
      subjectUserId: params.userId,
      subjectMembershipId: params.membershipId,
      workplaceId: item.workplaceId,
      workplaceName: item.workplaceName,
      resourceType: 'membership_workplace',
      resourceId: params.membershipId,
      outcome: 'SUCCESS',
      after: {
        workplaceId: item.workplaceId,
        workplaceName: item.workplaceName,
        relationshipType: item.relationshipType,
        source: 'invitation_acceptance',
        invitationId: params.invitationId,
      },
      metadata: {
        relationshipType: item.relationshipType,
        invitationId: params.invitationId,
      },
    });
  }

  if (toCopy.length > 0) {
    await syncMembershipLegacyBranchesFromCanonical(client, params.teamId, params.membershipId, role);
  }

  return {
    workplaceId: toCopy[0]?.workplaceId ?? null,
    workplaceName: toCopy[0]?.workplaceName ?? params.fallbackAssignedBranch ?? null,
    copiedCount: toCopy.length,
  };
}

/**
 * Create an ACTIVE organisation workplace enforcing PD-3.2-001 normalized uniqueness.
 */
export async function createTeamWorkplace(
  client: PoolClient,
  teamId: string,
  actorUserId: string,
  rawName: unknown
): Promise<WorkplaceRecord> {
  const { name, nameNormalized } = normalizeWorkplaceName(rawName);
  const id = crypto.randomUUID();

  try {
    const res = await client.query(
      `INSERT INTO workplaces (id, team_id, name, name_normalized, status, created_by, updated_by)
       VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $5)
       RETURNING id, team_id, name, name_normalized, status,
                 created_at, updated_at, created_by, updated_by, deactivated_at, deactivated_by`,
      [id, teamId, name, nameNormalized, actorUserId]
    );
    const workplace = mapWorkplaceRow(res.rows[0]);
    await recordWorkplaceActivity(client, {
      teamId,
      actorId: actorUserId,
      type: 'WORKPLACE_CREATED',
      details: { workplaceId: workplace.id, name: workplace.name, status: workplace.status },
    });
    await recordAuditEvent(client, {
      teamId,
      eventType: 'WORKPLACE_CREATED',
      visibility: 'ADMIN_ONLY',
      actorUserId,
      actorRole: 'OWNER',
      workplaceId: workplace.id,
      workplaceName: workplace.name,
      resourceType: 'workplace',
      resourceId: workplace.id,
      outcome: 'SUCCESS',
      after: { id: workplace.id, name: workplace.name, status: workplace.status },
    });
    return workplace;
  } catch (err: any) {
    if (err?.code === '23505') {
      throw new WorkplaceServiceError(
        409,
        'WORKPLACE_NAME_CONFLICT',
        'A workplace with this name already exists in this organisation.'
      );
    }
    throw err;
  }
}

/**
 * Rename an organisation workplace while preserving its stable ID and normalized uniqueness.
 */
export async function renameTeamWorkplace(
  client: PoolClient,
  teamId: string,
  workplaceId: string,
  actorUserId: string,
  rawName: unknown
): Promise<WorkplaceRecord> {
  const existingRes = await client.query(
    `SELECT id, team_id, name, name_normalized, status,
            created_at, updated_at, created_by, updated_by, deactivated_at, deactivated_by
     FROM workplaces
     WHERE id = $1 AND team_id = $2
     FOR UPDATE`,
    [workplaceId, teamId]
  );
  if ((existingRes.rowCount ?? 0) === 0) {
    throw new WorkplaceServiceError(404, 'WORKPLACE_NOT_FOUND', 'Workplace not found in this organisation.');
  }

  const previous = mapWorkplaceRow(existingRes.rows[0]);
  const { name, nameNormalized } = normalizeWorkplaceName(rawName);

  try {
    const updRes = await client.query(
      `UPDATE workplaces
       SET name = $1, name_normalized = $2, updated_by = $3, updated_at = NOW()
       WHERE id = $4 AND team_id = $5
       RETURNING id, team_id, name, name_normalized, status,
                 created_at, updated_at, created_by, updated_by, deactivated_at, deactivated_by`,
      [name, nameNormalized, actorUserId, workplaceId, teamId]
    );
    const updated = mapWorkplaceRow(updRes.rows[0]);
    if (previous.name !== updated.name) {
      // Keep non-OWNER legacy team_memberships branch strings aligned with renamed workplace
      // while preserving historical audit_events and historical shifts.branch intact.
      const linkedMembersRes = await client.query<{ id: string; role: string }>(
        `SELECT DISTINCT tm.id, tm.role
         FROM membership_workplaces mw
         JOIN team_memberships tm
           ON tm.id = mw.membership_id
          AND tm.team_id = mw.team_id
         WHERE mw.team_id = $1
           AND mw.workplace_id = $2
           AND mw.status = 'ACTIVE'
           AND UPPER(tm.role) <> 'OWNER'`,
        [teamId, workplaceId]
      );
      for (const mem of linkedMembersRes.rows) {
        await syncMembershipLegacyBranchesFromCanonical(client, teamId, String(mem.id), String(mem.role).toUpperCase());
      }
      await recordWorkplaceActivity(client, {
        teamId,
        actorId: actorUserId,
        type: 'WORKPLACE_UPDATED',
        details: { workplaceId: updated.id, previousName: previous.name, name: updated.name },
      });
      await recordAuditEvent(client, {
        teamId,
        eventType: 'WORKPLACE_RENAMED',
        visibility: 'ADMIN_ONLY',
        actorUserId,
        actorRole: 'OWNER',
        workplaceId: updated.id,
        workplaceName: updated.name,
        resourceType: 'workplace',
        resourceId: updated.id,
        outcome: 'SUCCESS',
        before: { name: previous.name },
        after: { name: updated.name },
      });
    }
    return updated;
  } catch (err: any) {
    if (err?.code === '23505') {
      throw new WorkplaceServiceError(
        409,
        'WORKPLACE_NAME_CONFLICT',
        'Another workplace with this name already exists in this organisation.'
      );
    }
    throw err;
  }
}

/**
 * Re-activate an INACTIVE workplace for operational use.
 */
export async function activateTeamWorkplace(
  client: PoolClient,
  teamId: string,
  workplaceId: string,
  actorUserId: string
): Promise<{ workplace: WorkplaceRecord; alreadyActive: boolean }> {
  const existingRes = await client.query(
    `SELECT id, team_id, name, name_normalized, status,
            created_at, updated_at, created_by, updated_by, deactivated_at, deactivated_by
     FROM workplaces
     WHERE id = $1 AND team_id = $2
     FOR UPDATE`,
    [workplaceId, teamId]
  );
  if ((existingRes.rowCount ?? 0) === 0) {
    throw new WorkplaceServiceError(404, 'WORKPLACE_NOT_FOUND', 'Workplace not found in this organisation.');
  }
  const current = mapWorkplaceRow(existingRes.rows[0]);
  if (current.status === 'ACTIVE') {
    return { workplace: current, alreadyActive: true };
  }

  const updRes = await client.query(
    `UPDATE workplaces
     SET status = 'ACTIVE', deactivated_at = NULL, deactivated_by = NULL, updated_by = $3, updated_at = NOW()
     WHERE id = $1 AND team_id = $2
     RETURNING id, team_id, name, name_normalized, status,
               created_at, updated_at, created_by, updated_by, deactivated_at, deactivated_by`,
    [workplaceId, teamId, actorUserId]
  );
  const activated = mapWorkplaceRow(updRes.rows[0]);
  await recordWorkplaceActivity(client, {
    teamId,
    actorId: actorUserId,
    type: 'WORKPLACE_ACTIVATED',
    details: { workplaceId: activated.id, name: activated.name },
  });
  await recordAuditEvent(client, {
    teamId,
    eventType: 'WORKPLACE_ACTIVATED',
    visibility: 'ADMIN_ONLY',
    actorUserId,
    actorRole: 'OWNER',
    workplaceId: activated.id,
    workplaceName: activated.name,
    resourceType: 'workplace',
    resourceId: activated.id,
    outcome: 'SUCCESS',
    before: { status: current.status },
    after: { status: activated.status },
  });
  return { workplace: activated, alreadyActive: false };
}

interface AffectedFutureShiftRow {
  id: string;
  status: string;
  user_id: string | null;
  invited_email: string | null;
  branch: string | null;
  workplace_id: string | null;
  department: string;
  start_time: Date;
  end_time: Date;
}

interface AffectedStaffingRequirementRow {
  id: string;
  week_start: Date | string;
  day_of_week: number;
  shift_window: string;
  department: string;
  required_count: number;
  branch: string | null;
  workplace_id: string | null;
}

function computeFutureShiftSnapshotHash(rows: AffectedFutureShiftRow[]): string {
  const canonical = rows
    .slice()
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
    .map((r) =>
      [
        r.id,
        r.status,
        r.user_id || '',
        r.invited_email || '',
        r.workplace_id || '',
        (r.branch || '').trim().toLowerCase(),
        new Date(r.start_time).toISOString(),
        new Date(r.end_time).toISOString(),
      ].join('|')
    )
    .join('\n');
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

async function lockAffectedFutureShifts(
  client: PoolClient,
  teamId: string,
  workplace: WorkplaceRecord
): Promise<AffectedFutureShiftRow[]> {
  const res = await client.query<AffectedFutureShiftRow>(
    `SELECT id, status, user_id, invited_email, branch, workplace_id, department, start_time, end_time
     FROM shifts
     WHERE team_id = $1
       AND start_time > NOW()
       AND (
         workplace_id = $2
         OR (workplace_id IS NULL AND LOWER(btrim(COALESCE(branch, ''))) = $3)
       )
       AND UPPER(COALESCE(status, '')) <> 'CANCELLED'
     ORDER BY start_time ASC, id ASC
     FOR UPDATE`,
    [teamId, workplace.id, workplace.nameNormalized]
  );
  return res.rows;
}

async function listAffectedStaffingRequirements(
  client: PoolClient,
  teamId: string,
  workplace: WorkplaceRecord
): Promise<AffectedStaffingRequirementRow[]> {
  const res = await client.query<AffectedStaffingRequirementRow>(
    `SELECT id, week_start, day_of_week, shift_window, department, required_count, branch, workplace_id
     FROM weekly_staffing_requirements
     WHERE team_id = $1
       AND week_start >= (CURRENT_DATE - INTERVAL '6 days')::date
       AND (
         workplace_id = $2
         OR (workplace_id IS NULL AND LOWER(btrim(COALESCE(branch, ''))) = $3)
       )
     ORDER BY week_start ASC, day_of_week ASC, shift_window ASC, department ASC`,
    [teamId, workplace.id, workplace.nameNormalized]
  );
  return res.rows;
}

/**
 * Create a deactivation review preview capturing affected future shifts and staffing requirements without altering any shift.
 */
export async function createWorkplaceDeactivationReview(
  client: PoolClient,
  teamId: string,
  workplaceId: string,
  actorUserId: string,
  opts: { decisionNotes?: string } = {}
): Promise<{
  workplace: WorkplaceRecord;
  review: DeactivationReviewRecord;
  affectedFutureShifts: Array<{
    shiftId: string;
    status: string;
    userId: string | null;
    department: string;
    branch: string | null;
    workplaceId: string | null;
    startTime: string;
    endTime: string;
  }>;
  affectedStaffingRequirements: Array<{
    id: string;
    weekStart: string;
    dayOfWeek: number;
    shiftWindow: string;
    department: string;
    requiredCount: number;
    branch: string | null;
    workplaceId: string | null;
  }>;
  activeRelationshipCount: number;
}> {
  const wpRes = await client.query(
    `SELECT id, team_id, name, name_normalized, status,
            created_at, updated_at, created_by, updated_by, deactivated_at, deactivated_by
     FROM workplaces
     WHERE id = $1 AND team_id = $2
     FOR UPDATE`,
    [workplaceId, teamId]
  );
  if ((wpRes.rowCount ?? 0) === 0) {
    throw new WorkplaceServiceError(404, 'WORKPLACE_NOT_FOUND', 'Workplace not found in this organisation.');
  }
  const workplace = mapWorkplaceRow(wpRes.rows[0]);
  if (workplace.status === 'INACTIVE') {
    throw new WorkplaceServiceError(409, 'WORKPLACE_ALREADY_INACTIVE', 'Workplace is already inactive.');
  }

  const futureShifts = await lockAffectedFutureShifts(client, teamId, workplace);
  const affectedWsrs = await listAffectedStaffingRequirements(client, teamId, workplace);
  const relCountRes = await client.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
     FROM membership_workplaces
     WHERE team_id = $1 AND workplace_id = $2 AND status = 'ACTIVE'`,
    [teamId, workplaceId]
  );
  const activeRelationshipCount = Number(relCountRes.rows[0]?.cnt ?? 0);
  const snapshotHash = computeFutureShiftSnapshotHash(futureShifts);

  const byStatus: Record<string, number> = {};
  for (const s of futureShifts) {
    const key = String(s.status || 'UNKNOWN').toUpperCase();
    byStatus[key] = (byStatus[key] || 0) + 1;
  }
  const summary = {
    futureShiftsCount: futureShifts.length,
    byStatus,
    activeRelationshipCount,
    affectedStaffingRequirementsCount: affectedWsrs.length,
  };

  const reviewId = crypto.randomUUID();
  const initialStatus = futureShifts.length === 0 ? 'APPROVED_FOR_DEACTIVATION' : 'PENDING_REVIEW';
  const reviewRes = await client.query(
    `INSERT INTO workplace_deactivation_reviews
       (id, team_id, workplace_id, status, requested_by, reviewed_by, reviewed_at,
        snapshot_hash, summary, decision_notes)
     VALUES ($1, $2, $3, $4::varchar, $5, $6, CASE WHEN $4::varchar = 'APPROVED_FOR_DEACTIVATION' THEN NOW() ELSE NULL END,
             $7, $8::jsonb, $9)
     RETURNING *`,
    [
      reviewId,
      teamId,
      workplace.id,
      initialStatus,
      actorUserId,
      futureShifts.length === 0 ? actorUserId : null,
      snapshotHash,
      JSON.stringify(summary),
      opts.decisionNotes?.trim() || null,
    ]
  );

  for (const s of futureShifts) {
    await client.query(
      `INSERT INTO workplace_deactivation_shift_decisions
         (id, team_id, review_id, shift_id, original_workplace_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [crypto.randomUUID(), teamId, reviewId, s.id, workplace.id]
    );
  }

  return {
    workplace,
    review: mapReviewRow(reviewRes.rows[0]),
    affectedFutureShifts: futureShifts.map((s) => ({
      shiftId: String(s.id),
      status: String(s.status),
      userId: s.user_id ? String(s.user_id) : null,
      department: String(s.department),
      branch: s.branch ? String(s.branch) : null,
      workplaceId: s.workplace_id ? String(s.workplace_id) : null,
      startTime: new Date(s.start_time).toISOString(),
      endTime: new Date(s.end_time).toISOString(),
    })),
    affectedStaffingRequirements: affectedWsrs.map((r) => ({
      id: String(r.id),
      weekStart: r.week_start instanceof Date ? r.week_start.toISOString().slice(0, 10) : String(r.week_start).slice(0, 10),
      dayOfWeek: Number(r.day_of_week),
      shiftWindow: String(r.shift_window),
      department: String(r.department),
      requiredCount: Number(r.required_count),
      branch: r.branch ? String(r.branch) : null,
      workplaceId: r.workplace_id ? String(r.workplace_id) : null,
    })),
    activeRelationshipCount,
  };
}

/**
 * Record explicit Owner per-shift decisions on an open deactivation review.
 */
export async function recordWorkplaceDeactivationShiftDecisions(
  client: PoolClient,
  teamId: string,
  workplaceId: string,
  reviewId: string,
  actorUserId: string,
  decisions: DeactivationShiftDecisionInput[]
): Promise<{ review: DeactivationReviewRecord; undecidedCount: number }> {
  const revRes = await client.query(
    `SELECT * FROM workplace_deactivation_reviews
     WHERE id = $1 AND team_id = $2 AND workplace_id = $3
     FOR UPDATE`,
    [reviewId, teamId, workplaceId]
  );
  if ((revRes.rowCount ?? 0) === 0) {
    throw new WorkplaceServiceError(404, 'DEACTIVATION_REVIEW_NOT_FOUND', 'Deactivation review not found.');
  }
  const review = mapReviewRow(revRes.rows[0]);
  if (review.status === 'APPLIED' || review.status === 'CANCELLED') {
    throw new WorkplaceServiceError(
      409,
      'DEACTIVATION_REVIEW_CLOSED',
      `Cannot modify decisions for a ${review.status} deactivation review.`
    );
  }

  const targetIds = Array.from(
    new Set(
      decisions
        .filter((d) => d.decision === 'REASSIGN_TO_WORKPLACE' && d.targetWorkplaceId)
        .map((d) => String(d.targetWorkplaceId).trim())
    )
  );
  if (targetIds.length > 0) {
    const wpCheck = await client.query<{ id: string; status: string }>(
      `SELECT id, status FROM workplaces WHERE team_id = $1 AND id = ANY($2::varchar[])`,
      [teamId, targetIds]
    );
    const byId = new Map(wpCheck.rows.map((r) => [String(r.id), String(r.status)]));
    for (const tid of targetIds) {
      const st = byId.get(tid);
      if (!st) {
        throw new WorkplaceServiceError(404, 'TARGET_WORKPLACE_NOT_FOUND', `Target workplace ${tid} not found in organisation.`);
      }
      if (st !== 'ACTIVE') {
        throw new WorkplaceServiceError(409, 'TARGET_WORKPLACE_INACTIVE', `Target workplace ${tid} is not ACTIVE.`);
      }
      if (tid === workplaceId) {
        throw new WorkplaceServiceError(400, 'INVALID_TARGET_WORKPLACE', 'Destination workplace must differ from deactivating workplace.');
      }
    }
  }

  for (const item of decisions) {
    const targetId =
      item.decision === 'REASSIGN_TO_WORKPLACE' ? String(item.targetWorkplaceId || '').trim() : null;
    if (item.decision === 'REASSIGN_TO_WORKPLACE' && !targetId) {
      throw new WorkplaceServiceError(
        400,
        'TARGET_WORKPLACE_REQUIRED',
        'targetWorkplaceId is required for REASSIGN_TO_WORKPLACE.'
      );
    }

    const upd = await client.query(
      `UPDATE workplace_deactivation_shift_decisions
       SET decision = $1,
           target_workplace_id = $2,
           reason = $3,
           decided_by = $4,
           decided_at = NOW(),
           updated_at = NOW()
       WHERE team_id = $5 AND review_id = $6 AND shift_id = $7
       RETURNING id`,
      [item.decision, targetId, item.reason?.trim() || null, actorUserId, teamId, reviewId, item.shiftId]
    );
    if ((upd.rowCount ?? 0) === 0) {
      throw new WorkplaceServiceError(
        404,
        'DECISION_SHIFT_NOT_FOUND',
        `Shift ${item.shiftId} is not part of deactivation review ${reviewId}.`
      );
    }
  }

  const pendingRes = await client.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
     FROM workplace_deactivation_shift_decisions
     WHERE team_id = $1 AND review_id = $2 AND (decision IS NULL OR decided_at IS NULL)`,
    [teamId, reviewId]
  );
  const undecidedCount = Number(pendingRes.rows[0]?.cnt ?? 0);
  const nextStatus = undecidedCount === 0 ? 'APPROVED_FOR_DEACTIVATION' : 'PENDING_REVIEW';

  const finalRev = await client.query(
    `UPDATE workplace_deactivation_reviews
     SET status = $1::varchar,
         reviewed_by = CASE WHEN $1::varchar = 'APPROVED_FOR_DEACTIVATION' THEN $2 ELSE reviewed_by END,
         reviewed_at = CASE WHEN $1::varchar = 'APPROVED_FOR_DEACTIVATION' THEN NOW() ELSE reviewed_at END,
         updated_at = NOW()
     WHERE team_id = $3 AND id = $4
     RETURNING *`,
    [nextStatus, actorUserId, teamId, reviewId]
  );

  return { review: mapReviewRow(finalRev.rows[0]), undecidedCount };
}

/**
 * Atomically apply a reviewed deactivation after verifying completeness, snapshot currency, and idempotency.
 */
export async function applyWorkplaceDeactivationReview(
  client: PoolClient,
  teamId: string,
  workplaceId: string,
  reviewId: string,
  actorUserId: string,
  idempotencyKey: string
): Promise<{ workplace: WorkplaceRecord; review: DeactivationReviewRecord; idempotentReplay: boolean }> {
  const cleanKey = idempotencyKey.trim();
  if (!cleanKey || cleanKey.length > 120) {
    throw new WorkplaceServiceError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'idempotencyKey (1-120 chars) is required.');
  }

  const idemRes = await client.query(
    `SELECT * FROM workplace_deactivation_reviews
     WHERE team_id = $1 AND workplace_id = $2 AND idempotency_key = $3
     LIMIT 1
     FOR UPDATE`,
    [teamId, workplaceId, cleanKey]
  );
  if ((idemRes.rowCount ?? 0) > 0) {
    const existing = mapReviewRow(idemRes.rows[0]);
    if (existing.id === reviewId && existing.status === 'APPLIED') {
      const wpRes = await client.query(`SELECT * FROM workplaces WHERE id = $1 AND team_id = $2`, [workplaceId, teamId]);
      return { workplace: mapWorkplaceRow(wpRes.rows[0]), review: existing, idempotentReplay: true };
    }
    throw new WorkplaceServiceError(409, 'IDEMPOTENCY_CONFLICT', 'idempotencyKey has already been used for another deactivation.');
  }

  const revRes = await client.query(
    `SELECT * FROM workplace_deactivation_reviews
     WHERE id = $1 AND team_id = $2 AND workplace_id = $3
     FOR UPDATE`,
    [reviewId, teamId, workplaceId]
  );
  if ((revRes.rowCount ?? 0) === 0) {
    throw new WorkplaceServiceError(404, 'DEACTIVATION_REVIEW_NOT_FOUND', 'Deactivation review not found.');
  }
  const review = mapReviewRow(revRes.rows[0]);
  if (review.status === 'APPLIED' || review.status === 'CANCELLED') {
    throw new WorkplaceServiceError(409, 'DEACTIVATION_REVIEW_CLOSED', `Review is already ${review.status}.`);
  }

  const wpRes = await client.query(`SELECT * FROM workplaces WHERE id = $1 AND team_id = $2 FOR UPDATE`, [
    workplaceId,
    teamId,
  ]);
  if ((wpRes.rowCount ?? 0) === 0) {
    throw new WorkplaceServiceError(404, 'WORKPLACE_NOT_FOUND', 'Workplace not found in this organisation.');
  }
  const workplace = mapWorkplaceRow(wpRes.rows[0]);
  if (workplace.status === 'INACTIVE') {
    throw new WorkplaceServiceError(409, 'WORKPLACE_ALREADY_INACTIVE', 'Workplace is already inactive.');
  }

  const currentFutureShifts = await lockAffectedFutureShifts(client, teamId, workplace);
  const currentHash = computeFutureShiftSnapshotHash(currentFutureShifts);
  if (currentHash !== review.snapshotHash) {
    throw new WorkplaceServiceError(
      409,
      'STALE_DEACTIVATION_PREVIEW',
      'Future shifts changed after this deactivation review was created. Generate a fresh review before deactivating.'
    );
  }

  const decRes = await client.query(
    `SELECT * FROM workplace_deactivation_shift_decisions
     WHERE team_id = $1 AND review_id = $2
     FOR UPDATE`,
    [teamId, reviewId]
  );
  const decisionByShift = new Map(decRes.rows.map((r) => [String(r.shift_id), r]));
  for (const s of currentFutureShifts) {
    const dec = decisionByShift.get(String(s.id));
    if (!dec || !dec.decision || !dec.decided_at) {
      throw new WorkplaceServiceError(
        409,
        'UNRESOLVED_FUTURE_SHIFTS',
        'All affected future shifts must have explicit Owner decisions before deactivation can complete.'
      );
    }
  }

  const targetIds = Array.from(
    new Set(
      decRes.rows
        .filter((d) => d.decision === 'REASSIGN_TO_WORKPLACE' && d.target_workplace_id)
        .map((d) => String(d.target_workplace_id))
    )
  );
  const targetNames = new Map<string, string>();
  if (targetIds.length > 0) {
    const tRes = await client.query<{ id: string; name: string; status: string }>(
      `SELECT id, name, status FROM workplaces WHERE team_id = $1 AND id = ANY($2::varchar[]) FOR SHARE`,
      [teamId, targetIds]
    );
    for (const t of tRes.rows) {
      if (String(t.status) !== 'ACTIVE') {
        throw new WorkplaceServiceError(409, 'TARGET_WORKPLACE_INACTIVE', `Destination workplace ${t.id} is not ACTIVE.`);
      }
      targetNames.set(String(t.id), String(t.name));
    }
    for (const tid of targetIds) {
      if (!targetNames.has(tid)) {
        throw new WorkplaceServiceError(404, 'TARGET_WORKPLACE_NOT_FOUND', `Destination workplace ${tid} not found.`);
      }
    }
  }

  for (const s of currentFutureShifts) {
    const dec = decisionByShift.get(String(s.id))!;
    const decisionType = String(dec.decision) as DeactivationShiftDecision;
    let resultingStatus = String(s.status);
    let nextWorkplaceId: string | null = s.workplace_id ? String(s.workplace_id) : workplaceId;
    let nextBranch: string | null = s.branch ? String(s.branch) : workplace.name;
    let nextUserId: string | null = s.user_id ? String(s.user_id) : null;

    if (decisionType === 'REASSIGN_TO_WORKPLACE') {
      const destId = String(dec.target_workplace_id);
      const destName = targetNames.get(destId)!;
      nextWorkplaceId = destId;
      nextBranch = destName;
      await client.query(
        `UPDATE shifts SET workplace_id = $1, branch = $2, updated_at = NOW() WHERE id = $3 AND team_id = $4`,
        [destId, destName, s.id, teamId]
      );
    } else if (decisionType === 'CANCEL_SHIFT') {
      resultingStatus = 'CANCELLED';
      await client.query(`UPDATE shifts SET status = 'CANCELLED', updated_at = NOW() WHERE id = $1 AND team_id = $2`, [
        s.id,
        teamId,
      ]);
    } else if (decisionType === 'UNASSIGN_AND_REOPEN') {
      resultingStatus = 'OPEN';
      nextUserId = null;
      await client.query(
        `UPDATE shifts
         SET user_id = NULL, invited_email = NULL, status = 'OPEN', updated_at = NOW()
         WHERE id = $1 AND team_id = $2`,
        [s.id, teamId]
      );
    }

    await client.query(
      `UPDATE workplace_deactivation_shift_decisions
       SET resulting_status = $1, applied_at = NOW(), updated_at = NOW()
       WHERE id = $2 AND team_id = $3`,
      [resultingStatus, dec.id, teamId]
    );

    await recordAuditEvent(client, {
      teamId,
      eventType: 'WORKPLACE_DEACTIVATION_DECISION_APPLIED',
      visibility: 'ADMIN_ONLY',
      actorUserId,
      actorRole: 'OWNER',
      subjectUserId: s.user_id ? String(s.user_id) : null,
      workplaceId: nextWorkplaceId,
      workplaceName: nextBranch,
      shiftId: String(s.id),
      resourceType: 'shift',
      resourceId: String(s.id),
      outcome: 'SUCCESS',
      reasonCode: decisionType,
      reasonText: dec.reason ? String(dec.reason) : null,
      before: {
        status: s.status,
        userId: s.user_id,
        branch: s.branch,
        workplaceId: s.workplace_id ?? workplaceId,
      },
      after: {
        status: resultingStatus,
        userId: nextUserId,
        branch: nextBranch,
        workplaceId: nextWorkplaceId,
      },
      metadata: {
        reviewId,
        originalWorkplaceId: workplaceId,
        originalWorkplaceName: workplace.name,
        decision: decisionType,
      },
    });
  }

  const wpUpd = await client.query(
    `UPDATE workplaces
     SET status = 'INACTIVE', deactivated_at = NOW(), deactivated_by = $1, updated_by = $1, updated_at = NOW()
     WHERE id = $2 AND team_id = $3
     RETURNING *`,
    [actorUserId, workplaceId, teamId]
  );
  const revUpd = await client.query(
    `UPDATE workplace_deactivation_reviews
     SET status = 'APPLIED',
         reviewed_by = COALESCE(reviewed_by, $1),
         reviewed_at = COALESCE(reviewed_at, NOW()),
         applied_at = NOW(),
         idempotency_key = $2,
         updated_at = NOW()
     WHERE id = $3 AND team_id = $4
     RETURNING *`,
    [actorUserId, cleanKey, reviewId, teamId]
  );

  await recordWorkplaceActivity(client, {
    teamId,
    actorId: actorUserId,
    type: 'WORKPLACE_DEACTIVATED',
    details: {
      workplaceId,
      name: workplace.name,
      reviewId,
      futureShiftsReviewed: currentFutureShifts.length,
    },
  });
  await recordAuditEvent(client, {
    teamId,
    eventType: 'WORKPLACE_DEACTIVATED',
    visibility: 'ADMIN_ONLY',
    actorUserId,
    actorRole: 'OWNER',
    workplaceId,
    workplaceName: workplace.name,
    resourceType: 'workplace',
    resourceId: workplaceId,
    outcome: 'SUCCESS',
    before: { status: workplace.status },
    after: { status: 'INACTIVE', reviewId, futureShiftsReviewed: currentFutureShifts.length },
  });

  return {
    workplace: mapWorkplaceRow(wpUpd.rows[0]),
    review: mapReviewRow(revUpd.rows[0]),
    idempotentReplay: false,
  };
}

/**
 * Retrieve structured STAFF_PRIMARY / STAFF_AUTHORIZED / MANAGER_SCOPE relationships for a member.
 */
export async function getMemberWorkplaceRelationships(
  client: PoolClient,
  teamId: string,
  targetUserId: string
): Promise<MemberWorkplaceSummary> {
  const memRes = await client.query<{
    id: string;
    role: string;
    membership_status: string;
  }>(
    `SELECT id, role, membership_status
     FROM team_memberships
     WHERE team_id = $1 AND user_id = $2
     LIMIT 1`,
    [teamId, targetUserId]
  );
  if ((memRes.rowCount ?? 0) === 0 || String(memRes.rows[0].membership_status).toUpperCase() === 'REJECTED') {
    throw new WorkplaceServiceError(404, 'MEMBER_NOT_FOUND', 'Organisation membership not found.');
  }

  const mem = memRes.rows[0];
  const relRes = await client.query(
    `SELECT mw.id AS relationship_id, mw.workplace_id, w.name, w.status AS workplace_status,
            mw.relationship_type, mw.status, mw.created_at, mw.updated_at
     FROM membership_workplaces mw
     JOIN workplaces w ON w.id = mw.workplace_id AND w.team_id = mw.team_id
     WHERE mw.team_id = $1 AND mw.membership_id = $2 AND mw.status = 'ACTIVE'
     ORDER BY LOWER(w.name) ASC`,
    [teamId, mem.id]
  );

  let primaryWorkplace: MemberWorkplaceRelationshipItem | null = null;
  const additionalAuthorizedWorkplaces: MemberWorkplaceRelationshipItem[] = [];
  const managerScopeWorkplaces: MemberWorkplaceRelationshipItem[] = [];

  for (const row of relRes.rows) {
    const item: MemberWorkplaceRelationshipItem = {
      relationshipId: String(row.relationship_id),
      workplaceId: String(row.workplace_id),
      name: String(row.name),
      workplaceStatus: String(row.workplace_status) === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
      relationshipType: String(row.relationship_type) as WorkplaceRelationshipType,
      status: 'ACTIVE',
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };

    if (item.relationshipType === 'STAFF_PRIMARY') {
      primaryWorkplace = item;
    } else if (item.relationshipType === 'STAFF_AUTHORIZED') {
      additionalAuthorizedWorkplaces.push(item);
    } else if (item.relationshipType === 'MANAGER_SCOPE') {
      managerScopeWorkplaces.push(item);
    }
  }

  return {
    teamId,
    userId: targetUserId,
    membershipId: String(mem.id),
    role: String(mem.role).toUpperCase(),
    membershipStatus: String(mem.membership_status).toUpperCase(),
    primaryWorkplace,
    additionalAuthorizedWorkplaces,
    managerScopeWorkplaces,
  };
}

/**
 * Reconcile explicit member workplace relationships (STAFF_PRIMARY, STAFF_AUTHORIZED, MANAGER_SCOPE),
 * atomically dual-write legacy team_memberships branch fields (preserving OWNER org-wide scope and
 * keeping MANAGER_SCOPE strictly separate from staff assignments), and record canonical audit events.
 */
export async function setMemberWorkplaceRelationships(
  client: PoolClient,
  teamId: string,
  targetUserId: string,
  actorUserId: string,
  payload: {
    primaryWorkplaceId?: string | null;
    additionalWorkplaceIds?: string[];
    managerScopeWorkplaceIds?: string[];
    actorRole?: 'OWNER' | 'MANAGER';
  }
): Promise<MemberWorkplaceSummary> {
  const hasPrimary = payload.primaryWorkplaceId !== undefined;
  const hasAdditional = payload.additionalWorkplaceIds !== undefined;
  const hasManagerScope = payload.managerScopeWorkplaceIds !== undefined;

  if (!hasPrimary && !hasAdditional && !hasManagerScope) {
    throw new WorkplaceServiceError(
      400,
      'EMPTY_WORKPLACE_ASSIGNMENT',
      'Provide at least one of primaryWorkplaceId, additionalWorkplaceIds, or managerScopeWorkplaceIds.'
    );
  }

  const memRes = await client.query<{
    id: string;
    role: string;
    membership_status: string;
  }>(
    `SELECT id, role, membership_status
     FROM team_memberships
     WHERE team_id = $1 AND user_id = $2
     FOR UPDATE`,
    [teamId, targetUserId]
  );
  if ((memRes.rowCount ?? 0) === 0 || String(memRes.rows[0].membership_status).toUpperCase() === 'REJECTED') {
    throw new WorkplaceServiceError(404, 'MEMBER_NOT_FOUND', 'Organisation membership not found.');
  }

  const membershipId = String(memRes.rows[0].id);
  const memberRole = String(memRes.rows[0].role).toUpperCase();
  const beforeSummary = await getMemberWorkplaceRelationships(client, teamId, targetUserId);

  const primaryId = hasPrimary
    ? payload.primaryWorkplaceId === null
      ? null
      : String(payload.primaryWorkplaceId || '').trim()
    : undefined;
  if (hasPrimary && primaryId === '') {
    throw new WorkplaceServiceError(400, 'INVALID_WORKPLACE_ID', 'primaryWorkplaceId must be a valid ID or null.');
  }

  const additionalIds = hasAdditional
    ? Array.from(new Set((payload.additionalWorkplaceIds || []).map((id) => String(id || '').trim()).filter(Boolean)))
    : undefined;
  const managerScopeIds = hasManagerScope
    ? Array.from(new Set((payload.managerScopeWorkplaceIds || []).map((id) => String(id || '').trim()).filter(Boolean)))
    : undefined;

  if (managerScopeIds && managerScopeIds.length > 0 && memberRole !== 'MANAGER') {
    throw new WorkplaceServiceError(
      400,
      'INVALID_MANAGER_SCOPE_ROLE',
      'MANAGER_SCOPE workplace authority may only be assigned to MANAGER memberships.'
    );
  }

  // Enforce separation between primary and additional authorized workplaces in both directions (PD-3.2-002).
  let effectivePrimaryId = primaryId;
  if (effectivePrimaryId === undefined && additionalIds) {
    effectivePrimaryId = beforeSummary.primaryWorkplace?.workplaceId;
  }
  const effectiveAdditionalIds =
    additionalIds !== undefined
      ? additionalIds
      : beforeSummary.additionalAuthorizedWorkplaces.map((w) => w.workplaceId);
  if (effectivePrimaryId && effectiveAdditionalIds.includes(effectivePrimaryId)) {
    throw new WorkplaceServiceError(
      400,
      'DUPLICATE_PRIMARY_WORKPLACE',
      'Primary workplace cannot also be listed in additionalWorkplaceIds.'
    );
  }

  const referencedIds = Array.from(
    new Set([
      ...(primaryId ? [primaryId] : []),
      ...(additionalIds || []),
      ...(managerScopeIds || []),
    ])
  );

  if (referencedIds.length > 0) {
    const wpRes = await client.query<{ id: string; status: string }>(
      `SELECT id, status FROM workplaces WHERE team_id = $1 AND id = ANY($2::varchar[]) FOR SHARE`,
      [teamId, referencedIds]
    );
    const byId = new Map(wpRes.rows.map((r) => [String(r.id), String(r.status)]));
    for (const wpId of referencedIds) {
      const status = byId.get(wpId);
      if (!status) {
        throw new WorkplaceServiceError(404, 'WORKPLACE_NOT_FOUND', `Workplace ${wpId} not found in organisation.`);
      }
      if (status !== 'ACTIVE') {
        throw new WorkplaceServiceError(
          409,
          'WORKPLACE_INACTIVE',
          `Workplace ${wpId} is inactive and cannot be assigned for operational use.`
        );
      }
    }
  }

  if (hasPrimary) {
    // Deactivate existing active STAFF_PRIMARY first to preserve uq_membership_workplaces_one_active_primary.
    await client.query(
      `UPDATE membership_workplaces
       SET status = 'INACTIVE', updated_by = $1, updated_at = NOW()
       WHERE team_id = $2
         AND membership_id = $3
         AND relationship_type = 'STAFF_PRIMARY'
         AND status = 'ACTIVE'
         AND ($4::varchar IS NULL OR workplace_id <> $4::varchar)`,
      [actorUserId, teamId, membershipId, primaryId ?? null]
    );
    if (primaryId) {
      await client.query(
        `INSERT INTO membership_workplaces
           (id, team_id, membership_id, workplace_id, relationship_type, status, created_by, updated_by)
         VALUES ($1, $2, $3, $4, 'STAFF_PRIMARY', 'ACTIVE', $5, $5)
         ON CONFLICT (membership_id, workplace_id, relationship_type) DO UPDATE
           SET status = 'ACTIVE', updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [crypto.randomUUID(), teamId, membershipId, primaryId, actorUserId]
      );
    }
  }

  if (additionalIds !== undefined) {
    await reconcileRelationshipList(client, {
      teamId,
      membershipId,
      actorUserId,
      relationshipType: 'STAFF_AUTHORIZED',
      targetWorkplaceIds: additionalIds,
    });
  }

  if (managerScopeIds !== undefined) {
    await reconcileRelationshipList(client, {
      teamId,
      membershipId,
      actorUserId,
      relationshipType: 'MANAGER_SCOPE',
      targetWorkplaceIds: managerScopeIds,
    });
  }

  // Dual-write legacy team_memberships columns inside the exact same transaction.
  await syncMembershipLegacyBranchesFromCanonical(client, teamId, membershipId, memberRole);

  const afterSummary = await getMemberWorkplaceRelationships(client, teamId, targetUserId);
  const toRelMap = (summary: MemberWorkplaceSummary) => {
    const map = new Map<string, MemberWorkplaceRelationshipItem>();
    if (summary.primaryWorkplace) {
      map.set(`STAFF_PRIMARY:${summary.primaryWorkplace.workplaceId}`, summary.primaryWorkplace);
    }
    for (const item of summary.additionalAuthorizedWorkplaces) {
      map.set(`STAFF_AUTHORIZED:${item.workplaceId}`, item);
    }
    for (const item of summary.managerScopeWorkplaces) {
      map.set(`MANAGER_SCOPE:${item.workplaceId}`, item);
    }
    return map;
  };

  const beforeMap = toRelMap(beforeSummary);
  const afterMap = toRelMap(afterSummary);
  const actorRole = payload.actorRole || 'OWNER';

  for (const [key, item] of afterMap.entries()) {
    if (!beforeMap.has(key)) {
      await recordAuditEvent(client, {
        teamId,
        eventType: 'WORKPLACE_ACCESS_GRANTED',
        visibility: 'PERSONAL_AND_ADMIN',
        actorUserId,
        actorRole,
        subjectUserId: targetUserId,
        subjectMembershipId: membershipId,
        workplaceId: item.workplaceId,
        workplaceName: item.name,
        resourceType: 'membership_workplace',
        resourceId: membershipId,
        outcome: 'SUCCESS',
        after: {
          workplaceId: item.workplaceId,
          workplaceName: item.name,
          relationshipType: item.relationshipType,
        },
        metadata: {
          relationshipType: item.relationshipType,
          targetRole: memberRole,
        },
      });
    }
  }

  for (const [key, item] of beforeMap.entries()) {
    if (!afterMap.has(key)) {
      await recordAuditEvent(client, {
        teamId,
        eventType: 'WORKPLACE_ACCESS_REVOKED',
        visibility: 'PERSONAL_AND_ADMIN',
        actorUserId,
        actorRole,
        subjectUserId: targetUserId,
        subjectMembershipId: membershipId,
        workplaceId: item.workplaceId,
        workplaceName: item.name,
        resourceType: 'membership_workplace',
        resourceId: membershipId,
        outcome: 'SUCCESS',
        before: {
          workplaceId: item.workplaceId,
          workplaceName: item.name,
          relationshipType: item.relationshipType,
        },
        metadata: {
          relationshipType: item.relationshipType,
          targetRole: memberRole,
        },
      });
    }
  }

  await recordWorkplaceActivity(client, {
    teamId,
    actorId: actorUserId,
    type: 'MEMBER_WORKPLACES_UPDATED',
    targetUserId,
    visibility: 'MANAGERS_AND_TARGET',
    details: {
      membershipId,
      ...(hasPrimary ? { primaryWorkplaceId: primaryId ?? null } : {}),
      ...(additionalIds !== undefined ? { additionalWorkplaceIds: additionalIds } : {}),
      ...(managerScopeIds !== undefined ? { managerScopeWorkplaceIds: managerScopeIds } : {}),
    },
  });

  return afterSummary;
}

async function reconcileRelationshipList(
  client: PoolClient,
  params: {
    teamId: string;
    membershipId: string;
    actorUserId: string;
    relationshipType: 'STAFF_AUTHORIZED' | 'MANAGER_SCOPE';
    targetWorkplaceIds: string[];
  }
): Promise<void> {
  await client.query(
    `UPDATE membership_workplaces
     SET status = 'INACTIVE', updated_by = $1, updated_at = NOW()
     WHERE team_id = $2
       AND membership_id = $3
       AND relationship_type = $4
       AND status = 'ACTIVE'
       AND NOT (workplace_id = ANY($5::varchar[]))`,
    [params.actorUserId, params.teamId, params.membershipId, params.relationshipType, params.targetWorkplaceIds]
  );

  for (const wpId of params.targetWorkplaceIds) {
    await client.query(
      `INSERT INTO membership_workplaces
         (id, team_id, membership_id, workplace_id, relationship_type, status, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6, $6)
       ON CONFLICT (membership_id, workplace_id, relationship_type) DO UPDATE
         SET status = 'ACTIVE', updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [crypto.randomUUID(), params.teamId, params.membershipId, wpId, params.relationshipType, params.actorUserId]
    );
  }
}
