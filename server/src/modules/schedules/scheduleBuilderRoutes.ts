import type { Express, Request, Response, RequestHandler } from 'express';
import crypto from 'crypto';
import type { Pool } from 'pg';
import { withTenantPgClient, withTenantTransaction } from '../../config/db.js';
import {
  evaluateWeeklySchedule,
  type AvailabilityRecord,
  type LeaveRecord,
  type MemberScheduleRule,
  type StaffingRequirementRule,
  type BuilderShiftInput,
} from '../shifts/conflicts.js';
import { isValidIsoDate } from '../requests/requestRoutes.js';
import {
  authorizeActiveOrgMembership,
  assertBranchAccess,
  canAccessBranch,
  constrainBranchFilter,
  filterRowsByBranch,
  toAuthorizationHttpFailure,
  type WorkplaceScope,
  MANAGER_PERMISSION_IDS,
} from '../auth/authorization.js';
import { recordAuditEvent } from '../audit/auditService.js';
import { WorkplaceServiceError, resolveWorkplaceInput } from '../workplaces/workplaceService.js';

export interface ScheduleBuilderRoutesDeps {
  authenticate: RequestHandler;
  enforceTenantIsolation: RequestHandler;
  requireActiveWorkspace: RequestHandler;
  requireOrgAccess: (opts?: {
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
    membershipId?: string;
    managerPermissionsConfigured?: boolean;
    permissions?: string[];
  }>;
  inMemoryTeams: Map<string, any>;
  inMemoryShiftsByTeam: Map<string, any[]>;
  inMemoryMembersByTeam: Map<string, any[]>;
  inMemoryTimeOffByTeam: Map<string, any[]>;
  inMemoryAvailabilityByTeamUser: Map<string, { teamId: string; userId: string; days: any[] }>;
  inMemoryStaffingReqByTeamWeek: Map<string, StaffingRequirementRule[]>;
  inMemoryActivityFeedByTeam: Map<string, any[]>;
  notificationQueue: {
    add: (name: string, data: any, opts?: any) => Promise<any>;
  };
}

function addDaysIso(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function getMondayOfCurrentWeek(): string {
  const now = new Date();
  const jsDay = now.getUTCDay();
  const diff = now.getUTCDate() - jsDay + (jsDay === 0 ? -6 : 1);
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), diff));
  return d.toISOString().slice(0, 10);
}

type TxQueryable = { query: (sql: string, params?: any[]) => Promise<any> };

type TxAuthResult =
  | { ok: true; role: 'OWNER' | 'MANAGER'; membershipId: string; scope: WorkplaceScope }
  | { ok: false; status: number; body: any };

async function authorizeProtectedMutationInTx(
  tx: TxQueryable,
  teamId: string,
  userId: string,
  opts: {
    allowedRoles: Array<'OWNER' | 'MANAGER'>;
    requiredPermissions?: string[]; // required for MANAGER; OWNER bypasses grant table but must be active owner in org
    ownerOnly?: boolean;
  }
): Promise<TxAuthResult> {
  const requiredPermissions = Array.from(
    new Set((opts.requiredPermissions || []).map((p) => String(p || '').trim()).filter(Boolean))
  );
  for (const perm of requiredPermissions) {
    if (!MANAGER_PERMISSION_IDS.has(perm)) {
      return {
        ok: false,
        status: 403,
        body: { error: 'Unknown or unsupported permission required.', code: 'PERMISSION_REQUIRED', details: { permission: perm } },
      };
    }
  }

  // Lock membership row to serialize with permission config/revocation.
  let mRes;
  try {
    mRes = await tx.query(
      `SELECT id, role, membership_status, assigned_branch, authorized_branches, manager_permissions_configured
       FROM team_memberships
       WHERE team_id = $1 AND user_id = $2
       FOR UPDATE`,
      [teamId, userId]
    );
  } catch (err: any) {
    const msg = String(err?.message || '').toLowerCase();
    if (msg.includes('manager_permissions_configured') && msg.includes('column')) {
      mRes = await tx.query(
        `SELECT id, role, membership_status, assigned_branch, authorized_branches
         FROM team_memberships
         WHERE team_id = $1 AND user_id = $2
         FOR UPDATE`,
        [teamId, userId]
      );
    } else {
      return { ok: false, status: 503, body: { error: 'Database unavailable while verifying authorisation.', code: 'DB_UNAVAILABLE' } };
    }
  }

  if ((mRes.rowCount ?? 0) === 0) {
    return { ok: false, status: 403, body: { error: 'Active organisation membership required.', code: 'MEMBERSHIP_NOT_FOUND' } };
  }
  const m = mRes.rows[0];
  const role = String(m.role || '').toUpperCase();
  const status = String(m.membership_status || '').toUpperCase();
  const membershipId = String(m.id);

  if (status !== 'ACTIVE') {
    return { ok: false, status: 403, body: { error: 'Active organisation membership required.', code: 'MEMBERSHIP_INACTIVE' } };
  }
  if (role !== 'OWNER' && role !== 'MANAGER') {
    return { ok: false, status: 403, body: { error: 'You do not have permission for this organisation action.', code: 'ROLE_FORBIDDEN' } };
  }
  if (!opts.allowedRoles.includes(role as any)) {
    return { ok: false, status: 403, body: { error: 'You do not have permission for this organisation action.', code: 'ROLE_FORBIDDEN' } };
  }

  const assignedBranch = m.assigned_branch ?? null;
  const authorizedBranchesRaw = Array.isArray(m.authorized_branches) ? m.authorized_branches : m.authorized_branches ? [m.authorized_branches] : [];
  const normalizedBranches = Array.from(
    new Set(
      [assignedBranch, ...authorizedBranchesRaw]
        .map((b: any) => String(b || '').trim())
        .filter(Boolean)
    )
  );
  const isOrgWide = role === 'OWNER' ? normalizedBranches.length === 0 : false;
  const scope: WorkplaceScope = {
    teamId,
    userId,
    membershipId,
    role: role as 'OWNER' | 'MANAGER',
    membershipStatus: status,
    assignedBranch: assignedBranch ? String(assignedBranch).trim() : null,
    authorizedBranches: normalizedBranches,
    isOrgWide,
    managerPermissionsConfigured: role === 'MANAGER' ? m.manager_permissions_configured === true : false,
    permissions: [],
  };

  if (opts.ownerOnly && role !== 'OWNER') {
    return { ok: false, status: 403, body: { error: 'Only Organization Owners can perform this action.', code: 'OWNER_ONLY' } };
  }

  if (role === 'OWNER') {
    return { ok: true, role: 'OWNER', membershipId, scope };
  }

  // MANAGER
  if (m.manager_permissions_configured !== true) {
    return {
      ok: false,
      status: 403,
      body: { error: 'Manager permissions must be configured by an Owner before protected Manager operations are allowed.', code: 'MANAGER_NOT_CONFIGURED' },
    };
  }

  if (requiredPermissions.length > 0) {
    try {
      const pRes = await tx.query(
        `SELECT permission_id FROM membership_permission_grants
         WHERE team_id = $1 AND membership_id = $2 AND permission_id = ANY($3::text[])`,
        [teamId, membershipId, requiredPermissions]
      );
      const granted = new Set((pRes.rows || []).map((r: any) => String(r.permission_id)));
      const missing = requiredPermissions.filter((p) => !granted.has(p));
      if (missing.length > 0) {
        return {
          ok: false,
          status: 403,
          body: { error: 'Required Manager permission is not granted.', code: 'PERMISSION_REQUIRED', details: { missingPermissions: missing } },
        };
      }
      scope.permissions = Array.from(granted) as string[];
    } catch {
      return { ok: false, status: 503, body: { error: 'Database unavailable while verifying manager permissions.', code: 'DB_UNAVAILABLE' } };
    }
  }

  return { ok: true, role: 'MANAGER', membershipId, scope };
}

