import crypto from 'crypto';
import type { PoolClient } from 'pg';
import { primaryPool, withTenantPgClient } from '../../config/db.js';
import { authorizeActiveOrgMembership, toAuthorizationHttpFailure } from '../auth/authorization.js';
import { WorkplaceServiceError } from './workplaceService.js';

export type LegacySourceTable =
  | 'team_memberships'
  | 'team_invitations'
  | 'shifts'
  | 'weekly_staffing_requirements';
export type LegacySourceField = 'assigned_branch' | 'authorized_branches' | 'branch';
export type CandidateStatus =
  | 'DETECTED'
  | 'PROPOSED'
  | 'QUARANTINED'
  | 'IN_REVIEW'
  | 'SUPERSEDED'
  | 'INVALIDATED';
export type QuarantineStatus = 'OPEN' | 'IN_REVIEW' | 'SUPERSEDED' | 'INVALIDATED';
export type QuarantineReasonCode =
  | 'UNMAPPED'
  | 'AMBIGUOUS_MATCH'
  | 'CROSS_FIELD_CONFLICT'
  | 'INCONSISTENT_ASSIGNED_AUTHORIZED'
  | 'STALE_INACTIVE_TARGET'
  | 'CROSS_ORG_REFERENCE_DETECTED'
  | 'MISSING_REQUIRED_SCOPE'
  | 'INVALID_LEGACY_VALUE'
  | 'SOURCE_ROW_MISSING'
  | 'DUPLICATE_NORMALIZED_CONFLICT';

export interface LegacyScanRunRecord {
  id: string;
  teamId: string;
  status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'SUPERSEDED';
  startedAt: string;
  completedAt: string | null;
  startedBy: string | null;
  completedBy: string | null;
  sourceInventory: Record<string, unknown>;
  inventoryHash: string;
  totalEligibleValues: number;
  candidateCount: number;
  quarantineCount: number;
  blockingQuarantineCount: number;
  notes: string | null;
}

