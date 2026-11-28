/**
 * Rota Conflict, Fatigue, Leave & Availability Compliance Engine
 *
 * Checks before publishing/assigning/swapping a shift:
 * 1. Overlap conflict (double-booked in the same time window)
 * 2. Rest / Fatigue guardrail (only when organisation configures min rest hours)
 * 3. Weekly hours cap (only when organisation configures max weekly hours)
 * 4. Approved Time-Off / Leave conflict
 * 5. Staff Weekly Availability & Preferred Shift Window
 *
 * Rota does not invent universal scheduling/employment thresholds. Organisation
 * configuration is the source of truth; unconfigured rules are not enforced.
 */

export interface ExistingShiftRecord {
  id: string;
  assignedUserId?: string;
  userId?: string;
  invitedEmail?: string;
  assignedStaffName: string;
  startTime: string;
  endTime: string;
}

export interface LeaveRecord {
  userId?: string;
  staffName: string;
  startDate: string; // YYYY-MM-DD
  endDate: string;
  isPartialDay?: boolean;
  startTime?: string | null; // HH:MM
  endTime?: string | null;   // HH:MM
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CLARIFICATION_REQUESTED' | 'WITHDRAWN' | 'CANCELLED';
}

export interface AvailabilityRecord {
  dayIndex: number; // 0=Mon..6=Sun
  dayName?: string;
  isAvailable: boolean;
  preferredWindow: 'ALL' | 'MORNING' | 'AFTERNOON' | 'EVENING' | 'NIGHT' | 'CUSTOM';
  startTime?: string | null; // HH:MM
  endTime?: string | null;   // HH:MM
  effectiveFrom?: string | null; // YYYY-MM-DD
  effectiveTo?: string | null;   // YYYY-MM-DD
  customStartHour?: number;
  customEndHour?: number;
}

export interface ConflictAlert {
  type: 'OVERLAP' | 'FATIGUE' | 'OVERTIME' | 'LEAVE' | 'AVAILABILITY' | 'EXCESSIVE_DAYS' | 'INSUFFICIENT_STAFFING';
  severity: 'ERROR' | 'WARNING';
  message: string;
}

export interface MemberScheduleRule {
  userId: string;
  staffName: string;
  rotaEmployeeId?: string | null;
  targetWorkingDays: number | null;
  maxWorkingDays: number | null;
  targetWeeklyHours: number | null;
  maxWeeklyHours: number | null;
}

export interface StaffingRequirementRule {
  dayIndex: number; // 0=Mon..6=Sun
  shiftWindow: 'MORNING' | 'EVENING' | 'NIGHT';
  requiredCount: number;
  department?: string;
}

export interface BuilderShiftInput {
  id: string;
  assignedUserId?: string | null;
  userId?: string | null;
  invitedEmail?: string | null;
  assignedStaffName: string;
  roleRequired: string;
  department?: string;
  startTime: string;
  endTime: string;
  status: string;
  needsCoverage?: boolean;
  conflictFlag?: boolean;
}

export interface MemberWeeklyStats {
  userId: string;
  staffName: string;
  scheduledHours: number;
  workingDaysCount: number;
  workingDayIndices: number[];
  targetWorkingDays: number | null;
  maxWorkingDays: number | null;
  targetWeeklyHours: number | null;
  maxWeeklyHours: number | null;
  exceedsWorkingDays: boolean;
  exceedsWeeklyHours: boolean;
}

export interface WindowCoverageSummary {
  dayIndex: number;
  shiftWindow: 'MORNING' | 'EVENING' | 'NIGHT';
  required: number;
  assigned: number;
  open: number;
  shortfall: number;
}

export interface WeeklyReviewIssue {
  id: string;
  category:
    | 'INSUFFICIENT_STAFFING'
    | 'LEAVE'
    | 'AVAILABILITY'
    | 'EXCESSIVE_DAYS'
    | 'WEEKLY_HOURS'
    | 'OVERLAP'
    | 'FATIGUE'
    | 'COVERAGE_NEEDED';
  severity: 'ERROR' | 'WARNING';
  title: string;
  message: string;
  shiftId?: string;
  userId?: string;
  dayIndex?: number;
}

