import type { Pool } from 'pg';

export type OrgRole = 'OWNER' | 'MANAGER' | 'STAFF';
export type MembershipStatus = 'ACTIVE' | 'PENDING' | 'REJECTED' | string;

export const MANAGER_PERMISSION_CATALOGUE = [
  { id: 'ORG.MEMBERS.VIEW', name: 'View team members', ownerOnly: false, delegable: true },
  { id: 'ORG.MEMBERS.MANAGE_PROFILES', name: 'Manage member profiles', ownerOnly: false, delegable: true },
  { id: 'ORG.MEMBERS.INVITE', name: 'Invite members', ownerOnly: false, delegable: true },
  { id: 'ORG.MEMBERS.MANAGE_INVITES', name: 'Manage invitations', ownerOnly: false, delegable: true },
  { id: 'ORG.MEMBERS.REVIEW_JOIN_REQUESTS', name: 'Review join requests', ownerOnly: false, delegable: true },
  { id: 'ORG.MEMBERS.MANAGE_LIFECYCLE', name: 'Manage member lifecycle', ownerOnly: true, delegable: false },
  { id: 'ORG.WORKPLACES.VIEW', name: 'View workplaces', ownerOnly: false, delegable: true },
  { id: 'ORG.WORKPLACES.MANAGE', name: 'Manage workplaces', ownerOnly: true, delegable: false },
  { id: 'SCHED.SHIFTS.VIEW', name: 'View schedules/shifts', ownerOnly: false, delegable: true },
  { id: 'SCHED.SHIFTS.CREATE', name: 'Create shifts', ownerOnly: false, delegable: true },
  { id: 'SCHED.SHIFTS.EDIT', name: 'Edit shifts', ownerOnly: false, delegable: true },
  { id: 'SCHED.SHIFTS.ASSIGN', name: 'Assign/unassign/reassign shifts', ownerOnly: false, delegable: true },
  { id: 'SCHED.SHIFTS.DELETE', name: 'Delete/cancel shifts', ownerOnly: false, delegable: true },
  { id: 'SCHED.PUBLISH', name: 'Publish schedules', ownerOnly: false, delegable: true },
  { id: 'REQ.AVAILABILITY.REVIEW', name: 'Review availability requests', ownerOnly: false, delegable: true },
  { id: 'REQ.TIMEOFF.REVIEW', name: 'Review time-off requests', ownerOnly: false, delegable: true },
  { id: 'REQ.SWAP.REVIEW', name: 'Review swap requests', ownerOnly: false, delegable: true },
  { id: 'ATTENDANCE.VIEW', name: 'View attendance/time entries', ownerOnly: false, delegable: true },
  { id: 'ATTENDANCE.MANAGE', name: 'Manage attendance/time entries', ownerOnly: false, delegable: true },
  { id: 'DISPUTES.VIEW', name: 'View disputes', ownerOnly: false, delegable: true },
  { id: 'DISPUTES.REVIEW', name: 'Review disputes', ownerOnly: false, delegable: true },
  { id: 'REPORTS.VIEW', name: 'View reports', ownerOnly: false, delegable: true },
  { id: 'REPORTS.EXPORT', name: 'Export reports/history', ownerOnly: false, delegable: true },
  { id: 'ORG.SETTINGS.VIEW', name: 'View organisation settings', ownerOnly: false, delegable: true },
  { id: 'ORG.SETTINGS.MANAGE', name: 'Manage organisation operational settings', ownerOnly: true, delegable: false },
  { id: 'ORG.PERMISSIONS.MANAGE', name: 'Manage manager permissions', ownerOnly: true, delegable: false },
  { id: 'ORG.OWNERSHIP.MANAGE', name: 'Manage ownership/billing/critical governance', ownerOnly: true, delegable: false },
] as const;

export type ManagerPermissionId = typeof MANAGER_PERMISSION_CATALOGUE[number]['id'];
export const MANAGER_PERMISSION_IDS = new Set<string>(MANAGER_PERMISSION_CATALOGUE.map(p => p.id));
export const OWNER_ONLY_PERMISSION_IDS = new Set<string>(MANAGER_PERMISSION_CATALOGUE.filter(p => p.ownerOnly).map(p => p.id));

export function isKnownPermissionId(id: string): id is ManagerPermissionId {
  return MANAGER_PERMISSION_IDS.has(id);
}

export interface OrgMembershipRecord {
  teamId: string;
  userId: string;
  membershipId?: string;
  role: OrgRole;
  membershipStatus: MembershipStatus;
  assignedBranch: string | null;
  authorizedBranches: string[] | null;
  managerPermissionsConfigured?: boolean;
}

