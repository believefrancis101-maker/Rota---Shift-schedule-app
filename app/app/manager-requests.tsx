import React, { useCallback, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  TextInput,
  RefreshControl,
  Alert,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { isActiveOrgManager, useAuthStore } from '../store/auth';
import {
  useScheduleStore,
  AbsenceReportItem,
} from '../store/schedule';
import { RequestReviewModal, ReviewTarget } from '../components/RequestReviewModal';
import { ResponsiveContainer } from '../components/ResponsiveLayout';

type ManagerTab = 'AVAILABILITY' | 'TIME_OFF' | 'ABSENCES';
type StatusFilter = 'ALL' | 'PENDING' | 'APPROVED' | 'REJECTED';

export default function ManagerRequestsScreen() {
  const router = useRouter();
  const { tab: initialTab } = useLocalSearchParams<{ tab?: string }>();
  const { user, accessToken } = useAuthStore();
  const {
    teamId,
    availabilityRequests,
    leaveRequests,
    absenceReports,
    fetchRequestsBundle,
    reviewAvailabilityRequest,
    reviewTimeOffRequest,
    manageAbsenceReport,
  } = useScheduleStore();

  const activeTeamId = teamId || user?.teamId || '';
  const hasManagerRole = isActiveOrgManager(user, activeTeamId);

  const [activeTab, setActiveTab] = useState<ManagerTab>(
    initialTab === 'TIME_OFF'
      ? 'TIME_OFF'
      : initialTab === 'ABSENCES'
        ? 'ABSENCES'
        : 'AVAILABILITY'
  );
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [reviewTarget, setReviewTarget] = useState<ReviewTarget | null>(null);

  const refreshData = useCallback(async () => {
    if (!hasManagerRole || !accessToken || accessToken.startsWith('demo_') || !activeTeamId) {
      return;
    }
    setRefreshing(true);
    try {
      await fetchRequestsBundle(accessToken, activeTeamId);
    } finally {
      setRefreshing(false);
    }
  }, [hasManagerRole, accessToken, activeTeamId, fetchRequestsBundle]);

  useFocusEffect(
    useCallback(() => {
      void refreshData();
    }, [refreshData])
  );

  // Role guard: Team Members cannot access Manager approval views
  if (!hasManagerRole) {
    return (
      <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
        <View style={styles.restrictedWrap}>
          <Ionicons name="lock-closed-outline" size={38} color="#DC2626" />
          <Text style={styles.restrictedTitle}>Manager Access Required</Text>
          <Text style={styles.restrictedSub}>
            Only Organization Owners and Managers can review employee availability, time-off requests, or team absence reports.
          </Text>
          <TouchableOpacity style={styles.restrictedBtn} onPress={() => router.back()}>
            <Text style={styles.restrictedBtnText}>Go Back</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  const availPendingCount = useMemo(
    () =>
      availabilityRequests.filter(
        (r) => r.status === 'PENDING' || r.status === 'CLARIFICATION_REQUESTED'
      ).length,
    [availabilityRequests]
  );

  const timeOffPendingCount = useMemo(
    () =>
      leaveRequests.filter(
        (r) =>
          r.status === 'PENDING' ||
          r.status === 'CLARIFICATION_REQUESTED' ||
          r.cancellationStatus === 'REQUESTED'
      ).length,
    [leaveRequests]
  );

  const activeAbsenceCount = useMemo(
    () => absenceReports.filter((r) => r.status !== 'RESOLVED').length,
    [absenceReports]
  );

  const q = searchQuery.trim().toLowerCase();
  const matchesSearch = (name?: string, rotaId?: string | null, reason?: string) => {
    if (!q) return true;
    return (
      (name || '').toLowerCase().includes(q) ||
      (rotaId || '').toLowerCase().includes(q) ||
      (reason || '').toLowerCase().includes(q)
    );
  };

  const filteredAvailRequests = useMemo(
    () =>
      availabilityRequests.filter((r) => {
        if (!matchesSearch(r.staffName, r.rotaEmployeeId, r.reason)) return false;
        if (statusFilter === 'ALL') return true;
        if (statusFilter === 'PENDING') {
          return r.status === 'PENDING' || r.status === 'CLARIFICATION_REQUESTED';
        }
        return r.status === statusFilter;
      }),
    [availabilityRequests, q, statusFilter]
  );

  const filteredTimeOffRequests = useMemo(
    () =>
      leaveRequests.filter((r) => {
        if (!matchesSearch(r.staffName, r.rotaEmployeeId, r.reason)) return false;
        if (statusFilter === 'ALL') return true;
        if (statusFilter === 'PENDING') {
          return (
            r.status === 'PENDING' ||
            r.status === 'CLARIFICATION_REQUESTED' ||
            r.cancellationStatus === 'REQUESTED'
          );
        }
        return r.status === statusFilter;
      }),
    [leaveRequests, q, statusFilter]
  );

  const filteredAbsences = useMemo(
    () =>
      absenceReports.filter((r) => {
        if (!matchesSearch(r.staffName, r.rotaEmployeeId, r.explanation)) return false;
        if (statusFilter === 'ALL') return true;
        if (statusFilter === 'PENDING') return r.status !== 'RESOLVED';
        if (statusFilter === 'APPROVED') return r.status === 'RESOLVED';
        return true;
      }),
    [absenceReports, q, statusFilter]
  );

  const getEmployeeHistoryCount = (userId?: string) => {
    if (!userId) return 0;
    const aCount = availabilityRequests.filter((r) => r.userId === userId).length;
    const tCount = leaveRequests.filter((r) => r.userId === userId).length;
    return Math.max(0, aCount + tCount - 1);
  };

  const handleManageAbsence = async (
    rep: AbsenceReportItem,
    action: 'ACKNOWLEDGE' | 'FLAG_COVERAGE' | 'RESOLVE'
  ) => {
    try {
      await manageAbsenceReport(rep.id, { action }, accessToken || undefined);
      Alert.alert(
        'Absence Updated',
        action === 'RESOLVE'
          ? 'Absence marked resolved.'
          : action === 'FLAG_COVERAGE'
            ? 'Affected shift flagged for coverage without removing assignee.'
            : 'Absence report acknowledged.'
      );
    } catch (err: any) {
      Alert.alert('Update Failed', err.message || 'Could not update absence.');
    }
  };

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
      <View style={styles.topBar}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backButton} hitSlop={8}>
          <Ionicons name="arrow-back" size={20} color="#0F172A" />
        </TouchableOpacity>
        <View style={{ flex: 1, marginLeft: 12 }}>
          <Text style={styles.topBarTitle}>Requests & Approvals</Text>
          <Text style={styles.topBarSubtitle}>Manager queue for availability, leave & absences</Text>
        </View>
        <TouchableOpacity
          style={styles.overviewChip}
          onPress={() => router.push('/team-availability')}
        >
          <Ionicons name="people-outline" size={15} color="#2563EB" />
          <Text style={styles.overviewChipText}>Team View</Text>
        </TouchableOpacity>
      </View>

      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void refreshData()} tintColor="#2563EB" />
        }
      >
        <ResponsiveContainer variant="dashboard" padded={false}>
          {/* Tab Selector with Live Pending Counts */}
          <View style={styles.tabRow}>
            <TouchableOpacity
              style={[styles.tabBtn, activeTab === 'AVAILABILITY' && styles.tabBtnActive]}
              onPress={() => setActiveTab('AVAILABILITY')}
            >
              <Text
                style={[styles.tabText, activeTab === 'AVAILABILITY' && styles.tabTextActive]}
              >
                Availability ({availPendingCount})
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.tabBtn, activeTab === 'TIME_OFF' && styles.tabBtnActive]}
              onPress={() => setActiveTab('TIME_OFF')}
            >
              <Text style={[styles.tabText, activeTab === 'TIME_OFF' && styles.tabTextActive]}>
                Time Off ({timeOffPendingCount})
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.tabBtn, activeTab === 'ABSENCES' && styles.tabBtnActive]}
              onPress={() => setActiveTab('ABSENCES')}
            >
              <Text style={[styles.tabText, activeTab === 'ABSENCES' && styles.tabTextActive]}>
                Absences ({activeAbsenceCount})
              </Text>
            </TouchableOpacity>
          </View>

          {/* Search & Status Filters */}
          <View style={styles.searchWrap}>
            <Ionicons name="search" size={16} color="#64748B" />
            <TextInput
              style={styles.searchInput}
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder="Filter by employee name, ROT ID, or reason..."
              placeholderTextColor="#94A3B8"
            />
          </View>

          <View style={styles.statusRow}>
            {(['ALL', 'PENDING', 'APPROVED', 'REJECTED'] as const).map((st) => (
              <TouchableOpacity
                key={st}
                style={[styles.statusChip, statusFilter === st && styles.statusChipActive]}
                onPress={() => setStatusFilter(st)}
              >
                <Text
                  style={[
                    styles.statusChipText,
                    statusFilter === st && styles.statusChipTextActive,
                  ]}
                >
                  {st === 'ALL' ? 'All' : st.charAt(0) + st.slice(1).toLowerCase()}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          {/* 1. Availability Requests List */}
          {activeTab === 'AVAILABILITY' &&
            (filteredAvailRequests.length === 0 ? (
              <View style={styles.emptyCard}>
                <Text style={styles.emptyTitle}>No Availability Change Requests</Text>
                <Text style={styles.emptySub}>Requests matching your filters will appear here.</Text>
              </View>
            ) : (
              filteredAvailRequests.map((reqItem) => {
                const conflicts = reqItem.conflictingShifts?.length || 0;
                return (
                  <TouchableOpacity
                    key={reqItem.id}
                    style={styles.card}
                    onPress={() => setReviewTarget({ kind: 'AVAILABILITY', item: reqItem })}
                    activeOpacity={0.85}
                  >
                    <View style={styles.cardTop}>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.cardEmployee}>
                          {reqItem.staffName}
                          {reqItem.rotaEmployeeId ? ` (${reqItem.rotaEmployeeId})` : ''}
                        </Text>
                        <Text style={styles.cardSub}>
                          Effective {reqItem.effectiveFrom}
                          {reqItem.effectiveTo ? ` – ${reqItem.effectiveTo}` : ' (Ongoing)'}
                        </Text>
                      </View>
                      <View style={styles.pillNeutral}>
                        <Text style={styles.pillNeutralText}>{reqItem.status}</Text>
                      </View>
                    </View>
                    <Text style={styles.cardReason} numberOfLines={2}>
                      "{reqItem.reason}"
                    </Text>
                    {conflicts > 0 && (
                      <View style={styles.conflictTag}>
                        <Ionicons name="warning-outline" size={13} color="#B45309" />
                        <Text style={styles.conflictTagText}>
                          {conflicts} conflicting published shift(s)
                        </Text>
                      </View>
                    )}
                    <Text style={styles.tapHint}>Tap to inspect & review</Text>
                  </TouchableOpacity>
                );
              })
            ))}

          {/* 2. Time-Off Requests List */}
          {activeTab === 'TIME_OFF' &&
            (filteredTimeOffRequests.length === 0 ? (
              <View style={styles.emptyCard}>
                <Text style={styles.emptyTitle}>No Time-Off Requests</Text>
                <Text style={styles.emptySub}>Time-off submissions will appear here.</Text>
              </View>
            ) : (
              filteredTimeOffRequests.map((reqItem) => {
                const conflicts = reqItem.conflictingShifts?.length || 0;
                return (
                  <TouchableOpacity
                    key={reqItem.id}
                    style={styles.card}
                    onPress={() => setReviewTarget({ kind: 'TIME_OFF', item: reqItem })}
                    activeOpacity={0.85}
                  >
                    <View style={styles.cardTop}>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.cardEmployee}>
                          {reqItem.staffName}
                          {reqItem.rotaEmployeeId ? ` (${reqItem.rotaEmployeeId})` : ''}
                        </Text>
                        <Text style={styles.cardSub}>
                          {reqItem.leaveType} • {reqItem.startDate} to {reqItem.endDate}
                          {reqItem.isPartialDay && reqItem.startTime
                            ? ` (${reqItem.startTime}–${reqItem.endTime})`
                            : ''}
                        </Text>
                      </View>
                      <View style={styles.pillNeutral}>
                        <Text style={styles.pillNeutralText}>
                          {reqItem.cancellationStatus === 'REQUESTED'
                            ? 'CANCEL REQ'
                            : reqItem.status}
                        </Text>
                      </View>
                    </View>
                    {reqItem.reason ? (
                      <Text style={styles.cardReason} numberOfLines={2}>
                        "{reqItem.reason}"
                      </Text>
                    ) : null}
                    {conflicts > 0 && (
                      <View style={styles.conflictTag}>
                        <Ionicons name="warning-outline" size={13} color="#B45309" />
                        <Text style={styles.conflictTagText}>
                          {conflicts} conflicting published shift(s)
                        </Text>
                      </View>
                    )}
                    <Text style={styles.tapHint}>Tap to inspect & review</Text>
                  </TouchableOpacity>
                );
              })
            ))}

          {/* 3. Urgent Absence Reports List */}
          {activeTab === 'ABSENCES' &&
            (filteredAbsences.length === 0 ? (
              <View style={styles.emptyCard}>
                <Text style={styles.emptyTitle}>No Absence Reports</Text>
                <Text style={styles.emptySub}>Urgent employee absence alerts appear here.</Text>
              </View>
            ) : (
              filteredAbsences.map((rep) => (
                <View key={rep.id} style={[styles.card, rep.status !== 'RESOLVED' && styles.urgentBorder]}>
                  <View style={styles.cardTop}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.cardEmployee}>
                        {rep.staffName}
                        {rep.rotaEmployeeId ? ` (${rep.rotaEmployeeId})` : ''}
                      </Text>
                      <Text style={styles.cardSub}>
                        {rep.category} • {rep.absenceDate}
                        {rep.absenceTime ? ` at ${rep.absenceTime}` : ''}
                      </Text>
                    </View>
                    <View
                      style={[
                        styles.pillNeutral,
                        rep.status !== 'RESOLVED' && { backgroundColor: '#FEF2F2' },
                      ]}
                    >
                      <Text
                        style={[
                          styles.pillNeutralText,
                          rep.status !== 'RESOLVED' && { color: '#B91C1C' },
                        ]}
                      >
                        {rep.status}
                      </Text>
                    </View>
                  </View>

                  <Text style={styles.cardReason}>"{rep.explanation}"</Text>

                  {rep.shiftId && (
                    <View style={styles.conflictTag}>
                      <Ionicons name="briefcase-outline" size={13} color="#B91C1C" />
                      <Text style={[styles.conflictTagText, { color: '#B91C1C' }]}>
                        Affected shift: {rep.shiftRoleRequired || 'Scheduled Shift'}
                        {rep.flaggedForCoverage ? ' (Flagged for coverage)' : ''}
                      </Text>
                    </View>
                  )}

                  <View style={styles.absActionsRow}>
                    {rep.status === 'REPORTED' && (
                      <TouchableOpacity
                        style={styles.absBtn}
                        onPress={() => void handleManageAbsence(rep, 'ACKNOWLEDGE')}
                      >
                        <Text style={styles.absBtnText}>Acknowledge</Text>
                      </TouchableOpacity>
                    )}
                    {!rep.flaggedForCoverage && rep.shiftId && rep.status !== 'RESOLVED' && (
                      <TouchableOpacity
                        style={styles.absBtn}
                        onPress={() => void handleManageAbsence(rep, 'FLAG_COVERAGE')}
                      >
                        <Text style={styles.absBtnText}>Flag Coverage</Text>
                      </TouchableOpacity>
                    )}
                    {rep.status !== 'RESOLVED' && (
                      <TouchableOpacity
                        style={[styles.absBtn, styles.absBtnResolve]}
                        onPress={() => void handleManageAbsence(rep, 'RESOLVE')}
                      >
                        <Text style={[styles.absBtnText, { color: '#FFFFFF' }]}>Resolve</Text>
                      </TouchableOpacity>
                    )}
                    {rep.shiftId && (
                      <TouchableOpacity
                        style={styles.absBtn}
                        onPress={() => router.push('/(tabs)/shifts')}
                      >
                        <Text style={styles.absBtnText}>Reassign Shift</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                </View>
              ))
            ))}
        </ResponsiveContainer>
      </ScrollView>

      <RequestReviewModal
        visible={reviewTarget !== null}
        target={reviewTarget}
        priorHistoryCount={getEmployeeHistoryCount(reviewTarget?.item.userId)}
        onClose={() => setReviewTarget(null)}
        onSubmitReview={async (params) => {
          if (!reviewTarget) return;
          if (reviewTarget.kind === 'AVAILABILITY') {
            if (
              params.decision !== 'APPROVE' &&
              params.decision !== 'REJECT' &&
              params.decision !== 'REQUEST_CLARIFICATION'
            ) {
              return;
            }
            const res = await reviewAvailabilityRequest(
              reviewTarget.item.id,
              {
                decision: params.decision,
                managerComment: params.managerComment,
                clarificationPrompt: params.clarificationPrompt,
              },
              accessToken || undefined
            );
            if (res.conflictingShifts.length > 0) {
              Alert.alert(
                'Approved with Shift Flags',
                `Approved! ${res.conflictingShifts.length} published shift(s) were flagged for coverage review.`
              );
            }
          } else {
            const res = await reviewTimeOffRequest(
              reviewTarget.item.id,
              params,
              accessToken || undefined
            );
            if (res.conflictingShifts.length > 0) {
              Alert.alert(
                'Approved with Shift Flags',
                `Time off approved! ${res.conflictingShifts.length} published shift(s) remain assigned and were flagged for coverage.`
              );
            }
          }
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
    paddingHorizontal: 16,
    paddingVertical: 12,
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
  topBarSubtitle: { fontSize: 12, color: '#64748B', marginTop: 1 },
  overviewChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 10,
  },
  overviewChipText: { fontSize: 12, fontWeight: '700', color: '#2563EB' },
  container: { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 40 },
  tabRow: { flexDirection: 'row', gap: 8, marginBottom: 12 },
  tabBtn: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    alignItems: 'center',
  },
  tabBtnActive: { backgroundColor: '#2563EB', borderColor: '#2563EB' },
  tabText: { fontSize: 12, fontWeight: '800', color: '#334155' },
  tabTextActive: { color: '#FFFFFF' },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 10,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 10,
  },
  searchInput: { flex: 1, paddingVertical: 9, paddingHorizontal: 8, fontSize: 13, color: '#0F172A' },
  statusRow: { flexDirection: 'row', gap: 6, marginBottom: 14 },
  statusChip: {
    flex: 1,
    paddingVertical: 7,
    borderRadius: 8,
    backgroundColor: '#E2E8F0',
    alignItems: 'center',
  },
  statusChipActive: { backgroundColor: '#0F172A' },
  statusChipText: { fontSize: 11, fontWeight: '700', color: '#475569' },
  statusChipTextActive: { color: '#FFFFFF' },
  emptyCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 26,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  emptyTitle: { fontSize: 15, fontWeight: '800', color: '#0F172A' },
  emptySub: { fontSize: 12, color: '#64748B', marginTop: 4 },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 15,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 12,
  },
  urgentBorder: { borderColor: '#FECACA', borderWidth: 1.5 },
  cardTop: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 },
  cardEmployee: { fontSize: 15, fontWeight: '800', color: '#0F172A' },
  cardSub: { fontSize: 12, color: '#475569', marginTop: 2 },
  pillNeutral: {
    backgroundColor: '#F1F5F9',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
  },
  pillNeutralText: { fontSize: 10, fontWeight: '800', color: '#334155' },
  cardReason: { fontSize: 13, color: '#334155', marginTop: 8, fontStyle: 'italic' },
  conflictTag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 8,
    backgroundColor: '#FFFBEB',
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 8,
    alignSelf: 'flex-start',
  },
  conflictTagText: { fontSize: 11, fontWeight: '700', color: '#B45309' },
  tapHint: { fontSize: 11, fontWeight: '700', color: '#2563EB', marginTop: 8 },
  absActionsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  absBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
  },
  absBtnResolve: { backgroundColor: '#059669', borderColor: '#059669' },
  absBtnText: { fontSize: 12, fontWeight: '800', color: '#1D4ED8' },
  restrictedWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 28,
  },
  restrictedTitle: { fontSize: 18, fontWeight: '800', color: '#0F172A', marginTop: 12 },
  restrictedSub: {
    fontSize: 13,
    color: '#64748B',
    textAlign: 'center',
    marginTop: 6,
    lineHeight: 19,
  },
  restrictedBtn: {
    marginTop: 18,
    backgroundColor: '#2563EB',
    paddingHorizontal: 20,
    paddingVertical: 11,
    borderRadius: 12,
  },
  restrictedBtnText: { fontSize: 14, fontWeight: '800', color: '#FFFFFF' },
});
