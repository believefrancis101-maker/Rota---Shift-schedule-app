import React, { useCallback, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  RefreshControl,
  Alert,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { isActiveOrgManager, useAuthStore } from '../store/auth';
import {
  useScheduleStore,
  ShiftScheduleItem,
  TeamMemberItem,
  WeeklyReviewIssueItem,
  detectLocalShiftConflicts,
  getEmployeeAvailabilityKey,
  getMemberAvailabilityStatus,
} from '../store/schedule';
import {
  formatWeekRangeLabel,
  getWeekDaysForStart,
  isSameDayDate,
  shiftIsoDate,
} from '../components/ScheduleWidgets';
import { ShiftFormSheet } from '../components/ShiftFormSheet';
import { ShiftDetailSheet } from '../components/ShiftDetailSheet';
import { AssignShiftEmployeeModal } from '../components/AssignShiftEmployeeModal';
import { ScheduleReviewModal } from '../components/ScheduleReviewModal';
import { StaffingRequirementsModal } from '../components/StaffingRequirementsModal';
import { ResponsiveContainer } from '../components/ResponsiveLayout';

type BuilderTab = 'SCHEDULE' | 'COVERAGE' | 'UNASSIGNED';

function shiftWindowCode(iso: string): 'M' | 'E' | 'N' {
  const hr = new Date(iso).getHours();
  if (hr >= 5 && hr < 14) return 'M';
  if (hr >= 14 && hr < 22) return 'E';
  return 'N';
}

function shortTime(iso: string): string {
  const dt = new Date(iso);
  const h = dt.getHours();
  const suffix = h >= 12 ? 'p' : 'a';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}${suffix}`;
}

export default function WeeklyScheduleBuilderScreen() {
  const router = useRouter();
  const { user, accessToken } = useAuthStore();
  const {
    teamId,
    companyName,
    shifts,
    teamMembers,
    leaveRequests,
    absenceReports,
    availabilityRequests,
    employeeAvailabilityByKey,
    selectedWeekStart,
    setSelectedWeekStart,
    schedulingRules,
    staffingRequirementsByWeek,
    builderIssues,
    builderMemberStats,
    builderCoverage,
    fetchScheduleBuilderWeek,
    fetchRequestsBundle,
    saveStaffingRequirements,
    publishSchedule,
    updateShiftRotation,
    copyPreviousWeekToDraft,
  } = useScheduleStore();

  const activeTeamId = teamId || user?.teamId || '';
  const hasManagerRole = isActiveOrgManager(user, activeTeamId);

  const [activeTab, setActiveTab] = useState<BuilderTab>('SCHEDULE');
  const [selectedDayIdx, setSelectedDayIdx] = useState<number>(0);
  const [refreshing, setRefreshing] = useState(false);

  const [createSheetVisible, setCreateSheetVisible] = useState(false);
  const [createInitialMemberId, setCreateInitialMemberId] = useState<string | undefined>(undefined);
  const [detailShift, setDetailShift] = useState<ShiftScheduleItem | null>(null);
  const [assignShiftTarget, setAssignShiftTarget] = useState<ShiftScheduleItem | null>(null);
  const [reviewModalVisible, setReviewModalVisible] = useState(false);
  const [reqModalVisible, setReqModalVisible] = useState(false);

  const loadBuilderWeek = useCallback(
    async (weekIso = selectedWeekStart) => {
      if (!hasManagerRole || !accessToken || accessToken.startsWith('demo_') || !activeTeamId) {
        return;
      }
      setRefreshing(true);
      try {
        await Promise.all([
          fetchScheduleBuilderWeek(weekIso, accessToken),
          fetchRequestsBundle(accessToken, activeTeamId),
        ]);
      } finally {
        setRefreshing(false);
      }
    },
    [hasManagerRole, accessToken, activeTeamId, selectedWeekStart, fetchScheduleBuilderWeek, fetchRequestsBundle]
  );

  useFocusEffect(
    useCallback(() => {
      void loadBuilderWeek(selectedWeekStart);
    }, [loadBuilderWeek, selectedWeekStart])
  );

  if (!hasManagerRole) {
    return (
      <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
        <View style={styles.restrictedWrap}>
          <Ionicons name="lock-closed-outline" size={38} color="#DC2626" />
          <Text style={styles.restrictedTitle}>Manager Access Required</Text>
          <Text style={styles.restrictedSub}>
            Only Organization Owners and Managers can access the Weekly Schedule Builder.
          </Text>
          <TouchableOpacity style={styles.restrictedBtn} onPress={() => router.back()}>
            <Text style={styles.restrictedBtnText}>Back to My Schedule</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  const weekDays = useMemo(() => getWeekDaysForStart(selectedWeekStart), [selectedWeekStart]);
  const weekLabel = useMemo(() => formatWeekRangeLabel(selectedWeekStart), [selectedWeekStart]);
  const activeDay = weekDays[selectedDayIdx] || weekDays[0];

  const weekShifts = useMemo(() => {
    const startMs = new Date(`${selectedWeekStart}T00:00:00`).getTime();
    const endMs = startMs + 7 * 86400000;
    return shifts.filter((s) => {
      if (activeTeamId && s.teamId && s.teamId !== activeTeamId) return false;
      const t = new Date(s.startTime).getTime();
      return t >= startMs && t < endMs;
    });
  }, [shifts, activeTeamId, selectedWeekStart]);

  const activeMembers = useMemo(
    () => teamMembers.filter((m) => m.membershipStatus !== 'REJECTED'),
    [teamMembers]
  );

  const openShifts = useMemo(
    () =>
      weekShifts.filter(
        (s) =>
          s.status === 'OPEN' ||
          (!s.assignedUserId && s.assignedStaffName.toLowerCase().includes('unassigned'))
      ),
    [weekShifts]
  );

  const draftShifts = useMemo(
    () => weekShifts.filter((s) => s.status === 'DRAFT'),
    [weekShifts]
  );

  const publishedShifts = useMemo(
    () => weekShifts.filter((s) => s.status === 'PUBLISHED'),
    [weekShifts]
  );

  // Client-computed fallback member stats + issues when offline / unhydrated from server
  const computedMemberStats = useMemo(() => {
    if (builderMemberStats.length > 0 && accessToken && !accessToken.startsWith('demo_')) {
      return builderMemberStats;
    }
    return activeMembers.map((m) => {
      const uid = m.userId || m.id;
      const empShifts = weekShifts.filter(
        (s) => s.status !== 'OPEN' && (s.assignedUserId === uid || s.assignedStaffName === m.name)
      );
      const hrs = Math.round(
        empShifts.reduce(
          (sum, s) =>
            sum +
            Math.max(0, (new Date(s.endTime).getTime() - new Date(s.startTime).getTime()) / 3600000),
          0
        ) * 10
      ) / 10;
      const daySet = new Set<number>();
      empShifts.forEach((s) => {
        const idx = weekDays.findIndex((wd) => isSameDayDate(s.startTime, wd.date));
        if (idx >= 0) daySet.add(idx);
      });
      const maxD = m.maxWorkingDays ?? schedulingRules.defaultMaxWorkingDays;
      const targetD = m.targetWorkingDays ?? schedulingRules.defaultTargetWorkingDays;
      const maxH = m.maxWeeklyHours ?? schedulingRules.defaultWeeklyHoursLimit;
      const targetH = m.targetWeeklyHours ?? schedulingRules.defaultWeeklyHoursLimit;
      return {
        userId: uid,
        staffName: m.name,
        scheduledHours: hrs,
        workingDaysCount: daySet.size,
        workingDayIndices: Array.from(daySet),
        targetWorkingDays: targetD ?? 0,
        maxWorkingDays: maxD ?? 0,
        targetWeeklyHours: targetH ?? 0,
        maxWeeklyHours: maxH ?? 0,
        exceedsWorkingDays: typeof maxD === 'number' && maxD > 0 ? daySet.size > maxD : false,
        exceedsWeeklyHours: typeof maxH === 'number' && maxH > 0 ? hrs > maxH : false,
      };
    });
  }, [builderMemberStats, accessToken, activeMembers, weekShifts, weekDays, schedulingRules]);

  const weekRequirements = staffingRequirementsByWeek[selectedWeekStart] || [];

  const coverageRows = useMemo(() => {
    const windows: Array<'MORNING' | 'EVENING' | 'NIGHT'> = ['MORNING', 'EVENING', 'NIGHT'];
    const summary: Record<'MORNING' | 'EVENING' | 'NIGHT', { required: number; assigned: number; open: number }> = {
      MORNING: { required: 0, assigned: 0, open: 0 },
      EVENING: { required: 0, assigned: 0, open: 0 },
      NIGHT: { required: 0, assigned: 0, open: 0 },
    };

    if (builderCoverage.length > 0 && accessToken && !accessToken.startsWith('demo_')) {
      for (const c of builderCoverage) {
        summary[c.shiftWindow].required += c.required;
        summary[c.shiftWindow].assigned += c.assigned;
        summary[c.shiftWindow].open += c.open;
      }
      return summary;
    }

    for (let d = 0; d < 7; d++) {
      const dayObj = weekDays[d];
      const dayShifts = weekShifts.filter((s) => isSameDayDate(s.startTime, dayObj.date));
      for (const w of windows) {
        const wCode = w[0];
        const matching = dayShifts.filter((s) => shiftWindowCode(s.startTime) === wCode);
        const assigned = matching.filter((s) => s.status !== 'OPEN' && Boolean(s.assignedUserId)).length;
        const openSh = matching.filter((s) => s.status === 'OPEN' || !s.assignedUserId).length;
        const reqCfg = weekRequirements.find((r) => r.dayIndex === d && r.shiftWindow === w);
        const required = reqCfg ? reqCfg.requiredCount : matching.length;
        summary[w].required += required;
        summary[w].assigned += assigned;
        summary[w].open += Math.max(openSh, Math.max(0, required - assigned));
      }
    }
    return summary;
  }, [builderCoverage, accessToken, weekDays, weekShifts, weekRequirements]);

  const effectiveIssues = useMemo<WeeklyReviewIssueItem[]>(() => {
    if (builderIssues.length > 0 && accessToken && !accessToken.startsWith('demo_')) {
      return builderIssues;
    }
    const list: WeeklyReviewIssueItem[] = [];
    for (const sh of weekShifts) {
      if (sh.status === 'OPEN') continue;
      const alerts = detectLocalShiftConflicts(
        {
          id: sh.id,
          teamId: sh.teamId || activeTeamId,
          assignedUserId: sh.assignedUserId,
          invitedEmail: sh.invitedEmail,
          assignedStaffName: sh.assignedStaffName,
          startTime: sh.startTime,
          endTime: sh.endTime,
        },
        weekShifts,
        leaveRequests,
        employeeAvailabilityByKey
      );
      for (const al of alerts) {
        list.push({
          id: `${sh.id}-${al.type}`,
          category: al.type === 'OVERTIME' ? 'WEEKLY_HOURS' : (al.type as any),
          severity: al.severity,
          title: al.type,
          message: al.message,
          shiftId: sh.id,
        });
      }
    }
    for (const ms of computedMemberStats) {
      if (ms.exceedsWorkingDays) {
        list.push({
          id: `days-${ms.userId}`,
          category: 'EXCESSIVE_DAYS',
          severity: 'WARNING',
          title: 'Excessive Working Days',
          message: `${ms.staffName} scheduled ${ms.workingDaysCount} days (max ${ms.maxWorkingDays}).`,
          userId: ms.userId,
        });
      }
    }
    return list;
  }, [
    builderIssues,
    accessToken,
    weekShifts,
    activeTeamId,
    leaveRequests,
    employeeAvailabilityByKey,
    computedMemberStats,
  ]);

  const totalHoursScheduled = useMemo(
    () => Math.round(computedMemberStats.reduce((s, m) => s + m.scheduledHours, 0) * 10) / 10,
    [computedMemberStats]
  );

  const totalRequiredStaffSlots =
    coverageRows.MORNING.required + coverageRows.EVENING.required + coverageRows.NIGHT.required;
  const totalAssignedStaffSlots =
    coverageRows.MORNING.assigned + coverageRows.EVENING.assigned + coverageRows.NIGHT.assigned;
  const totalOpenStaffSlots =
    coverageRows.MORNING.open + coverageRows.EVENING.open + coverageRows.NIGHT.open;

  const pendingReqCount =
    availabilityRequests.filter((r) => r.status === 'PENDING' || r.status === 'CLARIFICATION_REQUESTED').length +
    leaveRequests.filter((r) => r.status === 'PENDING' || r.status === 'CLARIFICATION_REQUESTED').length +
    absenceReports.filter((r) => r.status !== 'RESOLVED').length;

  const handleSaveDraft = async () => {
    try {
      await saveStaffingRequirements(
        { weekStart: selectedWeekStart, requirements: weekRequirements, teamDefaults: schedulingRules },
        accessToken || undefined
      );
      Alert.alert(
        'Draft Saved',
        `Saved week of ${selectedWeekStart} (${draftShifts.length} draft shift${draftShifts.length === 1 ? '' : 's'}).`
      );
    } catch (err: any) {
      Alert.alert('Save Draft Failed', err.message || 'Could not save draft.');
    }
  };

  const handleCopyPrevious = async () => {
    try {
      const count = await copyPreviousWeekToDraft(selectedWeekStart, accessToken || undefined);
      Alert.alert(
        'Copied to Drafts',
        count > 0
          ? `Copied ${count} shift(s) from previous week into drafts for review.`
          : 'No shifts found in the previous week to copy.'
      );
    } catch (err: any) {
      Alert.alert('Copy Failed', err.message || 'Could not copy previous week.');
    }
  };

  const handleConfirmPublish = async () => {
    try {
      const count = await publishSchedule(selectedWeekStart, accessToken || undefined);
      Alert.alert(
        'Schedule Published',
        `${count} shift(s) are live for ${weekLabel}. Assigned employees have been notified.`
      );
    } catch (err: any) {
      Alert.alert('Publish Failed', err.message || 'Could not publish schedule.');
    }
  };

  const handleAssignOpenShift = async (member: TeamMemberItem) => {
    if (!assignShiftTarget) return;
    try {
      await updateShiftRotation(
        assignShiftTarget.id,
        {
          assignedUserId: member.userId || member.id,
          assignedMembershipId: member.membershipId,
          rotaEmployeeId: member.rotaEmployeeId,
          companyStaffId: member.companyStaffId ?? null,
          assignedStaffName: member.name,
          invitedEmail: member.email,
          status: assignShiftTarget.status === 'OPEN' ? 'DRAFT' : assignShiftTarget.status,
        },
        accessToken || undefined
      );
      setAssignShiftTarget(null);
      if (accessToken && !accessToken.startsWith('demo_')) {
        await fetchScheduleBuilderWeek(selectedWeekStart, accessToken);
      }
    } catch (err: any) {
      Alert.alert('Assignment Blocked', err.message || 'Could not assign employee.');
    }
  };

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
      {/* Top Bar */}
      <View style={styles.topBar}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backButton} hitSlop={8}>
          <Ionicons name="arrow-back" size={20} color="#0F172A" />
        </TouchableOpacity>
        <View style={{ flex: 1, marginLeft: 10 }}>
          <Text style={styles.topBarTitle}>Weekly Schedule Builder</Text>
          <Text style={styles.topBarSubtitle} numberOfLines={1}>
            {companyName || 'Organization'} • Build → Review → Publish
          </Text>
        </View>
        <TouchableOpacity
          style={styles.addBtn}
          onPress={() => {
            setCreateInitialMemberId(undefined);
            setCreateSheetVisible(true);
          }}
        >
          <Ionicons name="add" size={18} color="#FFFFFF" />
          <Text style={styles.addBtnText}>Add</Text>
        </TouchableOpacity>
      </View>

      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void loadBuilderWeek(selectedWeekStart)}
            tintColor="#2563EB"
          />
        }
      >
        <ResponsiveContainer variant="dashboard" padded={false}>
          {/* Week Selector Bar (matches mockup header controls) */}
          <View style={styles.weekSelectorCard}>
            <View style={styles.weekNavRow}>
              <TouchableOpacity
                style={styles.weekArrowBtn}
                onPress={() => setSelectedWeekStart(shiftIsoDate(selectedWeekStart, -7))}
                accessibilityLabel="Previous week"
              >
                <Ionicons name="chevron-back" size={18} color="#0F172A" />
              </TouchableOpacity>
              <View style={styles.weekTitleWrap}>
                <Ionicons name="calendar-outline" size={15} color="#2563EB" />
                <Text style={styles.weekRangeText}>{weekLabel}</Text>
              </View>
              <TouchableOpacity
                style={styles.weekArrowBtn}
                onPress={() => setSelectedWeekStart(shiftIsoDate(selectedWeekStart, 7))}
                accessibilityLabel="Next week"
              >
                <Ionicons name="chevron-forward" size={18} color="#0F172A" />
              </TouchableOpacity>
            </View>

            <View style={styles.statusSummaryRow}>
              <View
                style={[
                  styles.statusBadge,
                  effectiveIssues.length === 0 ? styles.statusBadgeOk : styles.statusBadgeWarn,
                ]}
              >
                <Ionicons
                  name={effectiveIssues.length === 0 ? 'checkmark-circle' : 'alert-circle'}
                  size={13}
                  color={effectiveIssues.length === 0 ? '#047857' : '#B45309'}
                />
                <Text
                  style={[
                    styles.statusBadgeText,
                    { color: effectiveIssues.length === 0 ? '#047857' : '#92400E' },
                  ]}
                >
                  {effectiveIssues.length === 0 ? 'On track' : `${effectiveIssues.length} issue(s)`}
                </Text>
              </View>
              <Text style={styles.shiftFillMeta}>
                {weekShifts.length - openShifts.length} of {weekShifts.length} filled • {draftShifts.length} draft
              </Text>
            </View>

            <View style={styles.headerActionsRow}>
              <TouchableOpacity style={styles.secondaryActionBtn} onPress={() => void handleSaveDraft()}>
                <Ionicons name="save-outline" size={15} color="#0F172A" />
                <Text style={styles.secondaryActionText}>Save Draft</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.secondaryActionBtn}
                onPress={() => setReviewModalVisible(true)}
              >
                <Ionicons name="eye-outline" size={15} color="#2563EB" />
                <Text style={[styles.secondaryActionText, { color: '#2563EB' }]}>Preview</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.publishActionBtn}
                onPress={() => setReviewModalVisible(true)}
              >
                <Ionicons name="send" size={14} color="#FFFFFF" />
                <Text style={styles.publishActionText}>Publish</Text>
              </TouchableOpacity>
            </View>
          </View>

          {/* 4 KPI Summary Cards (2x2 Grid matching mockup) */}
          <View style={styles.kpiGrid}>
            <View style={styles.kpiCard}>
              <Text style={styles.kpiLabel}>Team Members</Text>
              <Text style={styles.kpiValue}>{activeMembers.length}</Text>
              <Text style={styles.kpiSub}>Active staff</Text>
            </View>
            <View style={styles.kpiCard}>
              <Text style={styles.kpiLabel}>Working Days Target</Text>
              <Text style={styles.kpiValue}>{schedulingRules.defaultTargetWorkingDays} days</Text>
              <Text style={styles.kpiSub}>Max {schedulingRules.defaultMaxWorkingDays}d / wk</Text>
            </View>
            <View style={styles.kpiCard}>
              <Text style={styles.kpiLabel}>Total Hours</Text>
              <Text style={styles.kpiValue}>{totalHoursScheduled} hrs</Text>
              <Text style={styles.kpiSub}>
                Limit: {schedulingRules.defaultWeeklyHoursLimit}h / member
              </Text>
            </View>
            <TouchableOpacity
              style={[
                styles.kpiCard,
                effectiveIssues.length > 0 && styles.kpiCardWarn,
              ]}
              onPress={() => setReviewModalVisible(true)}
            >
              <Text style={styles.kpiLabel}>Issues</Text>
              <Text
                style={[
                  styles.kpiValue,
                  { color: effectiveIssues.length > 0 ? '#B45309' : '#047857' },
                ]}
              >
                {effectiveIssues.length}
              </Text>
              <Text style={styles.kpiLink}>
                {effectiveIssues.length > 0 ? 'View Details →' : 'Schedule Ready'}
              </Text>
            </TouchableOpacity>
          </View>

          {/* Segmented Builder Tabs */}
          <View style={styles.builderTabsRow}>
            <TouchableOpacity
              style={[styles.builderTab, activeTab === 'SCHEDULE' && styles.builderTabActive]}
              onPress={() => setActiveTab('SCHEDULE')}
            >
              <Text
                style={[
                  styles.builderTabText,
                  activeTab === 'SCHEDULE' && styles.builderTabTextActive,
                ]}
              >
                Schedule View
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.builderTab, activeTab === 'COVERAGE' && styles.builderTabActive]}
              onPress={() => setActiveTab('COVERAGE')}
            >
              <Text
                style={[
                  styles.builderTabText,
                  activeTab === 'COVERAGE' && styles.builderTabTextActive,
                ]}
              >
                Coverage
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.builderTab, activeTab === 'UNASSIGNED' && styles.builderTabActive]}
              onPress={() => setActiveTab('UNASSIGNED')}
            >
              <Text
                style={[
                  styles.builderTabText,
                  activeTab === 'UNASSIGNED' && styles.builderTabTextActive,
                ]}
              >
                Unassigned ({openShifts.length})
              </Text>
            </TouchableOpacity>
          </View>

          {/* TAB 1: SCHEDULE VIEW (Mobile-Adapted Employee x 7-Day Matrix + Day Inspector) */}
          {activeTab === 'SCHEDULE' && (
            <>
              {/* Legend matching mockup */}
              <View style={styles.legendRow}>
                <View style={styles.legendItem}>
                  <View style={[styles.legendDot, { backgroundColor: '#10B981' }]} />
                  <Text style={styles.legendText}>Morning (M)</Text>
                </View>
                <View style={styles.legendItem}>
                  <View style={[styles.legendDot, { backgroundColor: '#2563EB' }]} />
                  <Text style={styles.legendText}>Evening (E)</Text>
                </View>
                <View style={styles.legendItem}>
                  <View style={[styles.legendDot, { backgroundColor: '#94A3B8' }]} />
                  <Text style={styles.legendText}>Off Day</Text>
                </View>
                <View style={styles.legendItem}>
                  <View style={[styles.legendDot, { backgroundColor: '#F59E0B' }]} />
                  <Text style={styles.legendText}>Leave/Open</Text>
                </View>
              </View>

              {/* Mon-Sun Selector Strip */}
              <View style={styles.dayStripCard}>
                {weekDays.map((wd, idx) => {
                  const selected = idx === selectedDayIdx;
                  const dayCount = weekShifts.filter((s) => isSameDayDate(s.startTime, wd.date)).length;
                  return (
                    <TouchableOpacity
                      key={wd.iso}
                      style={[styles.dayStripBtn, selected && styles.dayStripBtnActive]}
                      onPress={() => setSelectedDayIdx(idx)}
                    >
                      <Text style={[styles.dayStripName, selected && { color: '#FFFFFF' }]}>
                        {wd.dayName}
                      </Text>
                      <Text style={[styles.dayStripNum, selected && { color: '#FFFFFF' }]}>
                        {wd.dateNum}
                      </Text>
                      <View
                        style={[
                          styles.dayStripDot,
                          dayCount > 0
                            ? { backgroundColor: selected ? '#FFFFFF' : '#2563EB' }
                            : { backgroundColor: 'transparent' },
                        ]}
                      />
                    </TouchableOpacity>
                  );
                })}
              </View>

              {/* Per-Employee Weekly Matrix Cards */}
              {activeMembers.length === 0 ? (
                <View style={styles.emptyCard}>
                  <Text style={styles.emptyTitle}>No Active Team Members</Text>
                  <Text style={styles.emptySub}>
                    Invite team members in the Team tab to allocate shifts.
                  </Text>
                </View>
              ) : (
                activeMembers.map((member) => {
                  const uid = member.userId || member.id;
                  const stat = computedMemberStats.find((ms) => ms.userId === uid);
                  const memberWeekShifts = weekShifts.filter(
                    (s) =>
                      s.status !== 'OPEN' &&
                      (s.assignedUserId === uid || s.assignedStaffName === member.name)
                  );
                  const selectedDayShifts = memberWeekShifts.filter((s) =>
                    isSameDayDate(s.startTime, activeDay.date)
                  );
                  const hasLeaveOnDay = leaveRequests.some(
                    (lv) =>
                      lv.status === 'APPROVED' &&
                      lv.userId === uid &&
                      activeDay.iso >= lv.startDate &&
                      activeDay.iso <= lv.endDate
                  );
                  const availStatus = getMemberAvailabilityStatus(
                    {
                      teamId: activeTeamId,
                      userId: uid,
                      invitedEmail: member.email,
                      staffName: member.name,
                    },
                    `${activeDay.iso}T09:00:00Z`,
                    employeeAvailabilityByKey
                  );

                  return (
                    <View key={member.id} style={styles.empCard}>
                      <View style={styles.empHeader}>
                        <View style={styles.empAvatar}>
                          <Text style={styles.empAvatarText}>
                            {member.name.slice(0, 2).toUpperCase()}
                          </Text>
                        </View>
                        <View style={{ flex: 1 }}>
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                            <Text style={styles.empName}>{member.name}</Text>
                            {member.rotaEmployeeId ? (
                              <Text style={styles.empRot}>{member.rotaEmployeeId}</Text>
                            ) : null}
                          </View>
                          <Text style={styles.empRole}>{member.skillArea}</Text>
                        </View>
                        <View
                          style={[
                            styles.empTargetPill,
                            (stat?.exceedsWorkingDays || stat?.exceedsWeeklyHours) &&
                              styles.empTargetPillWarn,
                          ]}
                        >
                          <Text
                            style={[
                              styles.empTargetText,
                              (stat?.exceedsWorkingDays || stat?.exceedsWeeklyHours) && {
                                color: '#B91C1C',
                              },
                            ]}
                          >
                            {stat?.workingDaysCount ?? 0}/{stat?.maxWorkingDays ?? 5}d •{' '}
                            {stat?.scheduledHours ?? 0}h
                          </Text>
                        </View>
                      </View>

                      {/* 7-Day Mini Pill Matrix Row (Mon-Sun) */}
                      <View style={styles.weekCellsRow}>
                        {weekDays.map((wd, idx) => {
                          const cellShift = memberWeekShifts.find((s) =>
                            isSameDayDate(s.startTime, wd.date)
                          );
                          const cellLeave = leaveRequests.some(
                            (lv) =>
                              lv.status === 'APPROVED' &&
                              lv.userId === uid &&
                              wd.iso >= lv.startDate &&
                              wd.iso <= lv.endDate
                          );
                          const isSelectedCol = idx === selectedDayIdx;
                          const win = cellShift ? shiftWindowCode(cellShift.startTime) : null;
                          const cellBg = cellLeave
                            ? '#FFFBEB'
                            : !cellShift
                              ? '#F1F5F9'
                              : win === 'M'
                                ? '#ECFDF5'
                                : win === 'E'
                                  ? '#EFF6FF'
                                  : '#EEF2FF';
                          const cellColor = cellLeave
                            ? '#B45309'
                            : !cellShift
                              ? '#64748B'
                              : win === 'M'
                                ? '#047857'
                                : win === 'E'
                                  ? '#1D4ED8'
                                  : '#4338CA';

                          return (
                            <TouchableOpacity
                              key={wd.iso}
                              style={[
                                styles.dayMiniCell,
                                { backgroundColor: cellBg },
                                isSelectedCol && styles.dayMiniCellSelected,
                              ]}
                              onPress={() => {
                                setSelectedDayIdx(idx);
                                if (cellShift) {
                                  setDetailShift(cellShift);
                                } else {
                                  setCreateInitialMemberId(member.id);
                                  setCreateSheetVisible(true);
                                }
                              }}
                            >
                              <Text style={[styles.dayMiniLabel, { color: cellColor }]}>
                                {cellLeave ? 'Off' : cellShift ? win : '–'}
                              </Text>
                              {cellShift?.status === 'DRAFT' ? (
                                <View style={styles.draftTinyDot} />
                              ) : null}
                            </TouchableOpacity>
                          );
                        })}
                      </View>

                      {/* Selected Day Action Row */}
                      <View style={styles.selectedDayDetailRow}>
                        {selectedDayShifts.length > 0 ? (
                          selectedDayShifts.map((sh) => (
                            <TouchableOpacity
                              key={sh.id}
                              style={styles.assignedShiftChip}
                              onPress={() => setDetailShift(sh)}
                            >
                              <View style={{ flex: 1 }}>
                                <Text style={styles.assignedShiftTitle}>
                                  {shiftWindowCode(sh.startTime) === 'M'
                                    ? 'Morning'
                                    : shiftWindowCode(sh.startTime) === 'E'
                                      ? 'Evening'
                                      : 'Night'}{' '}
                                  • {shortTime(sh.startTime)}–{shortTime(sh.endTime)} ({sh.roleRequired})
                                </Text>
                                <Text style={styles.assignedShiftMeta}>
                                  {sh.status}
                                  {sh.conflictFlag || sh.needsCoverage ? ' • Conflict Flag' : ''}
                                </Text>
                              </View>
                              <Ionicons name="create-outline" size={16} color="#2563EB" />
                            </TouchableOpacity>
                          ))
                        ) : (
                          <View style={styles.offDayRow}>
                            <Text style={styles.offDayText}>
                              {activeDay.dayName}:{' '}
                              {hasLeaveOnDay
                                ? 'Approved Time Off'
                                : availStatus.tone === 'OFF'
                                  ? `Unavailable (${availStatus.label})`
                                  : 'Off / No shift scheduled'}
                            </Text>
                            <TouchableOpacity
                              style={styles.quickAssignBtn}
                              onPress={() => {
                                setCreateInitialMemberId(member.id);
                                setCreateSheetVisible(true);
                              }}
                            >
                              <Text style={styles.quickAssignText}>+ Assign</Text>
                            </TouchableOpacity>
                          </View>
                        )}
                      </View>
                    </View>
                  );
                })
              )}
            </>
          )}

          {/* TAB 2: COVERAGE OVERVIEW (Matches Mockup Staffing Summary Table) */}
          {activeTab === 'COVERAGE' && (
            <View style={styles.coverageCard}>
              <View style={styles.coverageCardTop}>
                <View>
                  <Text style={styles.cardHeading}>Staffing Summary</Text>
                  <Text style={styles.cardSub}>Required vs assigned shifts for {weekLabel}</Text>
                </View>
                <TouchableOpacity
                  style={styles.adjustBtn}
                  onPress={() => setReqModalVisible(true)}
                >
                  <Ionicons name="options-outline" size={15} color="#2563EB" />
                  <Text style={styles.adjustBtnText}>Adjust</Text>
                </TouchableOpacity>
              </View>

              <View style={styles.tableHeader}>
                <Text style={[styles.th, { flex: 2 }]}>Shift Type</Text>
                <Text style={styles.th}>Req</Text>
                <Text style={styles.th}>Assigned</Text>
                <Text style={styles.th}>Open</Text>
              </View>

              {(
                [
                  { key: 'MORNING', label: 'Morning', icon: 'sunny', color: '#D97706' },
                  { key: 'EVENING', label: 'Evening', icon: 'moon', color: '#2563EB' },
                  { key: 'NIGHT', label: 'Night', icon: 'cloudy-night', color: '#4338CA' },
                ] as const
              ).map((row) => {
                const stats = coverageRows[row.key];
                return (
                  <View key={row.key} style={styles.tableRow}>
                    <View style={[styles.tdLabelWrap, { flex: 2 }]}>
                      <Ionicons name={row.icon} size={15} color={row.color} />
                      <Text style={styles.tdLabel}>{row.label}</Text>
                    </View>
                    <Text style={styles.tdNum}>{stats.required}</Text>
                    <Text style={styles.tdNum}>{stats.assigned}</Text>
                    <View style={styles.tdOpenWrap}>
                      <View
                        style={[
                          styles.openBadge,
                          stats.open === 0 ? styles.openBadgeZero : styles.openBadgePending,
                        ]}
                      >
                        <Text
                          style={[
                            styles.openBadgeText,
                            { color: stats.open === 0 ? '#047857' : '#B45309' },
                          ]}
                        >
                          {stats.open}
                        </Text>
                      </View>
                    </View>
                  </View>
                );
              })}

              <View style={[styles.tableRow, { borderBottomWidth: 0, backgroundColor: '#F8FAFC' }]}>
                <Text style={[styles.tdLabel, { flex: 2, fontWeight: '800' }]}>Total</Text>
                <Text style={[styles.tdNum, { fontWeight: '800' }]}>{totalRequiredStaffSlots}</Text>
                <Text style={[styles.tdNum, { fontWeight: '800' }]}>{totalAssignedStaffSlots}</Text>
                <Text style={[styles.tdNum, { fontWeight: '800' }]}>{totalOpenStaffSlots}</Text>
              </View>
            </View>
          )}

          {/* TAB 3: UNASSIGNED SHIFTS */}
          {activeTab === 'UNASSIGNED' &&
            (openShifts.length === 0 ? (
              <View style={styles.emptyCard}>
                <Ionicons name="checkmark-done-circle-outline" size={30} color="#059669" />
                <Text style={styles.emptyTitle}>No Unassigned Shifts</Text>
                <Text style={styles.emptySub}>All scheduled shifts in this week are assigned.</Text>
              </View>
            ) : (
              openShifts.map((sh) => (
                <View key={sh.id} style={styles.openShiftCard}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.openShiftRole}>{sh.roleRequired}</Text>
                    <Text style={styles.openShiftMeta}>
                      {new Date(sh.startTime).toLocaleDateString()} • {shortTime(sh.startTime)}–
                      {shortTime(sh.endTime)} • {sh.department}
                    </Text>
                  </View>
                  <TouchableOpacity
                    style={styles.assignBtn}
                    onPress={() => setAssignShiftTarget(sh)}
                  >
                    <Text style={styles.assignBtnText}>Assign</Text>
                  </TouchableOpacity>
                </View>
              ))
            ))}

          {/* Attention Required & Quick Actions (Matching Mockup Footer) */}
          {effectiveIssues.length > 0 && (
            <View style={styles.attentionCard}>
              <View style={styles.attentionTop}>
                <Ionicons name="warning-outline" size={18} color="#B45309" />
                <Text style={styles.attentionTitle}>
                  Attention Required ({effectiveIssues.length})
                </Text>
              </View>
              <Text style={styles.attentionItem} numberOfLines={2}>
                • {effectiveIssues[0].message}
              </Text>
              <TouchableOpacity
                style={styles.attentionBtn}
                onPress={() => setReviewModalVisible(true)}
              >
                <Text style={styles.attentionBtnText}>View Details →</Text>
              </TouchableOpacity>
            </View>
          )}

          <View style={styles.quickActionsCard}>
            <Text style={styles.cardHeading}>Quick Actions</Text>
            <TouchableOpacity
              style={styles.quickActionRow}
              onPress={() => setReqModalVisible(true)}
            >
              <Ionicons name="options-outline" size={17} color="#2563EB" />
              <Text style={styles.quickActionText}>Adjust Staffing Requirements</Text>
              <Ionicons name="chevron-forward" size={16} color="#94A3B8" />
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.quickActionRow}
              onPress={() => void handleCopyPrevious()}
            >
              <Ionicons name="copy-outline" size={17} color="#2563EB" />
              <Text style={styles.quickActionText}>Copy Previous Week into Drafts</Text>
              <Ionicons name="chevron-forward" size={16} color="#94A3B8" />
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.quickActionRow}
              onPress={() => router.push('/manager-requests')}
            >
              <Ionicons name="checkmark-done-outline" size={17} color="#2563EB" />
              <Text style={styles.quickActionText}>
                Manage Requests & Absences ({pendingReqCount})
              </Text>
              <Ionicons name="chevron-forward" size={16} color="#94A3B8" />
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.quickActionRow, { borderBottomWidth: 0 }]}
              onPress={() => router.push('/team-availability')}
            >
              <Ionicons name="people-outline" size={17} color="#2563EB" />
              <Text style={styles.quickActionText}>View Team Availability</Text>
              <Ionicons name="chevron-forward" size={16} color="#94A3B8" />
            </TouchableOpacity>
          </View>
        </ResponsiveContainer>
      </ScrollView>

      <ShiftFormSheet
        visible={createSheetVisible}
        onClose={() => {
          setCreateSheetVisible(false);
          if (accessToken && !accessToken.startsWith('demo_')) {
            void fetchScheduleBuilderWeek(selectedWeekStart, accessToken);
          }
        }}
        weekStartIso={selectedWeekStart}
        initialDayIndex={selectedDayIdx}
        initialMemberId={createInitialMemberId}
        initialStatus="DRAFT"
      />

      <ShiftDetailSheet
        shift={detailShift}
        visible={Boolean(detailShift)}
        onClose={() => {
          setDetailShift(null);
          if (accessToken && !accessToken.startsWith('demo_')) {
            void fetchScheduleBuilderWeek(selectedWeekStart, accessToken);
          }
        }}
      />

      <AssignShiftEmployeeModal
        visible={Boolean(assignShiftTarget)}
        shift={assignShiftTarget}
        members={activeMembers}
        memberStats={computedMemberStats}
        onClose={() => setAssignShiftTarget(null)}
        onAssignMember={handleAssignOpenShift}
      />

      <ScheduleReviewModal
        visible={reviewModalVisible}
        weekLabel={weekLabel}
        draftCount={draftShifts.length}
        publishedCount={publishedShifts.length}
        openCount={openShifts.length}
        issues={effectiveIssues}
        memberStats={computedMemberStats}
        coverageSummary={builderCoverage}
        onClose={() => setReviewModalVisible(false)}
        onConfirmPublish={handleConfirmPublish}
      />

      <StaffingRequirementsModal
        visible={reqModalVisible}
        weekStart={selectedWeekStart}
        initialRequirements={weekRequirements}
        initialRules={schedulingRules}
        onClose={() => setReqModalVisible(false)}
        onSave={async (requirements, teamDefaults) => {
          await saveStaffingRequirements(
            { weekStart: selectedWeekStart, requirements, teamDefaults },
            accessToken || undefined
          );
        }}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: '#F0F4FF' },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 11,
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  backButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  topBarTitle: { fontSize: 17, fontWeight: '800', color: '#0F172A' },
  topBarSubtitle: { fontSize: 11, color: '#64748B', marginTop: 1 },
  addBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#2563EB',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
  },
  addBtnText: { fontSize: 12, fontWeight: '800', color: '#FFFFFF' },
  container: { flex: 1 },
  scrollContent: { padding: 14, paddingBottom: 44 },
  weekSelectorCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 13,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 12,
  },
  weekNavRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  weekArrowBtn: {
    width: 34,
    height: 34,
    borderRadius: 10,
    backgroundColor: '#F1F5F9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  weekTitleWrap: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  weekRangeText: { fontSize: 14, fontWeight: '800', color: '#0F172A' },
  statusSummaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 10,
  },
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
  },
  statusBadgeOk: { backgroundColor: '#ECFDF5' },
  statusBadgeWarn: { backgroundColor: '#FFFBEB' },
  statusBadgeText: { fontSize: 11, fontWeight: '800' },
  shiftFillMeta: { fontSize: 12, fontWeight: '600', color: '#475569' },
  headerActionsRow: { flexDirection: 'row', gap: 8, marginTop: 10 },
  secondaryActionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingVertical: 9,
    borderRadius: 10,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
  },
  secondaryActionText: { fontSize: 12, fontWeight: '700', color: '#0F172A' },
  publishActionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingVertical: 9,
    borderRadius: 10,
    backgroundColor: '#059669',
  },
  publishActionText: { fontSize: 12, fontWeight: '800', color: '#FFFFFF' },
  kpiGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 12,
  },
  kpiCard: {
    width: '48.5%',
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  kpiCardWarn: { backgroundColor: '#FFFBEB', borderColor: '#FDE68A' },
  kpiLabel: { fontSize: 11, fontWeight: '700', color: '#64748B' },
  kpiValue: { fontSize: 20, fontWeight: '900', color: '#0F172A', marginTop: 2 },
  kpiSub: { fontSize: 11, color: '#64748B', marginTop: 1 },
  kpiLink: { fontSize: 11, fontWeight: '800', color: '#2563EB', marginTop: 2 },
  builderTabsRow: { flexDirection: 'row', gap: 6, marginBottom: 10 },
  builderTab: {
    flex: 1,
    paddingVertical: 9,
    borderRadius: 10,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    alignItems: 'center',
  },
  builderTabActive: { backgroundColor: '#0F172A', borderColor: '#0F172A' },
  builderTabText: { fontSize: 12, fontWeight: '700', color: '#475569' },
  builderTabTextActive: { color: '#FFFFFF' },
  legendRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    marginBottom: 8,
    paddingHorizontal: 2,
  },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  legendDot: { width: 8, height: 8, borderRadius: 4 },
  legendText: { fontSize: 11, fontWeight: '600', color: '#475569' },
  dayStripCard: {
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 5,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 12,
  },
  dayStripBtn: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 7,
    borderRadius: 10,
  },
  dayStripBtnActive: { backgroundColor: '#2563EB' },
  dayStripName: { fontSize: 10, fontWeight: '700', color: '#64748B' },
  dayStripNum: { fontSize: 13, fontWeight: '800', color: '#0F172A', marginTop: 1 },
  dayStripDot: { width: 5, height: 5, borderRadius: 3, marginTop: 3 },
  empCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 13,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 10,
  },
  empHeader: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 10 },
  empAvatar: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#2563EB',
    alignItems: 'center',
    justifyContent: 'center',
  },
  empAvatarText: { fontSize: 12, fontWeight: '800', color: '#FFFFFF' },
  empName: { fontSize: 14, fontWeight: '800', color: '#0F172A' },
  empRot: {
    fontSize: 10,
    fontWeight: '700',
    color: '#1D4ED8',
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 5,
  },
  empRole: { fontSize: 11, color: '#64748B', marginTop: 1 },
  empTargetPill: {
    backgroundColor: '#F1F5F9',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
  },
  empTargetPillWarn: { backgroundColor: '#FEE2E2' },
  empTargetText: { fontSize: 11, fontWeight: '800', color: '#334155' },
  weekCellsRow: { flexDirection: 'row', gap: 4, marginBottom: 9 },
  dayMiniCell: {
    flex: 1,
    paddingVertical: 7,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  dayMiniCellSelected: { borderWidth: 1.5, borderColor: '#0F172A' },
  dayMiniLabel: { fontSize: 11, fontWeight: '800' },
  draftTinyDot: {
    position: 'absolute',
    top: 3,
    right: 3,
    width: 5,
    height: 5,
    borderRadius: 3,
    backgroundColor: '#D97706',
  },
  selectedDayDetailRow: {
    backgroundColor: '#F8FAFC',
    borderRadius: 10,
    padding: 9,
  },
  assignedShiftChip: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  assignedShiftTitle: { fontSize: 12, fontWeight: '800', color: '#0F172A' },
  assignedShiftMeta: { fontSize: 11, color: '#475569', marginTop: 1 },
  offDayRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  offDayText: { fontSize: 12, color: '#64748B', fontWeight: '600', flex: 1 },
  quickAssignBtn: {
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
  },
  quickAssignText: { fontSize: 11, fontWeight: '800', color: '#2563EB' },
  coverageCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 12,
  },
  coverageCardTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  cardHeading: { fontSize: 15, fontWeight: '800', color: '#0F172A' },
  cardSub: { fontSize: 12, color: '#64748B', marginTop: 1 },
  adjustBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  adjustBtnText: { fontSize: 12, fontWeight: '800', color: '#2563EB' },
  tableHeader: {
    flexDirection: 'row',
    paddingVertical: 7,
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  th: { flex: 1, fontSize: 11, fontWeight: '800', color: '#64748B', textAlign: 'center' },
  tableRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
  },
  tdLabelWrap: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  tdLabel: { fontSize: 13, fontWeight: '700', color: '#0F172A' },
  tdNum: { flex: 1, fontSize: 13, fontWeight: '700', color: '#334155', textAlign: 'center' },
  tdOpenWrap: { flex: 1, alignItems: 'center' },
  openBadge: { paddingHorizontal: 10, paddingVertical: 3, borderRadius: 999 },
  openBadgeZero: { backgroundColor: '#ECFDF5' },
  openBadgePending: { backgroundColor: '#FEF3C7' },
  openBadgeText: { fontSize: 12, fontWeight: '800' },
  emptyCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 24,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 12,
  },
  emptyTitle: { fontSize: 15, fontWeight: '800', color: '#0F172A', marginTop: 8 },
  emptySub: { fontSize: 12, color: '#64748B', marginTop: 3, textAlign: 'center' },
  openShiftCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 13,
    borderWidth: 1,
    borderColor: '#FDE68A',
    marginBottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  openShiftRole: { fontSize: 14, fontWeight: '800', color: '#0F172A' },
  openShiftMeta: { fontSize: 12, color: '#64748B', marginTop: 2 },
  assignBtn: {
    backgroundColor: '#2563EB',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 10,
  },
  assignBtnText: { fontSize: 12, fontWeight: '800', color: '#FFFFFF' },
  attentionCard: {
    backgroundColor: '#FFFBEB',
    borderRadius: 14,
    padding: 13,
    borderWidth: 1,
    borderColor: '#FDE68A',
    marginBottom: 12,
  },
  attentionTop: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  attentionTitle: { fontSize: 14, fontWeight: '800', color: '#92400E' },
  attentionItem: { fontSize: 12, color: '#B45309', marginTop: 6 },
  attentionBtn: {
    marginTop: 10,
    alignSelf: 'flex-start',
    backgroundColor: '#FFFFFF',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#FCD34D',
  },
  attentionBtnText: { fontSize: 12, fontWeight: '800', color: '#92400E' },
  quickActionsCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  quickActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
  },
  quickActionText: { flex: 1, fontSize: 13, fontWeight: '700', color: '#0F172A' },
  restrictedWrap: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 28 },
  restrictedTitle: { fontSize: 18, fontWeight: '800', color: '#0F172A', marginTop: 12 },
  restrictedSub: { fontSize: 13, color: '#64748B', textAlign: 'center', marginTop: 6 },
  restrictedBtn: {
    marginTop: 16,
    backgroundColor: '#2563EB',
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 12,
  },
  restrictedBtnText: { fontSize: 14, fontWeight: '800', color: '#FFFFFF' },
});