function isBranchInScope(scope: WorkplaceScope, branch: string | null | undefined): boolean {
  return canAccessBranch(scope, branch);
}

function assertBranchesInScope(
  scope: WorkplaceScope,
  branches: Array<string | null | undefined>,
  resourceLabel: string
): { ok: true } | { ok: false; status: number; body: any } {
  for (const b of branches) {
    const denial = assertBranchAccess(scope, b, { resourceLabel });
    if (denial) {
      return { ok: false, status: denial.status, body: toAuthorizationHttpFailure(denial) };
    }
  }
  return { ok: true };
}

export function registerScheduleBuilderRoutes(
  app: Express,
  deps: ScheduleBuilderRoutesDeps
): void {
  const {
    authenticate,
    enforceTenantIsolation,
    requireActiveWorkspace,
    getDbClientForRead,
    isInMemoryFallbackAllowed,
    markUserWrite,
  } = deps;

  // -----------------------------------------------------------------
  // 1. GET /api/teams/:teamId/schedule-builder?weekStart=YYYY-MM-DD
  //    Strictly OWNER/MANAGER only — returns week shifts, rules, coverage,
  //    member weekly hour/day stats & 7-point review issues.
  // -----------------------------------------------------------------
  app.get(
    '/api/teams/:teamId/schedule-builder',
    authenticate,
    enforceTenantIsolation,
    deps.requireOrgAccess({ allowedRoles: ['OWNER', 'MANAGER'], requiredPermissions: ['SCHED.SHIFTS.VIEW'] }),
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const actorScope = (req as any).orgScope as WorkplaceScope | undefined;
      if (!actorScope) {
        res.status(503).json({ error: 'Database unavailable while verifying schedule builder access.', code: 'DB_UNAVAILABLE' });
        return;
      }

      const rawWeekStart =
        typeof req.query.weekStart === 'string' && req.query.weekStart.trim()
          ? req.query.weekStart.trim()
          : getMondayOfCurrentWeek();

      if (!isValidIsoDate(rawWeekStart)) {
        res.status(400).json({ error: 'weekStart must be a valid YYYY-MM-DD date.' });
        return;
      }

      const weekStart = rawWeekStart;
      const weekEndExclusive = addDaysIso(weekStart, 7);
      const weekEnd = addDaysIso(weekStart, 6);

      const branchFilterResult = constrainBranchFilter(
        actorScope,
        typeof req.query.branch === 'string' ? req.query.branch : null
      );
      if (!('ok' in branchFilterResult) || !branchFilterResult.ok) {
        const failure = branchFilterResult as any;
        res.status(failure.status || 403).json(toAuthorizationHttpFailure(failure));
        return;
      }
      const branchFilter = branchFilterResult.branch;
      const actorBranches = Array.isArray(actorScope.authorizedBranches) ? actorScope.authorizedBranches : [];
      const actorIsOrgWide = actorScope.isOrgWide === true;
      const deptFilter =
        typeof req.query.department === 'string' && req.query.department.trim() && req.query.department !== 'ALL'
          ? req.query.department.trim()
          : null;

      let rules: {
        defaultTargetWorkingDays: number | null;
        defaultMaxWorkingDays: number | null;
        defaultWeeklyHoursLimit: number | null;
        defaultMinRestHours: number | null;
      } = {
        defaultTargetWorkingDays: null,
        defaultMaxWorkingDays: null,
        defaultWeeklyHoursLimit: null,
        defaultMinRestHours: null,
      };
      let shifts: any[] = [];
      let members: any[] = [];
      let staffingRequirements: StaffingRequirementRule[] = [];
      const leaveByUser = new Map<string, LeaveRecord[]>();
      const availByUser = new Map<string, AvailabilityRecord[]>();
      let recentActivity: any[] = [];
      let pendingRequestsCount = 0;

      try {
        const pool = await getDbClientForRead(req.user!.id);
        const teamRes = await pool.query<{
          defaultTargetWorkingDays: number | null;
          defaultMaxWorkingDays: number | null;
          defaultWeeklyHoursLimit: number | null;
          defaultMinRestHours: number | null;
        }>(
          `SELECT default_target_working_days as "defaultTargetWorkingDays",
                  default_max_working_days as "defaultMaxWorkingDays",
                  default_weekly_hours_limit::float as "defaultWeeklyHoursLimit",
                  default_min_rest_hours::float as "defaultMinRestHours"
           FROM teams WHERE id = $1 LIMIT 1`,
          [teamId]
        );
        if (teamRes.rows[0]) {
          rules = teamRes.rows[0];
        }

        const memRes = await withTenantPgClient(
          teamId,
          (client) =>
            client.query(
              `SELECT u.id as "userId", u.id, u.name, u.email, u.skill_area as "skillArea",
                      tm.id as "membershipId", tm.role, tm.membership_status as "membershipStatus",
                      tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId",
                      tm.assigned_branch as "assignedBranch", tm.authorized_branches as "authorizedBranches",
                      COALESCE(tm.target_working_days, $2) as "targetWorkingDays",
                      COALESCE(tm.max_working_days, $3) as "maxWorkingDays",
                      COALESCE(tm.target_weekly_hours, $4)::float as "targetWeeklyHours",
                      COALESCE(tm.max_weekly_hours, $4)::float as "maxWeeklyHours"
               FROM team_memberships tm
               JOIN users u ON u.id = tm.user_id
               WHERE tm.team_id = $1 AND tm.membership_status <> 'REJECTED'
               ORDER BY u.name ASC`,
              [
                teamId,
                rules.defaultTargetWorkingDays,
                rules.defaultMaxWorkingDays,
                rules.defaultWeeklyHoursLimit,
              ]
            ),
          pool
        );
        members = memRes.rows;

        const shiftRes = await withTenantPgClient(
          teamId,
          (client) =>
            client.query(
              `SELECT s.id, s.team_id as "teamId", s.role_required as "roleRequired",
                      s.department, s.branch, s.workplace_id as "workplaceId", s.location, s.rotation_pattern as "rotationPattern",
                      s.notes, s.start_time as "startTime", s.end_time as "endTime", s.status,
                      COALESCE(s.needs_coverage, false) as "needsCoverage",
                      COALESCE(s.conflict_flag, false) as "conflictFlag",
                      s.conflict_reason as "conflictReason",
                      s.user_id as "assignedUserId", tm.id as "assignedMembershipId",
                      tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId",
                      s.invited_email as "invitedEmail",
                      COALESCE(u.name, inv.full_name, s.invited_email, 'Unassigned (Open)') as "assignedStaffName"
               FROM shifts s
               LEFT JOIN users u ON u.id = s.user_id
               LEFT JOIN team_memberships tm ON tm.user_id = s.user_id AND tm.team_id = s.team_id
               LEFT JOIN LATERAL (
                 SELECT ti.full_name FROM team_invitations ti
                 WHERE ti.team_id = s.team_id AND s.invited_email IS NOT NULL AND LOWER(ti.email) = LOWER(s.invited_email)
                 ORDER BY ti.created_at DESC LIMIT 1
               ) inv ON TRUE
               WHERE s.team_id = $1
                 AND s.start_time >= $2::timestamptz
                 AND s.start_time < $3::timestamptz
                 AND ($4::text IS NULL OR s.branch = $4::text)
                 AND ($5::text IS NULL OR s.department = $5::text)
               ORDER BY s.start_time ASC`,
              [teamId, `${weekStart}T00:00:00Z`, `${weekEndExclusive}T00:00:00Z`, branchFilter, deptFilter]
            ),
          pool
        );
        shifts = shiftRes.rows.map((r) => ({
          ...r,
          startTime: new Date(r.startTime).toISOString(),
          endTime: new Date(r.endTime).toISOString(),
        }));

        const reqRes = await withTenantPgClient(
          teamId,
          (client) =>
            client.query<{
              dayIndex: number;
              shiftWindow: 'MORNING' | 'EVENING' | 'NIGHT';
              requiredCount: number;
              department: string;
              branch: string | null;
              workplaceId: string | null;
            }>(
              `SELECT day_of_week as "dayIndex", shift_window as "shiftWindow",
                      required_count as "requiredCount", department,
                      branch, workplace_id as "workplaceId"
               FROM weekly_staffing_requirements
               WHERE team_id = $1 AND week_start = $2::date
                 AND ($3::text IS NULL OR department = 'ALL' OR department = $3::text)
               ORDER BY day_of_week ASC`,
              [teamId, weekStart, deptFilter]
            ),
          pool
        );
        staffingRequirements = reqRes.rows;

        const leaveRes = await withTenantPgClient(
          teamId,
          (client) =>
            client.query<LeaveRecord & { userId: string }>(
              `SELECT tor.user_id as "userId", u.name as "staffName",
                      tor.start_date::text as "startDate", tor.end_date::text as "endDate",
                      COALESCE(tor.is_partial_day, false) as "isPartialDay",
                      tor.start_time as "startTime", tor.end_time as "endTime", tor.status
               FROM time_off_requests tor
               JOIN users u ON u.id = tor.user_id
               WHERE tor.team_id = $1 AND tor.status = 'APPROVED'
                 AND tor.end_date >= $2::date AND tor.start_date <= $3::date`,
              [teamId, weekStart, weekEnd]
            ),
          pool
        );
        for (const lv of leaveRes.rows) {
          const arr = leaveByUser.get(lv.userId) || [];
          arr.push(lv);
          leaveByUser.set(lv.userId, arr);
        }

        const availRes = await withTenantPgClient(
          teamId,
          (client) =>
            client.query<AvailabilityRecord & { userId: string }>(
              `SELECT user_id as "userId", day_of_week as "dayIndex", is_available as "isAvailable",
                      preferred_window as "preferredWindow", start_time as "startTime", end_time as "endTime",
                      effective_from::text as "effectiveFrom", effective_to::text as "effectiveTo"
               FROM staff_availability WHERE team_id = $1`,
              [teamId]
            ),
          pool
        );
        for (const av of availRes.rows) {
          const arr = availByUser.get(av.userId) || [];
          arr.push(av);
          availByUser.set(av.userId, arr);
        }

        const pendingRes = await withTenantPgClient(
          teamId,
          (client) =>
            client.query<{ c: string }>(
              `SELECT (
                 (SELECT COUNT(*) FROM availability_change_requests WHERE team_id = $1 AND status IN ('PENDING', 'CLARIFICATION_REQUESTED')) +
                 (SELECT COUNT(*) FROM time_off_requests WHERE team_id = $1 AND (status IN ('PENDING', 'CLARIFICATION_REQUESTED') OR cancellation_status = 'REQUESTED')) +
                 (SELECT COUNT(*) FROM absence_reports WHERE team_id = $1 AND status <> 'RESOLVED')
               )::text as c`,
              [teamId]
            ),
          pool
        );
        pendingRequestsCount = parseInt(pendingRes.rows[0]?.c || '0', 10) || 0;

        const actRes = await withTenantPgClient(
          teamId,
          (client) =>
            client.query(
              `SELECT id, type, details, created_at as "createdAt"
               FROM activity_feed WHERE team_id = $1
               ORDER BY created_at DESC LIMIT 8`,
              [teamId]
            ),
          pool
        );
        recentActivity = actRes.rows.map((a) => ({
          id: a.id,
          type: a.type,
          message: a.details?.message || a.type,
          createdAt: a.createdAt,
        }));
      } catch {
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.' });
          return;
        }
      }

      // Offline fallback hydration if DB yielded empty collections
      if (members.length === 0) {
        const offTeam = deps.inMemoryTeams.get(teamId);
        if (offTeam?.scheduleRules) {
          rules = { ...rules, ...offTeam.scheduleRules };
        }
        members = (deps.inMemoryMembersByTeam.get(teamId) || [])
          .filter((m) => m.membershipStatus !== 'REJECTED')
          .map((m) => ({
            ...m,
            userId: m.userId || m.id,
            targetWorkingDays: m.targetWorkingDays ?? rules.defaultTargetWorkingDays,
            maxWorkingDays: m.maxWorkingDays ?? rules.defaultMaxWorkingDays,
            targetWeeklyHours: m.targetWeeklyHours ?? rules.defaultWeeklyHoursLimit,
            maxWeeklyHours: m.maxWeeklyHours ?? rules.defaultWeeklyHoursLimit,
          }));
      }

      if (shifts.length === 0) {
        const startMs = new Date(`${weekStart}T00:00:00Z`).getTime();
        const endMs = new Date(`${weekEndExclusive}T00:00:00Z`).getTime();
        shifts = (deps.inMemoryShiftsByTeam.get(teamId) || []).filter((s) => {
          const t = new Date(s.startTime).getTime();
          if (t < startMs || t >= endMs) return false;
          if (branchFilter && s.branch !== branchFilter) return false;
          if (deptFilter && s.department !== deptFilter) return false;
          return true;
        });
      }

      if (staffingRequirements.length === 0) {
        staffingRequirements = deps.inMemoryStaffingReqByTeamWeek.get(`${teamId}::${weekStart}`) || [];
      }
      if (leaveByUser.size === 0) {
        for (const lv of deps.inMemoryTimeOffByTeam.get(teamId) || []) {
          if (lv.status === 'APPROVED') {
            const arr = leaveByUser.get(lv.userId) || [];
            arr.push(lv);
            leaveByUser.set(lv.userId, arr);
          }
        }
      }
      if (availByUser.size === 0) {
        for (const entry of deps.inMemoryAvailabilityByTeamUser.values()) {
          if (entry.teamId === teamId) {
            availByUser.set(entry.userId, entry.days || []);
          }
        }
      }

      const memberRules: MemberScheduleRule[] = members.map((m) => {
        const resolveNum = (v: any): number | null => {
          if (v === null || v === undefined) return null;
          const n = Number(v);
          return Number.isFinite(n) ? n : null;
        };
        return {
          userId: m.userId || m.id,
          staffName: m.name,
          rotaEmployeeId: m.rotaEmployeeId,
          targetWorkingDays: (resolveNum(m.targetWorkingDays) ?? resolveNum(rules.defaultTargetWorkingDays) ?? 0) as any,
          maxWorkingDays: (resolveNum(m.maxWorkingDays) ?? resolveNum(rules.defaultMaxWorkingDays)) as any,
          targetWeeklyHours: (resolveNum(m.targetWeeklyHours) ?? resolveNum(rules.defaultWeeklyHoursLimit) ?? 0) as any,
          maxWeeklyHours: (resolveNum(m.maxWeeklyHours) ?? resolveNum(rules.defaultWeeklyHoursLimit)) as any,
        };
      });

      if (!actorIsOrgWide) {
        const allowed = new Set(actorBranches.map((b: string) => b.toLowerCase()));
        shifts = shifts.filter((s: any) => {
          const br = String(s.branch || s.assignedBranch || '').trim().toLowerCase();
          return br ? allowed.has(br) : false;
        });
        members = members.filter((m: any) => {
          const branches = Array.isArray(m.authorizedBranches) ? m.authorizedBranches : [];
          const assigned = m.assignedBranch ? [m.assignedBranch] : [];
          const all = [...branches, ...assigned].map((b: any) => String(b || '').trim().toLowerCase()).filter(Boolean);
          return all.length === 0 ? false : all.some((b: string) => allowed.has(b));
        });
        const memberIdSet = new Set(members.map((m: any) => m.id));
        for (const k of Array.from(leaveByUser.keys())) { if (!memberIdSet.has(k)) leaveByUser.delete(k); }
        for (const k of Array.from(availByUser.keys())) { if (!memberIdSet.has(k)) availByUser.delete(k); }
      }

      const builderShifts: BuilderShiftInput[] = shifts.map((s) => ({
        id: s.id,
        assignedUserId: s.assignedUserId || s.userId,
        userId: s.userId || s.assignedUserId,
        invitedEmail: s.invitedEmail,
        assignedStaffName: s.assignedStaffName || 'Unassigned (Open)',
        roleRequired: s.roleRequired,
        department: s.department,
        startTime: s.startTime,
        endTime: s.endTime,
        status: s.status,
        needsCoverage: Boolean(s.needsCoverage),
        conflictFlag: Boolean(s.conflictFlag),
      }));

      const evalRes = evaluateWeeklySchedule({
        weekStart,
        shifts: builderShifts,
        members: memberRules,
        staffingRequirements,
        leaveRequestsByUser: leaveByUser,
        availabilityByUser: availByUser,
        minRestHours: rules.defaultMinRestHours ?? undefined,
      });

      const draftCount = shifts.filter((s) => s.status === 'DRAFT').length;
      const publishedCount = shifts.filter((s) => s.status === 'PUBLISHED').length;
      const openCount = shifts.filter((s) => s.status === 'OPEN' || !(s.assignedUserId || s.userId)).length;
      const totalHours = Math.round(
        evalRes.memberStats.reduce((sum, ms) => sum + ms.scheduledHours, 0) * 10
      ) / 10;

      res.json({
        weekStart,
        weekEnd,
        rules,
        staffingRequirements,
        shifts,
        members,
        memberStats: evalRes.memberStats,
        coverageByDayWindow: evalRes.coverageByDayWindow,
        windowTotals: evalRes.windowTotals,
        issues: evalRes.issues,
        readyToPublish: evalRes.issues.filter((i) => i.severity === 'ERROR').length === 0,
        recentActivity,
        pendingRequestsCount,
        counts: {
          activeTeamMembers: members.length,
          totalShifts: shifts.length,
          draftShifts: draftCount,
          publishedShifts: publishedCount,
          openShifts: openCount,
          filledShifts: shifts.length - openCount,
          totalHours,
          issuesCount: evalRes.issues.length,
        },
      });
    }
  );

  // -----------------------------------------------------------------
  // 2. PUT /api/teams/:teamId/schedule-builder/requirements
  //    Save daily staffing requirements and/or org/employee working limits.
  // -----------------------------------------------------------------
  app.put(
    '/api/teams/:teamId/schedule-builder/requirements',
    authenticate,
    enforceTenantIsolation,
    requireActiveWorkspace,
    deps.requireOrgAccess({ allowedRoles: ['OWNER', 'MANAGER'] }),
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const actor = (req as any).orgScope as WorkplaceScope | undefined;
      if (!actor) {
        res.status(503).json({ error: 'Database unavailable while verifying schedule builder access.', code: 'DB_UNAVAILABLE' });
        return;
      }

      const { weekStart, requirements, teamDefaults, memberLimits } = req.body || {};
      if (!isValidIsoDate(weekStart)) {
        res.status(400).json({ error: 'Valid weekStart (YYYY-MM-DD) is required.' });
        return;
      }

      const hasTeamDefaults = teamDefaults !== undefined && teamDefaults !== null;
      const hasMemberLimits = Array.isArray(memberLimits) && memberLimits.length > 0;
      const hasRequirements = Array.isArray(requirements) && requirements.length > 0;

      // Validate and normalize staffing requirements up front (no DB writes).
      const normalizedReqs: Array<StaffingRequirementRule & { branch?: string | null; workplaceId?: string | null }> = [];
      if (Array.isArray(requirements)) {
        for (const r of requirements) {
          const dayIdx = Number(r?.dayIndex);
          const win = String(r?.shiftWindow || '').toUpperCase();
          const count = Number(r?.requiredCount);
          const dept = String(r?.department || 'ALL').trim() || 'ALL';
          const branchRaw = (r as any)?.branch;
          const branch = typeof branchRaw === 'string' && branchRaw.trim() ? branchRaw.trim() : null;
          const wpIdRaw = (r as any)?.workplaceId;
          const workplaceId = typeof wpIdRaw === 'string' && wpIdRaw.trim() ? wpIdRaw.trim() : null;
          if (
            !Number.isInteger(dayIdx) ||
            dayIdx < 0 ||
            dayIdx > 6 ||
            !['MORNING', 'EVENING', 'NIGHT'].includes(win) ||
            !Number.isInteger(count) ||
            count < 0 ||
            count > 500
          ) {
            res.status(400).json({ error: 'Invalid staffing requirement entry.' });
            return;
          }
          normalizedReqs.push({
            dayIndex: dayIdx,
            shiftWindow: win as 'MORNING' | 'EVENING' | 'NIGHT',
            requiredCount: count,
            department: dept,
            ...(branch ? { branch } : {}),
            ...(workplaceId ? { workplaceId } : {}),
          });
        }
      }

      // Category authority checks before any DB mutation.
      // Team defaults and weekly staffing requirements are organisation-wide in the current model
      // and must remain Owner-only. Member limits are workplace-scoped and may use SCHED.SHIFTS.EDIT.
      if ((hasTeamDefaults || hasRequirements) && actor.role !== 'OWNER') {
        res.status(403).json({
          error: hasTeamDefaults
            ? 'Only Organization Owners can change organisation-wide team defaults.'
            : 'Only Organization Owners can change organisation-wide weekly staffing requirements.',
          code: 'OWNER_ONLY',
        });
        return;
      }

      const needsSchedEdit = hasMemberLimits;
      if (needsSchedEdit && actor.role === 'MANAGER') {
        // Pre-check for clearer error; authoritative check is revalidated in tx.
        if (actor.managerPermissionsConfigured !== true) {
          res.status(403).json({ error: 'Manager permissions must be configured by an Owner before protected Manager operations are allowed.', code: 'MANAGER_NOT_CONFIGURED' });
          return;
        }
        if (!Array.isArray((actor as any).permissions) || !(actor as any).permissions.includes('SCHED.SHIFTS.EDIT')) {
          res.status(403).json({ error: 'Required Manager permission is not granted.', code: 'PERMISSION_REQUIRED', details: { missingPermissions: ['SCHED.SHIFTS.EDIT'] } });
          return;
        }
      }

      // Validate memberLimits shape before tx.
      const normalizedMemberLimits: Array<{
        userId: string;
        targetWorkingDays?: number | null;
        maxWorkingDays?: number | null;
        targetWeeklyHours?: number | null;
        maxWeeklyHours?: number | null;
      }> = [];
      if (Array.isArray(memberLimits)) {
        for (const ml of memberLimits) {
          const userId = String(ml?.userId || '').trim();
          if (!userId) continue;
          normalizedMemberLimits.push({
            userId,
            ...(ml.targetWorkingDays !== undefined ? { targetWorkingDays: ml.targetWorkingDays === null ? null : Number(ml.targetWorkingDays) } : {}),
            ...(ml.maxWorkingDays !== undefined ? { maxWorkingDays: ml.maxWorkingDays === null ? null : Number(ml.maxWorkingDays) } : {}),
            ...(ml.targetWeeklyHours !== undefined ? { targetWeeklyHours: ml.targetWeeklyHours === null ? null : Number(ml.targetWeeklyHours) } : {}),
            ...(ml.maxWeeklyHours !== undefined ? { maxWeeklyHours: ml.maxWeeklyHours === null ? null : Number(ml.maxWeeklyHours) } : {}),
          });
        }
      }

      try {
        await withTenantPgClient(teamId, async (client) => {
          // Atomic tx-aware authorization.
          if (actor.role === 'OWNER') {
            const ownerAuth = await authorizeProtectedMutationInTx(client, teamId, req.user!.id, {
              allowedRoles: ['OWNER', 'MANAGER'],
            });
            if (!ownerAuth.ok) throw Object.assign(new Error('AUTHZ_FAIL'), { authz: ownerAuth });
          } else {
            // MANAGER: member limits may use SCHED.SHIFTS.EDIT; team defaults and weekly staffing
            // requirements are organisation-wide in the current model and remain Owner-only.
            const requiredPermissions = needsSchedEdit ? ['SCHED.SHIFTS.EDIT'] : [];
            const mgrAuth = await authorizeProtectedMutationInTx(client, teamId, req.user!.id, {
              allowedRoles: ['OWNER', 'MANAGER'],
              requiredPermissions,
            });
            if (!mgrAuth.ok) throw Object.assign(new Error('AUTHZ_FAIL'), { authz: mgrAuth });

            if (hasTeamDefaults || hasRequirements) {
              throw Object.assign(new Error('AUTHZ_FAIL'), {
                authz: {
                  ok: false,
                  status: 403,
                  body: {
                    error: hasTeamDefaults
                      ? 'Only Organization Owners can change organisation-wide team defaults.'
                      : 'Only Organization Owners can change organisation-wide weekly staffing requirements.',
                    code: 'OWNER_ONLY',
                  },
                },
              });
            }

            // Member limits: verify each target member is in same org and within manager workplace authority.
            for (const ml of normalizedMemberLimits) {
              const memRes = await client.query(
                `SELECT user_id, membership_status, assigned_branch, authorized_branches
                 FROM team_memberships
                 WHERE team_id = $1 AND user_id = $2
                 LIMIT 1`,
                [teamId, ml.userId]
              );
              if ((memRes.rowCount ?? 0) === 0) {
                throw Object.assign(new Error('AUTHZ_FAIL'), {
                  authz: { ok: false, status: 403, body: { error: 'Target member does not belong to the requested organisation.', code: 'RESOURCE_ORG_MISMATCH' } },
                });
              }
              const target = memRes.rows[0];
              if (String(target.membership_status || '').toUpperCase() !== 'ACTIVE') {
                throw Object.assign(new Error('AUTHZ_FAIL'), {
                  authz: { ok: false, status: 403, body: { error: 'Target member membership is not active.', code: 'MEMBERSHIP_INACTIVE' } },
                });
              }
              const targetAssigned = target.assigned_branch ? String(target.assigned_branch).trim() : '';
              const targetAuth = Array.isArray(target.authorized_branches) ? target.authorized_branches : [];
              const targetBranches = Array.from(new Set([targetAssigned, ...targetAuth.map((b: any) => String(b || '').trim())].filter(Boolean)));
              if (targetBranches.length === 0) {
                throw Object.assign(new Error('AUTHZ_FAIL'), {
                  authz: { ok: false, status: 403, body: { error: 'Target member workplace scope is missing or unverifiable.', code: 'WORKPLACE_SCOPE_UNVERIFIABLE' } },
                });
              }
              for (const b of targetBranches) {
                const denial = assertBranchAccess(mgrAuth.scope, b, { resourceLabel: 'target member workplace' });
                if (denial) throw Object.assign(new Error('AUTHZ_FAIL'), { authz: { ok: false, status: denial.status, body: toAuthorizationHttpFailure(denial) } });
              }
            }

            // Weekly staffing requirements are organisation-wide in the current model and Owner-only.
            // Any manager request reaching this point with requirements is rejected above.
          }

          // Apply team defaults (Owner only, validated above)
          if (hasTeamDefaults && typeof teamDefaults === 'object') {
            const has = (k: string) => Object.prototype.hasOwnProperty.call(teamDefaults, k);
            const asNullableNum = (v: any) => (v === null ? null : Number(v));
            const targetDays = asNullableNum((teamDefaults as any).defaultTargetWorkingDays);
            const maxDays = asNullableNum((teamDefaults as any).defaultMaxWorkingDays);
            const hoursLimit = asNullableNum((teamDefaults as any).defaultWeeklyHoursLimit);
            const minRest = asNullableNum((teamDefaults as any).defaultMinRestHours);
            const sets: string[] = [];
            const vals: any[] = [];
            let idx = 1;
            if (has('defaultTargetWorkingDays') && (targetDays === null || (Number.isInteger(targetDays) && targetDays >= 1 && targetDays <= 7))) { sets.push(`default_target_working_days = $${idx++}`); vals.push(targetDays); }
            if (has('defaultMaxWorkingDays') && (maxDays === null || (Number.isInteger(maxDays) && maxDays >= 1 && maxDays <= 7))) { sets.push(`default_max_working_days = $${idx++}`); vals.push(maxDays); }
            if (has('defaultWeeklyHoursLimit') && (hoursLimit === null || (Number.isFinite(hoursLimit) && hoursLimit >= 1 && hoursLimit <= 168))) { sets.push(`default_weekly_hours_limit = $${idx++}`); vals.push(hoursLimit); }
            if (has('defaultMinRestHours') && (minRest === null || (Number.isFinite(minRest) && minRest >= 0 && minRest <= 24))) { sets.push(`default_min_rest_hours = $${idx++}`); vals.push(minRest); }
            if (sets.length > 0) {
              sets.push(`updated_at = NOW()`);
              vals.push(teamId);
              await client.query(`UPDATE teams SET ${sets.join(', ')} WHERE id = $${idx}`, vals);
            }
          }

          // Apply member limits
          for (const ml of normalizedMemberLimits) {
            const sets: string[] = [];
            const vals: any[] = [];
            let idx = 1;
            if (ml.targetWorkingDays !== undefined) { sets.push(`target_working_days = $${idx++}`); vals.push(ml.targetWorkingDays); }
            if (ml.maxWorkingDays !== undefined) { sets.push(`max_working_days = $${idx++}`); vals.push(ml.maxWorkingDays); }
            if (ml.targetWeeklyHours !== undefined) { sets.push(`target_weekly_hours = $${idx++}`); vals.push(ml.targetWeeklyHours); }
            if (ml.maxWeeklyHours !== undefined) { sets.push(`max_weekly_hours = $${idx++}`); vals.push(ml.maxWeeklyHours); }
            if (sets.length === 0) continue;
            sets.push(`updated_at = NOW()`);
            vals.push(teamId, ml.userId);
            const upd = await client.query(
              `UPDATE team_memberships SET ${sets.join(', ')} WHERE team_id = $${idx++} AND user_id = $${idx} RETURNING user_id`,
              vals
            );
            if ((upd.rowCount ?? 0) === 0) {
              throw Object.assign(new Error('AUTHZ_FAIL'), {
                authz: { ok: false, status: 403, body: { error: 'Target member does not belong to the requested organisation.', code: 'RESOURCE_ORG_MISMATCH' } },
              });
            }
          }

          // Apply staffing requirements in the SAME transaction with canonical workplace_id dual-write.
          for (const item of normalizedReqs) {
            const resolvedWp = await resolveWorkplaceInput(
              client,
              teamId,
              { workplaceId: item.workplaceId ?? null, branch: item.branch ?? null },
              { requireActive: true }
            );
            item.workplaceId = resolvedWp.workplaceId;
            item.branch = resolvedWp.branchName;

            let savedRowId: string | null = null;
            if (resolvedWp.workplaceId) {
              const upRes = await client.query<{ id: string }>(
                `INSERT INTO weekly_staffing_requirements
                   (id, team_id, week_start, day_of_week, shift_window, required_count, department, branch, workplace_id, updated_by, updated_at)
                 VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10, NOW())
                 ON CONFLICT (team_id, workplace_id, week_start, day_of_week, shift_window, department) WHERE workplace_id IS NOT NULL DO UPDATE
                 SET required_count = EXCLUDED.required_count,
                     branch = EXCLUDED.branch,
                     updated_by = EXCLUDED.updated_by,
                     updated_at = NOW()
                 RETURNING id`,
                [
                  crypto.randomUUID(),
                  teamId,
                  weekStart,
                  item.dayIndex,
                  item.shiftWindow,
                  item.requiredCount,
                  item.department || 'ALL',
                  resolvedWp.branchName,
                  resolvedWp.workplaceId,
                  req.user!.id,
                ]
              );
              savedRowId = upRes.rows[0]?.id ?? null;
            } else {
              const upRes = await client.query<{ id: string }>(
                `INSERT INTO weekly_staffing_requirements
                   (id, team_id, week_start, day_of_week, shift_window, required_count, department, branch, workplace_id, updated_by, updated_at)
                 VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, NULL, $9, NOW())
                 ON CONFLICT (team_id, week_start, day_of_week, shift_window, department) WHERE workplace_id IS NULL DO UPDATE
                 SET required_count = EXCLUDED.required_count,
                     branch = EXCLUDED.branch,
                     updated_by = EXCLUDED.updated_by,
                     updated_at = NOW()
                 RETURNING id`,
                [
                  crypto.randomUUID(),
                  teamId,
                  weekStart,
                  item.dayIndex,
                  item.shiftWindow,
                  item.requiredCount,
                  item.department || 'ALL',
                  resolvedWp.branchName,
                  req.user!.id,
                ]
              );
              savedRowId = upRes.rows[0]?.id ?? null;
            }

            await recordAuditEvent(client, {
              teamId,
              eventType: 'STAFFING_REQUIREMENT_UPDATED',
              visibility: 'ADMIN_ONLY',
              actorUserId: req.user!.id,
              actorMembershipId: actor.membershipId ?? null,
              actorRole: actor.role,
              workplaceId: resolvedWp.workplaceId,
              workplaceName: resolvedWp.branchName,
              resourceType: 'weekly_staffing_requirement',
              resourceId: savedRowId,
              outcome: 'SUCCESS',
              after: {
                weekStart,
                dayIndex: item.dayIndex,
                shiftWindow: item.shiftWindow,
                department: item.department || 'ALL',
                requiredCount: item.requiredCount,
                workplaceId: resolvedWp.workplaceId,
                branch: resolvedWp.branchName,
              },
              correlationId: (req.headers['x-correlation-id'] as string) || null,
              requestId: (req as any).requestId || null,
            });
          }
        });
        await markUserWrite(req.user!.id);
      } catch (err: any) {
        if (err?.authz) {
          res.status(err.authz.status || 403).json(err.authz.body);
          return;
        }
        if (err instanceof WorkplaceServiceError) {
          res.status(err.status).json({
            error: err.message,
            code: err.code,
            ...(err.details ? { details: err.details } : {}),
          });
          return;
        }
        // DB failure - fail closed, no in-memory success fallback.
        console.error('PUT schedule-builder/requirements failed:', err?.message || err);
        res.status(503).json({ error: 'Database unavailable.', code: 'DB_UNAVAILABLE' });
        return;
      }

      if (normalizedReqs.length > 0) {
        deps.inMemoryStaffingReqByTeamWeek.set(`${teamId}::${weekStart}`, normalizedReqs);
      }

      res.json({ success: true, weekStart, requirements: normalizedReqs });
    }
  );

  // -----------------------------------------------------------------
  // 3. POST /api/teams/:teamId/schedule-builder/publish
  //    Explicitly confirms & publishes DRAFT shifts in target week without
  //    removing or silently modifying existing PUBLISHED shifts.
  // -----------------------------------------------------------------
  app.post(
    '/api/teams/:teamId/schedule-builder/publish',
    authenticate,
    enforceTenantIsolation,
    requireActiveWorkspace,
    deps.requireOrgAccess({ allowedRoles: ['OWNER', 'MANAGER'], requiredPermissions: ['SCHED.PUBLISH'] }),
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const actor = (req as any).orgScope as WorkplaceScope | undefined;
      if (!actor) {
        res.status(503).json({ error: 'Database unavailable while verifying schedule builder access.', code: 'DB_UNAVAILABLE' });
        return;
      }

      const { weekStart, confirmed, shiftIds } = req.body || {};
      if (!isValidIsoDate(weekStart)) {
        res.status(400).json({ error: 'Valid weekStart (YYYY-MM-DD) is required.' });
        return;
      }
      if (confirmed !== true) {
        res.status(400).json({ error: 'Explicit confirmation (confirmed: true) is required before publishing.' });
        return;
      }

      const weekEndExclusive = addDaysIso(weekStart, 7);
      const explicitIds = Array.isArray(shiftIds) && shiftIds.length > 0
        ? Array.from(new Set(shiftIds.map((x) => String(x).trim()).filter(Boolean)))
        : null;

      let publishedRows: Array<{ id: string; userId: string | null; roleRequired: string; startTime: string }> = [];

      try {
        await withTenantPgClient(teamId, async (client) => {
          const authz = await authorizeProtectedMutationInTx(client, teamId, req.user!.id, {
            allowedRoles: ['OWNER', 'MANAGER'],
            requiredPermissions: ['SCHED.PUBLISH'],
          });
          if (!authz.ok) throw Object.assign(new Error('AUTHZ_FAIL'), { authz });

          // Resolve affected draft shifts in same tx and lock rows.
          let affectedRes;
          if (explicitIds) {
            affectedRes = await client.query(
              `SELECT id, team_id, user_id, role_required, start_time, status, branch
               FROM shifts
               WHERE team_id = $1
                 AND id = ANY($2::text[])
                 AND start_time >= $3::timestamptz
                 AND start_time < $4::timestamptz
               FOR UPDATE`,
              [teamId, explicitIds, `${weekStart}T00:00:00Z`, `${weekEndExclusive}T00:00:00Z`]
            );
            // Every explicitly requested ID must exist, belong to org, be in week, be DRAFT, and be in scope.
            const byId = new Map<string, any>((affectedRes.rows || []).map((r: any) => [String(r.id), r]));
            for (const id of explicitIds) {
              const row = byId.get(id);
              if (!row) {
                throw Object.assign(new Error('AUTHZ_FAIL'), {
                  authz: { ok: false, status: 404, body: { error: 'One or more selected shifts could not be found in the requested organisation/week.', code: 'SHIFT_NOT_FOUND' } },
                });
              }
              if (String(row.team_id) !== teamId) {
                throw Object.assign(new Error('AUTHZ_FAIL'), {
                  authz: { ok: false, status: 403, body: { error: 'Resource does not belong to the requested organisation.', code: 'RESOURCE_ORG_MISMATCH' } },
                });
              }
              if (String(row.status).toUpperCase() !== 'DRAFT') {
                throw Object.assign(new Error('AUTHZ_FAIL'), {
                  authz: { ok: false, status: 409, body: { error: 'One or more selected shifts are no longer eligible for publishing.', code: 'SHIFT_NOT_ELIGIBLE' } },
                });
              }
              const denial = assertBranchAccess(authz.scope, row.branch, { resourceLabel: 'shift' });
              if (denial) throw Object.assign(new Error('AUTHZ_FAIL'), { authz: { ok: false, status: denial.status, body: toAuthorizationHttpFailure(denial) } });
            }
          } else {
            affectedRes = await client.query(
              `SELECT id, team_id, user_id, role_required, start_time, status, branch
               FROM shifts
               WHERE team_id = $1
                 AND status = 'DRAFT'
                 AND start_time >= $2::timestamptz
                 AND start_time < $3::timestamptz
               FOR UPDATE`,
              [teamId, `${weekStart}T00:00:00Z`, `${weekEndExclusive}T00:00:00Z`]
            );
            for (const row of affectedRes.rows || []) {
              const denial = assertBranchAccess(authz.scope, row.branch, { resourceLabel: 'shift' });
              if (denial) throw Object.assign(new Error('AUTHZ_FAIL'), { authz: { ok: false, status: denial.status, body: toAuthorizationHttpFailure(denial) } });
            }
          }

          const affectedRows = (affectedRes.rows || []).filter((r: any) => String(r.status).toUpperCase() === 'DRAFT');
          // No partial publish: if explicit IDs were requested, affectedRows must match all of them.
          if (explicitIds && affectedRows.length !== explicitIds.length) {
            throw Object.assign(new Error('AUTHZ_FAIL'), {
              authz: { ok: false, status: 409, body: { error: 'One or more selected shifts are no longer eligible for publishing.', code: 'SHIFT_NOT_ELIGIBLE' } },
            });
          }

          if (affectedRows.length > 0) {
            const ids = affectedRows.map((r: any) => String(r.id));
            const upd = await client.query(
              `UPDATE shifts
               SET status = 'PUBLISHED', updated_at = NOW()
               WHERE team_id = $1 AND id = ANY($2::text[]) AND status = 'DRAFT'
               RETURNING id, user_id, role_required, start_time`,
              [teamId, ids]
            );
            publishedRows = (upd.rows || []).map((u: any) => ({
              id: String(u.id),
              userId: u.user_id ? String(u.user_id) : null,
              roleRequired: String(u.role_required || ''),
              startTime: new Date(u.start_time).toISOString(),
            }));
            if (publishedRows.length !== ids.length) {
              throw Object.assign(new Error('AUTHZ_FAIL'), {
                authz: { ok: false, status: 409, body: { error: 'Schedule publish could not be completed atomically because shift state changed.', code: 'SHIFT_NOT_ELIGIBLE' } },
              });
            }
          } else {
            publishedRows = [];
          }

          const idempKey = `sched_pub_${weekStart}_${publishedRows.length}_${Date.now()}`;
          await client.query(
            `INSERT INTO activity_feed (id, team_id, actor_id, type, visibility, idempotency_key, details)
             VALUES ($1, $2, $3, 'SCHEDULE_PUBLISHED', 'ALL', $4, $5::jsonb)`,
            [
              crypto.randomUUID(),
              teamId,
              req.user!.id,
              idempKey,
              JSON.stringify({
                weekStart,
                publishedCount: publishedRows.length,
                message: `Weekly schedule for week starting ${weekStart} published (${publishedRows.length} shift${publishedRows.length === 1 ? '' : 's'})`,
              }),
            ]
          );
        });
        await markUserWrite(req.user!.id);
      } catch (err: any) {
        if (err?.authz) {
          res.status(err.authz.status || 403).json(err.authz.body);
          return;
        }
        console.error('POST schedule-builder/publish failed:', err?.message || err);
        res.status(503).json({ error: 'Database unavailable.', code: 'DB_UNAVAILABLE' });
        return;
      }

      // Push notification to employees assigned to newly published shifts (post-commit).
      const notifiedUsers = new Set<string>();
      for (const r of publishedRows) {
        if (r.userId && !notifiedUsers.has(r.userId)) {
          notifiedUsers.add(r.userId);
          void deps.notificationQueue
            .add('SHIFT_PUBLISHED', {
              teamId,
              targetUserId: r.userId,
              title: 'Schedule Published',
              body: `Your shifts for week starting ${weekStart} have been published.`,
              eventType: 'SHIFT_PUBLISHED',
              data: { weekStart, shiftId: r.id },
            })
            .catch(() => {});
        }
      }

      res.json({
        success: true,
        weekStart,
        publishedCount: publishedRows.length,
      });
    }
  );

  // -----------------------------------------------------------------
  // 4. POST /api/teams/:teamId/schedule-builder/copy-previous
  //    Copies shifts from previousWeekStart into targetWeekStart as DRAFT
  //    (never alters existing shifts in targetWeekStart).
  // -----------------------------------------------------------------
  app.post(
    '/api/teams/:teamId/schedule-builder/copy-previous',
    authenticate,
    enforceTenantIsolation,
    requireActiveWorkspace,
    deps.requireOrgAccess({ allowedRoles: ['OWNER', 'MANAGER'], requiredPermissions: ['SCHED.SHIFTS.CREATE'] }),
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const actor = (req as any).orgScope as WorkplaceScope | undefined;
      if (!actor) {
        res.status(503).json({ error: 'Database unavailable while verifying schedule builder access.', code: 'DB_UNAVAILABLE' });
        return;
      }

      const { targetWeekStart, sourceWeekStart } = req.body || {};
      if (!isValidIsoDate(targetWeekStart)) {
        res.status(400).json({ error: 'Valid targetWeekStart (YYYY-MM-DD) is required.' });
        return;
      }
      const prevWeekStart = isValidIsoDate(sourceWeekStart)
        ? sourceWeekStart
        : addDaysIso(targetWeekStart, -7);
      const prevEndExclusive = addDaysIso(prevWeekStart, 7);
      const dayDelta = Math.round(
        (new Date(`${targetWeekStart}T00:00:00Z`).getTime() -
          new Date(`${prevWeekStart}T00:00:00Z`).getTime()) /
          86400000
      );
      const deltaMs = dayDelta * 86400000;

      const insertedShifts: any[] = [];

      try {
        await withTenantPgClient(teamId, async (client) => {
          const authz = await authorizeProtectedMutationInTx(client, teamId, req.user!.id, {
            allowedRoles: ['OWNER', 'MANAGER'],
            requiredPermissions: ['SCHED.SHIFTS.CREATE'],
          });
          if (!authz.ok) throw Object.assign(new Error('AUTHZ_FAIL'), { authz });

          const srcRes = await client.query(
            `SELECT id, team_id, user_id, invited_email, role_required, department, branch, workplace_id, location,
                    rotation_pattern, notes, start_time, end_time, status
             FROM shifts
             WHERE team_id = $1 AND start_time >= $2::timestamptz AND start_time < $3::timestamptz
             ORDER BY start_time ASC`,
            [teamId, `${prevWeekStart}T00:00:00Z`, `${prevEndExclusive}T00:00:00Z`]
          );

          const sourceList = srcRes.rows || [];
          const resolvedTargets: Array<{ workplaceId: string | null; branchName: string | null }> = [];
          // Verify every source shift is in-org, within actor workplace authority, and targets an active workplace.
          for (const src of sourceList) {
            if (String(src.team_id) !== teamId) {
              throw Object.assign(new Error('AUTHZ_FAIL'), {
                authz: { ok: false, status: 403, body: { error: 'Resource does not belong to the requested organisation.', code: 'RESOURCE_ORG_MISMATCH' } },
              });
            }
            const denial = assertBranchAccess(authz.scope, src.branch, { resourceLabel: 'source shift' });
            if (denial) throw Object.assign(new Error('AUTHZ_FAIL'), { authz: { ok: false, status: denial.status, body: toAuthorizationHttpFailure(denial) } });

            const resolvedWp = await resolveWorkplaceInput(
              client,
              teamId,
              {
                workplaceId: src.workplace_id ? String(src.workplace_id) : null,
                branch: src.workplace_id ? null : (src.branch ? String(src.branch) : null),
              },
              { requireActive: true }
            );
            const targetDenial = assertBranchAccess(authz.scope, resolvedWp.branchName, { resourceLabel: 'target shift workplace' });
            if (targetDenial) throw Object.assign(new Error('AUTHZ_FAIL'), { authz: { ok: false, status: targetDenial.status, body: toAuthorizationHttpFailure(targetDenial) } });

            resolvedTargets.push({
              workplaceId: resolvedWp.workplaceId,
              branchName: resolvedWp.branchName,
            });
          }

          // Insert copies only after all source shifts are authorized and active-workplace verified (atomic, no partial copy).
          for (let i = 0; i < sourceList.length; i++) {
            const src = sourceList[i];
            const targetWp = resolvedTargets[i];
            const newId = crypto.randomUUID();
            const newStart = new Date(new Date(src.start_time).getTime() + deltaMs);
            const newEnd = new Date(new Date(src.end_time).getTime() + deltaMs);
            const nextStatus = String(src.status).toUpperCase() === 'OPEN' || !src.user_id ? 'OPEN' : 'DRAFT';

            await client.query(
              `INSERT INTO shifts
                 (id, team_id, user_id, invited_email, role_required, department, branch, workplace_id, location, rotation_pattern, notes, start_time, end_time, status, updated_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW())`,
              [
                newId,
                teamId,
                src.user_id || null,
                src.invited_email || null,
                src.role_required,
                src.department,
                targetWp.branchName,
                targetWp.workplaceId,
                src.location || null,
                src.rotation_pattern,
                src.notes || null,
                newStart.toISOString(),
                newEnd.toISOString(),
                nextStatus,
              ]
            );

            await recordAuditEvent(client, {
              teamId,
              eventType: src.user_id ? 'SHIFT_ASSIGNED' : 'SHIFT_CREATED',
              visibility: 'PERSONAL_AND_ADMIN',
              actorUserId: req.user!.id,
              actorMembershipId: authz.scope.membershipId ?? null,
              actorRole: authz.scope.role,
              subjectUserId: src.user_id || null,
              workplaceId: targetWp.workplaceId,
              workplaceName: targetWp.branchName,
              shiftId: newId,
              resourceType: 'shift',
              resourceId: newId,
              outcome: 'SUCCESS',
              after: {
                userId: src.user_id || null,
                roleRequired: src.role_required,
                department: src.department,
                branch: targetWp.branchName,
                workplaceId: targetWp.workplaceId,
                startTime: newStart.toISOString(),
                endTime: newEnd.toISOString(),
                status: nextStatus,
              },
              metadata: {
                copiedFromShiftId: src.id,
                sourceWeekStart: prevWeekStart,
                targetWeekStart,
              },
              correlationId: (req.headers['x-correlation-id'] as string) || null,
              requestId: (req as any).requestId || null,
              idempotencyKey: `shift_copied:${newId}`,
            });

            insertedShifts.push({
              id: newId,
              teamId,
              assignedUserId: src.user_id || undefined,
              invitedEmail: src.invited_email || undefined,
              roleRequired: src.role_required,
              department: src.department,
              branch: targetWp.branchName || undefined,
              workplaceId: targetWp.workplaceId,
              location: src.location || undefined,
              rotationPattern: src.rotation_pattern,
              notes: src.notes || undefined,
              startTime: newStart.toISOString(),
              endTime: newEnd.toISOString(),
              status: nextStatus,
            });
          }
        });
        await markUserWrite(req.user!.id);
      } catch (err: any) {
        if (err?.authz) {
          res.status(err.authz.status || 403).json(err.authz.body);
          return;
        }
        if (err instanceof WorkplaceServiceError) {
          res.status(err.status).json({
            error: err.message,
            code: err.code,
            ...(err.details ? { details: err.details } : {}),
          });
          return;
        }
        console.error('POST schedule-builder/copy-previous failed:', err?.message || err);
        res.status(503).json({ error: 'Database unavailable.', code: 'DB_UNAVAILABLE' });
        return;
      }

      res.status(201).json({
        success: true,
        copiedCount: insertedShifts.length,
        targetWeekStart,
        shifts: insertedShifts,
      });
    }
  );
}