export function classifyShiftWindow(startTimeIso: string): 'MORNING' | 'EVENING' | 'NIGHT' {
  const dt = new Date(startTimeIso);
  if (isNaN(dt.getTime())) return 'MORNING';
  const hr = dt.getUTCHours();
  if (hr >= 5 && hr < 14) return 'MORNING';
  if (hr >= 14 && hr < 22) return 'EVENING';
  return 'NIGHT';
}

export const MIN_REST_HOURS = 11;
export const WEEKLY_OVERTIME_CAP_HOURS = 40;

const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export function jsDayToMondayIndex(jsDay: number): number {
  return jsDay === 0 ? 6 : jsDay - 1;
}

export function parseTimeToMinutes(hhmm?: string | null): number | null {
  if (!hhmm || typeof hhmm !== 'string') return null;
  const match = hhmm.trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!match) return null;
  return parseInt(match[1], 10) * 60 + parseInt(match[2], 10);
}

export function getShiftWindow(startHour: number): 'MORNING' | 'AFTERNOON' | 'EVENING' | 'NIGHT' {
  if (startHour >= 6 && startHour < 14) return 'MORNING';
  if (startHour >= 14 && startHour < 22) return 'EVENING';
  return 'NIGHT';
}

export function doesShiftOverlapTimeOff(
  shift: { startTime: string; endTime: string },
  leave: {
    startDate: string;
    endDate: string;
    isPartialDay?: boolean;
    startTime?: string | null;
    endTime?: string | null;
  }
): boolean {
  const sDate = new Date(shift.startTime);
  const eDate = new Date(shift.endTime);
  if (isNaN(sDate.getTime()) || isNaN(eDate.getTime())) return false;

  const shiftDateStr = sDate.toISOString().split('T')[0];
  if (shiftDateStr < leave.startDate || shiftDateStr > leave.endDate) {
    return false;
  }

  if (!leave.isPartialDay) return true;

  const lStartMin = parseTimeToMinutes(leave.startTime);
  const lEndMin = parseTimeToMinutes(leave.endTime);
  if (lStartMin === null || lEndMin === null) return true;

  const sMin = sDate.getUTCHours() * 60 + sDate.getUTCMinutes();
  const eRawMin = eDate.getUTCHours() * 60 + eDate.getUTCMinutes();
  const eMin = eRawMin <= sMin ? eRawMin + 24 * 60 : eRawMin;
  return sMin < lEndMin && eMin > lStartMin;
}