export interface WorkplaceScope {
  teamId: string;
  userId: string;
  membershipId?: string;
  role: OrgRole;
  membershipStatus: MembershipStatus;
  assignedBranch: string | null;
  authorizedBranches: string[];
  isOrgWide: boolean;
  managerPermissionsConfigured: boolean;
  permissions: string[];
}

export interface AuthorizationFailure {
  ok: false;
  status: number;
  error: string;
  code:
    | 'AUTH_REQUIRED'
    | 'TENANT_MISMATCH'
    | 'MEMBERSHIP_NOT_FOUND'
    | 'MEMBERSHIP_INACTIVE'
    | 'ROLE_FORBIDDEN'
    | 'PERMISSION_REQUIRED'
    | 'MANAGER_NOT_CONFIGURED'
    | 'WORKPLACE_SCOPE_UNVERIFIABLE'
    | 'WORKPLACE_FORBIDDEN'
    | 'RESOURCE_ORG_MISMATCH'
    | 'RESOURCE_NOT_FOUND'
    | 'DB_UNAVAILABLE';
  details?: Record<string, unknown>;
}

export interface AuthorizationSuccess<T = OrgMembershipRecord> {
  ok: true;
  value: T;
}

export type AuthorizationResult<T = OrgMembershipRecord> = AuthorizationSuccess<T> | AuthorizationFailure;

function toRole(value: unknown): OrgRole | null {
  const r = String(value || '').toUpperCase();
  if (r === 'OWNER' || r === 'MANAGER' || r === 'STAFF') return r;
  return null;
}

function toMembershipStatus(value: unknown): string {
  return String(value || '').toUpperCase().trim();
}