export interface LegacyMappingCandidateRecord {
  id: string;
  teamId: string;
  sourceTable: LegacySourceTable;
  sourceField: LegacySourceField;
  sourceMembershipId: string | null;
  sourceInvitationId: string | null;
  sourceShiftId: string | null;
  sourceRequirementId: string | null;
  legacyValueRaw: string | null;
  legacyValueNormalized: string | null;
  sourceValueIndex: number | null;
  sourceSnapshot: Record<string, unknown>;
  candidateWorkplaceId: string | null;
  candidateMatchType: 'NONE' | 'NORMALIZED_NAME_EXACT' | 'OWNER_MANUAL';
  confidence: 'HIGH_UNAMBIGUOUS' | 'LOW_AMBIGUOUS' | 'NONE';
  ambiguityReasonCode: QuarantineReasonCode | null;
  status: CandidateStatus;
  isBlocking: boolean;
  scanRunId: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  invalidatedBy: string | null;
  invalidatedAt: string | null;
  invalidationReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LegacyQuarantineItemRecord {
  id: string;
  teamId: string;
  candidateId: string;
  sourceTable: LegacySourceTable;
  sourceField: LegacySourceField;
  sourceMembershipId: string | null;
  sourceInvitationId: string | null;
  sourceShiftId: string | null;
  sourceRequirementId: string | null;
  legacyValueRaw: string | null;
  legacyValueNormalized: string | null;
  sourceValueIndex: number | null;
  sourceSnapshot: Record<string, unknown>;
  quarantineReasonCode: QuarantineReasonCode;
  status: QuarantineStatus;
  blocksCutover: boolean;
  blocksManagerAuthority: boolean;
  scanRunId: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  invalidatedBy: string | null;
  invalidatedAt: string | null;
  invalidationReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LegacyAuditRecord {
  id: string;
  teamId: string;
  candidateId: string;
  quarantineId: string | null;
  actorUserId: string;
  actionType: string;
  beforeSnapshot: Record<string, unknown> | null;
  afterSnapshot: Record<string, unknown>;
  reason: string | null;
  metadata: Record<string, unknown>;
  txid: string;
  createdAt: string;
}

interface WorkplaceLookupEntry {
  id: string;
  name: string;
  nameNormalized: string;
  status: 'ACTIVE' | 'INACTIVE';
  updatedAt: Date;
}

interface ScannedEvidenceItem {
  locationKey: string;
  sourceTable: LegacySourceTable;
  sourceField: LegacySourceField;
  sourceMembershipId: string | null;
  sourceInvitationId: string | null;
  sourceShiftId: string | null;
  sourceRequirementId: string | null;
  legacyValueRaw: string | null;
  legacyValueNormalized: string | null;
  sourceValueIndex: number | null;
  sourceSnapshot: Record<string, unknown>;
  candidateWorkplaceId: string | null;
  candidateMatchType: 'NONE' | 'NORMALIZED_NAME_EXACT' | 'OWNER_MANUAL';
  confidence: 'HIGH_UNAMBIGUOUS' | 'LOW_AMBIGUOUS' | 'NONE';
  ambiguityReasonCode: QuarantineReasonCode | null;
  status: 'PROPOSED' | 'QUARANTINED';
  quarantineReasonCode: QuarantineReasonCode | null;
}

export async function assertOwnerAndBindActorInTx(
  client: PoolClient,
  teamId: string,
  userId: string
): Promise<void> {
  await client.query(`SELECT id FROM team_memberships WHERE team_id = $1 AND user_id = $2 FOR SHARE`, [
    teamId,
    userId,
  ]);
  const authz = await authorizeActiveOrgMembership(client, teamId, userId, {
    allowedRoles: ['OWNER'],
  });
  if (!authz.ok) {
    const failure = toAuthorizationHttpFailure(authz);
    throw new WorkplaceServiceError(
      authz.status,
      String(failure.code || 'ROLE_FORBIDDEN'),
      String(failure.error || 'Owner access required.'),
      failure.details
    );
  }
  await client.query(`SELECT set_config('app.current_actor_id', $1, true)`, [userId]);
}

function wlmcActionForStatus(status: string): string {
  switch (status) {
    case 'DETECTED':
      return 'DETECTED';
    case 'PROPOSED':
      return 'CANDIDATE_PROPOSED';
    case 'QUARANTINED':
      return 'QUARANTINED';
    case 'IN_REVIEW':
      return 'REVIEWED';
    case 'SUPERSEDED':
      return 'SUPERSEDED';
    case 'INVALIDATED':
      return 'INVALIDATED';
    default:
      throw new WorkplaceServiceError(400, 'UNSUPPORTED_M2B_TRANSITION', `Unsupported candidate status: ${status}`);
  }
}

function wlqiActionForStatus(status: string): string {
  switch (status) {
    case 'OPEN':
      return 'QUARANTINED';
    case 'IN_REVIEW':
      return 'REVIEWED';
    case 'SUPERSEDED':
      return 'SUPERSEDED';
    case 'INVALIDATED':
      return 'INVALIDATED';
    default:
      throw new WorkplaceServiceError(400, 'UNSUPPORTED_M2B_TRANSITION', `Unsupported quarantine status: ${status}`);
  }
}

async function insertAuditRow(
  client: PoolClient,
  params: {
    teamId: string;
    candidateId: string;
    quarantineId: string | null;
    actorUserId: string;
    actionType: string;
    beforeSnapshot: unknown | null;
    afterSnapshot: unknown;
    reason?: string | null;
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO workplace_legacy_remediation_audit
       (id, team_id, candidate_id, quarantine_id, actor_user_id, action_type,
        before_snapshot, after_snapshot, reason, metadata, txid)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10::jsonb, txid_current())`,
    [
      crypto.randomUUID(),
      params.teamId,
      params.candidateId,
      params.quarantineId,
      params.actorUserId,
      params.actionType,
      params.beforeSnapshot === null ? null : JSON.stringify(params.beforeSnapshot),
      JSON.stringify(params.afterSnapshot),
      params.reason ?? null,
      JSON.stringify(params.metadata || {}),
    ]
  );
}

function mapScanRunRow(row: any): LegacyScanRunRecord {
  return {
    id: String(row.id),
    teamId: String(row.team_id),
    status: String(row.status) as LegacyScanRunRecord['status'],
    startedAt: new Date(row.started_at).toISOString(),
    completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
    startedBy: row.started_by ? String(row.started_by) : null,
    completedBy: row.completed_by ? String(row.completed_by) : null,
    sourceInventory: (row.source_inventory && typeof row.source_inventory === 'object'
      ? row.source_inventory
      : {}) as Record<string, unknown>,
    inventoryHash: String(row.inventory_hash),
    totalEligibleValues: Number(row.total_eligible_values || 0),
    candidateCount: Number(row.candidate_count || 0),
    quarantineCount: Number(row.quarantine_count || 0),
    blockingQuarantineCount: Number(row.blocking_quarantine_count || 0),
    notes: row.notes ? String(row.notes) : null,
  };
}

function mapCandidateRow(row: any): LegacyMappingCandidateRecord {
  return {
    id: String(row.id),
    teamId: String(row.team_id),
    sourceTable: row.source_table,
    sourceField: row.source_field,
    sourceMembershipId: row.source_membership_id ? String(row.source_membership_id) : null,
    sourceInvitationId: row.source_invitation_id ? String(row.source_invitation_id) : null,
    sourceShiftId: row.source_shift_id ? String(row.source_shift_id) : null,
    sourceRequirementId: row.source_requirement_id ? String(row.source_requirement_id) : null,
    legacyValueRaw: row.legacy_value_raw !== null && row.legacy_value_raw !== undefined ? String(row.legacy_value_raw) : null,
    legacyValueNormalized:
      row.legacy_value_normalized !== null && row.legacy_value_normalized !== undefined
        ? String(row.legacy_value_normalized)
        : null,
    sourceValueIndex:
      row.source_value_index !== null && row.source_value_index !== undefined ? Number(row.source_value_index) : null,
    sourceSnapshot: (row.source_snapshot && typeof row.source_snapshot === 'object'
      ? row.source_snapshot
      : {}) as Record<string, unknown>,
    candidateWorkplaceId: row.candidate_workplace_id ? String(row.candidate_workplace_id) : null,
    candidateMatchType: row.candidate_match_type,
    confidence: row.confidence,
    ambiguityReasonCode: row.ambiguity_reason_code ? (String(row.ambiguity_reason_code) as QuarantineReasonCode) : null,
    status: row.status,
    isBlocking: Boolean(row.is_blocking),
    scanRunId: row.scan_run_id ? String(row.scan_run_id) : null,
    reviewedBy: row.reviewed_by ? String(row.reviewed_by) : null,
    reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
    reviewNote: row.review_note ? String(row.review_note) : null,
    invalidatedBy: row.invalidated_by ? String(row.invalidated_by) : null,
    invalidatedAt: row.invalidated_at ? new Date(row.invalidated_at).toISOString() : null,
    invalidationReason: row.invalidation_reason ? String(row.invalidation_reason) : null,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function mapQuarantineRow(row: any): LegacyQuarantineItemRecord {
  return {
    id: String(row.id),
    teamId: String(row.team_id),
    candidateId: String(row.candidate_id),
    sourceTable: row.source_table,
    sourceField: row.source_field,
    sourceMembershipId: row.source_membership_id ? String(row.source_membership_id) : null,
    sourceInvitationId: row.source_invitation_id ? String(row.source_invitation_id) : null,
    sourceShiftId: row.source_shift_id ? String(row.source_shift_id) : null,
    sourceRequirementId: row.source_requirement_id ? String(row.source_requirement_id) : null,
    legacyValueRaw: row.legacy_value_raw !== null && row.legacy_value_raw !== undefined ? String(row.legacy_value_raw) : null,
    legacyValueNormalized:
      row.legacy_value_normalized !== null && row.legacy_value_normalized !== undefined
        ? String(row.legacy_value_normalized)
        : null,
    sourceValueIndex:
      row.source_value_index !== null && row.source_value_index !== undefined ? Number(row.source_value_index) : null,
    sourceSnapshot: (row.source_snapshot && typeof row.source_snapshot === 'object'
      ? row.source_snapshot
      : {}) as Record<string, unknown>,
    quarantineReasonCode: String(row.quarantine_reason_code) as QuarantineReasonCode,
    status: row.status,
    blocksCutover: Boolean(row.blocks_cutover),
    blocksManagerAuthority: Boolean(row.blocks_manager_authority),
    scanRunId: row.scan_run_id ? String(row.scan_run_id) : null,
    reviewedBy: row.reviewed_by ? String(row.reviewed_by) : null,
    reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
    reviewNote: row.review_note ? String(row.review_note) : null,
    invalidatedBy: row.invalidated_by ? String(row.invalidated_by) : null,
    invalidatedAt: row.invalidated_at ? new Date(row.invalidated_at).toISOString() : null,
    invalidationReason: row.invalidation_reason ? String(row.invalidation_reason) : null,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function mapAuditRow(row: any): LegacyAuditRecord {
  return {
    id: String(row.id),
    teamId: String(row.team_id),
    candidateId: String(row.candidate_id),
    quarantineId: row.quarantine_id ? String(row.quarantine_id) : null,
    actorUserId: String(row.actor_user_id),
    actionType: String(row.action_type),
    beforeSnapshot:
      row.before_snapshot && typeof row.before_snapshot === 'object'
        ? (row.before_snapshot as Record<string, unknown>)
        : null,
    afterSnapshot: (row.after_snapshot && typeof row.after_snapshot === 'object'
      ? row.after_snapshot
      : {}) as Record<string, unknown>,
    reason: row.reason ? String(row.reason) : null,
    metadata: (row.metadata && typeof row.metadata === 'object' ? row.metadata : {}) as Record<string, unknown>,
    txid: String(row.txid),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function classifyBranchValue(
  raw: string | null | undefined,
  workplacesByNorm: Map<string, WorkplaceLookupEntry[]>
): {
  raw: string | null;
  normalized: string | null;
  status: 'PROPOSED' | 'QUARANTINED';
  workplaceId: string | null;
  matchType: 'NONE' | 'NORMALIZED_NAME_EXACT';
  confidence: 'HIGH_UNAMBIGUOUS' | 'LOW_AMBIGUOUS' | 'NONE';
  reasonCode: QuarantineReasonCode | null;
} {
  if (raw === null || raw === undefined) {
    return {
      raw: null,
      normalized: null,
      status: 'QUARANTINED',
      workplaceId: null,
      matchType: 'NONE',
      confidence: 'NONE',
      reasonCode: 'MISSING_REQUIRED_SCOPE',
    };
  }
  const rawStr = String(raw);
  const trimmed = rawStr.trim();
  if (!trimmed) {
    return {
      raw: rawStr,
      normalized: '',
      status: 'QUARANTINED',
      workplaceId: null,
      matchType: 'NONE',
      confidence: 'NONE',
      reasonCode: 'INVALID_LEGACY_VALUE',
    };
  }
  const normalized = trimmed.toLowerCase();
  const matches = workplacesByNorm.get(normalized) || [];
  if (matches.length === 0) {
    return {
      raw: rawStr,
      normalized,
      status: 'QUARANTINED',
      workplaceId: null,
      matchType: 'NONE',
      confidence: 'NONE',
      reasonCode: 'UNMAPPED',
    };
  }
  if (matches.length > 1) {
    return {
      raw: rawStr,
      normalized,
      status: 'QUARANTINED',
      workplaceId: null,
      matchType: 'NONE',
      confidence: 'LOW_AMBIGUOUS',
      reasonCode: 'AMBIGUOUS_MATCH',
    };
  }
  const target = matches[0];
  if (target.status !== 'ACTIVE') {
    return {
      raw: rawStr,
      normalized,
      status: 'QUARANTINED',
      workplaceId: target.id,
      matchType: 'NORMALIZED_NAME_EXACT',
      confidence: 'LOW_AMBIGUOUS',
      reasonCode: 'STALE_INACTIVE_TARGET',
    };
  }
  return {
    raw: rawStr,
    normalized,
    status: 'PROPOSED',
    workplaceId: target.id,
    matchType: 'NORMALIZED_NAME_EXACT',
    confidence: 'HIGH_UNAMBIGUOUS',
    reasonCode: null,
  };
}

async function collectLegacySnapshot(client: PoolClient, teamId: string): Promise<{
  evidence: ScannedEvidenceItem[];
  sourceInventory: Record<string, unknown>;
  inventoryHash: string;
  latestWorkplaceUpdatedAt: Date | null;
}> {
  const wpRes = await client.query<{
    id: string;
    name: string;
    name_normalized: string;
    status: 'ACTIVE' | 'INACTIVE';
    updated_at: Date;
  }>(
    `SELECT id, name, name_normalized, status, updated_at
     FROM workplaces
     WHERE team_id = $1
     ORDER BY id ASC
     FOR SHARE`,
    [teamId]
  );

  const workplacesByNorm = new Map<string, WorkplaceLookupEntry[]>();
  let latestWorkplaceUpdatedAt: Date | null = null;
  for (const w of wpRes.rows) {
    const entry: WorkplaceLookupEntry = {
      id: String(w.id),
      name: String(w.name),
      nameNormalized: String(w.name_normalized),
      status: w.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
      updatedAt: new Date(w.updated_at),
    };
    const arr = workplacesByNorm.get(entry.nameNormalized) || [];
    arr.push(entry);
    workplacesByNorm.set(entry.nameNormalized, arr);
    if (!latestWorkplaceUpdatedAt || entry.updatedAt > latestWorkplaceUpdatedAt) {
      latestWorkplaceUpdatedAt = entry.updatedAt;
    }
  }

  const memRes = await client.query<{
    id: string;
    user_id: string;
    role: string;
    membership_status: string;
    assigned_branch: string | null;
    authorized_branches: string[] | null;
  }>(
    `SELECT id, user_id, role, membership_status, assigned_branch, authorized_branches
     FROM team_memberships
     WHERE team_id = $1 AND membership_status <> 'REJECTED'
     ORDER BY id ASC
     FOR SHARE`,
    [teamId]
  );

  const invRes = await client.query<{
    id: string;
    email: string;
    role: string;
    status: string;
    assigned_branch: string | null;
    authorized_branches: string[] | null;
  }>(
    `SELECT id, email, role, status, assigned_branch, authorized_branches
     FROM team_invitations
     WHERE team_id = $1 AND status = 'PENDING'
     ORDER BY id ASC
     FOR SHARE`,
    [teamId]
  );

  const shiftRes = await client.query<{
    id: string;
    branch: string | null;
    status: string;
    department: string;
  }>(
    `SELECT id, branch, status, department
     FROM shifts
     WHERE team_id = $1 AND UPPER(COALESCE(status, '')) <> 'CANCELLED'
     ORDER BY id ASC
     FOR SHARE`,
    [teamId]
  );

  const reqRes = await client.query<{
    id: string;
    branch: string | null;
    week_start: string;
    day_of_week: number;
    shift_window: string;
    department: string;
  }>(
    `SELECT id, branch, week_start::text, day_of_week, shift_window, department
     FROM weekly_staffing_requirements
     WHERE team_id = $1
     ORDER BY id ASC
     FOR SHARE`,
    [teamId]
  );

  const evidence: ScannedEvidenceItem[] = [];

  const scanMemberOrInvite = (opts: {
    sourceTable: 'team_memberships' | 'team_invitations';
    rowId: string;
    role: string;
    rowStatus: string;
    assignedBranch: string | null;
    authorizedBranches: string[] | null;
    extraSnap: Record<string, unknown>;
  }) => {
    const authArray = Array.isArray(opts.authorizedBranches) ? opts.authorizedBranches : [];
    const authNormsNonEmpty = authArray
      .map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : ''))
      .filter(Boolean);
    const assignedTrim = typeof opts.assignedBranch === 'string' ? opts.assignedBranch.trim() : '';
    const assignedNorm = assignedTrim.toLowerCase();
    const isConflict =
      Boolean(assignedNorm) && authNormsNonEmpty.length > 0 && !authNormsNonEmpty.includes(assignedNorm);

    const baseSnapshot = {
      ...opts.extraSnap,
      role: opts.role,
      rowStatus: opts.rowStatus,
      assignedBranch: opts.assignedBranch,
      authorizedBranches: opts.authorizedBranches,
    };

    const requiresAssignedScope =
      opts.role === 'MANAGER' || (opts.sourceTable === 'team_memberships' && opts.rowStatus === 'ACTIVE');

    if (opts.assignedBranch !== null || (authArray.length === 0 && requiresAssignedScope)) {
      const cls = classifyBranchValue(opts.assignedBranch, workplacesByNorm);
      let finalStatus = cls.status;
      let finalReason = cls.reasonCode;
      let finalConfidence = cls.confidence;
      if (isConflict) {
        finalStatus = 'QUARANTINED';
        finalReason = 'INCONSISTENT_ASSIGNED_AUTHORIZED';
        finalConfidence = 'LOW_AMBIGUOUS';
      }
      evidence.push({
        locationKey: `${opts.sourceTable}:assigned_branch:${opts.rowId}:-1`,
        sourceTable: opts.sourceTable,
        sourceField: 'assigned_branch',
        sourceMembershipId: opts.sourceTable === 'team_memberships' ? opts.rowId : null,
        sourceInvitationId: opts.sourceTable === 'team_invitations' ? opts.rowId : null,
        sourceShiftId: null,
        sourceRequirementId: null,
        legacyValueRaw: cls.raw,
        legacyValueNormalized: cls.normalized,
        sourceValueIndex: null,
        sourceSnapshot: baseSnapshot,
        candidateWorkplaceId: cls.workplaceId,
        candidateMatchType: cls.matchType,
        confidence: finalConfidence,
        ambiguityReasonCode: finalReason,
        status: finalStatus,
        quarantineReasonCode: finalReason,
      });
    }

    const seenAuthNorms = new Set<string>();
    authArray.forEach((el, idx) => {
      const cls = classifyBranchValue(el, workplacesByNorm);
      let finalStatus = cls.status;
      let finalReason = cls.reasonCode;
      let finalConfidence = cls.confidence;
      if (cls.normalized && seenAuthNorms.has(cls.normalized)) {
        finalStatus = 'QUARANTINED';
        finalReason = 'DUPLICATE_NORMALIZED_CONFLICT';
        finalConfidence = 'LOW_AMBIGUOUS';
      } else if (isConflict && finalStatus === 'PROPOSED') {
        finalStatus = 'QUARANTINED';
        finalReason = 'INCONSISTENT_ASSIGNED_AUTHORIZED';
        finalConfidence = 'LOW_AMBIGUOUS';
      }
      if (cls.normalized) seenAuthNorms.add(cls.normalized);

      evidence.push({
        locationKey: `${opts.sourceTable}:authorized_branches:${opts.rowId}:${idx}`,
        sourceTable: opts.sourceTable,
        sourceField: 'authorized_branches',
        sourceMembershipId: opts.sourceTable === 'team_memberships' ? opts.rowId : null,
        sourceInvitationId: opts.sourceTable === 'team_invitations' ? opts.rowId : null,
        sourceShiftId: null,
        sourceRequirementId: null,
        legacyValueRaw: cls.raw,
        legacyValueNormalized: cls.normalized,
        sourceValueIndex: idx,
        sourceSnapshot: { ...baseSnapshot, elementIndex: idx },
        candidateWorkplaceId: cls.workplaceId,
        candidateMatchType: cls.matchType,
        confidence: finalConfidence,
        ambiguityReasonCode: finalReason,
        status: finalStatus,
        quarantineReasonCode: finalReason,
      });
    });
  };

  for (const m of memRes.rows) {
    scanMemberOrInvite({
      sourceTable: 'team_memberships',
      rowId: String(m.id),
      role: String(m.role).toUpperCase(),
      rowStatus: String(m.membership_status).toUpperCase(),
      assignedBranch: m.assigned_branch,
      authorizedBranches: m.authorized_branches,
      extraSnap: { userId: String(m.user_id) },
    });
  }

  for (const inv of invRes.rows) {
    scanMemberOrInvite({
      sourceTable: 'team_invitations',
      rowId: String(inv.id),
      role: String(inv.role).toUpperCase(),
      rowStatus: String(inv.status).toUpperCase(),
      assignedBranch: inv.assigned_branch,
      authorizedBranches: inv.authorized_branches,
      extraSnap: { email: String(inv.email) },
    });
  }

  for (const s of shiftRes.rows) {
    const cls = classifyBranchValue(s.branch, workplacesByNorm);
    evidence.push({
      locationKey: `shifts:branch:${s.id}:-1`,
      sourceTable: 'shifts',
      sourceField: 'branch',
      sourceMembershipId: null,
      sourceInvitationId: null,
      sourceShiftId: String(s.id),
      sourceRequirementId: null,
      legacyValueRaw: cls.raw,
      legacyValueNormalized: cls.normalized,
      sourceValueIndex: null,
      sourceSnapshot: {
        status: String(s.status),
        department: String(s.department),
        branch: s.branch,
      },
      candidateWorkplaceId: cls.workplaceId,
      candidateMatchType: cls.matchType,
      confidence: cls.confidence,
      ambiguityReasonCode: cls.reasonCode,
      status: cls.status,
      quarantineReasonCode: cls.reasonCode,
    });
  }

  for (const r of reqRes.rows) {
    const cls = classifyBranchValue(r.branch, workplacesByNorm);
    evidence.push({
      locationKey: `weekly_staffing_requirements:branch:${r.id}:-1`,
      sourceTable: 'weekly_staffing_requirements',
      sourceField: 'branch',
      sourceMembershipId: null,
      sourceInvitationId: null,
      sourceShiftId: null,
      sourceRequirementId: String(r.id),
      legacyValueRaw: cls.raw,
      legacyValueNormalized: cls.normalized,
      sourceValueIndex: null,
      sourceSnapshot: {
        weekStart: String(r.week_start),
        dayOfWeek: Number(r.day_of_week),
        shiftWindow: String(r.shift_window),
        department: String(r.department),
        branch: r.branch,
      },
      candidateWorkplaceId: cls.workplaceId,
      candidateMatchType: cls.matchType,
      confidence: cls.confidence,
      ambiguityReasonCode: cls.reasonCode,
      status: cls.status,
      quarantineReasonCode: cls.reasonCode,
    });
  }

  const countFor = (table: LegacySourceTable, field: LegacySourceField) =>
    evidence.filter((e) => e.sourceTable === table && e.sourceField === field).length;

  const sourceInventory = {
    workplaces: wpRes.rows.map((w) => ({
      id: String(w.id),
      nameNormalized: String(w.name_normalized),
      status: String(w.status),
    })),
    sources: [
      { table: 'team_memberships', field: 'assigned_branch', eligibleValueCount: countFor('team_memberships', 'assigned_branch') },
      { table: 'team_memberships', field: 'authorized_branches', eligibleValueCount: countFor('team_memberships', 'authorized_branches') },
      { table: 'team_invitations', field: 'assigned_branch', eligibleValueCount: countFor('team_invitations', 'assigned_branch') },
      { table: 'team_invitations', field: 'authorized_branches', eligibleValueCount: countFor('team_invitations', 'authorized_branches') },
      { table: 'shifts', field: 'branch', eligibleValueCount: countFor('shifts', 'branch') },
      { table: 'weekly_staffing_requirements', field: 'branch', eligibleValueCount: countFor('weekly_staffing_requirements', 'branch') },
    ],
    totalEligibleValues: evidence.length,
  };

  const canonicalDigestInput = JSON.stringify({
    workplaces: sourceInventory.workplaces,
    evidence: evidence.map((e) => ({
      k: e.locationKey,
      raw: e.legacyValueRaw,
      norm: e.legacyValueNormalized,
      snap: e.sourceSnapshot,
      wp: e.candidateWorkplaceId,
      st: e.status,
      rsn: e.quarantineReasonCode,
    })),
  });
  const inventoryHash = crypto.createHash('sha256').update(canonicalDigestInput, 'utf8').digest('hex');

  return { evidence, sourceInventory, inventoryHash, latestWorkplaceUpdatedAt };
}

function stableJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`;
}

function buildLocationKeyFromRow(row: any): string {
  const sourceId =
    row.source_membership_id ||
    row.source_invitation_id ||
    row.source_shift_id ||
    row.source_requirement_id;
  const idx =
    row.source_value_index !== null && row.source_value_index !== undefined ? Number(row.source_value_index) : -1;
  return `${row.source_table}:${row.source_field}:${sourceId}:${idx}`;
}

/**
 * Execute an Owner-only legacy workplace scan run using a two-phase lifecycle:
 * - Tx 1 acquires the single RUNNING slot (enforced by uq_wlsr_one_running_per_team), recovers stale (>5m)
 *   orphaned RUNNING rows that hold no active Tx 2 lock, or reuses an identical COMPLETED scan.
 * - Tx 2 executes under REPEATABLE READ, verifies snapshot consistency, generates/supersedes candidates,
 *   quarantine items, and atomic audit rows, then transitions RUNNING -> COMPLETED.
 * - On any Tx 2 rollback, Tx 3 marks the RUNNING scan FAILED so RUNNING records are never left stuck.
 */
export async function runLegacyWorkplaceScan(
  teamId: string,
  actorUserId: string,
  opts: {
    force?: boolean;
    notes?: string;
    onAfterTx1Commit?: (scanRunId: string) => Promise<void> | void;
    onBeforeCompleteScan?: () => Promise<void> | void;
  } = {}
): Promise<{ scanRun: LegacyScanRunRecord; reused: boolean }> {
  // Tx 1: Validate Owner, recover stale orphaned RUNNING scans (5m + NOWAIT), reuse identical COMPLETED scan or insert RUNNING row.
  const tx1 = await withTenantPgClient(teamId, async (client) => {
    await assertOwnerAndBindActorInTx(client, teamId, actorUserId);

    let existingRunning: { id: string; is_stale: boolean } | null = null;
    try {
      const runningRes = await client.query<{ id: string; is_stale: boolean }>(
        `SELECT id, (started_at < NOW() - INTERVAL '5 minutes') AS is_stale
         FROM workplace_legacy_scan_runs
         WHERE team_id = $1 AND status = 'RUNNING'
         FOR UPDATE NOWAIT`,
        [teamId]
      );
      if ((runningRes.rowCount ?? 0) > 0) {
        existingRunning = runningRes.rows[0];
      }
    } catch (err: any) {
      if (err?.code === '55P03') {
        throw new WorkplaceServiceError(
          409,
          'SCAN_ALREADY_RUNNING',
          'A legacy workplace scan is already running for this organisation.'
        );
      }
      throw err;
    }

    if (existingRunning) {
      if (!existingRunning.is_stale) {
        throw new WorkplaceServiceError(
          409,
          'SCAN_ALREADY_RUNNING',
          'A legacy workplace scan is already running for this organisation.'
        );
      }
      await client.query(
        `UPDATE workplace_legacy_scan_runs
         SET status = 'FAILED',
             completed_at = NOW(),
             completed_by = $1,
             notes = 'Recovered stale RUNNING scan after process interruption/timeout'
         WHERE id = $2 AND team_id = $3 AND status = 'RUNNING'`,
        [actorUserId, existingRunning.id, teamId]
      );
    }

    const { evidence, sourceInventory, inventoryHash, latestWorkplaceUpdatedAt } = await collectLegacySnapshot(
      client,
      teamId
    );

    if (!opts.force) {
      const latestRes = await client.query(
        `SELECT * FROM workplace_legacy_scan_runs
         WHERE team_id = $1 AND status = 'COMPLETED'
         ORDER BY completed_at DESC, created_at DESC
         LIMIT 1`,
        [teamId]
      );
      if ((latestRes.rowCount ?? 0) > 0) {
        const latest = mapScanRunRow(latestRes.rows[0]);
        const latestCompletedAt = latest.completedAt ? new Date(latest.completedAt) : new Date(0);
        const workplacesChangedAfterScan =
          latestWorkplaceUpdatedAt !== null && latestWorkplaceUpdatedAt > latestCompletedAt;
        if (latest.inventoryHash === inventoryHash && !workplacesChangedAfterScan) {
          return { reused: true as const, scanRun: latest };
        }
      }
    }

    const scanRunId = crypto.randomUUID();
    try {
      const ins = await client.query(
        `INSERT INTO workplace_legacy_scan_runs
           (id, team_id, status, started_by, source_inventory, inventory_hash, total_eligible_values, notes)
         VALUES ($1, $2, 'RUNNING', $3, $4::jsonb, $5, $6, $7)
         RETURNING *`,
        [
          scanRunId,
          teamId,
          actorUserId,
          JSON.stringify(sourceInventory),
          inventoryHash,
          evidence.length,
          opts.notes?.trim() || null,
        ]
      );
      return { reused: false as const, scanRun: mapScanRunRow(ins.rows[0]) };
    } catch (err: any) {
      if (err?.code === '23505' || err?.code === '55P03') {
        throw new WorkplaceServiceError(
          409,
          'SCAN_ALREADY_RUNNING',
          'A legacy workplace scan is already running for this organisation.'
        );
      }
      throw err;
    }
  });

  if (tx1.reused) {
    return { scanRun: tx1.scanRun, reused: true };
  }

  const scanRunId = tx1.scanRun.id;

  // Tx 2: Reconcile evidence under REPEATABLE READ & write atomic audit rows, then mark scan COMPLETED.
  try {
    if (opts.onAfterTx1Commit) {
      await opts.onAfterTx1Commit(scanRunId);
    }

    const completedRun = await withTenantPgClient(
      teamId,
      async (client) => {
        await assertOwnerAndBindActorInTx(client, teamId, actorUserId);
        const runRes = await client.query(
          `SELECT * FROM workplace_legacy_scan_runs WHERE id = $1 AND team_id = $2 FOR UPDATE`,
          [scanRunId, teamId]
        );
        if ((runRes.rowCount ?? 0) === 0) {
          throw new WorkplaceServiceError(404, 'SCAN_RUN_NOT_FOUND', 'Scan run disappeared before execution.');
        }
        if (runRes.rows[0].status !== 'RUNNING') {
          throw new WorkplaceServiceError(
            409,
            'SCAN_RUN_NOT_RUNNING',
            'Scan run is no longer RUNNING and cannot complete.'
          );
        }

        const { evidence, inventoryHash } = await collectLegacySnapshot(client, teamId);
        if (inventoryHash !== tx1.scanRun.inventoryHash || evidence.length !== tx1.scanRun.totalEligibleValues) {
          throw new WorkplaceServiceError(
            409,
            'SCAN_SNAPSHOT_CHANGED',
            'Legacy inventory changed during scan startup; please retry the scan.'
          );
        }

      const existingCandRes = await client.query(
        `SELECT *, to_jsonb(workplace_legacy_mapping_candidates.*) AS snap
         FROM workplace_legacy_mapping_candidates
         WHERE team_id = $1 AND status NOT IN ('SUPERSEDED', 'INVALIDATED')
         FOR UPDATE`,
        [teamId]
      );
      const existingQuarRes = await client.query(
        `SELECT *, to_jsonb(workplace_legacy_quarantine_items.*) AS snap
         FROM workplace_legacy_quarantine_items
         WHERE team_id = $1 AND status <> 'SUPERSEDED'
         FOR UPDATE`,
        [teamId]
      );

      const existingCandByLoc = new Map<string, any>();
      for (const c of existingCandRes.rows) {
        existingCandByLoc.set(buildLocationKeyFromRow(c), c);
      }
      const existingQuarByCandId = new Map<string, any>();
      for (const q of existingQuarRes.rows) {
        existingQuarByCandId.set(String(q.candidate_id), q);
      }

      const seenLocations = new Set<string>();

      const supersedeCandidateAndQuarantine = async (candRow: any, reason: string) => {
        const linkedQ = existingQuarByCandId.get(String(candRow.id));
        if (linkedQ && linkedQ.status !== 'SUPERSEDED') {
          const updQ = await client.query<{ snap: unknown }>(
            `UPDATE workplace_legacy_quarantine_items
             SET status = 'SUPERSEDED', reviewed_by = $1, reviewed_at = NOW(), review_note = $2
             WHERE id = $3 AND team_id = $4
             RETURNING to_jsonb(workplace_legacy_quarantine_items.*) AS snap`,
            [actorUserId, reason, linkedQ.id, teamId]
          );
          await insertAuditRow(client, {
            teamId,
            candidateId: String(candRow.id),
            quarantineId: String(linkedQ.id),
            actorUserId,
            actionType: 'SUPERSEDED',
            beforeSnapshot: linkedQ.snap,
            afterSnapshot: updQ.rows[0].snap,
            reason,
            metadata: { scanRunId },
          });
        }
        const updC = await client.query<{ snap: unknown }>(
          `UPDATE workplace_legacy_mapping_candidates
           SET status = 'SUPERSEDED', reviewed_by = $1, reviewed_at = NOW(), review_note = $2
           WHERE id = $3 AND team_id = $4
           RETURNING to_jsonb(workplace_legacy_mapping_candidates.*) AS snap`,
          [actorUserId, reason, candRow.id, teamId]
        );
        await insertAuditRow(client, {
          teamId,
          candidateId: String(candRow.id),
          quarantineId: null,
          actorUserId,
          actionType: 'SUPERSEDED',
          beforeSnapshot: candRow.snap,
          afterSnapshot: updC.rows[0].snap,
          reason,
          metadata: { scanRunId },
        });
      };

      for (const item of evidence) {
        seenLocations.add(item.locationKey);
        const existing = existingCandByLoc.get(item.locationKey);
        if (existing) {
          const sameEvidence =
            existing.legacy_value_raw === item.legacyValueRaw &&
            existing.legacy_value_normalized === item.legacyValueNormalized &&
            stableJson(existing.source_snapshot) === stableJson(item.sourceSnapshot);
          const preserveManualProposal =
            existing.candidate_match_type === 'OWNER_MANUAL' && existing.status === 'PROPOSED' && sameEvidence;
          const sameAutoClassification =
            existing.candidate_workplace_id === item.candidateWorkplaceId &&
            existing.ambiguity_reason_code === item.ambiguityReasonCode &&
            (existing.status === item.status || existing.status === 'IN_REVIEW');

          if (sameEvidence && (preserveManualProposal || sameAutoClassification)) {
            continue;
          }

          await supersedeCandidateAndQuarantine(existing, 'Superseded by updated legacy evidence or workplace match.');
        }

        const candId = crypto.randomUUID();
        const insCand = await client.query<{ id: string; snap: unknown }>(
          `INSERT INTO workplace_legacy_mapping_candidates
             (id, team_id, source_table, source_field, source_membership_id, source_invitation_id,
              source_shift_id, source_requirement_id, legacy_value_raw, legacy_value_normalized,
              source_value_index, source_snapshot, candidate_workplace_id, candidate_match_type,
              confidence, ambiguity_reason_code, status, is_blocking, scan_run_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16, $17, TRUE, $18)
           RETURNING id, to_jsonb(workplace_legacy_mapping_candidates.*) AS snap`,
          [
            candId,
            teamId,
            item.sourceTable,
            item.sourceField,
            item.sourceMembershipId,
            item.sourceInvitationId,
            item.sourceShiftId,
            item.sourceRequirementId,
            item.legacyValueRaw,
            item.legacyValueNormalized,
            item.sourceValueIndex,
            JSON.stringify(item.sourceSnapshot),
            item.candidateWorkplaceId,
            item.candidateMatchType,
            item.confidence,
            item.ambiguityReasonCode,
            item.status,
            scanRunId,
          ]
        );
        await insertAuditRow(client, {
          teamId,
          candidateId: candId,
          quarantineId: null,
          actorUserId,
          actionType: wlmcActionForStatus(item.status),
          beforeSnapshot: null,
          afterSnapshot: insCand.rows[0].snap,
          metadata: { scanRunId, locationKey: item.locationKey },
        });

        if (item.status === 'QUARANTINED' && item.quarantineReasonCode) {
          const qId = crypto.randomUUID();
          const insQ = await client.query<{ id: string; snap: unknown }>(
            `INSERT INTO workplace_legacy_quarantine_items
               (id, team_id, candidate_id, source_table, source_field, source_membership_id, source_invitation_id,
                source_shift_id, source_requirement_id, legacy_value_raw, legacy_value_normalized,
                source_value_index, source_snapshot, quarantine_reason_code, status,
                blocks_cutover, blocks_manager_authority, scan_run_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, 'OPEN', TRUE, TRUE, $15)
             RETURNING id, to_jsonb(workplace_legacy_quarantine_items.*) AS snap`,
            [
              qId,
              teamId,
              candId,
              item.sourceTable,
              item.sourceField,
              item.sourceMembershipId,
              item.sourceInvitationId,
              item.sourceShiftId,
              item.sourceRequirementId,
              item.legacyValueRaw,
              item.legacyValueNormalized,
              item.sourceValueIndex,
              JSON.stringify(item.sourceSnapshot),
              item.quarantineReasonCode,
              scanRunId,
            ]
          );
          await insertAuditRow(client, {
            teamId,
            candidateId: candId,
            quarantineId: qId,
            actorUserId,
            actionType: 'QUARANTINED',
            beforeSnapshot: null,
            afterSnapshot: insQ.rows[0].snap,
            reason: item.quarantineReasonCode,
            metadata: { scanRunId, locationKey: item.locationKey },
          });
        }
      }

      // Supersede active candidates whose source location no longer exists in eligible legacy set
      for (const [locKey, oldCand] of existingCandByLoc.entries()) {
        if (!seenLocations.has(locKey)) {
          await supersedeCandidateAndQuarantine(oldCand, 'Source location no longer present in legacy scan.');
        }
      }

      if (opts.onBeforeCompleteScan) {
        await opts.onBeforeCompleteScan();
      }

      const countsRes = await client.query<{
        candidate_count: number;
        quarantine_count: number;
        blocking_quarantine_count: number;
      }>(
        `SELECT
           (SELECT COUNT(*)::int FROM workplace_legacy_mapping_candidates
            WHERE team_id = $1 AND status NOT IN ('SUPERSEDED', 'INVALIDATED')) AS candidate_count,
           (SELECT COUNT(*)::int FROM workplace_legacy_quarantine_items
            WHERE team_id = $1 AND status NOT IN ('SUPERSEDED', 'INVALIDATED')) AS quarantine_count,
           (SELECT COUNT(*)::int FROM workplace_legacy_quarantine_items
            WHERE team_id = $1 AND status NOT IN ('SUPERSEDED', 'INVALIDATED') AND blocks_cutover = TRUE) AS blocking_quarantine_count`,
        [teamId]
      );
      const counts = countsRes.rows[0];
      const updRun = await client.query(
        `UPDATE workplace_legacy_scan_runs
         SET status = 'COMPLETED',
             completed_at = NOW(),
             completed_by = $1,
             candidate_count = $2,
             quarantine_count = $3,
             blocking_quarantine_count = $4
         WHERE id = $5 AND team_id = $6 AND status = 'RUNNING'
         RETURNING *`,
        [
          actorUserId,
          counts.candidate_count,
          counts.quarantine_count,
          counts.blocking_quarantine_count,
          scanRunId,
          teamId,
        ]
      );
      if ((updRun.rowCount ?? 0) === 0) {
        throw new WorkplaceServiceError(
          409,
          'SCAN_RUN_NOT_RUNNING',
          'Scan run is no longer RUNNING and cannot complete.'
        );
      }
      return mapScanRunRow(updRun.rows[0]);
      },
      primaryPool,
      { isolationLevel: 'REPEATABLE READ' }
    );

    return { scanRun: completedRun, reused: false };
  } catch (scanErr: any) {
    // Tx 3: Guarantee RUNNING row is transitioned to FAILED if Tx 2 rolled back.
    await withTenantPgClient(teamId, async (client) => {
      await assertOwnerAndBindActorInTx(client, teamId, actorUserId);
      await client.query(
        `UPDATE workplace_legacy_scan_runs
         SET status = 'FAILED',
             completed_at = NOW(),
             completed_by = $1,
             notes = LEFT($2, 1000)
         WHERE id = $3 AND team_id = $4 AND status = 'RUNNING'`,
        [actorUserId, scanErr instanceof Error ? scanErr.message : 'Legacy scan failed', scanRunId, teamId]
      );
    }).catch(() => {});
    throw scanErr;
  }
}

export async function listLegacyScanRuns(
  client: PoolClient,
  teamId: string
): Promise<{
  scans: LegacyScanRunRecord[];
  readinessSummary: {
    hasCompletedScan: boolean;
    activeCandidates: number;
    proposedCandidates: number;
    openQuarantineItems: number;
    blockingQuarantineItems: number;
    cutoverReady: boolean;
  };
}> {
  const scansRes = await client.query(
    `SELECT * FROM workplace_legacy_scan_runs
     WHERE team_id = $1
     ORDER BY created_at DESC
     LIMIT 25`,
    [teamId]
  );
  const summaryRes = await client.query<{
    active_candidates: number;
    proposed_candidates: number;
    open_quarantine: number;
    blocking_quarantine: number;
  }>(
    `SELECT
       (SELECT COUNT(*)::int FROM workplace_legacy_mapping_candidates
        WHERE team_id = $1 AND status NOT IN ('SUPERSEDED', 'INVALIDATED')) AS active_candidates,
       (SELECT COUNT(*)::int FROM workplace_legacy_mapping_candidates
        WHERE team_id = $1 AND status = 'PROPOSED') AS proposed_candidates,
       (SELECT COUNT(*)::int FROM workplace_legacy_quarantine_items
        WHERE team_id = $1 AND status IN ('OPEN', 'IN_REVIEW')) AS open_quarantine,
       (SELECT COUNT(*)::int FROM workplace_legacy_quarantine_items
        WHERE team_id = $1 AND status IN ('OPEN', 'IN_REVIEW') AND blocks_cutover = TRUE) AS blocking_quarantine`,
    [teamId]
  );
  const scans = scansRes.rows.map(mapScanRunRow);
  const s = summaryRes.rows[0];
  const hasCompletedScan = scans.some((r) => r.status === 'COMPLETED');
  return {
    scans,
    readinessSummary: {
      hasCompletedScan,
      activeCandidates: Number(s.active_candidates || 0),
      proposedCandidates: Number(s.proposed_candidates || 0),
      openQuarantineItems: Number(s.open_quarantine || 0),
      blockingQuarantineItems: Number(s.blocking_quarantine || 0),
      cutoverReady: false, // M2b / Stage 3.2.2 blocks cutover until 022 approval/resolution phase
    },
  };
}

export async function listLegacyCandidates(
  client: PoolClient,
  teamId: string,
  filters: { status?: string; sourceTable?: string; confidence?: string; scanRunId?: string } = {}
): Promise<LegacyMappingCandidateRecord[]> {
  const params: unknown[] = [teamId];
  const where: string[] = ['team_id = $1'];
  if (filters.status) {
    params.push(filters.status);
    where.push(`status = $${params.length}`);
  }
  if (filters.sourceTable) {
    params.push(filters.sourceTable);
    where.push(`source_table = $${params.length}`);
  }
  if (filters.confidence) {
    params.push(filters.confidence);
    where.push(`confidence = $${params.length}`);
  }
  if (filters.scanRunId) {
    params.push(filters.scanRunId);
    where.push(`scan_run_id = $${params.length}`);
  }
  const res = await client.query(
    `SELECT * FROM workplace_legacy_mapping_candidates
     WHERE ${where.join(' AND ')}
     ORDER BY created_at DESC, id ASC`,
    params
  );
  return res.rows.map(mapCandidateRow);
}

export async function reviewOrAssignCandidate(
  client: PoolClient,
  teamId: string,
  candidateId: string,
  actorUserId: string,
  input: {
    action: 'REVIEW' | 'PROPOSE_WORKPLACE' | 'INVALIDATE';
    workplaceId?: string;
    reviewNote?: string;
    invalidationReason?: string;
  }
): Promise<LegacyMappingCandidateRecord> {
  const candRes = await client.query(
    `SELECT *, to_jsonb(workplace_legacy_mapping_candidates.*) AS snap
     FROM workplace_legacy_mapping_candidates
     WHERE id = $1 AND team_id = $2
     FOR UPDATE`,
    [candidateId, teamId]
  );
  if ((candRes.rowCount ?? 0) === 0) {
    throw new WorkplaceServiceError(404, 'CANDIDATE_NOT_FOUND', 'Mapping candidate not found in this organisation.');
  }
  const current = candRes.rows[0];
  if (current.status === 'SUPERSEDED' || current.status === 'INVALIDATED') {
    throw new WorkplaceServiceError(
      409,
      'CANDIDATE_TERMINAL',
      `Candidate is already ${current.status} and cannot be modified.`
    );
  }

  let updatedRow: any;
  let updatedSnap: unknown;
  let auditReason: string | null = null;

  if (input.action === 'REVIEW') {
    const upd = await client.query(
      `UPDATE workplace_legacy_mapping_candidates
       SET status = 'IN_REVIEW',
           reviewed_by = $1,
           reviewed_at = NOW(),
           review_note = COALESCE($2, review_note)
       WHERE id = $3 AND team_id = $4
       RETURNING *, to_jsonb(workplace_legacy_mapping_candidates.*) AS snap`,
      [actorUserId, input.reviewNote?.trim() || null, candidateId, teamId]
    );
    updatedRow = upd.rows[0];
    updatedSnap = upd.rows[0].snap;
    auditReason = input.reviewNote?.trim() || null;
  } else if (input.action === 'PROPOSE_WORKPLACE') {
    const wpId = String(input.workplaceId || '').trim();
    if (!wpId) {
      throw new WorkplaceServiceError(400, 'WORKPLACE_ID_REQUIRED', 'workplaceId is required for PROPOSE_WORKPLACE.');
    }
    const wpRes = await client.query<{ id: string; status: string }>(
      `SELECT id, status FROM workplaces WHERE id = $1 AND team_id = $2 FOR SHARE`,
      [wpId, teamId]
    );
    if ((wpRes.rowCount ?? 0) === 0) {
      throw new WorkplaceServiceError(404, 'WORKPLACE_NOT_FOUND', 'Target workplace not found in this organisation.');
    }
    if (String(wpRes.rows[0].status) !== 'ACTIVE') {
      throw new WorkplaceServiceError(
        409,
        'WORKPLACE_INACTIVE',
        'Manual mapping proposal requires an ACTIVE same-organisation workplace.'
      );
    }
    const upd = await client.query(
      `UPDATE workplace_legacy_mapping_candidates
       SET candidate_workplace_id = $1,
           candidate_match_type = 'OWNER_MANUAL',
           confidence = 'HIGH_UNAMBIGUOUS',
           status = 'PROPOSED',
           reviewed_by = $2,
           reviewed_at = NOW(),
           review_note = COALESCE($3, review_note)
       WHERE id = $4 AND team_id = $5
       RETURNING *, to_jsonb(workplace_legacy_mapping_candidates.*) AS snap`,
      [wpId, actorUserId, input.reviewNote?.trim() || null, candidateId, teamId]
    );
    updatedRow = upd.rows[0];
    updatedSnap = upd.rows[0].snap;
    auditReason = input.reviewNote?.trim() || null;
  } else {
    const invReason = String(input.invalidationReason || '').trim();
    if (!invReason) {
      throw new WorkplaceServiceError(400, 'INVALIDATION_REASON_REQUIRED', 'invalidationReason is required for INVALIDATE.');
    }
    const upd = await client.query(
      `UPDATE workplace_legacy_mapping_candidates
       SET status = 'INVALIDATED',
           invalidated_by = $1,
           invalidated_at = NOW(),
           invalidation_reason = $2
       WHERE id = $3 AND team_id = $4
       RETURNING *, to_jsonb(workplace_legacy_mapping_candidates.*) AS snap`,
      [actorUserId, invReason, candidateId, teamId]
    );
    updatedRow = upd.rows[0];
    updatedSnap = upd.rows[0].snap;
    auditReason = invReason;

    // Also invalidate any non-terminal linked quarantine item to keep candidate/quarantine aligned.
    const linkedQRes = await client.query(
      `SELECT *, to_jsonb(workplace_legacy_quarantine_items.*) AS snap
       FROM workplace_legacy_quarantine_items
       WHERE candidate_id = $1 AND team_id = $2 AND status IN ('OPEN', 'IN_REVIEW')
       FOR UPDATE`,
      [candidateId, teamId]
    );
    for (const q of linkedQRes.rows) {
      const updQ = await client.query(
        `UPDATE workplace_legacy_quarantine_items
         SET status = 'INVALIDATED',
             invalidated_by = $1,
             invalidated_at = NOW(),
             invalidation_reason = $2
         WHERE id = $3 AND team_id = $4
         RETURNING to_jsonb(workplace_legacy_quarantine_items.*) AS snap`,
        [actorUserId, invReason, q.id, teamId]
      );
      await insertAuditRow(client, {
        teamId,
        candidateId,
        quarantineId: String(q.id),
        actorUserId,
        actionType: 'INVALIDATED',
        beforeSnapshot: q.snap,
        afterSnapshot: updQ.rows[0].snap,
        reason: invReason,
      });
    }
  }

  await insertAuditRow(client, {
    teamId,
    candidateId,
    quarantineId: null,
    actorUserId,
    actionType: wlmcActionForStatus(String(updatedRow.status)),
    beforeSnapshot: current.snap,
    afterSnapshot: updatedSnap,
    reason: auditReason,
  });

  return mapCandidateRow(updatedRow);
}

export async function listLegacyQuarantineItems(
  client: PoolClient,
  teamId: string,
  filters: { status?: string; reasonCode?: string; sourceTable?: string } = {}
): Promise<LegacyQuarantineItemRecord[]> {
  const params: unknown[] = [teamId];
  const where: string[] = ['team_id = $1'];
  if (filters.status) {
    params.push(filters.status);
    where.push(`status = $${params.length}`);
  }
  if (filters.reasonCode) {
    params.push(filters.reasonCode);
    where.push(`quarantine_reason_code = $${params.length}`);
  }
  if (filters.sourceTable) {
    params.push(filters.sourceTable);
    where.push(`source_table = $${params.length}`);
  }
  const res = await client.query(
    `SELECT * FROM workplace_legacy_quarantine_items
     WHERE ${where.join(' AND ')}
     ORDER BY created_at DESC, id ASC`,
    params
  );
  return res.rows.map(mapQuarantineRow);
}

export async function reviewOrInvalidateQuarantineItem(
  client: PoolClient,
  teamId: string,
  quarantineId: string,
  actorUserId: string,
  input: {
    action: 'REVIEW' | 'INVALIDATE';
    reviewNote?: string;
    invalidationReason?: string;
  }
): Promise<LegacyQuarantineItemRecord> {
  const qRes = await client.query(
    `SELECT *, to_jsonb(workplace_legacy_quarantine_items.*) AS snap
     FROM workplace_legacy_quarantine_items
     WHERE id = $1 AND team_id = $2
     FOR UPDATE`,
    [quarantineId, teamId]
  );
  if ((qRes.rowCount ?? 0) === 0) {
    throw new WorkplaceServiceError(404, 'QUARANTINE_ITEM_NOT_FOUND', 'Quarantine item not found in this organisation.');
  }
  const current = qRes.rows[0];
  if (current.status === 'SUPERSEDED' || current.status === 'INVALIDATED') {
    throw new WorkplaceServiceError(
      409,
      'QUARANTINE_TERMINAL',
      `Quarantine item is already ${current.status} and cannot be modified.`
    );
  }

  let updatedRow: any;
  let updatedSnap: unknown;
  let auditReason: string | null = null;

  if (input.action === 'REVIEW') {
    const upd = await client.query(
      `UPDATE workplace_legacy_quarantine_items
       SET status = 'IN_REVIEW',
           reviewed_by = $1,
           reviewed_at = NOW(),
           review_note = COALESCE($2, review_note)
       WHERE id = $3 AND team_id = $4
       RETURNING *, to_jsonb(workplace_legacy_quarantine_items.*) AS snap`,
      [actorUserId, input.reviewNote?.trim() || null, quarantineId, teamId]
    );
    updatedRow = upd.rows[0];
    updatedSnap = upd.rows[0].snap;
    auditReason = input.reviewNote?.trim() || null;
  } else {
    const invReason = String(input.invalidationReason || '').trim();
    if (!invReason) {
      throw new WorkplaceServiceError(400, 'INVALIDATION_REASON_REQUIRED', 'invalidationReason is required for INVALIDATE.');
    }
    const upd = await client.query(
      `UPDATE workplace_legacy_quarantine_items
       SET status = 'INVALIDATED',
           invalidated_by = $1,
           invalidated_at = NOW(),
           invalidation_reason = $2
       WHERE id = $3 AND team_id = $4
       RETURNING *, to_jsonb(workplace_legacy_quarantine_items.*) AS snap`,
      [actorUserId, invReason, quarantineId, teamId]
    );
    updatedRow = upd.rows[0];
    updatedSnap = upd.rows[0].snap;
    auditReason = invReason;
  }

  await insertAuditRow(client, {
    teamId,
    candidateId: String(current.candidate_id),
    quarantineId,
    actorUserId,
    actionType: wlqiActionForStatus(String(updatedRow.status)),
    beforeSnapshot: current.snap,
    afterSnapshot: updatedSnap,
    reason: auditReason,
  });

  return mapQuarantineRow(updatedRow);
}

export async function listLegacyRemediationAudit(
  client: PoolClient,
  teamId: string,
  filters: { candidateId?: string; quarantineId?: string; limit?: number } = {}
): Promise<LegacyAuditRecord[]> {
  const params: unknown[] = [teamId];
  const where: string[] = ['team_id = $1'];
  if (filters.candidateId) {
    params.push(filters.candidateId);
    where.push(`candidate_id = $${params.length}`);
  }
  if (filters.quarantineId) {
    params.push(filters.quarantineId);
    where.push(`quarantine_id = $${params.length}`);
  }
  const limit = Math.min(200, Math.max(1, Number(filters.limit || 100)));
  params.push(limit);

  const res = await client.query(
    `SELECT * FROM workplace_legacy_remediation_audit
     WHERE ${where.join(' AND ')}
     ORDER BY created_at DESC, id ASC
     LIMIT $${params.length}`,
    params
  );
  return res.rows.map(mapAuditRow);
}
