import React, { useState, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  Alert,
  RefreshControl,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter, useFocusEffect } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { getActiveOrgRole, isActiveOrgManager, useAuthStore } from '../../store/auth';
import { useScheduleStore, ShiftScheduleItem, activeDepartmentNames } from '../../store/schedule';
import { ResponsiveContainer } from '../../components/ResponsiveLayout';
import {
  DepartmentFilterBar,
  WeekDayStrip,
  SearchBarField,
  ShiftCoverageCard,
  formatWeekRangeLabel,
  getCurrentWeekDays,
  isSameDayDate,
  shiftIsoDate,
} from '../../components/ScheduleWidgets';
import { ShiftFormSheet } from '../../components/ShiftFormSheet';
import { ShiftDetailSheet } from '../../components/ShiftDetailSheet';
import { ListSkeleton, OfflineBanner, ErrorStateCard, EmptyStateCard } from '../../components/StateViews';
import { COPY } from '../../constants/copy';
import { useResponsiveLayout } from '../../utils/responsive';

export default function ScheduleScreen() {
  const router = useRouter();
  const layout = useResponsiveLayout();
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const { user, accessToken, setMemberships } = useAuthStore();
  const {
    teamId,
    shifts,
    departmentItems,
    selectedDepartment,
    setSelectedDepartment,
    selectedBranch,
    setSelectedBranch,
    selectedDayIndex,
    setSelectedDayIndex,
    calendarView,
    setCalendarView,
    selectedWeekStart,
    setSelectedWeekStart,
    scheduleFilter,
    setScheduleFilter,
    searchQuery,
    setSearchQuery,
    syncStatus,
    syncError,
    hasSyncedOnce,
    requestSwap,
    pickupShift,
    leaveRequests,
    syncFromServer,
    scrollPositions,
    setScrollPosition,
  } = useScheduleStore();

  const [refreshing, setRefreshing] = useState(false);
  const [createSheetVisible, setCreateSheetVisible] = useState(false);
  const [activeShift, setActiveShift] = useState<ShiftScheduleItem | null>(null);

  const activeOrgId = (user?.teamId || '').trim();
  const activeOrgRole = getActiveOrgRole(user, activeOrgId);
  const isCompany = isActiveOrgManager(user, activeOrgId);
  const isConnectedToCompany =
    isCompany || Boolean(user?.teamId || (user?.memberships && user.memberships.length > 0));

  const refreshShifts = useCallback(
    async (showSpinner = false) => {
      if (!user || !accessToken || accessToken.startsWith('demo_')) return;
      if (showSpinner) setRefreshing(true);
      try {
        await syncFromServer(
          accessToken,
          activeOrgRole || 'STAFF',
          activeOrgId,
          user.name,
          (mems) => {
            if (Array.isArray(mems) && mems.length > 0) setMemberships(mems);
          }
        );
      } finally {
        if (showSpinner) setRefreshing(false);
      }
    },
    [user?.id, accessToken, activeOrgRole, activeOrgId, user?.name, syncFromServer, setMemberships]
  );

  useFocusEffect(
    useCallback(() => {
      void refreshShifts(false);
      const savedY = scrollPositions.schedule;
      if (savedY > 0) {
        requestAnimationFrame(() => scrollRef.current?.scrollTo({ y: savedY, animated: false }));
      }
    }, [refreshShifts])
  );

  if (!isConnectedToCompany) {
    return (
      <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
        <ScrollView
          style={styles.container}
          contentContainerStyle={[styles.scrollContent, { paddingHorizontal: layout.horizontalPadding }]}
        >
          <ResponsiveContainer variant="dashboard" padded={false}>
            <View style={styles.headerRow}>
              <View>
                <Text style={styles.pageTitle}>{COPY.schedule.memberTitle}</Text>
                <Text style={styles.pageSub}>No workplace connected yet</Text>
              </View>
            </View>
            <EmptyStateCard
              icon="calendar-outline"
              title={COPY.schedule.emptyTitle}
              subtitle="Once you join a company, your assigned shift dates, team Schedule, swap options, and dispute requests will appear here."
              actionLabel="Enter Company Code / Link"
              onAction={() => router.push('/join-team')}
            />
          </ResponsiveContainer>
        </ScrollView>
      </SafeAreaView>
    );
  }

  const weekDays = getCurrentWeekDays(selectedWeekStart);
  const weekLabel = formatWeekRangeLabel(selectedWeekStart);
  const selectedDayDate = weekDays[selectedDayIndex]?.date || new Date();
  const q = searchQuery.trim().toLowerCase();

  const currentOrgId = activeOrgId || (!user ? teamId : '') || 'org-local';
  const orgBranches = activeDepartmentNames(departmentItems, currentOrgId, 'Branches');
  const orgDepts = activeDepartmentNames(departmentItems, currentOrgId, 'Departments');

  const effectiveFilterOrgId = activeOrgId || (!user ? teamId : '');
  const orgShifts = effectiveFilterOrgId
    ? shifts.filter((s) => !s.teamId || s.teamId === effectiveFilterOrgId)
    : shifts;
  const weekStartMs = new Date(`${selectedWeekStart}T00:00:00`).getTime();
  const weekEndMs = weekStartMs + 7 * 86400000;
  const roleScopedShifts = orgShifts.filter((s) => {
    if (!isCompany && s.status === 'DRAFT') return false;
    const t = new Date(s.startTime).getTime();
    return t >= weekStartMs && t < weekEndMs;
  });

  const myAssignedWeekShifts = roleScopedShifts.filter((s) => {
    if (s.status === 'OPEN') return false;
    return (
      s.isMyShift ||
      (user?.id && s.assignedUserId === user.id) ||
      (user?.name && s.assignedStaffName.toLowerCase() === user.name.toLowerCase())
    );
  });

  const employeeWeeklyHours = Math.round(
    myAssignedWeekShifts.reduce(
      (sum, s) =>
        sum +
        Math.max(0, (new Date(s.endTime).getTime() - new Date(s.startTime).getTime()) / 3600000),
      0
    ) * 10
  ) / 10;

  const employeeOffDays = weekDays.filter((wd) => {
    const hasShift = myAssignedWeekShifts.some((s) => isSameDayDate(s.startTime, wd.date));
    return !hasShift;
  });

  const shiftCountByDay = weekDays.map(
    (d) =>
      roleScopedShifts.filter(
        (s) =>
          (selectedBranch === 'ALL' || s.branch === selectedBranch) &&
          (selectedDepartment === 'ALL' || s.department === selectedDepartment) &&
          isSameDayDate(s.startTime, d.date)
      ).length
  );

  const visibleShifts = roleScopedShifts.filter((s) => {
    if (selectedBranch !== 'ALL' && s.branch !== selectedBranch) return false;
    if (selectedDepartment !== 'ALL' && s.department !== selectedDepartment) return false;
    if (scheduleFilter === 'OPEN' && s.status !== 'OPEN') return false;
    if (calendarView === 'GRID' && !isSameDayDate(s.startTime, selectedDayDate)) return false;
    if (
      q &&
      !s.roleRequired.toLowerCase().includes(q) &&
      !s.department.toLowerCase().includes(q) &&
      !(s.branch || '').toLowerCase().includes(q) &&
      !(s.location || '').toLowerCase().includes(q) &&
      !(s.rotaEmployeeId || '').toLowerCase().includes(q) &&
      !(s.companyStaffId || '').toLowerCase().includes(q) &&
      !s.assignedStaffName.toLowerCase().includes(q)
    ) {
      return false;
    }
    return true;
  });

  const handleOpenCreate = () => {
    setCreateSheetVisible(true);
  };

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
      <ScrollView
        ref={scrollRef}
        style={styles.container}
        contentContainerStyle={[styles.scrollContent, { paddingHorizontal: layout.horizontalPadding }]}
        onScroll={(e) => setScrollPosition('schedule', e.nativeEvent.contentOffset.y)}
        scrollEventThrottle={100}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void refreshShifts(true)} tintColor="#2563EB" />
        }
      >
        <ResponsiveContainer variant="dashboard" padded={false}>
          <View style={styles.headerRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.pageTitle}>
                {isCompany ? COPY.schedule.title : COPY.schedule.memberTitle}
              </Text>
              <Text style={styles.pageSub}>
                {isCompany ? COPY.schedule.subtitle : COPY.schedule.memberSubtitle}
              </Text>
            </View>
            {isCompany && (
              <TouchableOpacity
                style={styles.newShiftBtn}
                onPress={handleOpenCreate}
                accessibilityRole="button"
                accessibilityLabel={COPY.schedule.createShiftCta}
              >
                <Ionicons name="add" size={18} color="#FFFFFF" />
                <Text style={styles.newShiftBtnText}>{COPY.schedule.createShiftCta}</Text>
              </TouchableOpacity>
            )}
          </View>

          {syncStatus === 'OFFLINE' && <OfflineBanner onRetry={() => void refreshShifts(true)} />}

          {/* Week Selector Strip (Shared by Manager & Employee Weekly Views) */}
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              backgroundColor: '#FFFFFF',
              borderRadius: 12,
              padding: 8,
              borderWidth: 1,
              borderColor: '#DBEAFE',
              marginBottom: 12,
            }}
          >
            <TouchableOpacity
              onPress={() => setSelectedWeekStart(shiftIsoDate(selectedWeekStart, -7))}
              style={{ padding: 6, borderRadius: 8, backgroundColor: '#F1F5F9' }}
              accessibilityLabel="Previous week"
            >
              <Ionicons name="chevron-back" size={16} color="#0F172A" />
            </TouchableOpacity>
            <Text style={{ fontSize: 13, fontWeight: '800', color: '#0F172A' }}>{weekLabel}</Text>
            <TouchableOpacity
              onPress={() => setSelectedWeekStart(shiftIsoDate(selectedWeekStart, 7))}
              style={{ padding: 6, borderRadius: 8, backgroundColor: '#F1F5F9' }}
              accessibilityLabel="Next week"
            >
              <Ionicons name="chevron-forward" size={16} color="#0F172A" />
            </TouchableOpacity>
          </View>

          {isCompany ? (
            <TouchableOpacity
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                backgroundColor: '#EFF6FF',
                borderWidth: 1,
                borderColor: '#BFDBFE',
                borderRadius: 14,
                padding: 12,
                marginBottom: 12,
                gap: 10,
              }}
              onPress={() => router.push('/schedule-builder')}
            >
              <View
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 10,
                  backgroundColor: '#2563EB',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Ionicons name="grid-outline" size={18} color="#FFFFFF" />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 14, fontWeight: '800', color: '#0F172A' }}>
                  Open Weekly Schedule Builder
                </Text>
                <Text style={{ fontSize: 11, color: '#475569' }}>
                  Staffing requirements, draft planning, conflict review & publish
                </Text>
              </View>
              <Ionicons name="chevron-forward" size={18} color="#2563EB" />
            </TouchableOpacity>
          ) : (
            <View
              style={{
                backgroundColor: '#FFFFFF',
                borderRadius: 14,
                padding: 13,
                borderWidth: 1,
                borderColor: '#DBEAFE',
                marginBottom: 12,
              }}
            >
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: 8 }}>
                <Text style={{ fontSize: 13, fontWeight: '800', color: '#0F172A' }}>
                  My Weekly Hours: {employeeWeeklyHours}h
                </Text>
                <Text style={{ fontSize: 12, fontWeight: '700', color: '#2563EB' }}>
                  {myAssignedWeekShifts.length} Shift{myAssignedWeekShifts.length === 1 ? '' : 's'} •{' '}
                  {employeeOffDays.length} Off Day{employeeOffDays.length === 1 ? '' : 's'}
                </Text>
              </View>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {employeeOffDays.map((od) => {
                  const onApprovedLeave = leaveRequests.some(
                    (lv) =>
                      lv.status === 'APPROVED' &&
                      (!user?.id || lv.userId === user.id) &&
                      od.iso >= lv.startDate &&
                      od.iso <= lv.endDate
                  );
                  return (
                    <View
                      key={od.iso}
                      style={{
                        backgroundColor: onApprovedLeave ? '#FFFBEB' : '#F1F5F9',
                        paddingHorizontal: 8,
                        paddingVertical: 4,
                        borderRadius: 8,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 11,
                          fontWeight: '700',
                          color: onApprovedLeave ? '#B45309' : '#475569',
                        }}
                      >
                        {od.dayName} {od.dateNum}: {onApprovedLeave ? 'Leave' : 'Off'}
                      </Text>
                    </View>
                  );
                })}
              </View>
            </View>
          )}

          {/* Branch Filter Strip (Strict Multi-Branch Shift Scoping) */}
          <DepartmentFilterBar
            departments={orgBranches}
            selectedDepartment={selectedBranch}
            onSelect={setSelectedBranch}
            horizontalPadding={layout.horizontalPadding}
            departmentLabelPlural="Branches"
          />

          {/* Shared Global Department Filter */}
          <DepartmentFilterBar
            departments={orgDepts}
            selectedDepartment={selectedDepartment}
            onSelect={setSelectedDepartment}
            horizontalPadding={layout.horizontalPadding}
            departmentLabelPlural="Departments"
          />

          {/* List / Week Toggle + Open Shifts Filter */}
          <View style={styles.controlsRow}>
            <View style={styles.segmentedToggle}>
              <TouchableOpacity
                style={[styles.toggleBtn, calendarView === 'LIST' && styles.toggleBtnActive]}
                onPress={() => setCalendarView('LIST')}
                accessibilityRole="button"
                accessibilityState={{ selected: calendarView === 'LIST' }}
              >
                <Text style={[styles.toggleText, calendarView === 'LIST' && styles.toggleTextActive]}>
                  {COPY.schedule.listToggle}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.toggleBtn, calendarView === 'GRID' && styles.toggleBtnActive]}
                onPress={() => setCalendarView('GRID')}
                accessibilityRole="button"
                accessibilityState={{ selected: calendarView === 'GRID' }}
              >
                <Text style={[styles.toggleText, calendarView === 'GRID' && styles.toggleTextActive]}>
                  {COPY.schedule.weekToggle}
                </Text>
              </TouchableOpacity>
            </View>

            <TouchableOpacity
              style={[styles.openFilterPill, scheduleFilter === 'OPEN' && styles.openFilterPillActive]}
              onPress={() => setScheduleFilter(scheduleFilter === 'OPEN' ? 'ALL' : 'OPEN')}
              accessibilityRole="button"
              accessibilityState={{ selected: scheduleFilter === 'OPEN' }}
            >
              <Text style={[styles.openFilterText, scheduleFilter === 'OPEN' && styles.openFilterTextActive]}>
                {COPY.schedule.openFilterChip}
              </Text>
            </TouchableOpacity>
          </View>

          <SearchBarField
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder={COPY.schedule.searchPlaceholder}
          />

          <WeekDayStrip
            selectedDayIndex={selectedDayIndex}
            onSelectDay={(idx) => {
              setSelectedDayIndex(idx);
              if (calendarView !== 'GRID') setCalendarView('GRID');
            }}
            shiftCountByDay={shiftCountByDay}
            weekStartIso={selectedWeekStart}
          />

          {syncStatus === 'LOADING' && !hasSyncedOnce ? (
            <ListSkeleton rows={3} />
          ) : syncStatus === 'ERROR' && shifts.length === 0 ? (
            <ErrorStateCard message={syncError} onRetry={() => void refreshShifts(true)} />
          ) : visibleShifts.length === 0 ? (
            <EmptyStateCard
              icon="calendar-clear-outline"
              title={COPY.schedule.emptyTitle}
              subtitle={
                shifts.length > 0
                  ? COPY.schedule.emptyFilteredSub
                  : isCompany
                    ? COPY.schedule.emptyActiveAdminSub
                    : COPY.schedule.emptyMemberSub
              }
              actionLabel={
                shifts.length > 0
                  ? COPY.schedule.clearFiltersCta
                  : isCompany
                    ? COPY.schedule.createShiftCta
                    : COPY.schedule.refreshCta
              }
              onAction={() => {
                if (shifts.length > 0) {
                  setSelectedBranch('ALL');
                  setSelectedDepartment('ALL');
                  setScheduleFilter('ALL');
                  setSearchQuery('');
                  setCalendarView('LIST');
                } else if (isCompany) {
                  handleOpenCreate();
                } else {
                  void refreshShifts(true);
                }
              }}
            />
          ) : (
            <View style={{ gap: 12 }}>
              {visibleShifts.map((shift) => (
                <View key={shift.id}>
                  <ShiftCoverageCard
                    shift={shift}
                    onPress={() => {
                      if (isCompany) {
                        setActiveShift(shift);
                      } else if (shift.status === 'OPEN') {
                        Alert.alert(
                          'Claim Open Shift',
                          `${shift.roleRequired} (${shift.department}) on ${new Date(shift.startTime).toLocaleDateString()}`,
                          [
                            { text: 'Cancel', style: 'cancel' },
                            {
                              text: 'Claim Shift',
                              onPress: async () => {
                                try {
                                  await pickupShift(
                                    shift.id,
                                    user?.name || 'Team Member',
                                    accessToken || undefined,
                                    user?.id
                                  );
                                  Alert.alert('Shift Claimed', 'This shift has been added to your weekly schedule.');
                                } catch (err: any) {
                                  Alert.alert('Cannot Claim Shift', err.message || 'Shift conflicts with your availability or leave.');
                                }
                              },
                            },
                          ]
                        );
                      } else {
                        Alert.alert(shift.roleRequired, `${shift.department}\n${shift.notes || ''}`, [
                          { text: 'Close', style: 'cancel' },
                          {
                            text: 'Request Swap',
                            onPress: () => {
                              void requestSwap(shift.id, 'Requesting shift swap');
                            },
                          },
                          {
                            text: 'Dispute',
                            onPress: () =>
                              router.push({ pathname: '/shift-dispute', params: { shiftId: shift.id } }),
                          },
                        ]);
                      }
                    }}
                  />
                </View>
              ))}
            </View>
          )}
        </ResponsiveContainer>
      </ScrollView>

      {isCompany && (
        <>
          <ShiftFormSheet
            visible={createSheetVisible}
            onClose={() => setCreateSheetVisible(false)}
            initialDepartment={selectedDepartment}
            initialDayIndex={selectedDayIndex}
            weekStartIso={selectedWeekStart}
          />
          <ShiftDetailSheet
            shift={activeShift}
            visible={Boolean(activeShift)}
            onClose={() => setActiveShift(null)}
          />
        </>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: '#F0F4FF' },
  container: { flex: 1 },
  scrollContent: { paddingTop: 12, paddingBottom: 40 },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    marginBottom: 14,
  },
  pageTitle: { fontSize: 22, fontWeight: '900', color: '#0F172A' },
  pageSub: { fontSize: 12, color: '#475569', marginTop: 2 },
  newShiftBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: '#2563EB',
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 12,
  },
  newShiftBtnText: { color: '#FFFFFF', fontSize: 13, fontWeight: '800' },
  controlsRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 12 },
  segmentedToggle: {
    flex: 1,
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    padding: 3,
  },
  toggleBtn: {
    flex: 1,
    minHeight: 40,
    borderRadius: 9,
    justifyContent: 'center',
    alignItems: 'center',
  },
  toggleBtnActive: { backgroundColor: '#2563EB' },
  toggleText: { fontSize: 12, fontWeight: '700', color: '#475569' },
  toggleTextActive: { color: '#FFFFFF' },
  openFilterPill: {
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    backgroundColor: '#FFFFFF',
    justifyContent: 'center',
  },
  openFilterPillActive: { borderColor: '#D97706', backgroundColor: '#FFFBEB' },
  openFilterText: { fontSize: 12, fontWeight: '700', color: '#475569' },
  openFilterTextActive: { color: '#92400E' },
});
