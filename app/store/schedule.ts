import { create } from 'zustand';
import { API_BASE_URL } from '../utils/api';
import {
  getActiveOrgRole,
  getAuthSessionGeneration,
  registerOrgLifecycleHandlers,
  useAuthStore,
} from './auth';
import {
  SAMPLE_ORGANIZATIONS,
  resolveSampleOrgByInviteCode,
  type SampleOrganizationBundle,
} from '../fixtures/sampleOrgs';
import { COPY } from '../constants/copy';
import { PUBLIC_PLAN_CONFIG } from '../constants/plans';

export type PlanTier = 'STARTER' | 'TEAM' | 'BUSINESS';
export type SubscriptionStatus = 'TRIALING' | 'ACTIVE' | 'EXPIRED';

export interface Department {
  id: string;
  orgId: string;
  name: string;
  archived: boolean;
  sortOrder: number;
  category?: string;
}

export function resolveDepartmentCategory(item: Pick<Department, 'category'>): string {
  return item.category?.trim() || 'Departments';
}

export interface OrgRole {
  id: string;
  orgId: string;
  name: string;
  archived: boolean;
  sortOrder: number;
}

export interface ShiftTemplate {
  id: string;
  orgId: string;
  name: string;
  /** 24h HH:mm format e.g. "07:00" */
  startTime: string;
  /** 24h HH:mm format e.g. "15:00" */
  endTime: string;
  archived: boolean;
  sortOrder: number;
}

export interface DepartmentLabelSetting {
  singular: string;
  plural: string;
}

export function resolveDepartmentLabel(
  labelByOrg: Record<string, DepartmentLabelSetting | string> | undefined,
  orgId?: string
): DepartmentLabelSetting {
  const entry = orgId && labelByOrg ? labelByOrg[orgId] : undefined;
  if (!entry) return { singular: COPY.departments.singular, plural: COPY.departments.label };
  if (typeof entry === 'string') {
    const clean = entry.trim() || COPY.departments.label;
    const singular =
      clean === 'Branches'
        ? 'Branch'
        : clean.endsWith('s')
          ? clean.slice(0, -1)
          : clean;
    return { singular, plural: clean };
  }
  return entry;
}

export interface TenantScopedData {
  companyName: string;
  inviteCode: string;
  departmentLabel?: DepartmentLabelSetting | string;
  departmentItems: Department[];
  orgRoles: OrgRole[];
  shiftTemplates: ShiftTemplate[];
  shifts: ShiftScheduleItem[];
  teamMembers: TeamMemberItem[];
  localPersonalInvites: PersonalInviteRecord[];
}

export interface ShiftScheduleItem {
  id: string;
  teamId?: string;
  teamName?: string;
  assignedUserId?: string;
  assignedMembershipId?: string;
  rotaEmployeeId?: string;
  companyStaffId?: string | null;
  invitedEmail?: string;
  roleRequired: string;
  department: string;
  branch?: string;
  location?: string;
  startTime: string;
  endTime: string;
  assignedStaffName: string;
  assignedStaffRole: string;
  rotationPattern: string;
  status: 'PUBLISHED' | 'SWAP_REQUESTED' | 'DRAFT' | 'OPEN' | 'DISPUTED';
  swapRoutedTo?: 'PEER' | 'ADMIN';
  notes?: string;
  needsCoverage?: boolean;
  conflictFlag?: boolean;
  conflictReason?: string | null;
  isMyShift?: boolean;
  /** Optional multi-slot capacity (stubs backend needed_count; defaults to 1) */
  slotsNeeded?: number;
  slotsFilled?: number;
}

export interface TeamActivityItem {
  id: string;
  type:
  | 'PEER_SWAP_COMPLETED'
  | 'PEER_SWAP_REVERTED'
  | 'SWAP_APPROVED'
  | 'SHIFT_PUBLISHED'
  | 'SWAP_REQUESTED'
  | 'PLAN_UPGRADED';
  message: string;
  actor: string;
  shiftId?: string;
  previousUserId?: string;
  newUserId?: string;
  previousStaffName?: string;
  newStaffName?: string;
  createdAt: string;
}

export interface TeamMemberItem {
  id: string;
  userId?: string;
  membershipId?: string;
  rotaEmployeeId?: string;
  companyStaffId?: string | null;
  name: string;
  email: string;
  role: 'OWNER' | 'MANAGER' | 'STAFF';
  skillArea: string;
  assignedBranch?: string | null;
  authorizedBranches?: string[] | null;
  membershipStatus: 'ACTIVE' | 'PENDING' | 'REJECTED';
  targetWorkingDays?: number;
  maxWorkingDays?: number;
  targetWeeklyHours?: number;
  maxWeeklyHours?: number;
  joinedAt: string;
}

export interface PersonalInviteRecord {
  id: string;
  token: string;
  /** True only when the raw token was issued by the server; offline placeholders are never proof. */
  serverIssuedToken?: boolean;
  teamId: string;
  teamName: string;
  inviteCode: string;
  email: string;
  fullName: string;
  skillArea: string;
  mobile?: string;
  assignedBranch?: string | null;
  companyStaffId?: string | null;
  role: 'MANAGER' | 'STAFF';
  deepLink: string;
  expiresAt: string;
}

export interface ResolvedInvitePreview {
  valid: boolean;
  mode: 'PERSONAL' | 'UNIVERSAL';
  /** Raw token from the deep link; never returned by the server resolve endpoint. */
  inviteToken?: string;
  teamId: string;
  teamName: string;
  inviteCode: string;
  role: 'MANAGER' | 'STAFF';
  email?: string;
  fullName?: string;
  skillArea?: string;
  mobile?: string;
  assignedBranch?: string | null;
  companyStaffId?: string | null;
  preAssignedShiftsCount?: number;
  preAssignedShifts?: { id: string; roleRequired: string; department: string; startTime: string; endTime: string }[];
  openShiftsCount?: number;
  error?: string;
}

export interface PeerSwapOffer {
  id: string;
  shiftId: string;
  roleRequired: string;
  department: string;
  startTime: string;
  endTime: string;
  fromUserId?: string;
  fromRotaEmployeeId?: string;
  fromStaffName: string;
  reason: string;
  status: 'PENDING_PEER' | 'ACCEPTED' | 'REJECTED';
}

export interface ShiftDisputeItem {
  id: string;
  shiftId: string;
  roleRequired: string;
  userId?: string;
  rotaEmployeeId?: string;
  staffName: string;
  category: 'SCHEDULE_DISPUTE' | 'HOURS_ERROR' | 'CONFLICT' | 'ADMIN_REQUEST';
  reason: string;
  status: 'PENDING' | 'RESOLVED' | 'REJECTED';
  adminNotes?: string;
  createdAt: string;
}

export interface TimeEntryItem {
  id: string;
  teamId?: string;
  shiftId: string;
  userId?: string;
  membershipId?: string;
  rotaEmployeeId?: string;
  companyStaffId?: string | null;
  staffName: string;
  roleRequired: string;
  clockInAt: string;
  breakStartAt?: string;
  breakMinutes: number;
  clockOutAt?: string;
  status: 'CLOCKED_IN' | 'ON_BREAK' | 'CLOCKED_OUT';
  isApproved: boolean;
  locationNote: string;
}

export interface DayAvailability {
  dayIndex: number; // 0=Mon..6=Sun
  dayName: string;
  isAvailable: boolean;
  preferredWindow: 'ALL' | 'MORNING' | 'AFTERNOON' | 'EVENING' | 'NIGHT' | 'CUSTOM';
  startTime?: string | null;
  endTime?: string | null;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
  sourceRequestId?: string | null;
  customStartHour?: number;
  customEndHour?: number;
}

export interface TimeOffRequestItem {
  id: string;
  teamId?: string;
  userId?: string;
  membershipId?: string;
  rotaEmployeeId?: string;
  companyStaffId?: string | null;
  staffName: string;
  startDate: string;
  endDate: string;
  isPartialDay?: boolean;
  startTime?: string | null;
  endTime?: string | null;
  leaveType: 'ANNUAL' | 'SICK' | 'PERSONAL' | 'UNPAID' | 'MEDICAL' | 'OTHER';
  reason: string;
  explanation?: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CLARIFICATION_REQUESTED' | 'WITHDRAWN' | 'CANCELLED';
  managerComment?: string | null;
  clarificationPrompt?: string | null;
  reviewedBy?: string | null;
  reviewedByName?: string | null;
  decisionAt?: string | null;
  withdrawnAt?: string | null;
  cancellationStatus?: 'REQUESTED' | 'APPROVED' | 'REJECTED' | null;
  cancellationReason?: string | null;
  conflictingShifts?: ShiftScheduleItem[];
  createdAt: string;
  updatedAt?: string;
}

export interface AvailabilityChangeRequestItem {
  id: string;
  teamId: string;
  userId: string;
  membershipId?: string | null;
  rotaEmployeeId?: string;
  companyStaffId?: string | null;
  staffName: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
  requestedDays: Array<{
    dayIndex: number;
    isAvailable: boolean;
    preferredWindow: string;
    startTime?: string | null;
    endTime?: string | null;
  }>;
  previousSnapshot?: any[] | null;
  currentAvailability?: any[];
  reason: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CLARIFICATION_REQUESTED' | 'WITHDRAWN';
  managerComment?: string | null;
  clarificationPrompt?: string | null;
  reviewedBy?: string | null;
  reviewedByName?: string | null;
  decisionAt?: string | null;
  conflictingShifts?: ShiftScheduleItem[];
  createdAt: string;
  updatedAt?: string;
}

export interface AbsenceReportItem {
  id: string;
  teamId: string;
  userId: string;
  membershipId?: string | null;
  rotaEmployeeId?: string;
  companyStaffId?: string | null;
  staffName: string;
  shiftId?: string | null;
  shiftRoleRequired?: string | null;
  shiftDepartment?: string | null;
  shiftBranch?: string | null;
  shiftStartTime?: string | null;
  shiftEndTime?: string | null;
  shiftNeedsCoverage?: boolean;
  absenceDate: string;
  absenceTime?: string | null;
  category: 'SICK_UNABLE' | 'URGENT_INCIDENT' | 'LATE_ARRIVAL' | 'FAMILY_CARE' | 'OTHER';
  explanation: string;
  status: 'REPORTED' | 'ACKNOWLEDGED' | 'RESOLVED';
  flaggedForCoverage: boolean;
  acknowledgedBy?: string | null;
  acknowledgedAt?: string | null;
  managerNotes?: string | null;
  resolvedBy?: string | null;
  resolvedAt?: string | null;
  createdAt: string;
}

export interface AvailabilityHistoryItem {
  id: string;
  userId: string;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
  snapshot: any[];
  sourceRequestId?: string | null;
  approvedBy?: string | null;
  approvedAt?: string | null;
  archivedAt: string;
}

export interface UserNotificationSettings {
  quietHoursEnabled: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
  timezone: string;
  notifyShiftChanges: boolean;
  notifySwapRequests: boolean;
  notifyBilling: boolean;
  requireJoinApproval?: boolean;
}

export interface ShiftConflictAlert {
  type: 'OVERLAP' | 'FATIGUE' | 'OVERTIME' | 'LEAVE' | 'AVAILABILITY' | 'EXCESSIVE_DAYS' | 'INSUFFICIENT_STAFFING';
  severity: 'ERROR' | 'WARNING';
  message: string;
}

export interface TeamSchedulingRules {
  defaultTargetWorkingDays: number | null;
  defaultMaxWorkingDays: number | null;
  defaultWeeklyHoursLimit: number | null;
  defaultMinRestHours: number | null;
}

export interface StaffingRequirementItem {
  dayIndex: number;
  shiftWindow: 'MORNING' | 'EVENING' | 'NIGHT';
  requiredCount: number;
  department?: string;
}

export interface WeeklyReviewIssueItem {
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

export interface MemberWeeklyStatItem {
  userId: string;
  staffName: string;
  scheduledHours: number;
  workingDaysCount: number;
  workingDayIndices: number[];
  targetWorkingDays: number;
  maxWorkingDays: number;
  targetWeeklyHours: number;
  maxWeeklyHours: number;
  exceedsWorkingDays: boolean;
  exceedsWeeklyHours: boolean;
}

export interface WindowCoverageItem {
  dayIndex: number;
  shiftWindow: 'MORNING' | 'EVENING' | 'NIGHT';
  required: number;
  assigned: number;
  open: number;
  shortfall: number;
}

export interface PlanConfig {
  type: PlanTier;
  name: string;
  priceMonthly: number;
  includedSeats: number;
  extraSeatPrice: number;
  allowsExtraSeats: boolean;
  maxSeatsHardCap?: number;
  subtitle: string;
}

export const PLAN_CONFIGS: Record<PlanTier, PlanConfig> = {
  STARTER: {
    type: 'STARTER',
    name: 'Starter',
    priceMonthly: 20,
    includedSeats: 5,
    extraSeatPrice: 0,
    allowsExtraSeats: false,
    maxSeatsHardCap: 5,
    subtitle: '5 fixed team seats',
  },
  TEAM: {
    type: 'TEAM',
    name: 'Team',
    priceMonthly: 50,
    includedSeats: 15,
    extraSeatPrice: 3,
    allowsExtraSeats: true,
    subtitle: '15 seats + $3/extra seat',
  },
  BUSINESS: {
    type: 'BUSINESS',
    name: 'Business',
    priceMonthly: 120,
    includedSeats: PUBLIC_PLAN_CONFIG.trialSeats,
    extraSeatPrice: 2,
    allowsExtraSeats: true,
    subtitle: `${PUBLIC_PLAN_CONFIG.trialSeats} seats + $2/extra seat`,
  },
};

export function getTrialStatusInfo(status: SubscriptionStatus, trialEndsAtIso: string) {
  if (status === 'ACTIVE') {
    return {
      isTrialing: false,
      isExpired: false,
      isReadOnly: false,
      daysRemaining: 0,
      showUpgradeReminder: false,
    };
  }
  if (status === 'EXPIRED') {
    return {
      isTrialing: false,
      isExpired: true,
      isReadOnly: true,
      daysRemaining: 0,
      showUpgradeReminder: true,
    };
  }
  const diffMs = new Date(trialEndsAtIso).getTime() - Date.now();
  if (diffMs <= 0) {
    return {
      isTrialing: false,
      isExpired: true,
      isReadOnly: true,
      daysRemaining: 0,
      showUpgradeReminder: true,
    };
  }
  const daysRemaining = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
  return {
    isTrialing: true,
    isExpired: false,
    isReadOnly: false,
    daysRemaining,
    showUpgradeReminder: daysRemaining <= 4,
  };
}

export function getEmployeeAvailabilityKey(
  teamId: string | undefined,
  identity: { userId?: string; invitedEmail?: string; memberId?: string; staffName?: string }
): string {
  const orgPrefix = (teamId || 'org-local').trim();
  const uid = identity.userId?.trim() || identity.memberId?.trim();
  if (uid) return `${orgPrefix}::user:${uid}`;
  const email = identity.invitedEmail?.trim().toLowerCase();
  if (email) return `${orgPrefix}::email:${email}`;
  const name = identity.staffName?.trim().toLowerCase();
  return name ? `${orgPrefix}::legacy-name:${name}` : '';
}

export function formatEmployeeIdBadge(member?: {
  rotaEmployeeId?: string;
  companyStaffId?: string | null;
}): string {
  if (!member) return '';
  const parts: string[] = [];
  if (member.rotaEmployeeId) parts.push(member.rotaEmployeeId);
  if (member.companyStaffId) parts.push(member.companyStaffId);
  return parts.join(' · ');
}

export function formatEmployeeDetailsLine(member: {
  assignedBranch?: string | null;
  skillArea?: string;
  email?: string;
  membershipStatus?: string;
}): string {
  if (member.membershipStatus === 'PENDING') {
    const parts = [
      member.assignedBranch || undefined,
      member.email ? `Invited (${member.email})` : undefined,
      'Pending Join',
    ].filter(Boolean);
    return parts.join(' · ');
  }
  const parts = [member.assignedBranch || undefined, member.skillArea || undefined].filter(Boolean);
  return parts.join(' · ') || member.email || '';
}

export function getMemberAvailabilityStatus(
  memberIdentity:
    | string
    | { teamId?: string; userId?: string; memberId?: string; invitedEmail?: string; staffName?: string },
  shiftStartIso: string,
  employeeAvailabilityByKey: Record<string, DayAvailability[]>
): { label: string; tone: 'OK' | 'WARN' | 'OFF' } {
  const identity =
    typeof memberIdentity === 'string'
      ? { staffName: memberIdentity }
      : memberIdentity;
  const scopedKey = getEmployeeAvailabilityKey(identity.teamId, identity);
  const directRuleList = scopedKey ? employeeAvailabilityByKey[scopedKey] : undefined;
  let ruleList = directRuleList;

  // Backward compatibility ONLY if no teamId/userId scoped key was provided
  if (!ruleList && !identity.userId && !identity.memberId && !identity.invitedEmail && identity.staffName) {
    const legacyKey = Object.keys(employeeAvailabilityByKey).find(
      (k) => k.toLowerCase() === identity.staffName!.trim().toLowerCase()
    );
    if (legacyKey) ruleList = employeeAvailabilityByKey[legacyKey];
  }
  if (!ruleList) return { label: 'Available', tone: 'OK' };

  const startDate = new Date(shiftStartIso);
  if (isNaN(startDate.getTime())) return { label: 'Available', tone: 'OK' };

  const jsDay = startDate.getDay();
  const monIdx = jsDay === 0 ? 6 : jsDay - 1;
  const rule = ruleList.find((d) => d.dayIndex === monIdx);
  if (!rule) return { label: 'Available', tone: 'OK' };

  const shiftDateKey = startDate.toISOString().split('T')[0];
  if (rule.effectiveFrom && shiftDateKey < rule.effectiveFrom) {
    return { label: 'Available', tone: 'OK' };
  }
  if (rule.effectiveTo && shiftDateKey > rule.effectiveTo) {
    return { label: 'Available', tone: 'OK' };
  }

  if (!rule.isAvailable) {
    return { label: `Off ${rule.dayName.slice(0, 3)}`, tone: 'OFF' };
  }

  if (rule.startTime && rule.endTime) {
    const startHr = startDate.getHours() + startDate.getMinutes() / 60;
    const [sh, sm] = rule.startTime.split(':').map(Number);
    const [eh, em] = rule.endTime.split(':').map(Number);
    const cs = sh + (sm || 0) / 60;
    const ce = eh + (em || 0) / 60;
    const inside = cs <= ce ? startHr >= cs && startHr < ce : startHr >= cs || startHr < ce;
    if (!inside) {
      return {
        label: `Only ${rule.startTime}-${rule.endTime}`,
        tone: 'WARN',
      };
    }
    return { label: 'Available', tone: 'OK' };
  }

  if (rule.preferredWindow === 'ALL') {
    return { label: 'Available', tone: 'OK' };
  }

  const startHr = startDate.getHours();
  if (rule.preferredWindow === 'CUSTOM') {
    const cs = rule.customStartHour ?? 9;
    const ce = rule.customEndHour ?? 17;
    if (startHr < cs || startHr >= ce) {
      return {
        label: `Custom ${String(cs).padStart(2, '0')}-${String(ce).padStart(2, '0')}`,
        tone: 'WARN',
      };
    }
    return { label: 'Available', tone: 'OK' };
  }

  const shiftWin =
    startHr >= 6 && startHr < 12
      ? 'MORNING'
      : startHr >= 12 && startHr < 18
        ? 'AFTERNOON'
        : startHr >= 18 && startHr < 22
          ? 'EVENING'
          : 'NIGHT';
  if (shiftWin !== rule.preferredWindow) {
    return {
      label: `Prefers ${rule.preferredWindow.charAt(0) + rule.preferredWindow.slice(1).toLowerCase()}`,
      tone: 'WARN',
    };
  }
  return { label: 'Available', tone: 'OK' };
}

function matchesLocalShiftEmployee(
  candidate: { assignedUserId?: string; invitedEmail?: string; assignedStaffName: string },
  shift: ShiftScheduleItem
): boolean {
  const candUserId = candidate.assignedUserId?.trim();
  const recUserId = shift.assignedUserId?.trim();
  if (candUserId || recUserId) {
    return Boolean(candUserId && recUserId && candUserId === recUserId);
  }
  const candEmail = candidate.invitedEmail?.trim().toLowerCase();
  const recEmail = shift.invitedEmail?.trim().toLowerCase();
  if (candEmail || recEmail) {
    return Boolean(candEmail && recEmail && candEmail === recEmail);
  }
  const candName = candidate.assignedStaffName.trim().toLowerCase();
  const recName = shift.assignedStaffName.trim().toLowerCase();
  return Boolean(candName && recName && candName === recName);
}

function matchesLocalLeaveEmployee(
  candidate: { assignedUserId?: string; invitedEmail?: string; assignedStaffName: string },
  leave: TimeOffRequestItem
): boolean {
  const candUserId = candidate.assignedUserId?.trim();
  const recUserId = leave.userId?.trim();
  if (candUserId || recUserId || candidate.invitedEmail?.trim()) {
    return Boolean(candUserId && recUserId && candUserId === recUserId);
  }
  return leave.staffName.trim().toLowerCase() === candidate.assignedStaffName.trim().toLowerCase();
}

export function detectLocalShiftConflicts(
  candidate: {
    id?: string;
    teamId?: string;
    assignedUserId?: string;
    invitedEmail?: string;
    assignedStaffName: string;
    startTime: string;
    endTime: string;
  },
  existingShifts: ShiftScheduleItem[],
  leaveRequests: TimeOffRequestItem[],
  employeeAvailabilityByKey: Record<string, DayAvailability[]> = {}
): ShiftConflictAlert[] {
  const alerts: ShiftConflictAlert[] = [];
  const staff = candidate.assignedStaffName.trim();
  const hasExplicitId = Boolean(candidate.assignedUserId?.trim() || candidate.invitedEmail?.trim());
  if (!hasExplicitId && (!staff || staff.toLowerCase().includes('unassigned') || staff.toLowerCase().includes('open'))) {
    return alerts;
  }
  const displayStaff = staff || candidate.invitedEmail?.trim() || 'Employee';

  const candStartDate = new Date(candidate.startTime);
  const candStart = candStartDate.getTime();
  const candEnd = new Date(candidate.endTime).getTime();
  if (isNaN(candStart) || isNaN(candEnd)) return alerts;

  const staffShifts = existingShifts.filter(
    (s) =>
      s.id !== candidate.id &&
      (!candidate.teamId || !s.teamId || s.teamId === candidate.teamId) &&
      matchesLocalShiftEmployee(candidate, s)
  );

  for (const s of staffShifts) {
    const sStart = new Date(s.startTime).getTime();
    const sEnd = new Date(s.endTime).getTime();
    if (candStart < sEnd && candEnd > sStart) {
      alerts.push({
        type: 'OVERLAP',
        severity: 'ERROR',
        message: `${displayStaff} is already scheduled during this window (${s.roleRequired}).`,
      });
    } else {
      const gapBeforeHrs = (candStart - sEnd) / 3600000;
      const gapAfterHrs = (sStart - candEnd) / 3600000;
      if ((gapBeforeHrs >= 0 && gapBeforeHrs < 11) || (gapAfterHrs >= 0 && gapAfterHrs < 11)) {
        const minGap = Math.min(
          gapBeforeHrs >= 0 ? gapBeforeHrs : Infinity,
          gapAfterHrs >= 0 ? gapAfterHrs : Infinity
        );
        alerts.push({
          type: 'FATIGUE',
          severity: 'WARNING',
          message: `Fatigue Alert: Only ${minGap.toFixed(1)}h rest between shifts (min 11h recommended).`,
        });
      }
    }
  }

  const candHrs = Math.max(0, (candEnd - candStart) / 3600000);
  const totalHrs =
    staffShifts.reduce(
      (sum, s) => sum + Math.max(0, (new Date(s.endTime).getTime() - new Date(s.startTime).getTime()) / 3600000),
      0
    ) + candHrs;

  if (totalHrs > 40) {
    alerts.push({
      type: 'OVERTIME',
      severity: 'WARNING',
      message: `Overtime Warning: ${displayStaff} reaches ${totalHrs.toFixed(1)}h scheduled (> 40h cap).`,
    });
  }

  const shiftDateStr = new Date(candStart).toISOString().split('T')[0];
  const candEndDateObj = new Date(candEnd);
  for (const leave of leaveRequests) {
    if (
      leave.status === 'APPROVED' &&
      (!candidate.teamId || !leave.teamId || leave.teamId === candidate.teamId) &&
      matchesLocalLeaveEmployee(candidate, leave) &&
      shiftDateStr >= leave.startDate &&
      shiftDateStr <= leave.endDate
    ) {
      let overlaps = true;
      if (leave.isPartialDay && leave.startTime && leave.endTime) {
        const [lsh, lsm] = leave.startTime.split(':').map(Number);
        const [leh, lem] = leave.endTime.split(':').map(Number);
        const sMins = candStartDate.getHours() * 60 + candStartDate.getMinutes();
        const eMins = candEndDateObj.getHours() * 60 + candEndDateObj.getMinutes();
        const lsMins = lsh * 60 + (lsm || 0);
        const leMins = leh * 60 + (lem || 0);
        overlaps = sMins < leMins && lsMins < eMins;
      }
      if (overlaps) {
        alerts.push({
          type: 'LEAVE',
          severity: 'ERROR',
          message: `${displayStaff} has approved ${leave.leaveType} leave (${leave.startDate} to ${leave.endDate}${leave.isPartialDay && leave.startTime ? ` ${leave.startTime}-${leave.endTime}` : ''}).`,
        });
      }
    }
  }

  const availStatus = getMemberAvailabilityStatus(
    {
      teamId: candidate.teamId,
      userId: candidate.assignedUserId,
      invitedEmail: candidate.invitedEmail,
      staffName: staff,
    },
    candidate.startTime,
    employeeAvailabilityByKey
  );
  if (availStatus.tone === 'OFF') {
    const jsDay = candStartDate.getDay();
    const monIdx = jsDay === 0 ? 6 : jsDay - 1;
    const dayNames = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    alerts.push({
      type: 'AVAILABILITY',
      severity: 'WARNING',
      message: `${displayStaff} marked ${dayNames[monIdx]} as Unavailable in weekly availability.`,
    });
  } else if (availStatus.tone === 'WARN') {
    alerts.push({
      type: 'AVAILABILITY',
      severity: 'WARNING',
      message: `${displayStaff}'s shift preference is "${availStatus.label}" for this day.`,
    });
  }

  return alerts;
}

interface ScheduleState {
  companyName: string;
  teamId: string;
  inviteCode: string;
  plan: PlanTier;
  seatsLimit: number;
  subscriptionStatus: SubscriptionStatus;
  trialEndsAt: string;
  /** Active non-archived department names sorted by sortOrder for the signed-in org */
  departments: string[];
  departmentItems: Department[];
  orgRoles: OrgRole[];
  shiftTemplates: ShiftTemplate[];
  departmentLabelByOrg: Record<string, DepartmentLabelSetting | string>;
  industryByOrg: Record<string, { industry: string; customIndustry?: string }>;
  countryByOrg: Record<string, { countryCode: string; countryName: string }>;
  orgTenantCache: Record<string, TenantScopedData>;
  shifts: ShiftScheduleItem[];
  teamMembers: TeamMemberItem[];
  localPersonalInvites: PersonalInviteRecord[];
  incomingPersonalInvites: {
    id: string;
    teamId: string;
    teamName: string;
    inviteCode: string;
    email: string;
    fullName?: string;
    skillArea?: string;
    role: 'MANAGER' | 'STAFF';
    token?: string;
    serverIssuedToken?: boolean;
  }[];
  swapOffers: PeerSwapOffer[];
  disputes: ShiftDisputeItem[];
  activityFeed: TeamActivityItem[];
  timeEntries: TimeEntryItem[];
  availability: DayAvailability[];
  employeeAvailabilityByKey: Record<string, DayAvailability[]>;
  availabilityHistory: AvailabilityHistoryItem[];
  availabilityRequests: AvailabilityChangeRequestItem[];
  localEmployeeSeqByOrg: Record<string, number>;
  leaveRequests: TimeOffRequestItem[];
  absenceReports: AbsenceReportItem[];
  selectedWeekStart: string;
  schedulingRules: TeamSchedulingRules;
  staffingRequirementsByWeek: Record<string, StaffingRequirementItem[]>;
  builderIssues: WeeklyReviewIssueItem[];
  builderMemberStats: MemberWeeklyStatItem[];
  builderCoverage: WindowCoverageItem[];
  userSettings: UserNotificationSettings;
  isLoading: boolean;
  hasSyncedOnce: boolean;
  syncStatus: 'IDLE' | 'LOADING' | 'ERROR' | 'OFFLINE';
  syncError: string | null;
  unitsConfigured: boolean;
  schedulePublished: boolean;
  readActivityIds: string[];
  activeFilter: 'ALL' | 'MY_SHIFTS' | 'OPEN';
  scheduleFilter: 'ALL' | 'OPEN';
  teamFilter: 'ALL' | 'PENDING' | 'INVITED';
  searchQuery: string;
  selectedDepartment: string;
  selectedBranch: string;
  calendarView: 'LIST' | 'GRID';
  selectedDayIndex: number;
  scrollPositions: Record<'home' | 'schedule' | 'team' | 'inbox', number>;