export function doesShiftConflictWithAvailability(
  shift: { startTime: string; endTime: string },
  rules: AvailabilityRecord[]
): { conflicts: boolean; reason?: string } {
  const sDate = new Date(shift.startTime);
  const eDate = new Date(shift.endTime);
  if (isNaN(sDate.getTime()) || isNaN(eDate.getTime()) || rules.length === 0) {
    return { conflicts: false };
  }

  const shiftDateStr = sDate.toISOString().split('T')[0];
  const monDayIndex = jsDayToMondayIndex(sDate.getUTCDay());
  const rule = rules.find((a) => a.dayIndex === monDayIndex);
  if (!rule) return { conflicts: false };

  if (rule.effectiveFrom && shiftDateStr < rule.effectiveFrom) return { conflicts: false };
  if (rule.effectiveTo && shiftDateStr > rule.effectiveTo) return { conflicts: false };

  const dayLabel = rule.dayName || DAY_NAMES[monDayIndex];
  const startMin = sDate.getUTCHours() * 60 + sDate.getUTCMinutes();
  const endRaw = eDate.getUTCHours() * 60 + eDate.getUTCMinutes();
  const endMin = endRaw <= startMin ? endRaw + 24 * 60 : endRaw;

  const rStartMin = parseTimeToMinutes(rule.startTime);
  const rEndMin = parseTimeToMinutes(rule.endTime);

  if (!rule.isAvailable) {
    // If specific unavailable time range is set (e.g. unavailable Tuesday evenings 17:00-23:00)
    if (rStartMin !== null && rEndMin !== null && rEndMin > rStartMin) {
      if (startMin < rEndMin && endMin > rStartMin) {
        return {
          conflicts: true,
          reason: `Unavailable on ${dayLabel} (${rule.startTime}–${rule.endTime}).`,
        };
      }
      return { conflicts: false };
    }
    if (rule.preferredWindow && rule.preferredWindow !== 'ALL' && rule.preferredWindow !== 'CUSTOM') {
      const shiftWin = getShiftWindow(sDate.getUTCHours());
      const matchesAfternoon = rule.preferredWindow === 'AFTERNOON' && startMin >= 12 * 60 && startMin < 18 * 60;
      if (shiftWin === rule.preferredWindow || matchesAfternoon) {
        return {
          conflicts: true,
          reason: `Unavailable on ${dayLabel} (${rule.preferredWindow.toLowerCase()}).`,
        };
      }
      return { conflicts: false };
    }
    return { conflicts: true, reason: `Unavailable on ${dayLabel}.` };
  }

  if (rule.preferredWindow === 'CUSTOM') {
    const allowedStart =
      rStartMin !== null ? rStartMin : rule.customStartHour !== undefined ? rule.customStartHour * 60 : null;
    const allowedEnd =
      rEndMin !== null ? rEndMin : rule.customEndHour !== undefined ? rule.customEndHour * 60 : null;
    if (allowedStart !== null && allowedEnd !== null && (startMin < allowedStart || endMin > allowedEnd)) {
      const lbl =
        rule.startTime && rule.endTime
          ? `${rule.startTime}–${rule.endTime}`
          : `${String(Math.floor(allowedStart / 60)).padStart(2, '0')}:00–${String(Math.floor(allowedEnd / 60)).padStart(2, '0')}:00`;
      return { conflicts: true, reason: `Outside approved ${dayLabel} availability (${lbl}).` };
    }
  } else if (rule.preferredWindow !== 'ALL') {
    const shiftWindow = getShiftWindow(sDate.getUTCHours());
    const matchesAfternoon = rule.preferredWindow === 'AFTERNOON' && startMin >= 12 * 60 && startMin < 18 * 60;
    if (rule.preferredWindow === 'AFTERNOON') {
      if (!matchesAfternoon) {
        return { conflicts: true, reason: `Approved for ${dayLabel} AFTERNOON shifts.` };
      }
    } else if (shiftWindow !== rule.preferredWindow) {
      return { conflicts: true, reason: `Prefers ${rule.preferredWindow} shifts on ${dayLabel}.` };
    }
  }

  return { conflicts: false };
}

function matchesShiftCandidateIdentity(
  candidate: { assignedUserId?: string; invitedEmail?: string; assignedStaffName: string },
  record: ExistingShiftRecord
): boolean {
  const candUserId = candidate.assignedUserId?.trim();
  const candEmail = candidate.invitedEmail?.trim().toLowerCase();
  const recUserId = (record.assignedUserId || record.userId)?.trim();
  const recEmail = record.invitedEmail?.trim().toLowerCase();

  // If either side has a stable user ID or invitation email, match strictly by identity (never fall back to display name).
  if (candUserId || recUserId) {
    return Boolean(candUserId && recUserId && candUserId === recUserId);
  }
  if (candEmail || recEmail) {
    return Boolean(candEmail && recEmail && candEmail === recEmail);
  }

  const candName = candidate.assignedStaffName.trim().toLowerCase();
  const recName = record.assignedStaffName.trim().toLowerCase();
  return Boolean(candName && recName && candName === recName);
}

function matchesLeaveCandidateIdentity(
  candidate: { assignedUserId?: string; invitedEmail?: string; assignedStaffName: string },
  leave: LeaveRecord
): boolean {
  const candUserId = candidate.assignedUserId?.trim();
  const recUserId = leave.userId?.trim();

  if (candUserId || recUserId || candidate.invitedEmail?.trim()) {
    return Boolean(candUserId && recUserId && candUserId === recUserId);
  }

  const candName = candidate.assignedStaffName.trim().toLowerCase();
  const recName = leave.staffName.trim().toLowerCase();
  return Boolean(candName && recName && candName === recName);
}

