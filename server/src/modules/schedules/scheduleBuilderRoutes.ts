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

export interface ScheduleBuilderRoutesDeps {
  authenticate: RequestHandler;
  enforceTenantIsolation: RequestHandler;
  requireActiveWorkspace: RequestHandler;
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

async function ensureManagerRole(
  teamId: string,
  userId: string,
  _tokenRole: string,
  deps: ScheduleBuilderRoutesDeps
): Promise<{ allowed: boolean; role?: string; dbUnavailable?: boolean }> {
  try {
    const dbRes = await deps.primaryPool.query<{ role: string; membership_status: string }>(
      `SELECT role, membership_status FROM team_memberships WHERE team_id = $1 AND user_id = $2 LIMIT 1`,
      [teamId, userId]
    );
    const membership = dbRes.rows[0];
    if (!membership) {
      return { allowed: false };
    }

    const role = membership.role;
    const isActive = membership.membership_status === 'ACTIVE';
    return {
      allowed: isActive && (role === 'OWNER' || role === 'MANAGER'),
      role,
    };
  } catch {
    return { allowed: false, dbUnavailable: true };
  }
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
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const roleChk = await ensureManagerRole(teamId, req.user!.id, req.user!.role, deps);
      if (roleChk.dbUnavailable) {
        res.status(503).json({ error: 'Database unavailable while verifying schedule builder access.' });
        return;
      }
      if (!roleChk.allowed) {
        res.status(403).json({
          error: 'Only Organization Owners and Managers can access the Weekly Schedule Builder.',
        });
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
      const branchFilter =
        typeof req.query.branch === 'string' && req.query.branch.trim() && req.query.branch !== 'ALL'
          ? req.query.branch.trim()
          : null;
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
                      s.department, s.branch, s.location, s.rotation_pattern as "rotationPattern",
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
            }>(
              `SELECT day_of_week as "dayIndex", shift_window as "shiftWindow",
                      required_count as "requiredCount", department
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
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const roleChk = await ensureManagerRole(teamId, req.user!.id, req.user!.role, deps);
      if (roleChk.dbUnavailable) {
        res.status(503).json({ error: 'Database unavailable while verifying schedule builder access.' });
        return;
      }
      if (!roleChk.allowed) {
        res.status(403).json({ error: 'Only Organization Owners and Managers can edit staffing requirements.' });
        return;
      }

      const { weekStart, requirements, teamDefaults, memberLimits } = req.body || {};
      if (!isValidIsoDate(weekStart)) {
        res.status(400).json({ error: 'Valid weekStart (YYYY-MM-DD) is required.' });
        return;
      }

      const normalizedReqs: StaffingRequirementRule[] = [];
      if (Array.isArray(requirements)) {
        for (const r of requirements) {
          const dayIdx = Number(r?.dayIndex);
          const win = String(r?.shiftWindow || '').toUpperCase();
          const count = Number(r?.requiredCount);
          const dept = String(r?.department || 'ALL').trim() || 'ALL';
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
          });
        }
      }

      try {
        await withTenantTransaction(teamId, async (trx) => {
          if (teamDefaults && typeof teamDefaults === 'object') {
            const has = (k: string) => Object.prototype.hasOwnProperty.call(teamDefaults, k);
            const asNullableNum = (v: any) => (v === null ? null : Number(v));
            const targetDays = asNullableNum((teamDefaults as any).defaultTargetWorkingDays);
            const maxDays = asNullableNum((teamDefaults as any).defaultMaxWorkingDays);
            const hoursLimit = asNullableNum((teamDefaults as any).defaultWeeklyHoursLimit);
            const minRest = asNullableNum((teamDefaults as any).defaultMinRestHours);
            await trx
              .updateTable('teams')
              .set({
                ...(has('defaultTargetWorkingDays') && (targetDays === null || (Number.isInteger(targetDays) && targetDays >= 1 && targetDays <= 7))
                  ? { default_target_working_days: targetDays }
                  : {}),
                ...(has('defaultMaxWorkingDays') && (maxDays === null || (Number.isInteger(maxDays) && maxDays >= 1 && maxDays <= 7))
                  ? { default_max_working_days: maxDays }
                  : {}),
                ...(has('defaultWeeklyHoursLimit') && (hoursLimit === null || (Number.isFinite(hoursLimit) && hoursLimit >= 1 && hoursLimit <= 168))
                  ? { default_weekly_hours_limit: hoursLimit }
                  : {}),
                ...(has('defaultMinRestHours') && (minRest === null || (Number.isFinite(minRest) && minRest >= 0 && minRest <= 24))
                  ? { default_min_rest_hours: minRest }
                  : {}),
                updated_at: new Date(),
              })
              .where('id', '=', teamId)
              .execute();
          }

          if (Array.isArray(memberLimits)) {
            for (const ml of memberLimits) {
              if (!ml?.userId) continue;
              await trx
                .updateTable('team_memberships')
                .set({
                  ...(ml.targetWorkingDays !== undefined ? { target_working_days: ml.targetWorkingDays } : {}),
                  ...(ml.maxWorkingDays !== undefined ? { max_working_days: ml.maxWorkingDays } : {}),
                  ...(ml.targetWeeklyHours !== undefined ? { target_weekly_hours: ml.targetWeeklyHours } : {}),
                  ...(ml.maxWeeklyHours !== undefined ? { max_weekly_hours: ml.maxWeeklyHours } : {}),
                  updated_at: new Date(),
                })
                .where('team_id', '=', teamId)
                .where('user_id', '=', String(ml.userId))
                .execute();
            }
          }
        });

        await withTenantPgClient(teamId, async (client) => {
          for (const item of normalizedReqs) {
            await client.query(
              `INSERT INTO weekly_staffing_requirements
                 (id, team_id, week_start, day_of_week, shift_window, required_count, department, updated_by, updated_at)
               VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, NOW())
               ON CONFLICT (team_id, week_start, day_of_week, shift_window, department) DO UPDATE
               SET required_count = EXCLUDED.required_count,
                   updated_by = EXCLUDED.updated_by,
                   updated_at = NOW()`,
              [
                crypto.randomUUID(),
                teamId,
                weekStart,
                item.dayIndex,
                item.shiftWindow,
                item.requiredCount,
                item.department || 'ALL',
                req.user!.id,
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
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const roleChk = await ensureManagerRole(teamId, req.user!.id, req.user!.role, deps);
      if (roleChk.dbUnavailable) {
        res.status(503).json({ error: 'Database unavailable while verifying schedule builder access.' });
        return;
      }
      if (!roleChk.allowed) {
        res.status(403).json({ error: 'Only Organization Owners and Managers can publish schedules.' });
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
        ? shiftIds.map((x) => String(x))
        : null;

      let publishedRows: Array<{ id: string; userId: string | null; roleRequired: string; startTime: string }> = [];

      try {
        await withTenantTransaction(teamId, async (trx) => {
          let query = trx
            .updateTable('shifts')
            .set({ status: 'PUBLISHED', updated_at: new Date() })
            .where('team_id', '=', teamId)
            .where('status', '=', 'DRAFT')
            .where('start_time', '>=', new Date(`${weekStart}T00:00:00Z`))
            .where('start_time', '<', new Date(`${weekEndExclusive}T00:00:00Z`));

          if (explicitIds) {
            query = query.where('id', 'in', explicitIds);
          }

          const updated = await query
            .returning(['id', 'user_id', 'role_required', 'start_time'])
            .execute();

          publishedRows = updated.map((u) => ({
            id: u.id,
            userId: u.user_id,
            roleRequired: u.role_required,
            startTime: new Date(u.start_time).toISOString(),
          }));

          const idempKey = `sched_pub_${weekStart}_${publishedRows.length}_${Date.now()}`;
          await trx
            .insertInto('activity_feed')
            .values({
              id: crypto.randomUUID(),
              team_id: teamId,
              actor_id: req.user!.id,
              type: 'SCHEDULE_PUBLISHED',
              visibility: 'ALL',
              idempotency_key: idempKey,
              details: {
                weekStart,
                publishedCount: publishedRows.length,
                message: `Weekly schedule for week starting ${weekStart} published (${publishedRows.length} shift${publishedRows.length === 1 ? '' : 's'})`,
              } as any,
            })
            .execute();
        });
        await markUserWrite(req.user!.id);
      } catch {
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.' });
          return;
        }
      }

      // Sync offline shifts map cleanly
      const startMs = new Date(`${weekStart}T00:00:00Z`).getTime();
      const endMs = new Date(`${weekEndExclusive}T00:00:00Z`).getTime();
      const memShifts = deps.inMemoryShiftsByTeam.get(teamId) || [];
      let memPublishedCount = 0;
      deps.inMemoryShiftsByTeam.set(
        teamId,
        memShifts.map((s) => {
          const t = new Date(s.startTime).getTime();
          const inWeek = t >= startMs && t < endMs;
          const matchesFilter = !explicitIds || explicitIds.includes(s.id);
          if (inWeek && matchesFilter && s.status === 'DRAFT') {
            memPublishedCount++;
            return { ...s, status: 'PUBLISHED' };
          }
          return s;
        })
      );

      // Push notification to employees assigned to newly published shifts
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
            .catch(() => { });
        }
      }

      const finalCount = publishedRows.length > 0 ? publishedRows.length : memPublishedCount;
      res.json({
        success: true,
        weekStart,
        publishedCount: finalCount,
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
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const roleChk = await ensureManagerRole(teamId, req.user!.id, req.user!.role, deps);
      if (roleChk.dbUnavailable) {
        res.status(503).json({ error: 'Database unavailable while verifying schedule builder access.' });
        return;
      }
      if (!roleChk.allowed) {
        res.status(403).json({ error: 'Only Organization Owners and Managers can copy weekly schedules.' });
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
        const pool = await getDbClientForRead(req.user!.id);
        const srcRes = await withTenantPgClient(
          teamId,
          (client) =>
            client.query(
              `SELECT user_id, invited_email, role_required, department, branch, location,
                      rotation_pattern, notes, start_time, end_time, status
               FROM shifts
               WHERE team_id = $1 AND start_time >= $2::timestamptz AND start_time < $3::timestamptz
               ORDER BY start_time ASC`,
              [teamId, `${prevWeekStart}T00:00:00Z`, `${prevEndExclusive}T00:00:00Z`]
            ),
          pool
        );

        await withTenantTransaction(teamId, async (trx) => {
          const sourceList =
            srcRes.rows.length > 0
              ? srcRes.rows
              : (deps.inMemoryShiftsByTeam.get(teamId) || []).filter((ms) => {
                  const t = new Date(ms.startTime).getTime();
                  return (
                    t >= new Date(`${prevWeekStart}T00:00:00Z`).getTime() &&
                    t < new Date(`${prevEndExclusive}T00:00:00Z`).getTime()
                  );
                }).map((ms) => ({
                  user_id: ms.assignedUserId || ms.userId || null,
                  invited_email: ms.invitedEmail || null,
                  role_required: ms.roleRequired,
                  department: ms.department || 'General',
                  branch: ms.branch || null,
                  location: ms.location || null,
                  rotation_pattern: ms.rotationPattern || 'Standard',
                  notes: ms.notes || null,
                  start_time: ms.startTime,
                  end_time: ms.endTime,
                  status: ms.status,
                }));

          for (const src of sourceList) {
            const newId = crypto.randomUUID();
            const newStart = new Date(new Date(src.start_time).getTime() + deltaMs);
            const newEnd = new Date(new Date(src.end_time).getTime() + deltaMs);
            const nextStatus = src.status === 'OPEN' || !src.user_id ? 'OPEN' : 'DRAFT';
            await trx
              .insertInto('shifts')
              .values({
                id: newId,
                team_id: teamId,
                user_id: src.user_id || null,
                invited_email: src.invited_email || null,
                role_required: src.role_required,
                department: src.department,
                branch: src.branch || null,
                location: src.location || null,
                rotation_pattern: src.rotation_pattern,
                notes: src.notes || null,
                start_time: newStart,
                end_time: newEnd,
                status: nextStatus,
                updated_at: new Date(),
              })
              .execute();
            insertedShifts.push({
              id: newId,
              teamId,
              assignedUserId: src.user_id || undefined,
              invitedEmail: src.invited_email || undefined,
              roleRequired: src.role_required,
              department: src.department,
              branch: src.branch || undefined,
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
      } catch {
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.' });
          return;
        }
      }

      if (insertedShifts.length > 0) {
        const memExisting = deps.inMemoryShiftsByTeam.get(teamId) || [];
        deps.inMemoryShiftsByTeam.set(teamId, [...insertedShifts, ...memExisting]);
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