  setFilter: (filter: 'ALL' | 'MY_SHIFTS' | 'OPEN') => void;
  setScheduleFilter: (filter: 'ALL' | 'OPEN') => void;
  setTeamFilter: (filter: 'ALL' | 'PENDING' | 'INVITED') => void;
  setSearchQuery: (query: string) => void;
  setSelectedDepartment: (dept: string) => void;
  setSelectedBranch: (branch: string) => void;
  setCalendarView: (view: 'LIST' | 'GRID') => void;
  setSelectedDayIndex: (index: number) => void;
  setSelectedWeekStart: (weekStart: string) => void;
  markUnitsConfigured: () => void;
  publishSchedule: (weekStartOverride?: string, accessToken?: string) => Promise<number>;
  fetchScheduleBuilderWeek: (weekStartOverride?: string, accessToken?: string) => Promise<void>;
  saveStaffingRequirements: (
    payload: {
      weekStart: string;
      requirements?: StaffingRequirementItem[];
      teamDefaults?: Partial<TeamSchedulingRules>;
      memberLimits?: Array<{
        userId: string;
        targetWorkingDays?: number;
        maxWorkingDays?: number;
        targetWeeklyHours?: number;
        maxWeeklyHours?: number;
      }>;
    },
    accessToken?: string
  ) => Promise<void>;
  copyPreviousWeekToDraft: (targetWeekStart: string, accessToken?: string) => Promise<number>;
  markActivityRead: (ids: string[]) => void;
  setScrollPosition: (tab: 'home' | 'schedule' | 'team' | 'inbox', y: number) => void;
  setDemoTrialState: (mode: 'NORMAL_TRIAL' | 'REMINDER_TRIAL' | 'EXPIRED') => void;

  // Departments, Roles & Shift Templates (per organization)
  addDepartment: (name: string, category?: string) => void;
  addDepartmentsBatch: (names: string[], accessToken?: string, category?: string) => Promise<Department[]>;
  renameDepartment: (deptId: string, newName: string) => void;
  reorderDepartment: (deptId: string, direction: 'UP' | 'DOWN') => void;
  archiveDepartment: (deptId: string) => void;
  restoreDepartment: (deptId: string) => void;
  removeDepartment: (name: string) => void;
  setOrganizationDepartmentLabel: (label: DepartmentLabelSetting | string) => void;
  setOrganizationIndustry: (industry: string, customIndustry?: string, accessToken?: string) => void;
  setOrganizationCountry: (countryCode: string, countryName: string, accessToken?: string) => void;
  addOrgRole: (name: string) => string | undefined;
  addOrgRolesBatch: (names: string[]) => OrgRole[];
  renameOrgRole: (roleId: string, newName: string) => void;
  reorderOrgRole: (roleId: string, direction: 'UP' | 'DOWN') => void;
  archiveOrgRole: (roleId: string) => void;
  restoreOrgRole: (roleId: string) => void;
  addShiftTemplate: (tpl: { name: string; startTime: string; endTime: string }) => void;
  updateShiftTemplate: (templateId: string, updates: { name?: string; startTime?: string; endTime?: string }) => void;
  reorderShiftTemplate: (templateId: string, direction: 'UP' | 'DOWN') => void;
  archiveShiftTemplate: (templateId: string) => void;
  restoreShiftTemplate: (templateId: string) => void;
  loadSampleOrganization: (org: SampleOrganizationBundle) => void;
  initializeDemoSchedule: (org?: SampleOrganizationBundle) => void;
  updateUserSettings: (updates: Partial<UserNotificationSettings>) => void;

  // Company Actions
  hydrateCompanyWorkspace: (team: {
    id: string;
    name: string;
    plan?: PlanTier;
    seatsLimit?: number;
    subscriptionStatus?: SubscriptionStatus;
    trialEndsAt?: string;
    inviteCode?: string;
    industry?: string;
    customIndustry?: string;
    countryCode?: string;
    countryName?: string;
  }, owner?: {
    id?: string;
    name?: string;
    email?: string;
    membershipId?: string;
    rotaEmployeeId?: string;
    companyStaffId?: string | null;
  }) => void;
  clearForUnassignedWorker: () => void;
  syncFromServer: (
    accessToken: string,
    role: 'OWNER' | 'MANAGER' | 'STAFF',
    teamId?: string,
    currentUserName?: string,
    onMembershipsUpdated?: (memberships: any[]) => void
  ) => Promise<void>;
  createShiftRotation: (newShift: Omit<ShiftScheduleItem, 'id'>, accessToken?: string) => Promise<ShiftScheduleItem>;
  updateShiftRotation: (shiftId: string, updates: Partial<ShiftScheduleItem>, accessToken?: string) => Promise<void>;
  deleteShiftRotation: (shiftId: string, accessToken?: string) => Promise<void>;
  copyPreviousWeekShifts: () => Promise<number>;
  sendStaffInvite: (
    email: string,
    role: 'MANAGER' | 'STAFF',
    accessToken?: string,
    profile?: { fullName?: string; skillArea?: string; mobile?: string; assignedBranch?: string; companyStaffId?: string }
  ) => Promise<{
    deepLink: string;
    openUrl?: string;
    inviteCode: string;
    token: string;
    companyStaffId?: string | null;
    emailProvider?: string;
    emailDelivered?: boolean;
    emailError?: string | null;
  }>;
  updateMemberCompanyStaffId: (
    userId: string,
    companyStaffId: string | null,
    accessToken?: string
  ) => Promise<void>;
  resolveInviteLink: (params: { token?: string; code?: string }) => Promise<ResolvedInvitePreview>;
  lookupPendingInvitesByEmail: (email: string) => Promise<PersonalInviteRecord[]>;
  approveMember: (
    memberId: string,
    accessToken?: string,
    approvalDetails?: {
      relationshipConfirmed?: boolean;
      relationshipType?: string;
      relationshipNote?: string;
      primaryWorkplace?: string;
      additionalWorkplaces?: string[];
      department?: string;
      role?: 'STAFF' | 'MANAGER';
      position?: string;
    }
  ) => Promise<void>;
  rejectMember: (memberId: string, accessToken?: string) => Promise<void>;
  approveSwap: (
    shiftId: string,
    target: string | { userId?: string; name: string; rotaEmployeeId?: string; companyStaffId?: string | null },
    reviewerNotes?: string
  ) => Promise<void>;
  rejectSwap: (shiftId: string, reason?: string) => Promise<void>;
  resolveDispute: (disputeId: string, decision: 'RESOLVED' | 'REJECTED', adminNotes?: string) => Promise<void>;
  reviewLeaveRequest: (requestId: string, decision: 'APPROVED' | 'REJECTED') => Promise<void>;
  fetchRequestsBundle: (accessToken?: string, teamIdOverride?: string) => Promise<void>;
  submitAvailabilityRequest: (
    payload: {
      effectiveFrom: string;
      effectiveTo?: string | null;
      requestedDays: Array<{
        dayIndex: number;
        isAvailable: boolean;
        preferredWindow?: DayAvailability['preferredWindow'];
        startTime?: string | null;
        endTime?: string | null;
      }>;
      reason: string;
      idempotencyKey?: string;
    },
    accessToken?: string
  ) => Promise<{ request: AvailabilityChangeRequestItem; conflictingShifts: ShiftScheduleItem[] }>;
  withdrawAvailabilityRequest: (requestId: string, accessToken?: string) => Promise<void>;
  reviewAvailabilityRequest: (
    requestId: string,
    payload: {
      decision: 'APPROVE' | 'REJECT' | 'REQUEST_CLARIFICATION';
      managerComment?: string;
      clarificationPrompt?: string;
    },
    accessToken?: string
  ) => Promise<{ status: string; conflictingShifts: ShiftScheduleItem[] }>;
  submitTimeOffRequest: (
    payload: {
      startDate: string;
      endDate: string;
      isPartialDay?: boolean;
      startTime?: string | null;
      endTime?: string | null;
      leaveType: TimeOffRequestItem['leaveType'];
      reason: string;
      explanation?: string;
      idempotencyKey?: string;
      identityOverride?: {
        teamId?: string;
        userId?: string;
        membershipId?: string;
        rotaEmployeeId?: string;
        companyStaffId?: string | null;
        staffName?: string;
      };
    },
    accessToken?: string
  ) => Promise<{ request: TimeOffRequestItem; conflictingShifts: ShiftScheduleItem[] }>;
  withdrawTimeOffRequest: (requestId: string, accessToken?: string) => Promise<void>;
  requestTimeOffCancellation: (requestId: string, reason: string, accessToken?: string) => Promise<void>;
  reviewTimeOffRequest: (
    requestId: string,
    payload: {
      decision: 'APPROVE' | 'REJECT' | 'REQUEST_CLARIFICATION' | 'APPROVE_CANCELLATION' | 'REJECT_CANCELLATION';
      managerComment?: string;
      clarificationPrompt?: string;
    },
    accessToken?: string
  ) => Promise<{ status: string; conflictingShifts: ShiftScheduleItem[] }>;
  submitAbsenceReport: (
    payload: {
      shiftId?: string | null;
      absenceDate: string;
      absenceTime?: string | null;
      category: AbsenceReportItem['category'];
      explanation: string;
      idempotencyKey?: string;
    },
    accessToken?: string
  ) => Promise<{ report: AbsenceReportItem; affectedShift?: ShiftScheduleItem | null }>;
  manageAbsenceReport: (
    reportId: string,
    payload: {
      action: 'ACKNOWLEDGE' | 'FLAG_COVERAGE' | 'RESOLVE';
      managerNotes?: string;
    },
    accessToken?: string
  ) => Promise<void>;
  approveTimeEntry: (entryId: string, accessToken?: string) => Promise<void>;