export function detectShiftConflicts(
  candidate: {
    id?: string;
    assignedUserId?: string;
    invitedEmail?: string;
    assignedStaffName: string;
    startTime: string;
    endTime: string;
  },
  existingShifts: ExistingShiftRecord[],
  leaveRequests: LeaveRecord[] = [],
  staffAvailability: AvailabilityRecord[] = [],
  options?: {
    /** Organisation-configured weekly-hours max; if null/undefined, no universal overtime warning is emitted. */
    maxWeeklyHours?: number | null;
    /** Organisation-configured rest-hours threshold; if null/undefined, no universal fatigue rule is emitted. */
    minRestHours?: number | null;
  }
): ConflictAlert[] {
  const alerts: ConflictAlert[] = [];
  const staff = candidate.assignedStaffName.trim();
  const hasExplicitId = Boolean(candidate.assignedUserId?.trim() || candidate.invitedEmail?.trim());
  if (!hasExplicitId && (!staff || staff.toLowerCase().includes('unassigned') || staff.toLowerCase().includes('open'))) {
    return alerts;
  }
  const displayStaff = staff || candidate.invitedEmail?.trim() || 'Employee';

  const candStartDate = new Date(candidate.startTime);
  const candEndDate = new Date(candidate.endTime);
  const candStart = candStartDate.getTime();
  const candEnd = candEndDate.getTime();
  if (isNaN(candStart) || isNaN(candEnd)) return alerts;

  const staffShifts = existingShifts.filter(
    (s) => s.id !== candidate.id && matchesShiftCandidateIdentity(candidate, s)
  );

  const restHours =
    typeof options?.minRestHours === 'number' && Number.isFinite(options.minRestHours) && options.minRestHours > 0
      ? options.minRestHours
      : null;

  // 1 & 2. Overlap + Rest Window (< configured/default rest hours)
  for (const s of staffShifts) {
    const sStart = new Date(s.startTime).getTime();
    const sEnd = new Date(s.endTime).getTime();

    if (candStart < sEnd && candEnd > sStart) {
      alerts.push({
        type: 'OVERLAP',
        severity: 'ERROR',
        message: `${displayStaff} already has an overlapping shift (${new Date(s.startTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} - ${new Date(s.endTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}).`,
      });
    } else {
      const gapBeforeHrs = (candStart - sEnd) / (1000 * 60 * 60);
      const gapAfterHrs = (sStart - candEnd) / (1000 * 60 * 60);

      if (restHours !== null && ((gapBeforeHrs >= 0 && gapBeforeHrs < restHours) || (gapAfterHrs >= 0 && gapAfterHrs < restHours))) {
        const minGap = Math.min(
          gapBeforeHrs >= 0 ? gapBeforeHrs : Infinity,
          gapAfterHrs >= 0 ? gapAfterHrs : Infinity
        );
        alerts.push({
          type: 'FATIGUE',
          severity: 'WARNING',
          message: `Fatigue Alert: Only ${minGap.toFixed(1)}h rest between shifts (minimum ${restHours}h recommended).`,
        });
      }
    }
  }

  // 3. Weekly Overtime - only when an organisation-configured weekly-hours max is provided.
  const maxWeeklyHours =
    typeof options?.maxWeeklyHours === 'number' && Number.isFinite(options.maxWeeklyHours) && options.maxWeeklyHours > 0
      ? options.maxWeeklyHours
      : null;
  if (maxWeeklyHours !== null) {
    const candDurationHrs = Math.max(0, (candEnd - candStart) / (1000 * 60 * 60));
    const totalWeeklyHrs =
      staffShifts.reduce((acc, s) => {
        return acc + Math.max(0, (new Date(s.endTime).getTime() - new Date(s.startTime).getTime()) / (1000 * 60 * 60));
      }, 0) + candDurationHrs;

    if (totalWeeklyHrs > maxWeeklyHours) {
      alerts.push({
        type: 'OVERTIME',
        severity: 'WARNING',
        message: `Overtime Warning: ${displayStaff} will reach ${totalWeeklyHrs.toFixed(1)}h scheduled (over ${maxWeeklyHours}h cap).`,
      });
    }
  }

  // 4. Approved Leave Conflict (supports full day & partial day)
  for (const leave of leaveRequests) {
    if (
      leave.status === 'APPROVED' &&
      matchesLeaveCandidateIdentity(candidate, leave) &&
      doesShiftOverlapTimeOff({ startTime: candidate.startTime, endTime: candidate.endTime }, leave)
    ) {
      alerts.push({
        type: 'LEAVE',
        severity: 'ERROR',
        message: `${displayStaff} has approved time off from ${leave.startDate} to ${leave.endDate}${leave.isPartialDay && leave.startTime && leave.endTime ? ` (${leave.startTime}–${leave.endTime})` : ''}.`,
      });
    }
  }

  // 5. Weekly Availability & Preferred Shift Window Check
  if (staffAvailability.length > 0) {
    const monDayIndex = jsDayToMondayIndex(candStartDate.getUTCDay());
    const dayRule = staffAvailability.find((a) => a.dayIndex === monDayIndex);

    if (dayRule) {
      const availCheck = doesShiftConflictWithAvailability(
        { startTime: candidate.startTime, endTime: candidate.endTime },
        [dayRule]
      );
      if (availCheck.conflicts) {
        const dayLabel = dayRule.dayName || DAY_NAMES[monDayIndex];
        alerts.push({
          type: 'AVAILABILITY',
          severity: 'WARNING',
          message: !dayRule.isAvailable
            ? `${displayStaff} marked ${dayLabel} as Unavailable in weekly preferences.`
            : `${displayStaff} prefers ${dayRule.preferredWindow} shifts on ${dayLabel}${availCheck.reason ? ` (${availCheck.reason})` : ''}.`,
        });
      }
    }
  }

  return alerts;
}