export function normalizeBranchList(assignedBranch?: string | null, authorizedBranches?: string[] | null): string[] {
  const values = [...(Array.isArray(authorizedBranches) ? authorizedBranches : []), assignedBranch];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const clean = value.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export function isOrgWideWorkplaceScope(
  role: OrgRole | string | null | undefined,
  normalizedBranches: string[],
  raw?: { assignedBranch?: string | null; authorizedBranches?: string[] | null }
): boolean {
  const r = String(role || '').toUpperCase();
  if (r === 'OWNER') return normalizedBranches.length === 0;
  // PD-3.0-007/PD-3.0-011: MANAGER must never silently get unrestricted access from missing/ambiguous scope.
  // Explicit org-wide manager scope is not representable in current interim schema; therefore MANAGER is never org-wide here.
  if (r === 'MANAGER') return false;
  return false;
}

export function toWorkplaceScope(m: OrgMembershipRecord): WorkplaceScope {
  const authorizedBranches = normalizeBranchList(m.assignedBranch, m.authorizedBranches);
  const isOrgWide = isOrgWideWorkplaceScope(m.role, authorizedBranches, { assignedBranch: m.assignedBranch, authorizedBranches: m.authorizedBranches });
  return {
    teamId: m.teamId,
    userId: m.userId,
    membershipId: m.membershipId,
    role: m.role,
    membershipStatus: toMembershipStatus(m.membershipStatus),
    assignedBranch: m.assignedBranch ?? null,
    authorizedBranches,
    isOrgWide,
    managerPermissionsConfigured: m.role === 'MANAGER' ? m.managerPermissionsConfigured === true : false,
    permissions: [],
  };
}

function dbUnavailable(err: unknown): AuthorizationFailure {
  const msg = err instanceof Error ? err.message : String(err || 'unknown');
  return { ok: false, status: 503, error: 'Database unavailable while verifying organization authorization.', code: 'DB_UNAVAILABLE', details: { reason: msg } };
}

async function loadManagerPermissions(pool: Pick<Pool, 'query'>, teamId: string, membershipId: string): Promise<string[]> {
  try {
    const r = await pool.query(
      `SELECT permission_id FROM membership_permission_grants WHERE team_id = $1 AND membership_id = $2`,
      [teamId, membershipId]
    );
    return (r.rows || []).map((row: any) => String(row.permission_id || '')).filter((id: string) => MANAGER_PERMISSION_IDS.has(id));
  } catch (err: any) {
    // If table doesn't exist yet in some environments, fail closed for manager permission checks by throwing.
    throw err;
  }
}

export async function resolveOrgMembership(
  pool: Pick<Pool, 'query'>,
  teamId: string,
  userId: string
): Promise<AuthorizationResult<OrgMembershipRecord>> {
  try {
    // Try selecting manager_permissions_configured; fall back if column missing (pre-migration DB).
    let r: any;
    try {
      r = await pool.query(
        `SELECT id, team_id, user_id, role, membership_status, assigned_branch, authorized_branches, manager_permissions_configured
         FROM team_memberships
         WHERE team_id = $1 AND user_id = $2
         LIMIT 1`,
        [teamId, userId]
      );
    } catch (e: any) {
      const msg = String(e?.message || '').toLowerCase();
      if (msg.includes('manager_permissions_configured') && msg.includes('column')) {
        r = await pool.query(
          `SELECT id, team_id, user_id, role, membership_status, assigned_branch, authorized_branches
           FROM team_memberships
           WHERE team_id = $1 AND user_id = $2
           LIMIT 1`,
          [teamId, userId]
        );
      } else {
        throw e;
      }
    }
    if ((r.rowCount ?? 0) === 0) {
      return { ok: false, status: 403, error: 'Active organisation membership required.', code: 'MEMBERSHIP_NOT_FOUND' };
    }
    const row = r.rows[0];
    const role = toRole(row.role);
    if (!role) {
      return { ok: false, status: 403, error: 'Membership role is invalid.', code: 'ROLE_FORBIDDEN' };
    }
    const membershipStatus = toMembershipStatus(row.membership_status);
    return {
      ok: true,
      value: {
        teamId: String(row.team_id),
        userId: String(row.user_id),
        membershipId: row.id ? String(row.id) : undefined,
        role,
        membershipStatus,
        assignedBranch: row.assigned_branch ?? null,
        authorizedBranches: Array.isArray(row.authorized_branches) ? row.authorized_branches : (row.authorized_branches ?? null),
        managerPermissionsConfigured: row.manager_permissions_configured === true,
      },
    };
  } catch (err: any) {
    if (err?.code === '22P02') {
      return { ok: false, status: 403, error: 'Active organisation membership required.', code: 'MEMBERSHIP_NOT_FOUND' };
    }
    return dbUnavailable(err);
  }
}

export interface AuthorizeOrgAccessOpts {
  allowedRoles?: OrgRole[];
  requiredPermissions?: string[];
  requiredAnyPermissions?: string[];
  requireManagerConfigured?: boolean;
}

export async function authorizeActiveOrgMembership(
  pool: Pick<Pool, 'query'>,
  teamId: string,
  userId: string,
  opts?: AuthorizeOrgAccessOpts
): Promise<AuthorizationResult<WorkplaceScope>> {
  const membership = await resolveOrgMembership(pool, teamId, userId);
  if (!membership.ok) return membership;
  const m = membership.value;
  if (m.membershipStatus !== 'ACTIVE') {
    return { ok: false, status: 403, error: 'Active organisation membership required.', code: 'MEMBERSHIP_INACTIVE', details: { membershipStatus: m.membershipStatus } };
  }
  if (opts?.allowedRoles && opts.allowedRoles.length > 0 && !opts.allowedRoles.includes(m.role)) {
    return { ok: false, status: 403, error: 'You do not have permission for this organisation action.', code: 'ROLE_FORBIDDEN', details: { role: m.role, allowedRoles: opts.allowedRoles } };
  }

  const scope = toWorkplaceScope(m);
  const requiredPermissions = Array.from(new Set((opts?.requiredPermissions || []).map(p => String(p || '').trim()).filter(Boolean)));
  const requiredAnyPermissions = Array.from(new Set((opts?.requiredAnyPermissions || []).map(p => String(p || '').trim()).filter(Boolean)));
  const managerRoleGatedProtected = m.role === 'MANAGER' && Array.isArray(opts?.allowedRoles) && opts!.allowedRoles.length > 0 && !opts!.allowedRoles.includes('STAFF');
  const needsManagerConfig = m.role === 'MANAGER' && (opts?.requireManagerConfigured === true || requiredPermissions.length > 0 || requiredAnyPermissions.length > 0 || managerRoleGatedProtected);

  if (m.role === 'MANAGER') {
    // Load permissions from DB only when needed to satisfy PD-3.0-012 for protected checks; for manager we load when configured or required.
    if (needsManagerConfig || m.managerPermissionsConfigured) {
      try {
        scope.permissions = m.membershipId ? await loadManagerPermissions(pool, teamId, m.membershipId) : [];
      } catch (err) {
        return dbUnavailable(err);
      }
    }
  }

  const allRequired = [...requiredPermissions, ...requiredAnyPermissions];
  if (allRequired.length > 0) {
    for (const perm of allRequired) {
      if (!MANAGER_PERMISSION_IDS.has(perm)) {
        return { ok: false, status: 403, error: 'Unknown or unsupported permission required.', code: 'PERMISSION_REQUIRED', details: { permission: perm } };
      }
    }
    if (m.role === 'OWNER') {
      scope.permissions = Array.from(new Set(allRequired));
      return { ok: true, value: scope };
    }
    if (m.role !== 'MANAGER') {
      return { ok: false, status: 403, error: 'You do not have permission for this organisation action.', code: 'PERMISSION_REQUIRED', details: { requiredPermissions, requiredAnyPermissions, role: m.role } };
    }
    if (!m.managerPermissionsConfigured) {
      return { ok: false, status: 403, error: 'Manager permissions must be configured by an Owner before protected Manager operations are allowed.', code: 'MANAGER_NOT_CONFIGURED', details: { requiredPermissions, requiredAnyPermissions } };
    }
    const missing = requiredPermissions.filter(p => !scope.permissions.includes(p));
    const anyOk = requiredAnyPermissions.length === 0 || requiredAnyPermissions.some(p => scope.permissions.includes(p));
    if (missing.length > 0 || !anyOk) {
      return { ok: false, status: 403, error: 'Required Manager permission is not granted.', code: 'PERMISSION_REQUIRED', details: { missingPermissions: missing, requiredAnyPermissions: requiredAnyPermissions.length ? requiredAnyPermissions : undefined } };
    }
  } else if (needsManagerConfig && !m.managerPermissionsConfigured) {
    return { ok: false, status: 403, error: 'Manager permissions must be configured by an Owner before protected Manager operations are allowed.', code: 'MANAGER_NOT_CONFIGURED' };
  }

  return { ok: true, value: scope };
}

export function canAccessBranch(scope: WorkplaceScope, branch: string | null | undefined): boolean {
  if (scope.membershipStatus !== 'ACTIVE') return false;
  const clean = typeof branch === 'string' ? branch.trim() : '';
  if (scope.isOrgWide) return true;
  if (!clean) return false;
  if (scope.authorizedBranches.length === 0) return false;
  const key = clean.toLowerCase();
  return scope.authorizedBranches.some((b) => b.toLowerCase() === key);
}

export function assertBranchAccess(
  scope: WorkplaceScope,
  branch: string | null | undefined,
  opts?: { resourceLabel?: string }
): AuthorizationFailure | null {
  if (canAccessBranch(scope, branch)) return null;
  const clean = typeof branch === 'string' ? branch.trim() : '';
  return {
    ok: false,
    status: 403,
    error: clean
      ? `You do not have workplace access to this ${opts?.resourceLabel || 'resource'}.`
      : `Workplace scope is missing or unverifiable for this ${opts?.resourceLabel || 'resource'}.`,
    code: clean ? 'WORKPLACE_FORBIDDEN' : 'WORKPLACE_SCOPE_UNVERIFIABLE',
  };
}

export function constrainBranchFilter(
  scope: WorkplaceScope,
  requestedBranch: string | null | undefined
): { ok: true; branch: string | null } | AuthorizationFailure {
  const clean = typeof requestedBranch === 'string' ? requestedBranch.trim() : '';
  const normalized = !clean || clean.toUpperCase() === 'ALL' ? null : clean;
  if (!normalized) {
    return { ok: true, branch: null };
  }
  const denied = assertBranchAccess(scope, normalized, { resourceLabel: 'workplace filter' });
  if (denied) return denied;
  return { ok: true, branch: normalized };
}

export function filterRowsByBranch<T>(
  scope: WorkplaceScope,
  rows: T[],
  getBranch: (row: T) => string | null | undefined
): T[] {
  if (scope.isOrgWide) return rows;
  return rows.filter((row) => canAccessBranch(scope, getBranch(row)));
}

export function authorizeResourceInOrg(
  scope: WorkplaceScope,
  resourceTeamId: string | null | undefined
): AuthorizationFailure | null {
  const clean = String(resourceTeamId || '').trim();
  if (!clean || clean !== scope.teamId) {
    return {
      ok: false,
      status: 403,
      error: 'Resource does not belong to the requested organisation.',
      code: 'RESOURCE_ORG_MISMATCH',
    };
  }
  return null;
}

export function toAuthorizationHttpFailure(failure: AuthorizationFailure) {
  return {
    error: failure.error,
    code: failure.code,
    ...(failure.details ? { details: failure.details } : {}),
  };
}

export function isOwnerOnlyPermission(permissionId: string): boolean {
  return OWNER_ONLY_PERMISSION_IDS.has(permissionId);
}