  // Staff Actions
  clockInShift: (
    shiftId: string,
    staffName: string,
    roleRequired: string,
    locationNote?: string,
    identity?: { teamId?: string; userId?: string; membershipId?: string; rotaEmployeeId?: string; companyStaffId?: string | null }
  ) => void;
  toggleBreakEntry: (entryId: string) => void;
  clockOutEntry: (entryId: string) => void;
  updateDayAvailability: (
    dayIndex: number,
    isAvailable: boolean,
    preferredWindow?: DayAvailability['preferredWindow'],
    customStartHour?: number,
    customEndHour?: number,
    identity?: string | { teamId?: string; userId?: string; memberId?: string; invitedEmail?: string; staffName?: string }
  ) => void;
  submitLeaveRequest: (
    identity: string | { teamId?: string; userId?: string; membershipId?: string; rotaEmployeeId?: string; companyStaffId?: string | null; staffName: string },
    startDate: string,
    endDate: string,
    leaveType: TimeOffRequestItem['leaveType'],
    reason: string
  ) => Promise<void>;
  joinCompanyByInvite: (
    inviteCode: string,
    userName?: string,
    userEmail?: string,
    accessToken?: string,
    inviteToken?: string
  ) => Promise<{
    success: boolean;
    companyName: string;
    teamId: string;
    membershipStatus: 'PENDING' | 'ACTIVE';
    role: 'MANAGER' | 'STAFF';
  }>;
  requestSwap: (
    shiftId: string,
    reason?: string,
    routeType?: 'PEER' | 'ADMIN',
    fromStaffName?: string
  ) => Promise<void>;
  respondToSwapOffer: (
    offerId: string,
    decision: 'ACCEPT' | 'REJECT',
    acceptingIdentity?: string | { userId?: string; name: string; rotaEmployeeId?: string; companyStaffId?: string | null }
  ) => Promise<{ autoApproved: boolean; conflictMessage?: string }>;
  revertPeerSwap: (activityId: string) => Promise<void>;
  submitDispute: (
    shiftId: string,
    roleRequired: string,
    staffName: string,
    category: ShiftDisputeItem['category'],
    reason: string,
    identity?: { userId?: string; rotaEmployeeId?: string }
  ) => Promise<void>;
  pickupShift: (
    shiftId: string,
    userName: string,
    accessToken?: string,
    userId?: string
  ) => Promise<void>;
  invalidateForOrganization: (nextTeamId: string, nextTeamName?: string) => void;
  clearSchedule: () => void;
  resetToDemoSchedule: () => void;
}

const INITIAL_DEPARTMENTS: string[] = [];

export function activeDepartmentNames(items: Department[], orgId: string, category?: string): string[] {
  return [...items]
    .filter(
      (d) =>
        !d.archived &&
        (!orgId || d.orgId === orgId) &&
        (!category || resolveDepartmentCategory(d) === category)
    )
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((d) => d.name);
}

function saveTenantSnapshot(
  cache: Record<string, TenantScopedData>,
  orgId: string,
  state: Pick<
    ScheduleState,
    | 'companyName'
    | 'inviteCode'
    | 'departmentLabelByOrg'
    | 'departmentItems'
    | 'orgRoles'
    | 'shiftTemplates'
    | 'shifts'
    | 'teamMembers'
    | 'localPersonalInvites'
  >
): Record<string, TenantScopedData> {
  if (!orgId) return cache;
  return {
    ...cache,
    [orgId]: {
      companyName: state.companyName,
      inviteCode: state.inviteCode,
      departmentLabel: state.departmentLabelByOrg[orgId],
      departmentItems: state.departmentItems.filter((d) => d.orgId === orgId),
      orgRoles: state.orgRoles.filter((r) => r.orgId === orgId),
      shiftTemplates: state.shiftTemplates.filter((t) => t.orgId === orgId),
      shifts: state.shifts.filter((s) => !s.teamId || s.teamId === orgId),
      teamMembers: state.teamMembers,
      localPersonalInvites: state.localPersonalInvites.filter((inv) => inv.teamId === orgId),
    },
  };
}

const INITIAL_MEMBERS: TeamMemberItem[] = [];

const INITIAL_COMPANY_SHIFTS: ShiftScheduleItem[] = [];

const INITIAL_TIME_ENTRIES: TimeEntryItem[] = [];

const INITIAL_AVAILABILITY: DayAvailability[] = [
  { dayIndex: 0, dayName: 'Monday', isAvailable: false, preferredWindow: 'ALL' },
  { dayIndex: 1, dayName: 'Tuesday', isAvailable: false, preferredWindow: 'ALL' },
  { dayIndex: 2, dayName: 'Wednesday', isAvailable: false, preferredWindow: 'ALL' },
  { dayIndex: 3, dayName: 'Thursday', isAvailable: false, preferredWindow: 'ALL' },
  { dayIndex: 4, dayName: 'Friday', isAvailable: false, preferredWindow: 'ALL' },
  { dayIndex: 5, dayName: 'Saturday', isAvailable: false, preferredWindow: 'ALL' },
  { dayIndex: 6, dayName: 'Sunday', isAvailable: false, preferredWindow: 'ALL' },
];

const INITIAL_STAFF_AVAILABILITY: Record<string, DayAvailability[]> = {};

const INITIAL_LEAVE: TimeOffRequestItem[] = [];

const INITIAL_SWAP_OFFERS: PeerSwapOffer[] = [];

const INITIAL_ACTIVITY_FEED: TeamActivityItem[] = [];

const INITIAL_DISPUTES: ShiftDisputeItem[] = [];

const EMPTY_AVAILABILITY_TEMPLATE: DayAvailability[] = [
  { dayIndex: 0, dayName: 'Monday', isAvailable: false, preferredWindow: 'ALL' },
  { dayIndex: 1, dayName: 'Tuesday', isAvailable: false, preferredWindow: 'ALL' },
  { dayIndex: 2, dayName: 'Wednesday', isAvailable: false, preferredWindow: 'ALL' },
  { dayIndex: 3, dayName: 'Thursday', isAvailable: false, preferredWindow: 'ALL' },
  { dayIndex: 4, dayName: 'Friday', isAvailable: false, preferredWindow: 'ALL' },
  { dayIndex: 5, dayName: 'Saturday', isAvailable: false, preferredWindow: 'ALL' },
  { dayIndex: 6, dayName: 'Sunday', isAvailable: false, preferredWindow: 'ALL' },
];

let latestSyncRequestSeq = 0;
let latestRequestsBundleSeq = 0;

function filterAvailabilityByOrg(
  map: Record<string, DayAvailability[]>,
  orgId: string
): Record<string, DayAvailability[]> {
  if (!orgId) return {};
  const prefix = `${orgId}::`;
  const filtered: Record<string, DayAvailability[]> = {};
  for (const [k, v] of Object.entries(map || {})) {
    if (k.startsWith(prefix)) {
      filtered[k] = v;
    }
  }
  return filtered;
}

function buildClearedOrgSlice(nextTeamId = '', nextCompanyName = '') {
  return {
    teamId: nextTeamId,
    companyName: nextCompanyName,
    inviteCode: '',
    plan: PUBLIC_PLAN_CONFIG.defaultTrialTier,
    seatsLimit: PUBLIC_PLAN_CONFIG.trialSeats,
    subscriptionStatus: 'TRIALING' as SubscriptionStatus,
    trialEndsAt: new Date(Date.now() + PUBLIC_PLAN_CONFIG.trialDays * 24 * 60 * 60 * 1000).toISOString(),
    departments: [] as string[],
    departmentItems: [] as Department[],
    orgRoles: [] as OrgRole[],
    shiftTemplates: [] as ShiftTemplate[],
    shifts: [] as ShiftScheduleItem[],
    teamMembers: [] as TeamMemberItem[],
    localPersonalInvites: [] as PersonalInviteRecord[],
    incomingPersonalInvites: [] as ScheduleState['incomingPersonalInvites'],
    swapOffers: [] as PeerSwapOffer[],
    disputes: [] as ShiftDisputeItem[],
    activityFeed: [] as TeamActivityItem[],
    timeEntries: [] as TimeEntryItem[],
    availability: EMPTY_AVAILABILITY_TEMPLATE.map((d) => ({ ...d })),
    employeeAvailabilityByKey: {} as Record<string, DayAvailability[]>,
    availabilityHistory: [] as ScheduleState['availabilityHistory'],
    availabilityRequests: [] as AvailabilityChangeRequestItem[],
    leaveRequests: [] as TimeOffRequestItem[],
    absenceReports: [] as AbsenceReportItem[],
    schedulingRules: {
      defaultTargetWorkingDays: null,
      defaultMaxWorkingDays: null,
      defaultWeeklyHoursLimit: null,
      defaultMinRestHours: null,
    },
    staffingRequirementsByWeek: {} as ScheduleState['staffingRequirementsByWeek'],
    builderIssues: [] as ScheduleState['builderIssues'],
    builderMemberStats: [] as ScheduleState['builderMemberStats'],
    builderCoverage: [] as ScheduleState['builderCoverage'],
    hasSyncedOnce: false,
    syncStatus: 'IDLE' as const,
    syncError: null as string | null,
    unitsConfigured: false,
    schedulePublished: false,
    selectedDepartment: 'ALL',
    selectedBranch: 'ALL',
  };
}

function assertWorkspaceWritable(state: ScheduleState) {
  const info = getTrialStatusInfo(state.subscriptionStatus, state.trialEndsAt);
  if (info.isReadOnly) {
    throw new Error(COPY.trial.readOnlyAlertBody);
  }
}

export const useScheduleStore = create<ScheduleState>((set, get) => ({
  companyName: '',
  teamId: '',
  inviteCode: '',
  plan: PUBLIC_PLAN_CONFIG.defaultTrialTier,
  seatsLimit: PUBLIC_PLAN_CONFIG.trialSeats,
  subscriptionStatus: 'TRIALING',
  trialEndsAt: new Date(Date.now() + PUBLIC_PLAN_CONFIG.trialDays * 24 * 60 * 60 * 1000).toISOString(),
  departments: INITIAL_DEPARTMENTS,
  departmentItems: [],
  orgRoles: [],
  shiftTemplates: [],
  departmentLabelByOrg: {},
  industryByOrg: {},
  countryByOrg: {},
  orgTenantCache: {},
  shifts: INITIAL_COMPANY_SHIFTS,
  teamMembers: INITIAL_MEMBERS,
  localPersonalInvites: [],
  incomingPersonalInvites: [],
  swapOffers: INITIAL_SWAP_OFFERS,
  disputes: INITIAL_DISPUTES,
  activityFeed: INITIAL_ACTIVITY_FEED,
  timeEntries: INITIAL_TIME_ENTRIES,
  availability: INITIAL_AVAILABILITY,
  employeeAvailabilityByKey: INITIAL_STAFF_AVAILABILITY,
  availabilityHistory: [],
  availabilityRequests: [],
  localEmployeeSeqByOrg: {},
  leaveRequests: INITIAL_LEAVE,
  absenceReports: [],
  selectedWeekStart: (() => {
    const now = new Date();
    const jsDay = now.getDay();
    const diff = now.getDate() - jsDay + (jsDay === 0 ? -6 : 1);
    const mon = new Date(now.getFullYear(), now.getMonth(), diff);
    return `${mon.getFullYear()}-${String(mon.getMonth() + 1).padStart(2, '0')}-${String(mon.getDate()).padStart(2, '0')}`;
  })(),
  schedulingRules: {
    defaultTargetWorkingDays: null,
    defaultMaxWorkingDays: null,
    defaultWeeklyHoursLimit: null,
    defaultMinRestHours: null,
  },
  staffingRequirementsByWeek: {},
  builderIssues: [],
  builderMemberStats: [],
  builderCoverage: [],
  userSettings: {
    quietHoursEnabled: true,
    quietHoursStart: '22:00',
    quietHoursEnd: '06:00',
    timezone: 'Africa/Lagos',
    notifyShiftChanges: true,
    notifySwapRequests: true,
    notifyBilling: true,
  },
  isLoading: false,
  hasSyncedOnce: false,
  syncStatus: 'IDLE',
  syncError: null,
  unitsConfigured: false,
  schedulePublished: false,
  readActivityIds: [],
  activeFilter: 'ALL',
  scheduleFilter: 'ALL',
  teamFilter: 'ALL',
  searchQuery: '',
  selectedDepartment: 'ALL',
  selectedBranch: 'ALL',
  calendarView: 'LIST',
  selectedDayIndex: new Date().getDay() === 0 ? 6 : new Date().getDay() - 1,
  scrollPositions: { home: 0, schedule: 0, team: 0, inbox: 0 },

  setFilter: (filter) => set({ activeFilter: filter }),
  setScheduleFilter: (filter) => set({ scheduleFilter: filter }),
  setTeamFilter: (filter) => set({ teamFilter: filter }),
  setSearchQuery: (query) => set({ searchQuery: query }),
  setSelectedDepartment: (dept) => set({ selectedDepartment: dept }),
  setSelectedBranch: (branch) => set({ selectedBranch: branch }),
  setCalendarView: (view) => set({ calendarView: view }),
  setSelectedDayIndex: (index) => set({ selectedDayIndex: index }),
  setSelectedWeekStart: (weekStart) => set({ selectedWeekStart: weekStart }),
  markUnitsConfigured: () => set({ unitsConfigured: true }),
  publishSchedule: async (weekStartOverride, accessTokenOverride) => {
    assertWorkspaceWritable(get());
    const authState = useAuthStore.getState();
    const token = accessTokenOverride || authState.accessToken || undefined;
    const weekStart = weekStartOverride || get().selectedWeekStart;
    const teamId = get().teamId || authState.user?.teamId || '';
    const startMs = new Date(`${weekStart}T00:00:00Z`).getTime();
    const endMs = startMs + 7 * 86400000;

    let publishedCount = 0;
    if (token && !token.startsWith('demo_') && teamId) {
      const res = await fetch(`${API_BASE_URL}/api/teams/${teamId}/schedule-builder/publish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ weekStart, confirmed: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not publish schedule.');
      }
      publishedCount = Number(data.publishedCount || 0);
    }

    const current = get().shifts;
    const updated = current.map((s) => {
      const t = new Date(s.startTime).getTime();
      const matchesWeek = !weekStartOverride || (t >= startMs && t < endMs);
      if (s.status === 'DRAFT' && matchesWeek) {
        if (!token || token.startsWith('demo_')) publishedCount++;
        return { ...s, status: 'PUBLISHED' as const };
      }
      return s;
    });
    set({ shifts: updated, schedulePublished: true });
    if (token && !token.startsWith('demo_') && teamId) {
      await get().fetchScheduleBuilderWeek(weekStart, token);
    }
    return publishedCount || updated.length;
  },
  fetchScheduleBuilderWeek: async (weekStartOverride, accessTokenOverride) => {
    const authState = useAuthStore.getState();
    const token = accessTokenOverride || authState.accessToken || undefined;
    const weekStart = weekStartOverride || get().selectedWeekStart;
    const teamId = get().teamId || authState.user?.teamId || '';
    if (!token || token.startsWith('demo_') || !teamId) return;

    try {
      const res = await fetch(
        `${API_BASE_URL}/api/teams/${teamId}/schedule-builder?weekStart=${encodeURIComponent(weekStart)}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (!data) return;

      const startMs = new Date(`${weekStart}T00:00:00Z`).getTime();
      const endMs = startMs + 7 * 86400000;
      const incomingShifts: ShiftScheduleItem[] = Array.isArray(data.shifts)
        ? data.shifts.map((s: any) => ({
            id: s.id,
            teamId: s.teamId || teamId,
            teamName: get().companyName,
            assignedUserId: s.assignedUserId || s.userId,
            assignedMembershipId: s.assignedMembershipId,
            rotaEmployeeId: s.rotaEmployeeId,
            companyStaffId: s.companyStaffId ?? null,
            invitedEmail: s.invitedEmail,
            roleRequired: s.roleRequired,
            department: s.department || 'General',
            branch: s.branch || undefined,
            location: s.location || undefined,
            startTime: s.startTime,
            endTime: s.endTime,
            assignedStaffName:
              s.assignedStaffName ||
              (s.status === 'OPEN' ? 'Unassigned (Open)' : 'Assigned Team Member'),
            assignedStaffRole: 'Team Member',
            rotationPattern: s.rotationPattern || 'Custom',
            status: s.status || 'PUBLISHED',
            notes: s.notes,
            needsCoverage: Boolean(s.needsCoverage),
            conflictFlag: Boolean(s.conflictFlag),
            conflictReason: s.conflictReason || null,
            slotsNeeded: typeof s.slotsNeeded === 'number' ? s.slotsNeeded : 1,
            slotsFilled: s.status === 'OPEN' ? 0 : 1,
          }))
        : [];

      const otherWeekShifts = get().shifts.filter((s) => {
        if (s.teamId && s.teamId !== teamId) return true;
        const t = new Date(s.startTime).getTime();
        return t < startMs || t >= endMs;
      });

      set((state) => ({
        shifts: [...otherWeekShifts, ...incomingShifts],
        ...(data.rules ? { schedulingRules: data.rules } : {}),
        ...(Array.isArray(data.staffingRequirements)
          ? {
              staffingRequirementsByWeek: {
                ...state.staffingRequirementsByWeek,
                [weekStart]: data.staffingRequirements,
              },
            }
          : {}),
        ...(Array.isArray(data.issues) ? { builderIssues: data.issues } : {}),
        ...(Array.isArray(data.memberStats) ? { builderMemberStats: data.memberStats } : {}),
        ...(Array.isArray(data.coverageByDayWindow)
          ? { builderCoverage: data.coverageByDayWindow }
          : {}),
        ...(Array.isArray(data.members)
          ? {
              teamMembers: data.members.map((m: any) => ({
                id: m.id || m.userId,
                userId: m.userId || m.id,
                membershipId: m.membershipId,
                rotaEmployeeId: m.rotaEmployeeId,
                companyStaffId: m.companyStaffId ?? null,
                name: m.name || m.email?.split('@')[0] || 'Team Member',
                email: m.email || '',
                role: m.role || 'STAFF',
                skillArea: m.skillArea || 'Team Member',
                assignedBranch: m.assignedBranch || null,
                authorizedBranches: m.authorizedBranches || null,
                membershipStatus: m.membershipStatus || 'ACTIVE',
                targetWorkingDays: m.targetWorkingDays,
                maxWorkingDays: m.maxWorkingDays,
                targetWeeklyHours: m.targetWeeklyHours,
                maxWeeklyHours: m.maxWeeklyHours,
                joinedAt: m.joinedAt || new Date().toISOString(),
              })),
            }
          : {}),
      }));
    } catch { }
  },
  saveStaffingRequirements: async (payload, accessTokenOverride) => {
    assertWorkspaceWritable(get());
    const authState = useAuthStore.getState();
    const token = accessTokenOverride || authState.accessToken || undefined;
    const teamId = get().teamId || authState.user?.teamId || '';
    if (token && !token.startsWith('demo_') && teamId) {
      const res = await fetch(`${API_BASE_URL}/api/teams/${teamId}/schedule-builder/requirements`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not save staffing requirements.');
      }
    }
    set((state) => ({
      ...(payload.requirements
        ? {
            staffingRequirementsByWeek: {
              ...state.staffingRequirementsByWeek,
              [payload.weekStart]: payload.requirements,
            },
          }
        : {}),
      ...(payload.teamDefaults
        ? { schedulingRules: { ...state.schedulingRules, ...payload.teamDefaults } }
        : {}),
    }));
    if (token && !token.startsWith('demo_') && teamId) {
      await get().fetchScheduleBuilderWeek(payload.weekStart, token);
    }
  },
  copyPreviousWeekToDraft: async (targetWeekStart, accessTokenOverride) => {
    assertWorkspaceWritable(get());
    const authState = useAuthStore.getState();
    const token = accessTokenOverride || authState.accessToken || undefined;
    const teamId = get().teamId || authState.user?.teamId || '';
    if (token && !token.startsWith('demo_') && teamId) {
      const res = await fetch(`${API_BASE_URL}/api/teams/${teamId}/schedule-builder/copy-previous`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ targetWeekStart }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not copy previous week schedule.');
      }
      await get().fetchScheduleBuilderWeek(targetWeekStart, token);
      return Number(data.copiedCount || 0);
    }

    const targetStartMs = new Date(`${targetWeekStart}T00:00:00Z`).getTime();
    const prevStartMs = targetStartMs - 7 * 86400000;
    const prevShifts = get().shifts.filter((s) => {
      const t = new Date(s.startTime).getTime();
      return t >= prevStartMs && t < targetStartMs;
    });
    const clones: ShiftScheduleItem[] = prevShifts.map((s, idx) => ({
      ...s,
      id: `shift-draft-${Date.now()}-${idx}`,
      startTime: new Date(new Date(s.startTime).getTime() + 7 * 86400000).toISOString(),
      endTime: new Date(new Date(s.endTime).getTime() + 7 * 86400000).toISOString(),
      status: s.status === 'OPEN' ? 'OPEN' : 'DRAFT',
    }));
    set((state) => ({ shifts: [...state.shifts, ...clones] }));
    return clones.length;
  },
  markActivityRead: (ids) => {
    if (!ids.length) return;
    set((s) => {
      const existing = new Set(s.readActivityIds);
      let changed = false;
      for (const id of ids) {
        if (!existing.has(id)) {
          existing.add(id);
          changed = true;
        }
      }
      return changed ? { readActivityIds: Array.from(existing) } : s;
    });
  },
  setScrollPosition: (tab, y) =>
    set((s) => ({
      scrollPositions: { ...s.scrollPositions, [tab]: Math.max(0, y) },
    })),

  setDemoTrialState: (mode) => {
    if (mode === 'NORMAL_TRIAL') {
      set({
        plan: PUBLIC_PLAN_CONFIG.defaultTrialTier,
        seatsLimit: PUBLIC_PLAN_CONFIG.trialSeats,
        subscriptionStatus: 'TRIALING',
        trialEndsAt: new Date(Date.now() + 12 * 24 * 60 * 60 * 1000).toISOString(),
      });
    } else if (mode === 'REMINDER_TRIAL') {
      set({
        plan: PUBLIC_PLAN_CONFIG.defaultTrialTier,
        seatsLimit: PUBLIC_PLAN_CONFIG.trialSeats,
        subscriptionStatus: 'TRIALING',
        trialEndsAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
      });
    } else if (mode === 'EXPIRED') {
      set({
        plan: PUBLIC_PLAN_CONFIG.defaultTrialTier,
        seatsLimit: PUBLIC_PLAN_CONFIG.trialSeats,
        subscriptionStatus: 'EXPIRED',
        trialEndsAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      });
    } else {
      // No production path may grant paid entitlement locally.
      set({
        plan: PUBLIC_PLAN_CONFIG.defaultTrialTier,
        seatsLimit: PUBLIC_PLAN_CONFIG.trialSeats,
        subscriptionStatus: 'TRIALING',
        trialEndsAt: new Date(Date.now() + PUBLIC_PLAN_CONFIG.trialDays * 24 * 60 * 60 * 1000).toISOString(),
      });
    }
  },

  addDepartment: (name, category) => {
    assertWorkspaceWritable(get());
    const trimmed = name.trim();
    if (!trimmed) return;
    const state = get();
    const orgId = state.teamId || useAuthStore.getState().user?.teamId || 'org-local';
    const activeLabel = resolveDepartmentLabel(state.departmentLabelByOrg, orgId).plural;
    const targetCategory = category?.trim() || activeLabel;
    if (
      state.departmentItems.some(
        (d) =>
          d.orgId === orgId &&
          !d.archived &&
          resolveDepartmentCategory(d) === targetCategory &&
          d.name.toLowerCase() === trimmed.toLowerCase()
      )
    ) {
      return;
    }
    const maxSort = state.departmentItems
      .filter((d) => d.orgId === orgId && resolveDepartmentCategory(d) === targetCategory)
      .reduce((m, d) => Math.max(m, d.sortOrder), -1);
    const nextItem: Department = {
      id: `dept-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      orgId,
      name: trimmed,
      archived: false,
      sortOrder: maxSort + 1,
      category: targetCategory,
    };
    set((s) => {
      const nextItems = [...s.departmentItems, nextItem];
      const currentCategory = resolveDepartmentLabel(s.departmentLabelByOrg, orgId).plural;
      const nextState = {
        unitsConfigured: true,
        departmentItems: nextItems,
        departments: activeDepartmentNames(nextItems, orgId, currentCategory),
      };
      return {
        ...nextState,
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, orgId, { ...s, ...nextState }),
      };
    });
    const token = useAuthStore.getState().accessToken;
    if (token && !token.startsWith('demo_') && orgId) {
      void fetch(`${API_BASE_URL}/api/teams/${orgId}/departments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          name: trimmed,
          category: targetCategory,
          sortOrder: nextItem.sortOrder,
        }),
      }).catch(() => {});
    }
  },

  renameDepartment: (deptId, newName) => {
    assertWorkspaceWritable(get());
    const trimmed = newName.trim();
    if (!trimmed) return;
    const state = get();
    const target = state.departmentItems.find((d) => d.id === deptId);
    if (!target) return;
    const orgId = target.orgId;
    const targetCategory = resolveDepartmentCategory(target);
    if (
      state.departmentItems.some(
        (d) =>
          d.id !== deptId &&
          d.orgId === orgId &&
          !d.archived &&
          resolveDepartmentCategory(d) === targetCategory &&
          d.name.toLowerCase() === trimmed.toLowerCase()
      )
    ) {
      throw new Error(`"${trimmed}" already exists in this organization.`);
    }
    const prevSnapshot = {
      departmentItems: state.departmentItems,
      departments: state.departments,
      shifts: state.shifts,
      selectedDepartment: state.selectedDepartment,
      selectedBranch: state.selectedBranch,
      orgTenantCache: state.orgTenantCache,
    };

    set((s) => {
      const nextItems = s.departmentItems.map((d) =>
        d.id === deptId ? { ...d, name: trimmed } : d
      );
      const nextShifts = s.shifts.map((sh) => {
        if (sh.teamId && sh.teamId !== orgId) return sh;
        if (targetCategory === 'Branches' && sh.branch === target.name) {
          return { ...sh, branch: trimmed };
        }
        if (targetCategory === 'Locations' && sh.location === target.name) {
          return { ...sh, location: trimmed };
        }
        if (targetCategory === 'Departments' && sh.department === target.name) {
          return { ...sh, department: trimmed };
        }
        return sh;
      });
      const nextSelectedDept =
        targetCategory === 'Departments' && s.selectedDepartment === target.name
          ? trimmed
          : s.selectedDepartment;
      const nextSelectedBranch =
        targetCategory === 'Branches' && s.selectedBranch === target.name
          ? trimmed
          : s.selectedBranch;
      const currentCategory = resolveDepartmentLabel(s.departmentLabelByOrg, orgId).plural;
      return {
        departmentItems: nextItems,
        departments: activeDepartmentNames(nextItems, orgId, currentCategory),
        shifts: nextShifts,
        selectedDepartment: nextSelectedDept,
        selectedBranch: nextSelectedBranch,
        syncError: null,
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, orgId, {
          ...s,
          departmentItems: nextItems,
          shifts: nextShifts,
        }),
      };
    });

    const token = useAuthStore.getState().accessToken;
    if (token && !deptId.startsWith('dept-')) {
      void fetch(`${API_BASE_URL}/api/teams/${orgId}/departments/${deptId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ name: trimmed }),
      })
        .then(async (res) => {
          if (!res.ok) {
            let errMsg = `Could not rename "${target.name}" on server.`;
            try {
              const body = await res.json();
              if (body?.error) errMsg = body.error;
            } catch { }
            set({ ...prevSnapshot, syncError: errMsg });
          }
        })
        .catch(() => {
          set({
            ...prevSnapshot,
            syncStatus: 'OFFLINE',
            syncError: `Offline: could not save rename of "${target.name}". Reverted to last synced state.`,
          });
        });
    }
  },

  reorderDepartment: (deptId, direction) => {
    assertWorkspaceWritable(get());
    const state = get();
    const target = state.departmentItems.find((d) => d.id === deptId);
    if (!target) return;
    const orgId = target.orgId;
    const targetCategory = resolveDepartmentCategory(target);
    const active = [...state.departmentItems]
      .filter((d) => d.orgId === orgId && !d.archived && resolveDepartmentCategory(d) === targetCategory)
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const idx = active.findIndex((d) => d.id === deptId);
    const swapIdx = direction === 'UP' ? idx - 1 : idx + 1;
    if (idx < 0 || swapIdx < 0 || swapIdx >= active.length) return;
    const reordered = [...active];
    [reordered[idx], reordered[swapIdx]] = [reordered[swapIdx], reordered[idx]];
    const sortById = new Map(reordered.map((d, i) => [d.id, i]));
    set((s) => {
      const nextItems = s.departmentItems.map((d) =>
        sortById.has(d.id) ? { ...d, sortOrder: sortById.get(d.id)! } : d
      );
      const currentCategory = resolveDepartmentLabel(s.departmentLabelByOrg, orgId).plural;
      return {
        departmentItems: nextItems,
        departments: activeDepartmentNames(nextItems, orgId, currentCategory),
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, orgId, {
          ...s,
          departmentItems: nextItems,
        }),
      };
    });
  },

  archiveDepartment: (deptId) => {
    assertWorkspaceWritable(get());
    const state = get();
    const target = state.departmentItems.find((d) => d.id === deptId);
    if (!target) return;
    const orgId = target.orgId;
    const targetCategory = resolveDepartmentCategory(target);
    const nowMs = Date.now();
    const futureShifts = state.shifts.filter((sh) => {
      if (sh.teamId && sh.teamId !== orgId) return false;
      if (new Date(sh.endTime).getTime() <= nowMs) return false;
      if (targetCategory === 'Branches') {
        return (sh.branch || '').toLowerCase() === target.name.toLowerCase();
      }
      if (targetCategory === 'Locations') {
        return (sh.location || '').toLowerCase() === target.name.toLowerCase();
      }
      return sh.department.toLowerCase() === target.name.toLowerCase();
    });
    if (futureShifts.length > 0) {
      throw new Error(COPY.departments.archiveBlockedBody(target.name, futureShifts.length));
    }
    set((s) => {
      const nextItems = s.departmentItems.map((d) =>
        d.id === deptId ? { ...d, archived: true } : d
      );
      const currentCategory = resolveDepartmentLabel(s.departmentLabelByOrg, orgId).plural;
      return {
        departmentItems: nextItems,
        departments: activeDepartmentNames(nextItems, orgId, currentCategory),
        selectedDepartment:
          targetCategory === 'Departments' && s.selectedDepartment === target.name
            ? 'ALL'
            : s.selectedDepartment,
        selectedBranch:
          targetCategory === 'Branches' && s.selectedBranch === target.name
            ? 'ALL'
            : s.selectedBranch,
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, orgId, {
          ...s,
          departmentItems: nextItems,
        }),
      };
    });
  },

  restoreDepartment: (deptId) => {
    assertWorkspaceWritable(get());
    const target = get().departmentItems.find((d) => d.id === deptId);
    if (!target) return;
    const orgId = target.orgId;
    set((s) => {
      const nextItems = s.departmentItems.map((d) =>
        d.id === deptId ? { ...d, archived: false } : d
      );
      const currentCategory = resolveDepartmentLabel(s.departmentLabelByOrg, orgId).plural;
      return {
        departmentItems: nextItems,
        departments: activeDepartmentNames(nextItems, orgId, currentCategory),
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, orgId, {
          ...s,
          departmentItems: nextItems,
        }),
      };
    });
  },

  removeDepartment: (name) => {
    const state = get();
    const orgId = state.teamId || useAuthStore.getState().user?.teamId || 'org-local';
    const currentCategory = resolveDepartmentLabel(state.departmentLabelByOrg, orgId).plural;
    const found = state.departmentItems.find(
      (d) =>
        d.orgId === orgId &&
        !d.archived &&
        resolveDepartmentCategory(d) === currentCategory &&
        d.name === name
    );
    if (found) {
      get().archiveDepartment(found.id);
    }
  },

  addDepartmentsBatch: async (names, accessToken, category) => {
    assertWorkspaceWritable(get());
    const state = get();
    const orgId = state.teamId || useAuthStore.getState().user?.teamId || 'org-local';
    const activeCategory = category?.trim() || resolveDepartmentLabel(state.departmentLabelByOrg, orgId).plural;
    const existingNames = new Set(
      state.departmentItems
        .filter((d) => d.orgId === orgId && !d.archived && resolveDepartmentCategory(d) === activeCategory)
        .map((d) => d.name.toLowerCase())
    );
    let maxSort = state.departmentItems
      .filter((d) => d.orgId === orgId && resolveDepartmentCategory(d) === activeCategory)
      .reduce((m, d) => Math.max(m, d.sortOrder), -1);

    const created: Department[] = [];
    for (const raw of names) {
      const trimmed = raw.trim().slice(0, 40);
      if (!trimmed || existingNames.has(trimmed.toLowerCase())) continue;
      existingNames.add(trimmed.toLowerCase());
      maxSort += 1;
      created.push({
        id: `dept-${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${created.length}`,
        orgId,
        name: trimmed,
        archived: false,
        sortOrder: maxSort,
        category: activeCategory,
      });
    }

    if (created.length === 0) return [];

    set((s) => {
      const nextItems = [...s.departmentItems, ...created];
      const currentCategory = resolveDepartmentLabel(s.departmentLabelByOrg, orgId).plural;
      const nextState = {
        unitsConfigured: true,
        departmentItems: nextItems,
        departments: activeDepartmentNames(nextItems, orgId, currentCategory),
      };
      return {
        ...nextState,
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, orgId, { ...s, ...nextState }),
      };
    });

    if (accessToken && !accessToken.startsWith('demo_') && orgId) {
      const labelSetting = resolveDepartmentLabel(get().departmentLabelByOrg, orgId);
      try {
        const batchRes = await fetch(`${API_BASE_URL}/api/teams/${orgId}/departments/batch`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            departmentLabel: labelSetting,
            category: activeCategory,
            departments: created.map((d) => ({
              name: d.name,
              category: d.category,
              sortOrder: d.sortOrder,
            })),
          }),
        });
        if (batchRes.status === 404) {
          await Promise.all(
            created.map((d) =>
              fetch(`${API_BASE_URL}/api/teams/${orgId}/departments`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${accessToken}`,
                },
                body: JSON.stringify({
                  name: d.name,
                  category: d.category,
                  sortOrder: d.sortOrder,
                }),
              }).catch(() => null)
            )
          );
        }
      } catch { }
    }

    return created;
  },

  setOrganizationDepartmentLabel: (label) => {
    const state = get();
    const orgId = state.teamId || useAuthStore.getState().user?.teamId || 'org-local';
    const nextLabel: DepartmentLabelSetting =
      typeof label === 'string'
        ? resolveDepartmentLabel({ [orgId]: label }, orgId)
        : label;
    set((s) => {
      const nextLabels = { ...s.departmentLabelByOrg, [orgId]: nextLabel };
      const nextDeptNames = activeDepartmentNames(s.departmentItems, orgId, nextLabel.plural);
      const keepSelected =
        s.selectedDepartment === 'ALL' || nextDeptNames.includes(s.selectedDepartment);
      return {
        departmentLabelByOrg: nextLabels,
        departments: nextDeptNames,
        selectedDepartment: keepSelected ? s.selectedDepartment : 'ALL',
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, orgId, {
          ...s,
          departmentLabelByOrg: nextLabels,
        }),
      };
    });
  },

  setOrganizationIndustry: (industry, customIndustry, accessToken) => {
    const state = get();
    const orgId = state.teamId || useAuthStore.getState().user?.teamId || 'org-local';
    const cleanKey = industry.trim().toLowerCase() || 'other';
    const cleanCustom = customIndustry?.trim() || undefined;
    set((s) => ({
      industryByOrg: {
        ...s.industryByOrg,
        [orgId]: {
          industry: cleanKey,
          ...(cleanCustom ? { customIndustry: cleanCustom } : {}),
        },
      },
    }));

    if (accessToken && !accessToken.startsWith('demo_') && orgId) {
      void fetch(`${API_BASE_URL}/api/teams/${orgId}/industry`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          industry: cleanKey,
          ...(cleanCustom ? { customIndustry: cleanCustom } : {}),
        }),
      }).catch(() => {});
    }
  },

  setOrganizationCountry: (countryCode, countryName, accessToken) => {
    const state = get();
    const orgId = state.teamId || useAuthStore.getState().user?.teamId || 'org-local';
    const cleanCode = countryCode.trim().toUpperCase();
    const cleanName = countryName.trim() || cleanCode;
    if (!cleanCode) return;
    set((s) => ({
      countryByOrg: {
        ...s.countryByOrg,
        [orgId]: {
          countryCode: cleanCode,
          countryName: cleanName,
        },
      },
    }));

    if (accessToken && !accessToken.startsWith('demo_') && orgId) {
      void fetch(`${API_BASE_URL}/api/teams/${orgId}/country`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ countryCode: cleanCode }),
      }).catch(() => {});
    }
  },

  addOrgRole: (name) => {
    assertWorkspaceWritable(get());
    const trimmed = name.trim();
    if (!trimmed) return undefined;
    const state = get();
    const orgId = state.teamId || useAuthStore.getState().user?.teamId || 'org-local';
    const existing = state.orgRoles.find(
      (r) => (!r.orgId || r.orgId === orgId) && !r.archived && r.name.toLowerCase() === trimmed.toLowerCase()
    );
    if (existing) {
      return existing.name;
    }
    const maxSort = state.orgRoles
      .filter((r) => r.orgId === orgId)
      .reduce((m, r) => Math.max(m, r.sortOrder), -1);
    const nextRole: OrgRole = {
      id: `role-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      orgId,
      name: trimmed,
      archived: false,
      sortOrder: maxSort + 1,
    };
    set((s) => {
      const nextRoles = [...s.orgRoles, nextRole];
      return {
        orgRoles: nextRoles,
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, orgId, { ...s, orgRoles: nextRoles }),
      };
    });
    return nextRole.name;
  },

  addOrgRolesBatch: (names) => {
    assertWorkspaceWritable(get());
    const state = get();
    const orgId = state.teamId || useAuthStore.getState().user?.teamId || 'org-local';
    const existingNames = new Set(
      state.orgRoles
        .filter((r) => (!r.orgId || r.orgId === orgId) && !r.archived)
        .map((r) => r.name.toLowerCase())
    );
    let maxSort = state.orgRoles
      .filter((r) => r.orgId === orgId)
      .reduce((m, r) => Math.max(m, r.sortOrder), -1);

    const created: OrgRole[] = [];
    for (const raw of names) {
      const trimmed = raw.trim().slice(0, 40);
      if (!trimmed || existingNames.has(trimmed.toLowerCase())) continue;
      existingNames.add(trimmed.toLowerCase());
      maxSort += 1;
      created.push({
        id: `role-${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${created.length}`,
        orgId,
        name: trimmed,
        archived: false,
        sortOrder: maxSort,
      });
    }
    if (created.length === 0) return [];
    set((s) => {
      const nextRoles = [...s.orgRoles, ...created];
      return {
        orgRoles: nextRoles,
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, orgId, { ...s, orgRoles: nextRoles }),
      };
    });
    return created;
  },

  renameOrgRole: (roleId, newName) => {
    assertWorkspaceWritable(get());
    const trimmed = newName.trim();
    if (!trimmed) return;
    const target = get().orgRoles.find((r) => r.id === roleId);
    if (!target) return;
    set((s) => {
      const nextRoles = s.orgRoles.map((r) => (r.id === roleId ? { ...r, name: trimmed } : r));
      return {
        orgRoles: nextRoles,
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, target.orgId, {
          ...s,
          orgRoles: nextRoles,
        }),
      };
    });
  },

  reorderOrgRole: (roleId, direction) => {
    assertWorkspaceWritable(get());
    const state = get();
    const target = state.orgRoles.find((r) => r.id === roleId);
    if (!target) return;
    const active = [...state.orgRoles]
      .filter((r) => r.orgId === target.orgId && !r.archived)
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const idx = active.findIndex((r) => r.id === roleId);
    const swapIdx = direction === 'UP' ? idx - 1 : idx + 1;
    if (idx < 0 || swapIdx < 0 || swapIdx >= active.length) return;
    const reordered = [...active];
    [reordered[idx], reordered[swapIdx]] = [reordered[swapIdx], reordered[idx]];
    const map = new Map(reordered.map((r, i) => [r.id, i]));
    set((s) => {
      const nextRoles = s.orgRoles.map((r) =>
        map.has(r.id) ? { ...r, sortOrder: map.get(r.id)! } : r
      );
      return {
        orgRoles: nextRoles,
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, target.orgId, {
          ...s,
          orgRoles: nextRoles,
        }),
      };
    });
  },

  archiveOrgRole: (roleId) => {
    assertWorkspaceWritable(get());
    const target = get().orgRoles.find((r) => r.id === roleId);
    if (!target) return;
    set((s) => {
      const nextRoles = s.orgRoles.map((r) => (r.id === roleId ? { ...r, archived: true } : r));
      return {
        orgRoles: nextRoles,
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, target.orgId, {
          ...s,
          orgRoles: nextRoles,
        }),
      };
    });
  },

  restoreOrgRole: (roleId) => {
    assertWorkspaceWritable(get());
    const target = get().orgRoles.find((r) => r.id === roleId);
    if (!target) return;
    set((s) => {
      const nextRoles = s.orgRoles.map((r) => (r.id === roleId ? { ...r, archived: false } : r));
      return {
        orgRoles: nextRoles,
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, target.orgId, {
          ...s,
          orgRoles: nextRoles,
        }),
      };
    });
  },

  addShiftTemplate: ({ name, startTime, endTime }) => {
    assertWorkspaceWritable(get());
    const trimmed = name.trim();
    if (!trimmed) return;
    const state = get();
    const orgId = state.teamId || useAuthStore.getState().user?.teamId || 'org-local';
    const maxSort = state.shiftTemplates
      .filter((t) => t.orgId === orgId)
      .reduce((m, t) => Math.max(m, t.sortOrder), -1);
    const nextTpl: ShiftTemplate = {
      id: `tpl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      orgId,
      name: trimmed,
      startTime: startTime.trim() || '09:00',
      endTime: endTime.trim() || '17:00',
      archived: false,
      sortOrder: maxSort + 1,
    };
    set((s) => {
      const nextTpls = [...s.shiftTemplates, nextTpl];
      return {
        shiftTemplates: nextTpls,
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, orgId, {
          ...s,
          shiftTemplates: nextTpls,
        }),
      };
    });
  },

  updateShiftTemplate: (templateId, updates) => {
    assertWorkspaceWritable(get());
    const target = get().shiftTemplates.find((t) => t.id === templateId);
    if (!target) return;
    set((s) => {
      const nextTpls = s.shiftTemplates.map((t) =>
        t.id === templateId
          ? {
            ...t,
            ...(updates.name !== undefined ? { name: updates.name.trim() || t.name } : {}),
            ...(updates.startTime !== undefined ? { startTime: updates.startTime } : {}),
            ...(updates.endTime !== undefined ? { endTime: updates.endTime } : {}),
          }
          : t
      );
      return {
        shiftTemplates: nextTpls,
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, target.orgId, {
          ...s,
          shiftTemplates: nextTpls,
        }),
      };
    });
  },

  reorderShiftTemplate: (templateId, direction) => {
    assertWorkspaceWritable(get());
    const state = get();
    const target = state.shiftTemplates.find((t) => t.id === templateId);
    if (!target) return;
    const active = [...state.shiftTemplates]
      .filter((t) => t.orgId === target.orgId && !t.archived)
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const idx = active.findIndex((t) => t.id === templateId);
    const swapIdx = direction === 'UP' ? idx - 1 : idx + 1;
    if (idx < 0 || swapIdx < 0 || swapIdx >= active.length) return;
    const reordered = [...active];
    [reordered[idx], reordered[swapIdx]] = [reordered[swapIdx], reordered[idx]];
    const map = new Map(reordered.map((t, i) => [t.id, i]));
    set((s) => {
      const nextTpls = s.shiftTemplates.map((t) =>
        map.has(t.id) ? { ...t, sortOrder: map.get(t.id)! } : t
      );
      return {
        shiftTemplates: nextTpls,
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, target.orgId, {
          ...s,
          shiftTemplates: nextTpls,
        }),
      };
    });
  },

  archiveShiftTemplate: (templateId) => {
    assertWorkspaceWritable(get());
    const target = get().shiftTemplates.find((t) => t.id === templateId);
    if (!target) return;
    set((s) => {
      const nextTpls = s.shiftTemplates.map((t) =>
        t.id === templateId ? { ...t, archived: true } : t
      );
      return {
        shiftTemplates: nextTpls,
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, target.orgId, {
          ...s,
          shiftTemplates: nextTpls,
        }),
      };
    });
  },

  restoreShiftTemplate: (templateId) => {
    assertWorkspaceWritable(get());
    const target = get().shiftTemplates.find((t) => t.id === templateId);
    if (!target) return;
    set((s) => {
      const nextTpls = s.shiftTemplates.map((t) =>
        t.id === templateId ? { ...t, archived: false } : t
      );
      return {
        shiftTemplates: nextTpls,
        orgTenantCache: saveTenantSnapshot(s.orgTenantCache, target.orgId, {
          ...s,
          shiftTemplates: nextTpls,
        }),
      };
    });
  },

  loadSampleOrganization: (org) => {
    set((s) => {
      const updatedCache = saveTenantSnapshot(s.orgTenantCache, s.teamId, s);
      const nextLabels = { ...s.departmentLabelByOrg, [org.orgId]: org.departmentLabel };
      return {
        teamId: org.orgId,
        companyName: org.name,
        inviteCode: org.inviteCode,
        plan: org.name ? PUBLIC_PLAN_CONFIG.defaultTrialTier : 'BUSINESS',
        seatsLimit: PUBLIC_PLAN_CONFIG.trialSeats,
        subscriptionStatus: 'TRIALING',
        trialEndsAt: new Date(Date.now() + PUBLIC_PLAN_CONFIG.trialDays * 24 * 60 * 60 * 1000).toISOString(),
        departmentLabelByOrg: nextLabels,
        departmentItems: [...org.departments],
        departments: activeDepartmentNames(org.departments, org.orgId),
        orgRoles: [...org.roles],
        shiftTemplates: [...org.shiftTemplates],
        teamMembers: [...org.members],
        shifts: [...org.shifts],
        localPersonalInvites: [],
        selectedDepartment: 'ALL',
        unitsConfigured: org.departments.length > 0,
        schedulePublished: org.shifts.some((sh) => sh.status === 'PUBLISHED'),
        hasSyncedOnce: true,
        syncStatus: 'IDLE',
        syncError: null,
        orgTenantCache: saveTenantSnapshot(updatedCache, org.orgId, {
          companyName: org.name,
          inviteCode: org.inviteCode,
          departmentLabelByOrg: nextLabels,
          departmentItems: org.departments,
          orgRoles: org.roles,
          shiftTemplates: org.shiftTemplates,
          shifts: org.shifts,
          teamMembers: org.members,
          localPersonalInvites: [],
        }),
      };
    });
  },

  initializeDemoSchedule: (org) => {
    const sample = org || SAMPLE_ORGANIZATIONS[0];
    if (!sample) return;
    get().loadSampleOrganization(sample);
  },

  updateUserSettings: (updates) => {
    set((s) => ({
      userSettings: { ...s.userSettings, ...updates },
    }));
  },

  hydrateCompanyWorkspace: (team, owner) => {
    const ownerMember: TeamMemberItem | null = owner?.email
      ? {
        id: owner.id || `owner-${Date.now()}`,
        userId: owner.id,
        membershipId: owner.membershipId,
        rotaEmployeeId: owner.rotaEmployeeId || 'ROT-0001',
        companyStaffId: owner.companyStaffId ?? null,
        name: owner.name || 'Organization Admin',
        email: owner.email,
        role: 'OWNER',
        skillArea: 'Owner',
        membershipStatus: 'ACTIVE',
        joinedAt: new Date().toISOString(),
      }
      : null;

    set((s) => {
      const prevCache = saveTenantSnapshot(s.orgTenantCache, s.teamId, s);
      const existingSnapshot = prevCache[team.id];
      const nextDepartmentItems = existingSnapshot ? existingSnapshot.departmentItems : [];
      const nextOrgRoles = existingSnapshot ? existingSnapshot.orgRoles : [];
      const nextTemplates = existingSnapshot ? existingSnapshot.shiftTemplates : [];
      const nextShifts = existingSnapshot ? existingSnapshot.shifts : [];
      const nextMembers = existingSnapshot
        ? existingSnapshot.teamMembers
        : ownerMember
          ? [ownerMember]
          : [];
      return {
        teamId: team.id,
        companyName: team.name,
        plan: team.plan || PUBLIC_PLAN_CONFIG.defaultTrialTier,
        seatsLimit: team.seatsLimit ?? PUBLIC_PLAN_CONFIG.trialSeats,
        subscriptionStatus: team.subscriptionStatus || 'TRIALING',
        trialEndsAt: team.trialEndsAt || new Date(Date.now() + PUBLIC_PLAN_CONFIG.trialDays * 24 * 60 * 60 * 1000).toISOString(),
        inviteCode: team.inviteCode || existingSnapshot?.inviteCode || '',
        ...(team.industry
          ? {
              industryByOrg: {
                ...s.industryByOrg,
                [team.id]: {
                  industry: team.industry,
                  ...(team.customIndustry ? { customIndustry: team.customIndustry } : {}),
                },
              },
            }
          : {}),
        ...(team.countryCode
          ? {
              countryByOrg: {
                ...s.countryByOrg,
                [team.id]: {
                  countryCode: team.countryCode.toUpperCase(),
                  countryName: team.countryName || team.countryCode.toUpperCase(),
                },
              },
            }
          : {}),
        departmentItems: nextDepartmentItems,
        departments: activeDepartmentNames(nextDepartmentItems, team.id),
        orgRoles: nextOrgRoles,
        shiftTemplates: nextTemplates,
        shifts: nextShifts,
        teamMembers: nextMembers,
        localPersonalInvites: existingSnapshot ? existingSnapshot.localPersonalInvites : [],
        selectedDepartment: 'ALL',
        selectedBranch: 'ALL',
        unitsConfigured: nextDepartmentItems.some((d) => !d.archived),
        schedulePublished: nextShifts.some((sh) => sh.status === 'PUBLISHED'),
        swapOffers: [],
        disputes: [],
        activityFeed: [],
        timeEntries: [],
        leaveRequests: [],
        availabilityRequests: [],
        absenceReports: [],
        availabilityHistory: [],
        builderIssues: [],
        builderMemberStats: [],
        builderCoverage: [],
        employeeAvailabilityByKey: {},
        orgTenantCache: prevCache,
      };
    });
  },

  clearForUnassignedWorker: () => {
    latestSyncRequestSeq += 1;
    latestRequestsBundleSeq += 1;
    set({
      ...buildClearedOrgSlice('', ''),
      orgTenantCache: {},
    });
  },

  invalidateForOrganization: (nextTeamId, nextTeamName = '') => {
    latestSyncRequestSeq += 1;
    latestRequestsBundleSeq += 1;
    const cleanNextId = nextTeamId.trim();
    set((s) => {
      const cleared = buildClearedOrgSlice(cleanNextId, nextTeamName);
      const resolvedName =
        nextTeamName || (cleanNextId && s.teamId === cleanNextId ? s.companyName : '');
      return {
        ...cleared,
        ...(cleanNextId ? {} : { orgTenantCache: {} }),
        companyName: resolvedName,
      };
    });
  },

  syncFromServer: async (accessToken, role, teamId, currentUserName, onMembershipsUpdated) => {
    if (!accessToken || accessToken.startsWith('demo_')) return;
    const requestSeq = ++latestSyncRequestSeq;
    const cleanTeamId = (teamId || '').trim();
    const initialAuthState = useAuthStore.getState();
    const initialAuthUser = initialAuthState.user;
    if (!initialAuthUser?.id) {
      return;
    }
    const authCompanyName = initialAuthUser.teamName || '';
    const initialAuthTeamId = (initialAuthUser.teamId || '').trim();
    const startAuthToken = initialAuthState.accessToken || null;
    const startSessionGen = getAuthSessionGeneration();
    const activeAuthOrgRole = getActiveOrgRole(initialAuthUser, initialAuthTeamId);

    if (startAuthToken && accessToken !== startAuthToken) {
      return;
    }
    if (cleanTeamId && (!initialAuthTeamId || !activeAuthOrgRole || cleanTeamId !== initialAuthTeamId)) {
      return;
    }

    const hasActiveAuthOrg = Boolean(initialAuthTeamId && activeAuthOrgRole);
    const effectiveTeamId = hasActiveAuthOrg ? cleanTeamId : '';

    const isStaleSync = () => {
      if (requestSeq !== latestSyncRequestSeq) return true;
      if (startSessionGen !== getAuthSessionGeneration()) return true;
      const latestAuth = useAuthStore.getState();
      if (!latestAuth.user || !latestAuth.accessToken) return true;
      if (latestAuth.user.id !== initialAuthUser.id) return true;
      if (startAuthToken && latestAuth.accessToken !== startAuthToken) return true;
      const currentAuthTeamId = (latestAuth.user.teamId || '').trim();
      if (effectiveTeamId) {
        if (!currentAuthTeamId || currentAuthTeamId !== effectiveTeamId) return true;
        if (!getActiveOrgRole(latestAuth.user, effectiveTeamId)) return true;
      }
      return Boolean(currentAuthTeamId && effectiveTeamId && currentAuthTeamId !== effectiveTeamId);
    };

    const prevTeamId = (get().teamId || '').trim();
    if (prevTeamId !== effectiveTeamId) {
      latestRequestsBundleSeq += 1;
      set(buildClearedOrgSlice(effectiveTeamId, effectiveTeamId ? authCompanyName : ''));
    }
    const effectiveRole = activeAuthOrgRole || role;
    const isAdmin = Boolean(effectiveTeamId && (effectiveRole === 'OWNER' || effectiveRole === 'MANAGER'));
    set({ syncStatus: 'LOADING', syncError: null });
    try {
      if (isAdmin && effectiveTeamId) {
        const [shiftsRes, membersRes, deptsRes, availRes, timeEntriesRes, timeOffRes, invitesRes] = await Promise.all([
          fetch(`${API_BASE_URL}/api/teams/${effectiveTeamId}/shifts`, {
            headers: { Authorization: `Bearer ${accessToken}` },
          }),
          fetch(`${API_BASE_URL}/api/teams/${effectiveTeamId}/members`, {
            headers: { Authorization: `Bearer ${accessToken}` },
          }),
          fetch(`${API_BASE_URL}/api/teams/${effectiveTeamId}/departments`, {
            headers: { Authorization: `Bearer ${accessToken}` },
          }).catch(() => null),
          fetch(`${API_BASE_URL}/api/teams/${effectiveTeamId}/availability`, {
            headers: { Authorization: `Bearer ${accessToken}` },
          }).catch(() => null),
          fetch(`${API_BASE_URL}/api/teams/${effectiveTeamId}/time-entries`, {
            headers: { Authorization: `Bearer ${accessToken}` },
          }).catch(() => null),
          fetch(`${API_BASE_URL}/api/teams/${effectiveTeamId}/time-off`, {
            headers: { Authorization: `Bearer ${accessToken}` },
          }).catch(() => null),
          fetch(`${API_BASE_URL}/api/teams/${effectiveTeamId}/invites`, {
            headers: { Authorization: `Bearer ${accessToken}` },
          }).catch(() => null),
        ]);
        if (isStaleSync()) return;
        if (!shiftsRes.ok && !membersRes.ok) {
          const isSwitchingOrUnsynced =
            !get().hasSyncedOnce || (effectiveTeamId !== '' && get().teamId !== effectiveTeamId);
          set({
            ...(isSwitchingOrUnsynced ? buildClearedOrgSlice(effectiveTeamId, authCompanyName) : {}),
            syncStatus: 'ERROR',
            syncError: 'Could not reach workspace data. Pull down to retry.',
            hasSyncedOnce: true,
          });
          return;
        }
        const failedRequiredResources: string[] = [];
        if (!shiftsRes.ok) failedRequiredResources.push('shifts');
        if (!membersRes.ok) failedRequiredResources.push('members');
        if (shiftsRes.ok) {
          const sData = await shiftsRes.json();
          if (isStaleSync()) return;
          if (sData.team) {
            set((s) => ({
              teamId: sData.team.id || teamId,
              companyName: sData.team.name || s.companyName,
              inviteCode: sData.team.inviteCode || s.inviteCode,
              plan: sData.team.plan || s.plan,
              seatsLimit: sData.team.seatsLimit ?? s.seatsLimit,
              subscriptionStatus: sData.team.subscriptionStatus || s.subscriptionStatus,
              trialEndsAt: sData.team.trialEndsAt || s.trialEndsAt,
              ...(sData.team.industry
                ? {
                    industryByOrg: {
                      ...s.industryByOrg,
                      [sData.team.id || teamId]: {
                        industry: sData.team.industry,
                        ...(sData.team.customIndustry ? { customIndustry: sData.team.customIndustry } : {}),
                      },
                    },
                  }
                : {}),
              ...(sData.team.countryCode
                ? {
                    countryByOrg: {
                      ...s.countryByOrg,
                      [sData.team.id || teamId]: {
                        countryCode: String(sData.team.countryCode).toUpperCase(),
                        countryName: sData.team.countryName || String(sData.team.countryCode).toUpperCase(),
                      },
                    },
                  }
                : {}),
            }));
          }
          if (Array.isArray(sData.shifts)) {
            const mapped: ShiftScheduleItem[] = sData.shifts.map((s: any) => ({
              id: s.id,
              teamId: s.teamId || teamId,
              teamName: s.teamName || get().companyName,
              assignedUserId: s.assignedUserId || s.userId,
              assignedMembershipId: s.assignedMembershipId,
              rotaEmployeeId: s.rotaEmployeeId,
              companyStaffId: s.companyStaffId ?? null,
              invitedEmail: s.invitedEmail,
              roleRequired: s.roleRequired,
              department: s.department || 'General',
              branch: s.branch || undefined,
              location: s.location || undefined,
              startTime: s.startTime,
              endTime: s.endTime,
              assignedStaffName:
                s.assignedStaffName ||
                (s.status === 'OPEN'
                  ? 'Unassigned (Open)'
                  : s.invitedEmail
                    ? `Invited (${s.invitedEmail})`
                    : 'Assigned Team Member'),
              assignedStaffRole: 'Team Member',
              rotationPattern: s.rotationPattern || 'Custom',
              status: s.status || 'PUBLISHED',
              notes: s.notes,
              needsCoverage: Boolean(s.needsCoverage),
              conflictFlag: Boolean(s.conflictFlag),
              conflictReason: s.conflictReason || null,
              isMyShift: false,
              slotsNeeded: typeof s.slotsNeeded === 'number' ? s.slotsNeeded : 1,
              slotsFilled:
                typeof s.slotsFilled === 'number'
                  ? s.slotsFilled
                  : s.status === 'OPEN'
                    ? 0
                    : 1,
            }));
            set({
              shifts: mapped,
              schedulePublished: mapped.some((s) => s.status === 'PUBLISHED') || get().schedulePublished,
            });
          }
        }
        if (membersRes.ok) {
          const mData = await membersRes.json();
          if (isStaleSync()) return;
          if (Array.isArray(mData.members)) {
            set({
              teamMembers: mData.members.map((m: any) => ({
                id: m.id,
                userId: m.userId || m.id,
                membershipId: m.membershipId,
                rotaEmployeeId: m.rotaEmployeeId,
                companyStaffId: m.companyStaffId ?? null,
                name: m.name || m.email.split('@')[0],
                email: m.email,
                role: m.role || 'STAFF',
                skillArea: m.skillArea || COPY.team.memberFallbackRole,
                assignedBranch: m.assignedBranch || null,
                authorizedBranches: Array.isArray(m.authorizedBranches) ? m.authorizedBranches : null,
                membershipStatus: m.membershipStatus || 'PENDING',
                joinedAt: m.createdAt || new Date().toISOString(),
              })),
            });
          }
        }
        if (deptsRes && deptsRes.ok) {
          const dData = await deptsRes.json();
          if (isStaleSync()) return;
          if (Array.isArray(dData.departments)) {
            const currentLocal = get().departmentItems.filter((d) => d.orgId === effectiveTeamId);
            const otherOrgItems = get().departmentItems.filter((d) => d.orgId !== effectiveTeamId);
            const incoming: Department[] = dData.departments.map((d: any, idx: number) => ({
              id: String(d.id || `dept-${idx}`),
              orgId: String(d.orgId || effectiveTeamId),
              name: String(d.name || '').trim(),
              archived: Boolean(d.archived),
              sortOrder: typeof d.sortOrder === 'number' ? d.sortOrder : idx,
              category: typeof d.category === 'string' && d.category.trim() ? d.category.trim() : 'Departments',
            })).filter((d: Department) => Boolean(d.name));
            // Authoritative server merge: server items always win by id/key so newer server names
            // are never overwritten or duplicated by stale offline renames; preserve only unsynced `dept-*` items.
            const mergedByKey = new Map<string, Department>();
            for (const item of incoming) {
              mergedByKey.set(
                `${resolveDepartmentCategory(item).toLowerCase()}::${item.name.toLowerCase()}`,
                item
              );
            }
            for (const localItem of currentLocal) {
              if (!localItem.id.startsWith('dept-')) continue;
              const key = `${resolveDepartmentCategory(localItem).toLowerCase()}::${localItem.name.toLowerCase()}`;
              if (!mergedByKey.has(key)) {
                mergedByKey.set(key, localItem);
              }
            }
            const mergedOrgItems = Array.from(mergedByKey.values());
            const currentCategory = resolveDepartmentLabel(get().departmentLabelByOrg, effectiveTeamId).plural;
            set({
              departmentItems: [...otherOrgItems, ...mergedOrgItems],
              departments: activeDepartmentNames(mergedOrgItems, effectiveTeamId, currentCategory),
              unitsConfigured: mergedOrgItems.some((d) => !d.archived),
            });
          }
        }
        if (availRes && availRes.ok) {
          const aData = await availRes.json().catch(() => null);
          if (isStaleSync()) return;
          const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
          if (Array.isArray(aData?.availability)) {
            const grouped: Record<string, DayAvailability[]> = filterAvailabilityByOrg(
              get().employeeAvailabilityByKey,
              effectiveTeamId
            );
            for (const row of aData.availability) {
              const rowTeamId = String(row.teamId || effectiveTeamId).trim();
              if (rowTeamId !== effectiveTeamId) continue;
              const key = getEmployeeAvailabilityKey(rowTeamId, { userId: row.userId });
              if (!key) continue;
              const existing = grouped[key] || EMPTY_AVAILABILITY_TEMPLATE.map((d) => ({ ...d }));
              grouped[key] = existing.map((d) =>
                d.dayIndex === row.dayIndex
                  ? {
                      ...d,
                      dayName: DAY_NAMES[row.dayIndex] || d.dayName,
                      isAvailable: Boolean(row.isAvailable),
                      preferredWindow: row.preferredWindow || 'ALL',
                      startTime: row.startTime ?? null,
                      endTime: row.endTime ?? null,
                      effectiveFrom: row.effectiveFrom ?? null,
                      effectiveTo: row.effectiveTo ?? null,
                      sourceRequestId: row.sourceRequestId ?? null,
                    }
                  : d
              );
            }
            const currentUid = useAuthStore.getState().user?.id;
            const ownKey = currentUid ? getEmployeeAvailabilityKey(effectiveTeamId, { userId: currentUid }) : undefined;
            set({
              employeeAvailabilityByKey: grouped,
              ...(ownKey && grouped[ownKey] ? { availability: grouped[ownKey] } : {}),
              ...(Array.isArray(aData?.history) ? { availabilityHistory: aData.history } : {}),
            });
          }
        }
        if (timeEntriesRes && timeEntriesRes.ok) {
          const teData = await timeEntriesRes.json().catch(() => null);
          if (isStaleSync()) return;
          if (Array.isArray(teData?.entries) && teData.entries.length > 0) {
            set({
              timeEntries: teData.entries.map((e: any) => ({
                id: e.id,
                teamId: e.teamId || effectiveTeamId,
                shiftId: e.shiftId || '',
                userId: e.userId,
                membershipId: e.membershipId,
                rotaEmployeeId: e.rotaEmployeeId,
                companyStaffId: e.companyStaffId ?? null,
                staffName: e.staffName || 'Team Member',
                roleRequired: e.roleRequired || 'Shift',
                clockInAt: e.clockInAt,
                breakStartAt: e.breakStartAt || undefined,
                breakMinutes: e.breakMinutes || 0,
                clockOutAt: e.clockOutAt || undefined,
                status: e.status || 'CLOCKED_IN',
                isApproved: Boolean(e.isApproved),
                locationNote: e.locationNote || 'Verified GPS',
              })),
            });
          }
        }
        if (timeOffRes && timeOffRes.ok) {
          const toData = await timeOffRes.json().catch(() => null);
          if (isStaleSync()) return;
          if (Array.isArray(toData?.requests)) {
            set({
              leaveRequests: toData.requests.map((r: any) => ({
                id: r.id,
                teamId: r.teamId || teamId,
                userId: r.userId,
                membershipId: r.membershipId,
                rotaEmployeeId: r.rotaEmployeeId,
                companyStaffId: r.companyStaffId ?? null,
                staffName: r.staffName || 'Team Member',
                startDate: r.startDate,
                endDate: r.endDate,
                isPartialDay: Boolean(r.isPartialDay),
                startTime: r.startTime ?? null,
                endTime: r.endTime ?? null,
                leaveType: r.leaveType || 'ANNUAL',
                reason: r.reason || '',
                explanation: r.explanation ?? null,
                status: r.status || 'PENDING',
                managerComment: r.managerComment ?? null,
                clarificationPrompt: r.clarificationPrompt ?? null,
                reviewedBy: r.reviewedBy ?? null,
                reviewedByName: r.reviewedByName ?? null,
                decisionAt: r.decisionAt ?? null,
                withdrawnAt: r.withdrawnAt ?? null,
                cancellationStatus: r.cancellationStatus ?? null,
                cancellationReason: r.cancellationReason ?? null,
                conflictingShifts: Array.isArray(r.conflictingShifts) ? r.conflictingShifts : undefined,
                createdAt: r.createdAt || new Date().toISOString(),
              })),
            });
          }
        }
        await get().fetchRequestsBundle(accessToken, effectiveTeamId);
        if (isStaleSync()) return;
        if (invitesRes && invitesRes.ok) {
          const invData = await invitesRes.json().catch(() => null);
          if (isStaleSync()) return;
          if (Array.isArray(invData?.invites)) {
            const mappedInvites: PersonalInviteRecord[] = invData.invites.map((inv: any) => ({
              id: inv.id,
              token: '',
              serverIssuedToken: false,
              teamId: effectiveTeamId,
              teamName: get().companyName,
              inviteCode: inv.inviteCode || get().inviteCode,
              email: inv.email || '',
              fullName: inv.fullName || inv.email?.split('@')[0] || 'Invited Staff',
              skillArea: inv.skillArea || 'Team Member',
              mobile: inv.mobile || undefined,
              assignedBranch: inv.assignedBranch || null,
              companyStaffId: inv.companyStaffId ?? null,
              role: inv.role === 'MANAGER' ? 'MANAGER' : 'STAFF',
              deepLink: `rota://invite?code=${encodeURIComponent(inv.inviteCode || get().inviteCode)}&teamId=${encodeURIComponent(effectiveTeamId)}&email=${encodeURIComponent(inv.email || '')}`,
              expiresAt: inv.expiresAt || new Date(Date.now() + 7 * 86400000).toISOString(),
            }));
            const currentLocalTokens = new Map(
              get().localPersonalInvites.filter((i) => i.teamId === effectiveTeamId).map((i) => [i.id, i])
            );
            set({
              localPersonalInvites: mappedInvites.map((mi) => ({
                ...mi,
                token: currentLocalTokens.get(mi.id)?.token || mi.token,
                serverIssuedToken: currentLocalTokens.get(mi.id)?.serverIssuedToken === true,
                deepLink: currentLocalTokens.get(mi.id)?.deepLink || mi.deepLink,
              })),
            });
          }
        }
        if (isStaleSync()) return;
        if (failedRequiredResources.length > 0) {
          set({
            syncStatus: 'ERROR',
            syncError: `Partial workspace sync: could not load ${failedRequiredResources.join(' and ')}. Pull down to retry.`,
            hasSyncedOnce: true,
          });
          return;
        }
        set({ syncStatus: 'IDLE', syncError: null, hasSyncedOnce: true });
        return;
      }

      const overviewRes = await fetch(`${API_BASE_URL}/api/me/overview`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (isStaleSync()) return;
      if (!overviewRes.ok) {
        const isSwitchingOrUnsynced =
          !get().hasSyncedOnce || (effectiveTeamId !== '' && get().teamId !== effectiveTeamId);
        set({
          ...(isSwitchingOrUnsynced ? buildClearedOrgSlice(effectiveTeamId, authCompanyName) : {}),
          syncStatus: 'ERROR',
          syncError: 'Unable to refresh schedule from server.',
          hasSyncedOnce: true,
        });
        return;
      }
      if (overviewRes.ok) {
        const data = await overviewRes.json();
        if (isStaleSync()) return;
        const latestAuthUser = useAuthStore.getState().user;
        const latestActiveTeamId = (latestAuthUser?.teamId || '').trim();
        const latestActiveRole = latestAuthUser
          ? getActiveOrgRole(latestAuthUser, latestActiveTeamId)
          : undefined;
        const activeTeamId = latestAuthUser
          ? (latestActiveTeamId && latestActiveRole ? latestActiveTeamId : '')
          : effectiveTeamId;
        if (activeTeamId) {
          set((s) => ({
            teamId: activeTeamId,
            companyName: latestAuthUser?.teamName || s.companyName,
          }));
        }
        if (Array.isArray(data.shifts)) {
          const authUserId = useAuthStore.getState().user?.id;
          const mapped: ShiftScheduleItem[] = activeTeamId
            ? data.shifts.map((s: any) => ({
            id: s.id,
            teamId: s.teamId,
            teamName: s.teamName || 'Organization',
            assignedUserId: s.assignedUserId || s.userId,
            assignedMembershipId: s.assignedMembershipId,
            rotaEmployeeId: s.rotaEmployeeId,
            companyStaffId: s.companyStaffId ?? null,
            invitedEmail: s.invitedEmail,
            roleRequired: s.roleRequired,
            department: s.department || 'General',
            location: s.department || s.teamName,
            startTime: s.startTime,
            endTime: s.endTime,
            assignedStaffName:
              s.status === 'OPEN'
                ? 'Unassigned (Open)'
                : currentUserName || s.assignedStaffName || 'You',
            assignedStaffRole: 'Team Member',
            rotationPattern: s.rotationPattern || 'Assigned Shift',
            status: s.status || 'PUBLISHED',
            notes: s.notes,
            needsCoverage: Boolean(s.needsCoverage),
            conflictFlag: Boolean(s.conflictFlag),
            conflictReason: s.conflictReason || null,
            isMyShift:
              s.status !== 'OPEN' &&
              (!s.assignedUserId || !authUserId || s.assignedUserId === authUserId),
            slotsNeeded: typeof s.slotsNeeded === 'number' ? s.slotsNeeded : 1,
            slotsFilled:
              typeof s.slotsFilled === 'number'
                ? s.slotsFilled
                : s.status === 'OPEN'
                  ? 0
                  : 1,
          }))
            : [];
          const localProofById = new Map(
            get()
              .localPersonalInvites.filter(
                (inv) =>
                  Boolean(inv.id) &&
                  inv.serverIssuedToken === true &&
                  /^[a-f0-9]{64}$/i.test(inv.token)
              )
              .map((inv) => [inv.id, inv])
          );
          set({
            ...(activeTeamId ? { teamId: activeTeamId } : {}),
            shifts: mapped,
            incomingPersonalInvites: Array.isArray(data.pendingInvites)
              ? data.pendingInvites.map((inv: any) => {
                  const localInvite = inv?.id ? localProofById.get(String(inv.id)) : undefined;
                  const exactRecordMatches =
                    localInvite &&
                    localInvite.teamId === inv.teamId &&
                    localInvite.email.trim().toLowerCase() ===
                      String(inv.email || '').trim().toLowerCase();
                  return {
                    ...inv,
                    ...(exactRecordMatches
                      ? { token: localInvite.token, serverIssuedToken: true }
                      : { serverIssuedToken: false }),
                  };
                })
              : [],
          });
        }
        if (Array.isArray(data.memberships) && onMembershipsUpdated) {
          onMembershipsUpdated(data.memberships);
        }
        if (activeTeamId) {
          await get().fetchRequestsBundle(accessToken, activeTeamId);
          if (isStaleSync()) return;
        }
      }
      if (isStaleSync()) return;
      set({ syncStatus: 'IDLE', syncError: null, hasSyncedOnce: true });
    } catch {
      if (isStaleSync()) return;
      const isSwitchingOrUnsynced =
        !get().hasSyncedOnce || (effectiveTeamId !== '' && get().teamId !== effectiveTeamId);
      set({
        ...(isSwitchingOrUnsynced ? buildClearedOrgSlice(effectiveTeamId, authCompanyName) : {}),
        syncStatus: 'OFFLINE',
        syncError: 'No connection to server. Showing cached data.',
        hasSyncedOnce: true,
      });
    }
  },

  createShiftRotation: async (shiftData, accessToken) => {
    assertWorkspaceWritable(get());
    const authUser = useAuthStore.getState().user;
    const resolvedTeamId = shiftData.teamId || get().teamId || authUser?.teamId || '';
    const resolvedTeamName = shiftData.teamName || get().companyName || authUser?.teamName || '';
    const shiftId = `shift-${Date.now()}`;
    const enrichedShift: ShiftScheduleItem = {
      id: shiftId,
      teamId: resolvedTeamId,
      teamName: resolvedTeamName,
      ...shiftData,
    };

    if (accessToken && !accessToken.startsWith('demo_') && resolvedTeamId) {
      const res = await fetch(`${API_BASE_URL}/api/teams/${resolvedTeamId}/shifts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(enrichedShift),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not publish shift to server.');
      }
      const savedShift: ShiftScheduleItem = {
        ...enrichedShift,
        ...(data.shift || {}),
        id: data.shift?.id || shiftId,
        teamId: data.shift?.teamId || resolvedTeamId,
        teamName: data.shift?.teamName || resolvedTeamName,
      };
      set((state) => ({ teamId: resolvedTeamId, shifts: [savedShift, ...state.shifts] }));
      return savedShift;
    }

    set((state) => ({ shifts: [enrichedShift, ...state.shifts] }));
    return enrichedShift;
  },

  updateShiftRotation: async (shiftId, updates, accessToken) => {
    assertWorkspaceWritable(get());
    const authUser = useAuthStore.getState().user;
    const targetShift = get().shifts.find((s) => s.id === shiftId);
    const resolvedTeamId = updates.teamId || targetShift?.teamId || get().teamId || authUser?.teamId || '';

    set((state) => ({
      shifts: state.shifts.map((s) => (s.id === shiftId ? { ...s, ...updates } : s)),
    }));

    if (accessToken && !accessToken.startsWith('demo_') && resolvedTeamId) {
      try {
        await fetch(`${API_BASE_URL}/api/teams/${resolvedTeamId}/shifts/${shiftId}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify(updates),
        });
      } catch { }
    }
  },

  deleteShiftRotation: async (shiftId, accessToken) => {
    assertWorkspaceWritable(get());
    const authUser = useAuthStore.getState().user;
    const targetShift = get().shifts.find((s) => s.id === shiftId);
    const resolvedTeamId = targetShift?.teamId || get().teamId || authUser?.teamId || '';

    set((state) => ({
      shifts: state.shifts.filter((s) => s.id !== shiftId),
    }));

    if (accessToken && !accessToken.startsWith('demo_') && resolvedTeamId) {
      try {
        await fetch(`${API_BASE_URL}/api/teams/${resolvedTeamId}/shifts/${shiftId}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${accessToken}` },
        });
      } catch { }
    }
  },

  copyPreviousWeekShifts: async () => {
    assertWorkspaceWritable(get());
    const current = get().shifts;
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    const clones: ShiftScheduleItem[] = current.map((s, idx) => ({
      ...s,
      id: `shift-copy-${Date.now()}-${idx}`,
      startTime: new Date(new Date(s.startTime).getTime() + sevenDaysMs).toISOString(),
      endTime: new Date(new Date(s.endTime).getTime() + sevenDaysMs).toISOString(),
      status: s.assignedStaffName.toLowerCase().includes('open') ? 'OPEN' : 'PUBLISHED',
    }));
    set((state) => ({ shifts: [...state.shifts, ...clones] }));
    return clones.length;
  },

  sendStaffInvite: async (email, role, accessToken, profile) => {
    assertWorkspaceWritable(get());
    const { teamMembers, seatsLimit, plan, inviteCode, teamId, companyName, localPersonalInvites } = get();
    const occupiedSeats = teamMembers.filter((m) => m.membershipStatus !== 'REJECTED').length;

    if (occupiedSeats >= seatsLimit) {
      throw new Error(
        `Seat limit reached (${occupiedSeats}/${seatsLimit} on ${PLAN_CONFIGS[plan].name}). Add extra seats or upgrade in Billing.`
      );
    }

    const fullName = profile?.fullName?.trim() || email.split('@')[0];
    const skillArea =
      profile?.skillArea?.trim() || (role === 'MANAGER' ? 'Schedule Coordinator' : 'Team Member');
    const mobile = profile?.mobile?.trim();
    const assignedBranch = profile?.assignedBranch?.trim() || null;
    const cleanCompanyStaffId = profile?.companyStaffId?.trim() || null;
    const normStaffKey = cleanCompanyStaffId ? cleanCompanyStaffId.toUpperCase() : null;

    if (normStaffKey) {
      const memConflict = teamMembers.some(
        (m) =>
          m.membershipStatus !== 'REJECTED' &&
          m.companyStaffId?.trim().toUpperCase() === normStaffKey
      );
      const invConflict = localPersonalInvites.some(
        (inv) =>
          inv.teamId === teamId &&
          inv.companyStaffId?.trim().toUpperCase() === normStaffKey
      );
      if (memConflict || invConflict) {
        throw new Error(`Company Staff ID "${cleanCompanyStaffId}" is already in use in this organization.`);
      }
    }

    let inviteId = `pinv-${Date.now()}`;
    let rawToken = `inv_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    let serverIssuedToken = false;
    let deepLink = `rota://invite?token=${rawToken}&code=${inviteCode}&teamId=${teamId}&email=${encodeURIComponent(email.trim())}`;
    let openUrl: string | undefined;
    let emailProvider: string | undefined;
    let emailDelivered: boolean | undefined;
    let emailError: string | null | undefined;
    let resolvedCompanyStaffId: string | null = cleanCompanyStaffId;

    if (accessToken && !accessToken.startsWith('demo_')) {
      let res: Response;
      try {
        res = await fetch(`${API_BASE_URL}/api/teams/${teamId}/invites`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            email: email.trim(),
            role,
            fullName,
            skillArea,
            mobile,
            ...(assignedBranch ? { assignedBranch } : {}),
            ...(cleanCompanyStaffId ? { companyStaffId: cleanCompanyStaffId } : {}),
          }),
        });
      } catch {
        res = undefined as unknown as Response;
      }

      if (res) {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || 'Could not send invitation.');
        }
        if (data.inviteId) {
          inviteId = String(data.inviteId);
        }
        if (data.rawToken) {
          rawToken = data.rawToken;
          serverIssuedToken = true;
        }
        if (data.deepLink) deepLink = data.deepLink;
        if (data.openUrl) openUrl = data.openUrl;
        if (data.emailProvider) emailProvider = data.emailProvider;
        if (typeof data.emailDelivered === 'boolean') emailDelivered = data.emailDelivered;
        if (data.emailError !== undefined) emailError = data.emailError;
        if (data.companyStaffId !== undefined) resolvedCompanyStaffId = data.companyStaffId;
      }
    }

    const newPendingMember: TeamMemberItem = {
      id: `mem-${Date.now()}`,
      name: fullName,
      email: email.trim(),
      role,
      skillArea,
      assignedBranch,
      companyStaffId: resolvedCompanyStaffId,
      membershipStatus: 'PENDING',
      joinedAt: new Date().toISOString(),
    };

    const personalRecord: PersonalInviteRecord = {
      id: inviteId,
      token: rawToken,
      serverIssuedToken,
      teamId,
      teamName: companyName,
      inviteCode,
      email: email.trim(),
      fullName,
      skillArea,
      mobile,
      assignedBranch,
      companyStaffId: resolvedCompanyStaffId,
      role,
      deepLink,
      expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
    };

    set((state) => ({
      teamMembers: [newPendingMember, ...state.teamMembers],
      localPersonalInvites: [personalRecord, ...state.localPersonalInvites],
    }));

    return {
      deepLink,
      openUrl,
      inviteCode,
      token: rawToken,
      companyStaffId: resolvedCompanyStaffId,
      emailProvider,
      emailDelivered,
      emailError,
    };
  },

  updateMemberCompanyStaffId: async (userId, companyStaffId, accessToken) => {
    assertWorkspaceWritable(get());
    const { teamId, teamMembers, localPersonalInvites } = get();
    const clean = companyStaffId?.trim() || null;
    const normKey = clean ? clean.toUpperCase() : null;

    if (normKey) {
      const conflictMember = teamMembers.some(
        (m) =>
          m.id !== userId &&
          m.userId !== userId &&
          m.membershipStatus !== 'REJECTED' &&
          m.companyStaffId?.trim().toUpperCase() === normKey
      );
      const conflictInvite = localPersonalInvites.some(
        (inv) =>
          inv.teamId === teamId &&
          inv.companyStaffId?.trim().toUpperCase() === normKey
      );
      if (conflictMember || conflictInvite) {
        throw new Error(`Company Staff ID "${clean}" is already assigned in this organization.`);
      }
    }

    if (accessToken && !accessToken.startsWith('demo_') && teamId) {
      const res = await fetch(`${API_BASE_URL}/api/teams/${teamId}/members/${userId}/identity`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ companyStaffId: clean }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not update Company Staff ID.');
      }
    }

    set((state) => ({
      teamMembers: state.teamMembers.map((m) =>
        m.id === userId || m.userId === userId ? { ...m, companyStaffId: clean } : m
      ),
      shifts: state.shifts.map((s) =>
        s.assignedUserId === userId ? { ...s, companyStaffId: clean } : s
      ),
      timeEntries: state.timeEntries.map((te) =>
        te.userId === userId ? { ...te, companyStaffId: clean } : te
      ),
    }));
  },

  resolveInviteLink: async ({ token, code }) => {
    const queryParts: string[] = [];
    if (token) queryParts.push(`token=${encodeURIComponent(token)}`);
    if (code) queryParts.push(`code=${encodeURIComponent(code)}`);

    const liveAccessToken = useAuthStore.getState().accessToken;
    const isProductionAuthSession = Boolean(
      liveAccessToken && !liveAccessToken.startsWith('demo_')
    );

    if (queryParts.length > 0) {
      try {
        const res = await fetch(`${API_BASE_URL}/api/invites/resolve?${queryParts.join('&')}`);
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.valid) {
          return { ...(data as ResolvedInvitePreview), inviteToken: token || undefined };
        }
        if (res.status >= 400 && res.status < 500) {
          return {
            valid: false,
            mode: token ? 'PERSONAL' : 'UNIVERSAL',
            teamId: '',
            teamName: '',
            inviteCode: code || '',
            role: 'STAFF',
            error: data?.error || 'Invite link is invalid or has expired.',
          };
        }
      } catch {
        if (isProductionAuthSession) {
          return {
            valid: false,
            mode: token ? 'PERSONAL' : 'UNIVERSAL',
            teamId: '',
            teamName: '',
            inviteCode: code || '',
            role: 'STAFF',
            error: 'Could not verify invitation link right now. Please try again.',
          };
        }
      }
    }

    const state = get();
    if (token) {
      if (isProductionAuthSession) {
        return {
          valid: false,
          mode: 'PERSONAL',
          teamId: '',
          teamName: '',
          inviteCode: code || '',
          role: 'STAFF',
          error: 'Personal invitation requires online verification.',
        };
      }
      const localFound = state.localPersonalInvites.find((inv) => inv.token === token);
      if (localFound) {
        const preAssigned = state.shifts.filter(
          (s) => s.invitedEmail && s.invitedEmail.toLowerCase() === localFound.email.toLowerCase()
        );
        const proofToken =
          localFound.serverIssuedToken === true && /^[a-f0-9]{64}$/i.test(localFound.token)
            ? localFound.token
            : undefined;
        return {
          valid: true,
          mode: 'PERSONAL',
          inviteToken: proofToken,
          teamId: localFound.teamId,
          teamName: localFound.teamName,
          inviteCode: localFound.inviteCode,
          role: localFound.role,
          email: localFound.email,
          fullName: localFound.fullName,
          skillArea: localFound.skillArea,
          mobile: localFound.mobile,
          assignedBranch: localFound.assignedBranch || null,
          companyStaffId: localFound.companyStaffId || null,
          preAssignedShiftsCount: preAssigned.length,
          preAssignedShifts: preAssigned.slice(0, 5),
        };
      }
      return {
        valid: false,
        mode: 'PERSONAL',
        teamId: '',
        teamName: '',
        inviteCode: code || '',
        role: 'STAFF',
        error: 'Invite link is invalid or has expired.',
      };
    }

    if (isProductionAuthSession) {
      return {
        valid: false,
        mode: 'UNIVERSAL',
        teamId: '',
        teamName: '',
        inviteCode: (code || '').toUpperCase().trim(),
        role: 'STAFF',
        error: 'Invitation code could not be verified.',
      };
    }

    const normalizedCode = (code || state.inviteCode).toUpperCase().trim();
    const matchedSample = resolveSampleOrgByInviteCode(normalizedCode);
    const resolvedTeamId = matchedSample?.orgId || state.teamId;
    const resolvedTeamName = matchedSample?.name || state.companyName;

    if (!resolvedTeamId) {
      return {
        valid: false,
        mode: 'UNIVERSAL',
        teamId: '',
        teamName: '',
        inviteCode: normalizedCode,
        role: 'STAFF',
        error: 'Invitation code not found.',
      };
    }

    return {
      valid: true,
      mode: 'UNIVERSAL',
      teamId: resolvedTeamId,
      teamName: resolvedTeamName,
      inviteCode: normalizedCode,
      role: 'STAFF',
      openShiftsCount: state.shifts.filter((s) => s.status === 'OPEN').length,
    };
  },

  lookupPendingInvitesByEmail: async (email) => {
    const trimmed = email.trim().toLowerCase();
    if (!trimmed || !trimmed.includes('@')) return [];

    const liveAccessToken = useAuthStore.getState().accessToken;
    const isProductionAuthSession = Boolean(
      liveAccessToken && !liveAccessToken.startsWith('demo_')
    );

    if (!isProductionAuthSession) {
      if (!liveAccessToken) return [];
      return get().localPersonalInvites.filter((inv) => inv.email.toLowerCase() === trimmed);
    }

    try {
      const res = await fetch(
        `${API_BASE_URL}/api/invites/lookup?email=${encodeURIComponent(trimmed)}`,
        {
          headers: { Authorization: `Bearer ${liveAccessToken}` },
        }
      );
      if (res.ok) {
        const data = await res.json();
        if (data.found && Array.isArray(data.invites)) {
          return data.invites;
        }
      }
    } catch { }

    return [];
  },

  approveMember: async (memberId, accessToken, approvalDetails) => {
    assertWorkspaceWritable(get());
    const { teamMembers, seatsLimit, plan, teamId } = get();
    const activeCount = teamMembers.filter((m) => m.membershipStatus === 'ACTIVE').length;
    if (activeCount >= seatsLimit) {
      throw new Error(
        `Seat limit reached (${activeCount}/${seatsLimit} on ${PLAN_CONFIGS[plan].name}). Upgrade or add seats in Billing.`
      );
    }

    const member = teamMembers.find((m) => m.id === memberId);

    if (accessToken && !accessToken.startsWith('demo_') && teamId) {
      const res = await fetch(`${API_BASE_URL}/api/teams/${teamId}/members/${memberId}/review`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          decision: 'APPROVE',
          email: member?.email,
          ...approvalDetails,
        }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Could not approve member.');
      }
    }
    set((state) => {
      const seqNum = state.localEmployeeSeqByOrg[teamId] || (state.teamMembers.length + 1);
      const nextRotaId =
        member?.rotaEmployeeId || `ROT-${String(seqNum).padStart(4, '0')}`;
      return {
        localEmployeeSeqByOrg: member?.rotaEmployeeId
          ? state.localEmployeeSeqByOrg
          : { ...state.localEmployeeSeqByOrg, [teamId]: seqNum + 1 },
        teamMembers: state.teamMembers.map((m) =>
          m.id === memberId
            ? {
                ...m,
                membershipStatus: 'ACTIVE',
                rotaEmployeeId: m.rotaEmployeeId || nextRotaId,
              }
            : m
        ),
        shifts: member
          ? state.shifts.map((s) => {
              const matchesEmail =
                s.invitedEmail &&
                member.email &&
                s.invitedEmail.toLowerCase() === member.email.toLowerCase();
              const matchesId =
                s.assignedUserId &&
                (s.assignedUserId === member.id || (member.userId && s.assignedUserId === member.userId));
              return matchesEmail || matchesId
                ? {
                    ...s,
                    assignedUserId: member.userId || member.id,
                    assignedMembershipId: member.membershipId || s.assignedMembershipId,
                    rotaEmployeeId: member.rotaEmployeeId || nextRotaId,
                    companyStaffId: member.companyStaffId ?? s.companyStaffId ?? null,
                    assignedStaffName: member.name,
                  }
                : s;
            })
          : state.shifts,
      };
    });
  },

  rejectMember: async (memberId, accessToken) => {
    assertWorkspaceWritable(get());
    const { teamId } = get();
    if (accessToken && !accessToken.startsWith('demo_') && teamId) {
      try {
        await fetch(`${API_BASE_URL}/api/teams/${teamId}/members/${memberId}/review`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ decision: 'REJECT' }),
        });
      } catch { }
    }
    set((state) => ({
      teamMembers: state.teamMembers.map((m) =>
        m.id === memberId ? { ...m, membershipStatus: 'REJECTED' } : m
      ),
    }));
  },

  fetchRequestsBundle: async (accessToken, teamIdOverride) => {
    const authState = useAuthStore.getState();
    const authUser = authState.user;
    if (!authUser?.id) return;
    const token = accessToken || authState.accessToken || undefined;
    const authUserIdAtStart = authUser.id;
    const authTeamIdAtStart = (authUser.teamId || '').trim();
    const startSessionGen = getAuthSessionGeneration();
    const startAccessToken = authState.accessToken || null;
    const cleanOverrideId = typeof teamIdOverride === 'string' ? teamIdOverride.trim() : '';
    const targetTeamId = cleanOverrideId || authTeamIdAtStart;
    if (!token || token.startsWith('demo_') || !targetTeamId) return;
    if (startAccessToken && accessToken && accessToken !== startAccessToken) return;
    if (
      !authTeamIdAtStart ||
      !getActiveOrgRole(authUser, authTeamIdAtStart) ||
      (cleanOverrideId && cleanOverrideId !== authTeamIdAtStart)
    ) {
      return;
    }

    const syncSeqAtStart = latestSyncRequestSeq;
    const bundleSeq = ++latestRequestsBundleSeq;
    const isStaleBundle = () => {
      if (bundleSeq !== latestRequestsBundleSeq) return true;
      if (syncSeqAtStart !== latestSyncRequestSeq) return true;
      if (startSessionGen !== getAuthSessionGeneration()) return true;
      const latestAuth = useAuthStore.getState();
      if (!latestAuth.user || !latestAuth.accessToken) return true;
      if (startAccessToken && latestAuth.accessToken !== startAccessToken) return true;
      if (latestAuth.user.id !== authUserIdAtStart) return true;
      const latestAuthTeamId = (latestAuth.user.teamId || '').trim();
      if (!latestAuthTeamId || latestAuthTeamId !== targetTeamId) return true;
      return !getActiveOrgRole(latestAuth.user, targetTeamId);
    };

    const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    const headers = { Authorization: `Bearer ${token}` };

    const [availRes, availReqRes, timeOffRes, absRes] = await Promise.all([
      fetch(`${API_BASE_URL}/api/teams/${targetTeamId}/availability`, { headers }).catch(() => null),
      fetch(`${API_BASE_URL}/api/teams/${targetTeamId}/availability-requests`, { headers }).catch(() => null),
      fetch(`${API_BASE_URL}/api/teams/${targetTeamId}/time-off`, { headers }).catch(() => null),
      fetch(`${API_BASE_URL}/api/teams/${targetTeamId}/absences`, { headers }).catch(() => null),
    ]);
    if (isStaleBundle()) return;

    if (availRes && availRes.ok) {
      const aData = await availRes.json().catch(() => null);
      if (isStaleBundle()) return;
      if (Array.isArray(aData?.availability)) {
        const grouped: Record<string, DayAvailability[]> = filterAvailabilityByOrg(
          get().employeeAvailabilityByKey,
          targetTeamId
        );
        for (const row of aData.availability) {
          const rowTeamId = String(row.teamId || targetTeamId).trim();
          if (rowTeamId !== targetTeamId) continue;
          const key = getEmployeeAvailabilityKey(rowTeamId, { userId: row.userId });
          if (!key) continue;
          const existing = grouped[key] || EMPTY_AVAILABILITY_TEMPLATE.map((d) => ({ ...d }));
          grouped[key] = existing.map((d) =>
            d.dayIndex === row.dayIndex
              ? {
                  ...d,
                  dayName: DAY_NAMES[row.dayIndex] || d.dayName,
                  isAvailable: Boolean(row.isAvailable),
                  preferredWindow: row.preferredWindow || 'ALL',
                  startTime: row.startTime ?? null,
                  endTime: row.endTime ?? null,
                  effectiveFrom: row.effectiveFrom ?? null,
                  effectiveTo: row.effectiveTo ?? null,
                  sourceRequestId: row.sourceRequestId ?? null,
                }
              : d
          );
        }
        const uid = useAuthStore.getState().user?.id;
        const ownKey = uid ? getEmployeeAvailabilityKey(targetTeamId, { userId: uid }) : undefined;
        set({
          employeeAvailabilityByKey: grouped,
          ...(ownKey && grouped[ownKey] ? { availability: grouped[ownKey] } : {}),
          ...(Array.isArray(aData?.history) ? { availabilityHistory: aData.history } : {}),
        });
      }
    }

    if (availReqRes && availReqRes.ok) {
      const arData = await availReqRes.json().catch(() => null);
      if (isStaleBundle()) return;
      if (Array.isArray(arData?.requests)) {
        set({ availabilityRequests: arData.requests });
      }
    }

    if (timeOffRes && timeOffRes.ok) {
      const toData = await timeOffRes.json().catch(() => null);
      if (isStaleBundle()) return;
      if (Array.isArray(toData?.requests)) {
        set({ leaveRequests: toData.requests });
      }
    }

    if (absRes && absRes.ok) {
      const abData = await absRes.json().catch(() => null);
      if (isStaleBundle()) return;
      if (Array.isArray(abData?.reports)) {
        set({ absenceReports: abData.reports });
      }
    }
  },

  submitAvailabilityRequest: async (payload, accessToken) => {
    const authState = useAuthStore.getState();
    const token = accessToken || authState.accessToken || undefined;
    const user = authState.user;
    const teamId = get().teamId || user?.teamId || '';
    const activeMem = user?.memberships?.find((m) => m.teamId === teamId);
    const idemp = payload.idempotencyKey || `avail_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    if (token && !token.startsWith('demo_') && teamId) {
      const res = await fetch(`${API_BASE_URL}/api/teams/${teamId}/availability-requests`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Idempotency-Key': idemp,
        },
        body: JSON.stringify({ ...payload, idempotencyKey: idemp }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not submit availability change request.');
      }
      const reqItem: AvailabilityChangeRequestItem = data.request;
      set((state) => ({
        availabilityRequests: [reqItem, ...state.availabilityRequests.filter((r) => r.id !== reqItem.id)],
      }));
      return {
        request: reqItem,
        conflictingShifts: Array.isArray(data.conflictingShifts) ? data.conflictingShifts : [],
      };
    }

    const reqItem: AvailabilityChangeRequestItem = {
      id: `avail-req-${Date.now()}`,
      teamId,
      userId: user?.id || 'local-user',
      membershipId: activeMem?.membershipId || user?.membershipId || null,
      rotaEmployeeId: activeMem?.rotaEmployeeId || user?.rotaEmployeeId,
      companyStaffId: activeMem?.companyStaffId ?? user?.companyStaffId ?? null,
      staffName: user?.name || 'Team Member',
      effectiveFrom: payload.effectiveFrom,
      effectiveTo: payload.effectiveTo ?? null,
      requestedDays: payload.requestedDays.map((d) => ({
        dayIndex: d.dayIndex,
        isAvailable: d.isAvailable,
        preferredWindow: d.preferredWindow || 'ALL',
        startTime: d.startTime ?? null,
        endTime: d.endTime ?? null,
      })),
      reason: payload.reason,
      status: 'PENDING',
      createdAt: new Date().toISOString(),
    };
    set((state) => ({ availabilityRequests: [reqItem, ...state.availabilityRequests] }));
    return { request: reqItem, conflictingShifts: [] };
  },

  withdrawAvailabilityRequest: async (requestId, accessToken) => {
    const authState = useAuthStore.getState();
    const token = accessToken || authState.accessToken || undefined;
    const teamId = get().teamId || authState.user?.teamId || '';
    if (token && !token.startsWith('demo_') && teamId) {
      const res = await fetch(`${API_BASE_URL}/api/teams/${teamId}/availability-requests/${requestId}/withdraw`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not withdraw availability request.');
      }
    }
    set((state) => ({
      availabilityRequests: state.availabilityRequests.map((r) =>
        r.id === requestId ? { ...r, status: 'WITHDRAWN' } : r
      ),
    }));
  },

  reviewAvailabilityRequest: async (requestId, payload, accessToken) => {
    assertWorkspaceWritable(get());
    const authState = useAuthStore.getState();
    const token = accessToken || authState.accessToken || undefined;
    const teamId = get().teamId || authState.user?.teamId || '';
    const nextStatus =
      payload.decision === 'APPROVE'
        ? 'APPROVED'
        : payload.decision === 'REJECT'
          ? 'REJECTED'
          : 'CLARIFICATION_REQUESTED';

    if (token && !token.startsWith('demo_') && teamId) {
      const res = await fetch(`${API_BASE_URL}/api/teams/${teamId}/availability-requests/${requestId}/review`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not review availability request.');
      }
      await get().fetchRequestsBundle(token, teamId);
      if (Array.isArray(data.conflictingShifts) && data.conflictingShifts.length > 0) {
        const conflictIds = new Set(data.conflictingShifts.map((s: any) => s.id));
        set((state) => ({
          shifts: state.shifts.map((s) =>
            conflictIds.has(s.id)
              ? { ...s, conflictFlag: true, conflictReason: 'Conflicts with approved availability change' }
              : s
          ),
        }));
      }
      return {
        status: data.status || nextStatus,
        conflictingShifts: Array.isArray(data.conflictingShifts) ? data.conflictingShifts : [],
      };
    }

    set((state) => {
      const target = state.availabilityRequests.find((r) => r.id === requestId);
      const updatedReqs = state.availabilityRequests.map((r) =>
        r.id === requestId
          ? {
              ...r,
              status: nextStatus as any,
              managerComment: payload.managerComment || r.managerComment,
              clarificationPrompt:
                payload.decision === 'REQUEST_CLARIFICATION'
                  ? payload.clarificationPrompt || payload.managerComment || r.clarificationPrompt
                  : r.clarificationPrompt,
              decisionAt: payload.decision === 'REQUEST_CLARIFICATION' ? null : new Date().toISOString(),
            }
          : r
      );
      let nextGrouped = state.employeeAvailabilityByKey;
      let nextAvail = state.availability;
      if (target && payload.decision === 'APPROVE') {
        const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
        const key = getEmployeeAvailabilityKey(teamId, { userId: target.userId, staffName: target.staffName });
        const mappedDays: DayAvailability[] = target.requestedDays.map((d) => ({
          dayIndex: d.dayIndex,
          dayName: DAY_NAMES[d.dayIndex] || 'Day',
          isAvailable: Boolean(d.isAvailable),
          preferredWindow: (d.preferredWindow || 'ALL') as DayAvailability['preferredWindow'],
          startTime: d.startTime ?? null,
          endTime: d.endTime ?? null,
          effectiveFrom: target.effectiveFrom,
          effectiveTo: target.effectiveTo ?? null,
          sourceRequestId: target.id,
        }));
        if (key) {
          nextGrouped = { ...nextGrouped, [key]: mappedDays };
        }
        if (target.userId === authState.user?.id) {
          nextAvail = mappedDays;
        }
      }
      return {
        availabilityRequests: updatedReqs,
        employeeAvailabilityByKey: nextGrouped,
        availability: nextAvail,
      };
    });
    return { status: nextStatus, conflictingShifts: [] };
  },

  submitTimeOffRequest: async (payload, accessToken) => {
    const authState = useAuthStore.getState();
    const token = accessToken || authState.accessToken || undefined;
    const user = authState.user;
    const teamId = get().teamId || user?.teamId || '';
    const activeMem = user?.memberships?.find((m) => m.teamId === teamId);
    const idemp = payload.idempotencyKey || `leave_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    if (token && !token.startsWith('demo_') && teamId) {
      const res = await fetch(`${API_BASE_URL}/api/teams/${teamId}/time-off`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Idempotency-Key': idemp,
        },
        body: JSON.stringify({ ...payload, idempotencyKey: idemp }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not submit time-off request.');
      }
      const reqItem: TimeOffRequestItem = data.request;
      set((state) => ({
        leaveRequests: [reqItem, ...state.leaveRequests.filter((r) => r.id !== reqItem.id)],
      }));
      return {
        request: reqItem,
        conflictingShifts: Array.isArray(data.conflictingShifts) ? data.conflictingShifts : [],
      };
    }

    const idOverride = payload.identityOverride;
    const reqItem: TimeOffRequestItem = {
      id: `leave-${Date.now()}`,
      teamId: idOverride?.teamId || teamId,
      userId: idOverride?.userId || user?.id || 'local-user',
      membershipId: idOverride?.membershipId || activeMem?.membershipId || user?.membershipId,
      rotaEmployeeId: idOverride?.rotaEmployeeId || activeMem?.rotaEmployeeId || user?.rotaEmployeeId,
      companyStaffId:
        idOverride?.companyStaffId !== undefined
          ? idOverride.companyStaffId
          : (activeMem?.companyStaffId ?? user?.companyStaffId ?? null),
      staffName: idOverride?.staffName || user?.name || 'Team Member',
      startDate: payload.startDate,
      endDate: payload.endDate,
      isPartialDay: Boolean(payload.isPartialDay),
      startTime: payload.startTime ?? null,
      endTime: payload.endTime ?? null,
      leaveType: payload.leaveType,
      reason: payload.reason,
      explanation: payload.explanation ?? null,
      status: 'PENDING',
      createdAt: new Date().toISOString(),
    };
    set((state) => ({ leaveRequests: [reqItem, ...state.leaveRequests] }));
    return { request: reqItem, conflictingShifts: [] };
  },

  withdrawTimeOffRequest: async (requestId, accessToken) => {
    const authState = useAuthStore.getState();
    const token = accessToken || authState.accessToken || undefined;
    const teamId = get().teamId || authState.user?.teamId || '';
    if (token && !token.startsWith('demo_') && teamId) {
      const res = await fetch(`${API_BASE_URL}/api/teams/${teamId}/time-off/${requestId}/withdraw`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not withdraw time-off request.');
      }
    }
    set((state) => ({
      leaveRequests: state.leaveRequests.map((r) =>
        r.id === requestId ? { ...r, status: 'WITHDRAWN', withdrawnAt: new Date().toISOString() } : r
      ),
    }));
  },

  requestTimeOffCancellation: async (requestId, reason, accessToken) => {
    const authState = useAuthStore.getState();
    const token = accessToken || authState.accessToken || undefined;
    const teamId = get().teamId || authState.user?.teamId || '';
    if (token && !token.startsWith('demo_') && teamId) {
      const res = await fetch(`${API_BASE_URL}/api/teams/${teamId}/time-off/${requestId}/request-cancellation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ reason }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not request cancellation.');
      }
    }
    set((state) => ({
      leaveRequests: state.leaveRequests.map((r) =>
        r.id === requestId ? { ...r, cancellationStatus: 'REQUESTED', cancellationReason: reason } : r
      ),
    }));
  },

  reviewTimeOffRequest: async (requestId, payload, accessToken) => {
    assertWorkspaceWritable(get());
    const authState = useAuthStore.getState();
    const token = accessToken || authState.accessToken || undefined;
    const teamId = get().teamId || authState.user?.teamId || '';
    const nextStatus =
      payload.decision === 'APPROVE'
        ? 'APPROVED'
        : payload.decision === 'REJECT'
          ? 'REJECTED'
          : payload.decision === 'REQUEST_CLARIFICATION'
            ? 'CLARIFICATION_REQUESTED'
            : payload.decision === 'APPROVE_CANCELLATION'
              ? 'CANCELLED'
              : 'APPROVED';

    if (token && !token.startsWith('demo_') && teamId) {
      const res = await fetch(`${API_BASE_URL}/api/teams/${teamId}/time-off/${requestId}/review`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not review time-off request.');
      }
      await get().fetchRequestsBundle(token, teamId);
      if (Array.isArray(data.conflictingShifts) && data.conflictingShifts.length > 0) {
        const conflictIds = new Set(data.conflictingShifts.map((s: any) => s.id));
        set((state) => ({
          shifts: state.shifts.map((s) =>
            conflictIds.has(s.id)
              ? {
                  ...s,
                  conflictFlag: true,
                  needsCoverage: true,
                  conflictReason: 'Conflicts with approved time off. Coverage required.',
                }
              : s
          ),
        }));
      }
      return {
        status: data.status || nextStatus,
        conflictingShifts: Array.isArray(data.conflictingShifts) ? data.conflictingShifts : [],
      };
    }

    set((state) => ({
      leaveRequests: state.leaveRequests.map((r) =>
        r.id === requestId
          ? {
              ...r,
              status: nextStatus as any,
              managerComment: payload.managerComment || r.managerComment,
              clarificationPrompt:
                payload.decision === 'REQUEST_CLARIFICATION'
                  ? payload.clarificationPrompt || payload.managerComment || r.clarificationPrompt
                  : r.clarificationPrompt,
              decisionAt: payload.decision === 'REQUEST_CLARIFICATION' ? null : new Date().toISOString(),
              ...(payload.decision === 'APPROVE_CANCELLATION'
                ? { cancellationStatus: 'APPROVED' }
                : payload.decision === 'REJECT_CANCELLATION'
                  ? { cancellationStatus: 'REJECTED' }
                  : {}),
            }
          : r
      ),
    }));
    return { status: nextStatus, conflictingShifts: [] };
  },

  submitAbsenceReport: async (payload, accessToken) => {
    const authState = useAuthStore.getState();
    const token = accessToken || authState.accessToken || undefined;
    const user = authState.user;
    const teamId = get().teamId || user?.teamId || '';
    const activeMem = user?.memberships?.find((m) => m.teamId === teamId);
    const idemp = payload.idempotencyKey || `abs_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    if (token && !token.startsWith('demo_') && teamId) {
      const res = await fetch(`${API_BASE_URL}/api/teams/${teamId}/absences`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Idempotency-Key': idemp,
        },
        body: JSON.stringify({ ...payload, idempotencyKey: idemp }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not report absence right now.');
      }
      const rep: AbsenceReportItem = data.report;
      set((state) => ({
        absenceReports: [rep, ...state.absenceReports.filter((r) => r.id !== rep.id)],
        ...(rep.shiftId
          ? {
              shifts: state.shifts.map((s) =>
                s.id === rep.shiftId
                  ? {
                      ...s,
                      needsCoverage: true,
                      conflictFlag: true,
                      conflictReason: `Urgent absence reported: ${rep.explanation}`,
                    }
                  : s
              ),
            }
          : {}),
      }));
      return { report: rep, affectedShift: data.affectedShift || null };
    }

    const rep: AbsenceReportItem = {
      id: `abs-${Date.now()}`,
      teamId,
      userId: user?.id || 'local-user',
      membershipId: activeMem?.membershipId || user?.membershipId || null,
      rotaEmployeeId: activeMem?.rotaEmployeeId || user?.rotaEmployeeId,
      companyStaffId: activeMem?.companyStaffId ?? user?.companyStaffId ?? null,
      staffName: user?.name || 'Team Member',
      shiftId: payload.shiftId || null,
      absenceDate: payload.absenceDate,
      absenceTime: payload.absenceTime || null,
      category: payload.category,
      explanation: payload.explanation,
      status: 'REPORTED',
      flaggedForCoverage: Boolean(payload.shiftId),
      createdAt: new Date().toISOString(),
    };
    set((state) => ({
      absenceReports: [rep, ...state.absenceReports],
      ...(payload.shiftId
        ? {
            shifts: state.shifts.map((s) =>
              s.id === payload.shiftId
                ? { ...s, needsCoverage: true, conflictFlag: true, conflictReason: `Urgent absence: ${payload.explanation}` }
                : s
            ),
          }
        : {}),
    }));
    return { report: rep, affectedShift: null };
  },

  manageAbsenceReport: async (reportId, payload, accessToken) => {
    assertWorkspaceWritable(get());
    const authState = useAuthStore.getState();
    const token = accessToken || authState.accessToken || undefined;
    const teamId = get().teamId || authState.user?.teamId || '';
    if (token && !token.startsWith('demo_') && teamId) {
      const res = await fetch(`${API_BASE_URL}/api/teams/${teamId}/absences/${reportId}/manage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not update absence report.');
      }
      await get().fetchRequestsBundle(token, teamId);
      return;
    }

    set((state) => ({
      absenceReports: state.absenceReports.map((r) =>
        r.id === reportId
          ? {
              ...r,
              status:
                payload.action === 'RESOLVE'
                  ? 'RESOLVED'
                  : payload.action === 'ACKNOWLEDGE' && r.status === 'REPORTED'
                    ? 'ACKNOWLEDGED'
                    : r.status,
              flaggedForCoverage: payload.action === 'FLAG_COVERAGE' ? true : r.flaggedForCoverage,
              managerNotes: payload.managerNotes || r.managerNotes,
            }
          : r
      ),
    }));
  },

  reviewLeaveRequest: async (requestId, decision) => {
    await get().reviewTimeOffRequest(requestId, {
      decision: decision === 'APPROVED' ? 'APPROVE' : 'REJECT',
      managerComment: decision === 'REJECTED' ? 'Declined by manager' : undefined,
    });
  },

  approveTimeEntry: async (entryId, accessToken) => {
    assertWorkspaceWritable(get());
    const teamId = get().teamId;
    if (accessToken && !accessToken.startsWith('demo_') && teamId) {
      try {
        await fetch(`${API_BASE_URL}/api/teams/${teamId}/time-entries/${entryId}/approve`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}` },
        });
      } catch { }
    }
    set((state) => ({
      timeEntries: state.timeEntries.map((t) =>
        t.id === entryId ? { ...t, isApproved: true } : t
      ),
    }));
  },

  clockInShift: (shiftId, staffName, roleRequired, locationNote = 'Verified Mobile GPS', identity) => {
    const authUser = useAuthStore.getState().user;
    const state = get();
    const activeTeamId = identity?.teamId || state.teamId || authUser?.teamId || '';
    const userId = identity?.userId || authUser?.id;
    const matchedMember = userId
      ? state.teamMembers.find((m) => m.id === userId || m.userId === userId)
      : undefined;
    const activeMembership = activeTeamId
      ? authUser?.memberships?.find((m) => m.teamId === activeTeamId)
      : undefined;

    const entry: TimeEntryItem = {
      id: `te-${Date.now()}`,
      teamId: activeTeamId || undefined,
      shiftId,
      userId,
      membershipId: identity?.membershipId || matchedMember?.membershipId || activeMembership?.membershipId,
      rotaEmployeeId: identity?.rotaEmployeeId || matchedMember?.rotaEmployeeId || activeMembership?.rotaEmployeeId,
      companyStaffId:
        identity?.companyStaffId !== undefined
          ? identity.companyStaffId
          : (matchedMember?.companyStaffId ?? activeMembership?.companyStaffId ?? null),
      staffName,
      roleRequired,
      clockInAt: new Date().toISOString(),
      breakMinutes: 0,
      status: 'CLOCKED_IN',
      isApproved: false,
      locationNote,
    };
    set((prev) => ({ timeEntries: [entry, ...prev.timeEntries] }));
  },

  toggleBreakEntry: (entryId) => {
    set((state) => ({
      timeEntries: state.timeEntries.map((e) => {
        if (e.id !== entryId) return e;
        if (e.status === 'CLOCKED_IN') {
          return { ...e, status: 'ON_BREAK', breakStartAt: new Date().toISOString() };
        }
        if (e.status === 'ON_BREAK') {
          const addedMins = e.breakStartAt
            ? Math.max(1, Math.round((Date.now() - new Date(e.breakStartAt).getTime()) / 60000))
            : 15;
          return {
            ...e,
            status: 'CLOCKED_IN',
            breakStartAt: undefined,
            breakMinutes: e.breakMinutes + addedMins,
          };
        }
        return e;
      }),
    }));
  },

  clockOutEntry: (entryId) => {
    set((state) => ({
      timeEntries: state.timeEntries.map((e) =>
        e.id === entryId
          ? { ...e, status: 'CLOCKED_OUT', clockOutAt: new Date().toISOString() }
          : e
      ),
    }));
  },

  updateDayAvailability: (
    dayIndex,
    isAvailable,
    preferredWindow,
    customStartHour,
    customEndHour,
    identity
  ) => {
    const authUser = useAuthStore.getState().user;
    const resolvedIdentity =
      typeof identity === 'string'
        ? { teamId: get().teamId || authUser?.teamId, userId: authUser?.id, staffName: identity }
        : {
            teamId: identity?.teamId || get().teamId || authUser?.teamId,
            userId: identity?.userId || authUser?.id,
            memberId: identity?.memberId,
            invitedEmail: identity?.invitedEmail,
            staffName: identity?.staffName || authUser?.name || 'Team Member',
          };
    const scopedKey = getEmployeeAvailabilityKey(resolvedIdentity.teamId, resolvedIdentity);

    set((state) => {
      const updatedDays = state.availability.map((d) =>
        d.dayIndex === dayIndex
          ? {
            ...d,
            isAvailable,
            preferredWindow: preferredWindow ?? d.preferredWindow,
            customStartHour: customStartHour ?? d.customStartHour ?? 9,
            customEndHour: customEndHour ?? d.customEndHour ?? 17,
          }
          : d
      );
      return {
        availability: updatedDays,
        employeeAvailabilityByKey: scopedKey
          ? {
              ...state.employeeAvailabilityByKey,
              [scopedKey]: updatedDays,
            }
          : state.employeeAvailabilityByKey,
      };
    });
  },

  submitLeaveRequest: async (identity, startDate, endDate, leaveType, reason) => {
    const resolved =
      typeof identity === 'string'
        ? { staffName: identity }
        : identity;
    await get().submitTimeOffRequest({
      startDate,
      endDate,
      leaveType,
      reason,
      identityOverride: resolved,
    });
  },

  joinCompanyByInvite: async (
    inviteCode,
    userName = 'Team Member',
    userEmail,
    accessToken,
    inviteToken
  ) => {
    const trimmed = inviteCode.trim();
    const codeMatch = trimmed.match(/[?&]code=([^&\s]+)/i);
    const code = (codeMatch?.[1] ? decodeURIComponent(codeMatch[1]) : trimmed).toUpperCase().trim();
    const proofToken = inviteToken?.trim() || undefined;
    const effectiveToken = accessToken || useAuthStore.getState().accessToken || undefined;
    const isDemoSession = !effectiveToken || effectiveToken.startsWith('demo_');

    if (isDemoSession) {
      const matchedSample = resolveSampleOrgByInviteCode(code);
      if (!matchedSample) {
        throw new Error('Invitation code not found.');
      }
      // Demo universal codes only model a PENDING join request and never auto-activate or switch orgs.
      return {
        success: true,
        companyName: matchedSample.name,
        teamId: matchedSample.orgId,
        membershipStatus: 'PENDING' as const,
        role: 'STAFF' as const,
      };
    }

    let res: Response;
    try {
      res = await fetch(`${API_BASE_URL}/api/teams/join`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${effectiveToken}`,
        },
        body: JSON.stringify({
          inviteCode: code,
          name: userName,
          email: userEmail,
          ...(proofToken ? { inviteToken: proofToken } : {}),
        }),
      });
    } catch {
      throw new Error('Unable to reach server to submit your invitation request.');
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.team?.id) {
      throw new Error(data?.error || 'Could not join organization with that invite code.');
    }

    const targetCompany = String(data.team.name || 'Connected Workplace');
    const targetTeamId = String(data.team.id);
    const membershipStatus: 'PENDING' | 'ACTIVE' =
      proofToken && data.team.membershipStatus === 'ACTIVE' ? 'ACTIVE' : 'PENDING';
    const joinedRole: 'MANAGER' | 'STAFF' = data.team.role === 'MANAGER' ? 'MANAGER' : 'STAFF';

    // Never silently switch the user's active organisation or preload org schedules here.
    return {
      success: true,
      companyName: targetCompany,
      teamId: targetTeamId,
      membershipStatus,
      role: joinedRole,
    };
  },

  requestSwap: async (shiftId, reason, routeType = 'PEER', fromStaffName) => {
    assertWorkspaceWritable(get());
    const shift = get().shifts.find((s) => s.id === shiftId);
    if (!shift) return;

    const sender = fromStaffName || shift.assignedStaffName;

    if (routeType === 'PEER') {
      // Peer-to-peer swap offer: Does NOT block waiting for admin approval!
      const newOffer: PeerSwapOffer = {
        id: `offer-${Date.now()}`,
        shiftId: shift.id,
        roleRequired: shift.roleRequired,
        department: shift.department,
        startTime: shift.startTime,
        endTime: shift.endTime,
        fromUserId: shift.assignedUserId,
        fromRotaEmployeeId: shift.rotaEmployeeId,
        fromStaffName: sender,
        reason: reason || 'Available for direct peer swap (auto-approves on accept).',
        status: 'PENDING_PEER',
      };

      const actEvent: TeamActivityItem = {
        id: `act-${Date.now()}`,
        type: 'SWAP_REQUESTED',
        message: `${sender} posted "${shift.roleRequired}" for direct peer swap.`,
        actor: sender,
        shiftId: shift.id,
        createdAt: new Date().toISOString(),
      };

      set((state) => ({
        swapOffers: [newOffer, ...state.swapOffers],
        shifts: state.shifts.map((s) =>
          s.id === shiftId
            ? {
              ...s,
              status: 'SWAP_REQUESTED',
              swapRoutedTo: 'PEER',
              notes: 'Open for Peer Auto-Swap (no admin wait required).',
            }
            : s
        ),
        activityFeed: [actEvent, ...state.activityFeed],
      }));
      return;
    }

    // Directed explicitly to Admin
    const adminActEvent: TeamActivityItem = {
      id: `act-${Date.now()}`,
      type: 'SWAP_REQUESTED',
      message: `${sender} sent a swap/cover request directly to Admin for "${shift.roleRequired}".`,
      actor: sender,
      shiftId: shift.id,
      createdAt: new Date().toISOString(),
    };

    set((state) => ({
      shifts: state.shifts.map((s) =>
        s.id === shiftId
          ? {
            ...s,
            status: 'SWAP_REQUESTED',
            swapRoutedTo: 'ADMIN',
            notes: reason ? `Directed to Admin: ${reason}` : 'Sent directly to Admin for review.',
          }
          : s
      ),
      activityFeed: [adminActEvent, ...state.activityFeed],
    }));
  },

  respondToSwapOffer: async (offerId, decision, acceptingIdentity) => {
    assertWorkspaceWritable(get());
    const authUser = useAuthStore.getState().user;
    const resolvedAcceptor =
      typeof acceptingIdentity === 'string'
        ? { userId: authUser?.id, name: acceptingIdentity }
        : {
            userId: acceptingIdentity?.userId || authUser?.id,
            name: acceptingIdentity?.name || authUser?.name || 'Team Member',
            rotaEmployeeId: acceptingIdentity?.rotaEmployeeId || authUser?.rotaEmployeeId,
            companyStaffId: acceptingIdentity?.companyStaffId ?? authUser?.companyStaffId ?? null,
          };
    const acceptingStaffName = resolvedAcceptor.name;
    const state = get();
    const offer = state.swapOffers.find((o) => o.id === offerId);
    if (!offer) return { autoApproved: false };

    if (decision === 'REJECT') {
      set((s) => ({
        swapOffers: s.swapOffers.map((o) =>
          o.id === offerId ? { ...o, status: 'REJECTED' } : o
        ),
      }));
      return { autoApproved: false };
    }

    // Check conflicts before auto-approving peer swap
    const targetShift = state.shifts.find((s) => s.id === offer.shiftId);
    if (targetShift) {
      const conflicts = detectLocalShiftConflicts(
        {
          id: targetShift.id,
          teamId: targetShift.teamId || state.teamId,
          assignedUserId: resolvedAcceptor.userId,
          assignedStaffName: acceptingStaffName,
          startTime: targetShift.startTime,
          endTime: targetShift.endTime,
        },
        state.shifts,
        state.leaveRequests,
        state.employeeAvailabilityByKey
      );
      const blocking = conflicts.find((c) => c.severity === 'ERROR');
      if (blocking) {
        // Hard conflict -> Escalate to Admin review instead of blind auto-swap
        set((s) => ({
          swapOffers: s.swapOffers.map((o) => (o.id === offerId ? { ...o, status: 'ACCEPTED' } : o)),
          shifts: s.shifts.map((sh) =>
            sh.id === offer.shiftId
              ? {
                ...sh,
                status: 'SWAP_REQUESTED',
                swapRoutedTo: 'ADMIN',
                notes: `Peer accepted by ${acceptingStaffName}, escalated to Admin: ${blocking.message}`,
              }
              : sh
          ),
        }));
        return { autoApproved: false, conflictMessage: blocking.message };
      }
    }

    // Clean mutual agreement -> Instant Auto-Completion + Team Notification + Admin Visibility!
    const broadcastItem: TeamActivityItem = {
      id: `act-swap-${Date.now()}`,
      type: 'PEER_SWAP_COMPLETED',
      message: `${acceptingStaffName} took over ${offer.fromStaffName}'s "${offer.roleRequired}" shift via Peer Auto-Swap. All team members notified.`,
      actor: acceptingStaffName,
      shiftId: offer.shiftId,
      previousUserId: offer.fromUserId || targetShift?.assignedUserId,
      newUserId: resolvedAcceptor.userId,
      previousStaffName: offer.fromStaffName,
      newStaffName: acceptingStaffName,
      createdAt: new Date().toISOString(),
    };

    set((s) => ({
      swapOffers: s.swapOffers.map((o) => (o.id === offerId ? { ...o, status: 'ACCEPTED' } : o)),
      shifts: s.shifts.map((sh) =>
        sh.id === offer.shiftId
          ? {
            ...sh,
            assignedUserId: resolvedAcceptor.userId,
            rotaEmployeeId: resolvedAcceptor.rotaEmployeeId,
            companyStaffId: resolvedAcceptor.companyStaffId ?? null,
            assignedStaffName: acceptingStaffName,
            status: 'PUBLISHED',
            swapRoutedTo: undefined,
            isMyShift: true,
            notes: `Auto-swapped between ${offer.fromStaffName} & ${acceptingStaffName}. Team notified.`,
          }
          : sh
      ),
      activityFeed: [broadcastItem, ...s.activityFeed],
    }));

    return { autoApproved: true };
  },

  revertPeerSwap: async (activityId) => {
    assertWorkspaceWritable(get());
    const item = get().activityFeed.find((a) => a.id === activityId);
    if (!item || !item.shiftId || !item.previousStaffName) return;

    const revertEvent: TeamActivityItem = {
      id: `act-rev-${Date.now()}`,
      type: 'PEER_SWAP_REVERTED',
      message: `Admin reverted peer swap for shift; restored to ${item.previousStaffName}.`,
      actor: 'Organization Admin',
      shiftId: item.shiftId,
      createdAt: new Date().toISOString(),
    };

    set((s) => ({
      shifts: s.shifts.map((sh) =>
        sh.id === item.shiftId
          ? {
            ...sh,
            assignedUserId: item.previousUserId,
            assignedStaffName: item.previousStaffName!,
            status: 'PUBLISHED',
            notes: `Swap reverted by Admin back to ${item.previousStaffName}.`,
          }
          : sh
      ),
      activityFeed: [
        revertEvent,
        ...s.activityFeed.filter((a) => a.id !== activityId),
      ],
    }));
  },

  submitDispute: async (shiftId, roleRequired, staffName, category, reason, identity) => {
    assertWorkspaceWritable(get());
    const authUser = useAuthStore.getState().user;
    const newDispute: ShiftDisputeItem = {
      id: `disp-${Date.now()}`,
      shiftId,
      roleRequired,
      userId: identity?.userId || authUser?.id,
      rotaEmployeeId: identity?.rotaEmployeeId || authUser?.rotaEmployeeId,
      staffName,
      category,
      reason,
      status: 'PENDING',
      createdAt: new Date().toISOString(),
    };
    set((state) => ({
      disputes: [newDispute, ...state.disputes],
      shifts: state.shifts.map((s) => (s.id === shiftId ? { ...s, status: 'DISPUTED' } : s)),
    }));
  },

  resolveDispute: async (disputeId, decision, adminNotes) => {
    assertWorkspaceWritable(get());
    const dispute = get().disputes.find((d) => d.id === disputeId);
    set((state) => ({
      disputes: state.disputes.map((d) =>
        d.id === disputeId ? { ...d, status: decision, adminNotes } : d
      ),
      shifts: dispute
        ? state.shifts.map((s) =>
          s.id === dispute.shiftId
            ? { ...s, status: 'PUBLISHED', notes: adminNotes || `Dispute ${decision.toLowerCase()} by admin.` }
            : s
        )
        : state.shifts,
    }));
  },

  pickupShift: async (shiftId, userName, accessToken, explicitUserId) => {
    assertWorkspaceWritable(get());
    const authUser = useAuthStore.getState().user;
    const userId = explicitUserId || authUser?.id;
    const state = get();
    const targetShift = state.shifts.find((s) => s.id === shiftId);
    if (!targetShift) return;

    const conflicts = detectLocalShiftConflicts(
      {
        id: targetShift.id,
        teamId: targetShift.teamId || state.teamId,
        assignedUserId: userId,
        assignedStaffName: userName,
        startTime: targetShift.startTime,
        endTime: targetShift.endTime,
      },
      state.shifts,
      state.leaveRequests,
      state.employeeAvailabilityByKey
    );
    const blocking = conflicts.find((c) => c.severity === 'ERROR');
    if (blocking) {
      throw new Error(blocking.message);
    }

    if (accessToken && !accessToken.startsWith('demo_') && targetShift.teamId) {
      const res = await fetch(`${API_BASE_URL}/api/me/shifts/${shiftId}/claim`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ teamId: targetShift.teamId, staffName: userName }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Could not claim open shift.');
      }
    }

    const claimEvent: TeamActivityItem = {
      id: `act-claim-${Date.now()}`,
      type: 'SHIFT_PUBLISHED',
      message: `${userName} claimed open shift "${targetShift.roleRequired}" (${targetShift.teamName || state.companyName}).`,
      actor: userName,
      shiftId,
      createdAt: new Date().toISOString(),
    };

    set((prev) => ({
      shifts: prev.shifts.map((s) =>
        s.id === shiftId
          ? {
            ...s,
            assignedUserId: userId,
            assignedStaffName: userName,
            status: 'PUBLISHED',
            isMyShift: true,
            notes: `Picked up from open shifts by ${userName}.`,
          }
          : s
      ),
      activityFeed: [claimEvent, ...prev.activityFeed],
    }));
  },

  approveSwap: async (shiftId, target, reviewerNotes) => {
    assertWorkspaceWritable(get());
    const authState = useAuthStore.getState();
    const state = get();
    const targetObj =
      typeof target === 'string'
        ? { userId: undefined as string | undefined, name: target, rotaEmployeeId: undefined as string | undefined, companyStaffId: null as string | null }
        : { userId: target.userId, name: target.name, rotaEmployeeId: target.rotaEmployeeId, companyStaffId: target.companyStaffId ?? null };

    // Resolve and validate membership in this organization via stable ID when known
    let resolvedMember = targetObj.userId
      ? state.teamMembers.find(
          (m) =>
            m.membershipStatus === 'ACTIVE' &&
            (m.id === targetObj.userId || m.userId === targetObj.userId)
        )
      : undefined;

    if (!resolvedMember && targetObj.userId) {
      throw new Error('Selected replacement employee is not an active member of this organization.');
    }

    const finalUserId = resolvedMember?.userId || resolvedMember?.id || targetObj.userId;
    const finalName = resolvedMember?.name || targetObj.name;
    const finalMembershipId = resolvedMember?.membershipId;
    const finalRotaId = resolvedMember?.rotaEmployeeId || targetObj.rotaEmployeeId;
    const finalCompanyStaffId = resolvedMember?.companyStaffId ?? targetObj.companyStaffId ?? null;

    if (authState.accessToken && !authState.accessToken.startsWith('demo_') && state.teamId && finalUserId) {
      const res = await fetch(`${API_BASE_URL}/api/teams/${state.teamId}/swaps/review`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authState.accessToken}`,
        },
        body: JSON.stringify({
          shiftId,
          decision: 'APPROVE',
          targetUserId: finalUserId,
          targetStaffName: finalName,
          reviewerNotes,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not approve shift swap.');
      }
    }

    set((prev) => ({
      shifts: prev.shifts.map((s) =>
        s.id === shiftId
          ? {
            ...s,
            assignedUserId: finalUserId,
            assignedMembershipId: finalMembershipId,
            rotaEmployeeId: finalRotaId,
            companyStaffId: finalCompanyStaffId,
            assignedStaffName: finalName,
            status: 'PUBLISHED',
            notes: reviewerNotes || `Swap approved by admin. Assigned to ${finalName}.`,
          }
          : s
      ),
    }));
  },

  rejectSwap: async (shiftId, reason) => {
    assertWorkspaceWritable(get());
    set((state) => ({
      shifts: state.shifts.map((s) =>
        s.id === shiftId
          ? { ...s, status: 'PUBLISHED', notes: reason ? `Swap declined: ${reason}` : s.notes }
          : s
      ),
    }));
  },

  clearSchedule: () => set({ shifts: [] }),
  resetToDemoSchedule: () => {
    latestSyncRequestSeq += 1;
    latestRequestsBundleSeq += 1;
    set({
      ...buildClearedOrgSlice('', ''),
      orgTenantCache: {},
      departmentLabelByOrg: {},
      industryByOrg: {},
      countryByOrg: {},
      localEmployeeSeqByOrg: {},
      readActivityIds: [],
    });
  },
}));

registerOrgLifecycleHandlers({
  onOrganizationSwitch: (nextTeamId, nextTeamName) => {
    useScheduleStore.getState().invalidateForOrganization(nextTeamId, nextTeamName);
  },
  onLogout: () => {
    useScheduleStore.getState().resetToDemoSchedule();
  },
});