/**
 * Comprehensive weekly review evaluation across all shifts, employee rules,
 * staffing requirements, approved leave, and approved recurring availability.
 */
export function evaluateWeeklySchedule(params: {
  weekStart: string;
  shifts: BuilderShiftInput[];
  members: MemberScheduleRule[];
  staffingRequirements: StaffingRequirementRule[];
  leaveRequestsByUser: Map<string, LeaveRecord[]>;
  availabilityByUser: Map<string, AvailabilityRecord[]>;
  minRestHours?: number | null;
}): {
  memberStats: MemberWeeklyStats[];
  coverageByDayWindow: WindowCoverageSummary[];
  windowTotals: {
    MORNING: { required: number; assigned: number; open: number };
    EVENING: { required: number; assigned: number; open: number };
    NIGHT: { required: number; assigned: number; open: number };
    TOTAL: { required: number; assigned: number; open: number };
  };
  issues: WeeklyReviewIssue[];
} {
  const {
    weekStart,
    shifts,
    members,
    staffingRequirements,
    leaveRequestsByUser,
    availabilityByUser,
    minRestHours,
  } = params;
  const configuredMinRestHours =
    typeof minRestHours === 'number' && Number.isFinite(minRestHours) && minRestHours > 0 ? minRestHours : null;

  const issues: WeeklyReviewIssue[] = [];
  const seenIssueKeys = new Set<string>();
  const addIssue = (issue: WeeklyReviewIssue) => {
    const key = `${issue.category}:${issue.shiftId || ''}:${issue.userId || ''}:${issue.dayIndex ?? ''}:${issue.message}`;
    if (seenIssueKeys.has(key)) return;
    seenIssueKeys.add(key);
    issues.push(issue);
  };

  const weekStartDate = new Date(`${weekStart}T00:00:00Z`);
  const dayIndexForIso = (iso: string): number => {
    const d = new Date(iso);
    if (isNaN(d.getTime()) || isNaN(weekStartDate.getTime())) return 0;
    const utcDayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const diffDays = Math.floor((utcDayStart - weekStartDate.getTime()) / 86400000);
    return diffDays >= 0 && diffDays <= 6 ? diffDays : jsDayToMondayIndex(d.getUTCDay());
  };

  // 1. Evaluate assigned employee shifts: hours, distinct working days, overlaps, fatigue, leave, availability
  const memberStats: MemberWeeklyStats[] = [];

  for (const m of members) {
    const empShifts = shifts
      .filter(
        (s) =>
          (s.assignedUserId === m.userId || s.userId === m.userId) &&
          s.status !== 'OPEN'
      )
      .sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());

    let totalHours = 0;
    const workedDays = new Set<number>();

    for (const sh of empShifts) {
      const sMs = new Date(sh.startTime).getTime();
      const eMs = new Date(sh.endTime).getTime();
      if (!isNaN(sMs) && !isNaN(eMs) && eMs > sMs) {
        totalHours += (eMs - sMs) / 3600000;
        workedDays.add(dayIndexForIso(sh.startTime));
      }

      if (sh.needsCoverage) {
        addIssue({
          id: `cov-${sh.id}`,
          category: 'COVERAGE_NEEDED',
          severity: 'ERROR',
          title: 'Urgent absence needs coverage',
          message: `${m.staffName}'s ${sh.roleRequired} shift requires replacement coverage.`,
          shiftId: sh.id,
          userId: m.userId,
          dayIndex: dayIndexForIso(sh.startTime),
        });
      }

      // Leave check
      const leaves = leaveRequestsByUser.get(m.userId) || [];
      for (const lv of leaves) {
        if (lv.status === 'APPROVED' && doesShiftOverlapTimeOff(sh, lv)) {
          addIssue({
            id: `leave-${sh.id}`,
            category: 'LEAVE',
            severity: 'ERROR',
            title: 'Approved time-off conflict',
            message: `${m.staffName} has approved leave (${lv.startDate} to ${lv.endDate}) during ${sh.roleRequired}.`,
            shiftId: sh.id,
            userId: m.userId,
            dayIndex: dayIndexForIso(sh.startTime),
          });
        }
      }

      // Approved recurring availability check
      const availRules = availabilityByUser.get(m.userId) || [];
      const avChk = doesShiftConflictWithAvailability(sh, availRules);
      if (avChk.conflicts) {
        addIssue({
          id: `avail-${sh.id}`,
          category: 'AVAILABILITY',
          severity: 'WARNING',
          title: 'Approved availability conflict',
          message: `${m.staffName}: ${avChk.reason}`,
          shiftId: sh.id,
          userId: m.userId,
          dayIndex: dayIndexForIso(sh.startTime),
        });
      }
    }

    // Pairwise overlap & rest period checks
    for (let i = 0; i < empShifts.length; i++) {
      const a = empShifts[i];
      const aStart = new Date(a.startTime).getTime();
      const aEnd = new Date(a.endTime).getTime();
      for (let j = i + 1; j < empShifts.length; j++) {
        const b = empShifts[j];
        const bStart = new Date(b.startTime).getTime();
        const bEnd = new Date(b.endTime).getTime();
        if (aStart < bEnd && aEnd > bStart) {
          addIssue({
            id: `ov-${a.id}-${b.id}`,
            category: 'OVERLAP',
            severity: 'ERROR',
            title: 'Overlapping shifts',
            message: `${m.staffName} is double-booked between ${a.roleRequired} and ${b.roleRequired}.`,
            shiftId: b.id,
            userId: m.userId,
            dayIndex: dayIndexForIso(b.startTime),
          });
        } else {
          const gapHrs = (bStart - aEnd) / 3600000;
          if (configuredMinRestHours !== null && gapHrs >= 0 && gapHrs < configuredMinRestHours) {
            addIssue({
              id: `rest-${a.id}-${b.id}`,
              category: 'FATIGUE',
              severity: 'WARNING',
              title: 'Insufficient rest period',
              message: `${m.staffName} has only ${gapHrs.toFixed(1)}h rest between shifts (min ${configuredMinRestHours}h).`,
              shiftId: b.id,
              userId: m.userId,
              dayIndex: dayIndexForIso(b.startTime),
            });
          }
        }
      }
    }

    const roundedHours = Math.round(totalHours * 10) / 10;
    const workingDaysCount = workedDays.size;
    const hasMaxWorkingDays = typeof m.maxWorkingDays === 'number' && Number.isFinite(m.maxWorkingDays) && m.maxWorkingDays > 0;
    const hasMaxWeeklyHours = typeof m.maxWeeklyHours === 'number' && Number.isFinite(m.maxWeeklyHours) && m.maxWeeklyHours > 0;
    const exceedsWorkingDays = hasMaxWorkingDays && workingDaysCount > (m.maxWorkingDays as number);
    const exceedsWeeklyHours = hasMaxWeeklyHours && roundedHours > (m.maxWeeklyHours as number);

    if (exceedsWorkingDays) {
      addIssue({
        id: `days-${m.userId}`,
        category: 'EXCESSIVE_DAYS',
        severity: 'WARNING',
        title: 'Excessive working days',
        message: `${m.staffName} is scheduled for ${workingDaysCount} days (max ${m.maxWorkingDays} days).`,
        userId: m.userId,
      });
    }
    if (exceedsWeeklyHours) {
      addIssue({
        id: `hrs-${m.userId}`,
        category: 'WEEKLY_HOURS',
        severity: 'WARNING',
        title: 'Weekly-hour limit exceeded',
        message: `${m.staffName} has ${roundedHours}h scheduled (max ${m.maxWeeklyHours}h).`,
        userId: m.userId,
      });
    }

    memberStats.push({
      userId: m.userId,
      staffName: m.staffName,
      scheduledHours: roundedHours,
      workingDaysCount,
      workingDayIndices: Array.from(workedDays).sort((x, y) => x - y),
      targetWorkingDays: m.targetWorkingDays,
      maxWorkingDays: m.maxWorkingDays,
      targetWeeklyHours: m.targetWeeklyHours,
      maxWeeklyHours: m.maxWeeklyHours,
      exceedsWorkingDays,
      exceedsWeeklyHours,
    });
  }

  // 2. Coverage overview & insufficient staffing checks per day + window
  const coverageByDayWindow: WindowCoverageSummary[] = [];
  const windowTotals = {
    MORNING: { required: 0, assigned: 0, open: 0 },
    EVENING: { required: 0, assigned: 0, open: 0 },
    NIGHT: { required: 0, assigned: 0, open: 0 },
    TOTAL: { required: 0, assigned: 0, open: 0 },
  };
  const reqByKey = new Map<string, number>();
  for (const r of staffingRequirements) {
    const key = `${r.dayIndex}:${r.shiftWindow}`;
    reqByKey.set(key, (reqByKey.get(key) || 0) + Math.max(0, r.requiredCount));
  }

  const WINDOWS: Array<'MORNING' | 'EVENING' | 'NIGHT'> = ['MORNING', 'EVENING', 'NIGHT'];
  for (let d = 0; d < 7; d++) {
    for (const win of WINDOWS) {
      const dayWinShifts = shifts.filter(
        (s) => dayIndexForIso(s.startTime) === d && classifyShiftWindow(s.startTime) === win
      );
      const assigned = dayWinShifts.filter(
        (s) => s.status !== 'OPEN' && Boolean(s.assignedUserId || s.userId)
      ).length;
      const openShifts = dayWinShifts.filter(
        (s) => s.status === 'OPEN' || !(s.assignedUserId || s.userId)
      ).length;
      const configuredReq = reqByKey.get(`${d}:${win}`);
      const required = configuredReq !== undefined ? configuredReq : dayWinShifts.length;
      const open = Math.max(openShifts, Math.max(0, required - assigned));
      const shortfall = Math.max(0, required - assigned);

      coverageByDayWindow.push({
        dayIndex: d,
        shiftWindow: win,
        required,
        assigned,
        open,
        shortfall,
      });

      windowTotals[win].required += required;
      windowTotals[win].assigned += assigned;
      windowTotals[win].open += open;
      windowTotals.TOTAL.required += required;
      windowTotals.TOTAL.assigned += assigned;
      windowTotals.TOTAL.open += open;

      if (shortfall > 0) {
        addIssue({
          id: `staffing-${d}-${win}`,
          category: 'INSUFFICIENT_STAFFING',
          severity: 'WARNING',
          title: 'Insufficient staffing',
          message: `${DAY_NAMES[d]} ${win.toLowerCase()} shift needs ${shortfall} more staff (${assigned}/${required} assigned).`,
          dayIndex: d,
        });
      }
    }
  }

  return { memberStats, coverageByDayWindow, windowTotals, issues };
}
