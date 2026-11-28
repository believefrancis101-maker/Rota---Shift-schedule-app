import React, { useCallback, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  RefreshControl,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '../store/auth';
import { useScheduleStore, getEmployeeAvailabilityKey } from '../store/schedule';
import { ResponsiveContainer } from '../components/ResponsiveLayout';

const WINDOW_LABELS: Record<string, string> = {
  ALL: 'All hours',
  MORNING: 'Morning (06:00–12:00)',
  AFTERNOON: 'Afternoon (12:00–18:00)',
  EVENING: 'Evening (18:00–22:00)',
  NIGHT: 'Night (22:00–06:00)',
  CUSTOM: 'Custom hours',
};

export default function MyAvailabilityScreen() {
  const router = useRouter();
  const { user, accessToken } = useAuthStore();
  const {
    teamId,
    availability,
    employeeAvailabilityByKey,
    availabilityRequests,
    leaveRequests,
    absenceReports,
    fetchRequestsBundle,
  } = useScheduleStore();

  const [refreshing, setRefreshing] = useState(false);

  const activeTeamId = teamId || user?.teamId || '';
  const scopedKey = getEmployeeAvailabilityKey(activeTeamId, {
    userId: user?.id,
    staffName: user?.name,
  });
  const approvedDays = (scopedKey && employeeAvailabilityByKey[scopedKey]) || availability;

  const refreshData = useCallback(async () => {
    if (!accessToken || accessToken.startsWith('demo_') || !activeTeamId) return;
    setRefreshing(true);
    try {
      await fetchRequestsBundle(accessToken, activeTeamId);
    } finally {
      setRefreshing(false);
    }
  }, [accessToken, activeTeamId, fetchRequestsBundle]);

  useFocusEffect(
    useCallback(() => {
      void refreshData();
    }, [refreshData])
  );

  const myPendingAvailRequests = useMemo(
    () =>
      availabilityRequests.filter(
        (r) =>
          (!user?.id || r.userId === user.id) &&
          (r.status === 'PENDING' || r.status === 'CLARIFICATION_REQUESTED')
      ),
    [availabilityRequests, user?.id]
  );

  const myPendingCount = useMemo(() => {
    const aCount = myPendingAvailRequests.length;
    const tCount = leaveRequests.filter(
      (r) =>
        (!user?.id || r.userId === user.id) &&
        (r.status === 'PENDING' || r.status === 'CLARIFICATION_REQUESTED' || r.cancellationStatus === 'REQUESTED')
    ).length;
    return aCount + tCount;
  }, [myPendingAvailRequests, leaveRequests, user?.id]);

  const effectiveSummary = useMemo(() => {
    const withDates = approvedDays.find((d) => d.effectiveFrom);
    if (!withDates?.effectiveFrom) return 'Standard recurring weekly availability';
    return withDates.effectiveTo
      ? `Approved for ${withDates.effectiveFrom} to ${withDates.effectiveTo}`
      : `Approved effective from ${withDates.effectiveFrom}`;
  }, [approvedDays]);

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
      <View style={styles.topBar}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backButton} hitSlop={8}>
          <Ionicons name="arrow-back" size={20} color="#0F172A" />
        </TouchableOpacity>
        <View style={{ flex: 1, marginLeft: 12 }}>
          <Text style={styles.topBarTitle}>My Availability</Text>
          <Text style={styles.topBarSubtitle}>Approved weekly pattern & employee requests</Text>
        </View>
        <TouchableOpacity
          style={styles.historyChip}
          onPress={() => router.push('/my-requests')}
          accessibilityRole="button"
          accessibilityLabel="Open My Requests"
        >
          <Ionicons name="list-outline" size={15} color="#2563EB" />
          <Text style={styles.historyChipText}>
            My Requests{myPendingCount > 0 ? ` (${myPendingCount})` : ''}
          </Text>
        </TouchableOpacity>
      </View>

      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void refreshData()} tintColor="#2563EB" />
        }
      >
        <ResponsiveContainer variant="form" padded={false}>
          {/* Quick Actions Bar */}
          <View style={styles.actionGrid}>
            <TouchableOpacity
              style={[styles.actionTile, styles.actionTilePrimary]}
              onPress={() => router.push('/request-availability')}
              accessibilityRole="button"
            >
              <Ionicons name="calendar-outline" size={18} color="#FFFFFF" />
              <Text style={styles.actionTilePrimaryText}>Request availability change</Text>
            </TouchableOpacity>

            <View style={styles.secondaryActionRow}>
              <TouchableOpacity
                style={styles.secondaryTile}
                onPress={() => router.push('/request-time-off')}
                accessibilityRole="button"
              >
                <Ionicons name="airplane-outline" size={17} color="#2563EB" />
                <Text style={styles.secondaryTileText}>Request Time Off</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.secondaryTile, styles.urgentTile]}
                onPress={() => router.push('/report-absence')}
                accessibilityRole="button"
              >
                <Ionicons name="warning-outline" size={17} color="#B91C1C" />
                <Text style={[styles.secondaryTileText, { color: '#B91C1C' }]}>Report Absence</Text>
              </TouchableOpacity>
            </View>
          </View>

          {/* Pending Availability Request Notice */}
          {myPendingAvailRequests.length > 0 && (
            <TouchableOpacity
              style={styles.pendingBanner}
              onPress={() => router.push('/my-requests')}
              activeOpacity={0.85}
            >
              <Ionicons name="hourglass-outline" size={18} color="#B45309" />
              <View style={{ flex: 1, marginLeft: 10 }}>
                <Text style={styles.pendingBannerTitle}>
                  {myPendingAvailRequests.length} availability change request
                  {myPendingAvailRequests.length > 1 ? 's' : ''} awaiting manager approval
                </Text>
                <Text style={styles.pendingBannerSub}>
                  Your currently approved weekly schedule below remains active until approved. Tap to view or withdraw.
                </Text>
              </View>
              <Ionicons name="chevron-forward" size={16} color="#B45309" />
            </TouchableOpacity>
          )}

          {/* Policy Clarification Banner */}
          <View style={styles.infoNote}>
            <Ionicons name="information-circle-outline" size={17} color="#2563EB" />
            <Text style={styles.infoNoteText}>
              Scheduled off-days are not availability changes. Regular availability updates require manager approval and never delete existing published shifts.
            </Text>
          </View>

          {/* Approved Availability Card (Strictly Read-Only) */}
          <View style={styles.sectionHeaderRow}>
            <Text style={styles.sectionTitle}>Approved Weekly Availability</Text>
            <View style={styles.approvedBadge}>
              <Ionicons name="checkmark-circle" size={13} color="#047857" />
              <Text style={styles.approvedBadgeText}>Approved</Text>
            </View>
          </View>
          <Text style={styles.effectiveMeta}>{effectiveSummary}</Text>

          <View style={styles.weekCard}>
            {approvedDays.map((day, idx) => {
              const isLast = idx === approvedDays.length - 1;
              const timeSummary = !day.isAvailable
                ? 'Unavailable'
                : day.startTime && day.endTime
                  ? `${day.startTime} – ${day.endTime}`
                  : WINDOW_LABELS[day.preferredWindow] || day.preferredWindow;

              return (
                <View key={day.dayIndex} style={[styles.dayRow, !isLast && styles.dayRowDivider]}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.dayName}>{day.dayName}</Text>
                    <Text style={styles.dayMeta}>{timeSummary}</Text>
                  </View>
                  <View
                    style={[
                      styles.statusPill,
                      day.isAvailable ? styles.statusPillAvailable : styles.statusPillUnavailable,
                    ]}
                  >
                    <Text
                      style={[
                        styles.statusPillText,
                        day.isAvailable ? styles.statusPillTextAvail : styles.statusPillTextUnavail,
                      ]}
                    >
                      {day.isAvailable ? 'Available' : 'Unavailable'}
                    </Text>
                  </View>
                </View>
              );
            })}
          </View>

          {absenceReports.length > 0 && (
            <TouchableOpacity
              style={styles.footerLinkCard}
              onPress={() => router.push('/my-requests')}
            >
              <Ionicons name="document-text-outline" size={18} color="#2563EB" />
              <Text style={styles.footerLinkText}>
                View full request history, comments & absence reports ({absenceReports.length})
              </Text>
              <Ionicons name="chevron-forward" size={16} color="#64748B" />
            </TouchableOpacity>
          )}
        </ResponsiveContainer>
      </ScrollView>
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
  historyChip: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 10,
    gap: 5,
  },
  historyChipText: { fontSize: 12, fontWeight: '700', color: '#2563EB' },
  container: { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 40 },
  actionGrid: { gap: 10, marginBottom: 14 },
  actionTile: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 14,
    paddingVertical: 14,
    paddingHorizontal: 16,
    gap: 8,
  },
  actionTilePrimary: {
    backgroundColor: '#2563EB',
  },
  actionTilePrimaryText: { fontSize: 14, fontWeight: '800', color: '#FFFFFF' },
  secondaryActionRow: { flexDirection: 'row', gap: 10 },
  secondaryTile: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    paddingVertical: 12,
    paddingHorizontal: 10,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    gap: 6,
  },
  urgentTile: {
    borderColor: '#FECACA',
    backgroundColor: '#FEF2F2',
  },
  secondaryTileText: { fontSize: 13, fontWeight: '700', color: '#1E40AF' },
  pendingBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFBEB',
    borderRadius: 14,
    padding: 13,
    borderWidth: 1,
    borderColor: '#FDE68A',
    marginBottom: 12,
  },
  pendingBannerTitle: { fontSize: 13, fontWeight: '800', color: '#92400E' },
  pendingBannerSub: { fontSize: 12, color: '#B45309', marginTop: 2, lineHeight: 16 },
  infoNote: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    backgroundColor: '#EFF6FF',
    borderRadius: 12,
    padding: 12,
    gap: 8,
    marginBottom: 16,
  },
  infoNoteText: { flex: 1, fontSize: 12, color: '#1E40AF', lineHeight: 17 },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 2,
  },
  sectionTitle: { fontSize: 16, fontWeight: '800', color: '#0F172A' },
  approvedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#ECFDF5',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
  },
  approvedBadgeText: { fontSize: 11, fontWeight: '800', color: '#047857' },
  effectiveMeta: { fontSize: 12, color: '#64748B', marginBottom: 10 },
  weekCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    overflow: 'hidden',
  },
  dayRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 15,
    paddingVertical: 13,
  },
  dayRowDivider: {
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
  },
  dayName: { fontSize: 14, fontWeight: '700', color: '#0F172A' },
  dayMeta: { fontSize: 12, color: '#64748B', marginTop: 2 },
  statusPill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  statusPillAvailable: { backgroundColor: '#ECFDF5' },
  statusPillUnavailable: { backgroundColor: '#FEF2F2' },
  statusPillText: { fontSize: 11, fontWeight: '800' },
  statusPillTextAvail: { color: '#047857' },
  statusPillTextUnavail: { color: '#B91C1C' },
  footerLinkCard: {
    marginTop: 14,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 10,
  },
  footerLinkText: { flex: 1, fontSize: 13, fontWeight: '700', color: '#0F172A' },
});
