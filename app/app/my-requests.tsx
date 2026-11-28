import React, { useCallback, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  RefreshControl,
  Alert,
  Modal,
  TextInput,
  Pressable,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '../store/auth';
import {
  useScheduleStore,
  AvailabilityChangeRequestItem,
  TimeOffRequestItem,
  AbsenceReportItem,
} from '../store/schedule';
import { ResponsiveContainer } from '../components/ResponsiveLayout';

type TypeFilter = 'ALL' | 'AVAILABILITY' | 'TIME_OFF' | 'ABSENCES';
type StatusFilter = 'ALL' | 'PENDING' | 'APPROVED' | 'REJECTED';

type UnifiedRequestRow =
  | { kind: 'AVAILABILITY'; sortTs: number; item: AvailabilityChangeRequestItem }
  | { kind: 'TIME_OFF'; sortTs: number; item: TimeOffRequestItem }
  | { kind: 'ABSENCE'; sortTs: number; item: AbsenceReportItem };

function statusBadgeStyle(status: string) {
  if (status === 'APPROVED' || status === 'RESOLVED') {
    return { bg: '#ECFDF5', text: '#047857', label: status };
  }
  if (status === 'REJECTED') {
    return { bg: '#FEF2F2', text: '#B91C1C', label: 'REJECTED' };
  }
  if (status === 'CLARIFICATION_REQUESTED') {
    return { bg: '#EFF6FF', text: '#1D4ED8', label: 'CLARIFICATION NEEDED' };
  }
  if (status === 'WITHDRAWN' || status === 'CANCELLED') {
    return { bg: '#F1F5F9', text: '#475569', label: status };
  }
  if (status === 'ACKNOWLEDGED') {
    return { bg: '#EFF6FF', text: '#1D4ED8', label: 'ACKNOWLEDGED' };
  }
  return { bg: '#FFFBEB', text: '#B45309', label: status };
}

export default function MyRequestsScreen() {
  const router = useRouter();
  const { user, accessToken } = useAuthStore();
  const {
    teamId,
    availabilityRequests,
    leaveRequests,
    absenceReports,
    fetchRequestsBundle,
    withdrawAvailabilityRequest,
    withdrawTimeOffRequest,
    requestTimeOffCancellation,
  } = useScheduleStore();

  const [typeFilter, setTypeFilter] = useState<TypeFilter>('ALL');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');
  const [refreshing, setRefreshing] = useState(false);
  const [cancelTargetId, setCancelTargetId] = useState<string | null>(null);
  const [cancelReason, setCancelReason] = useState('');

  const activeTeamId = teamId || user?.teamId || '';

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

  // Strict personal scope: only rows belonging to current user
  const myRows = useMemo<UnifiedRequestRow[]>(() => {
    const uid = user?.id;
    const rows: UnifiedRequestRow[] = [];

    if (typeFilter === 'ALL' || typeFilter === 'AVAILABILITY') {
      for (const item of availabilityRequests) {
        if (uid && item.userId !== uid) continue;
        rows.push({
          kind: 'AVAILABILITY',
          sortTs: new Date(item.createdAt).getTime() || 0,
          item,
        });
      }
    }

    if (typeFilter === 'ALL' || typeFilter === 'TIME_OFF') {
      for (const item of leaveRequests) {
        if (uid && item.userId && item.userId !== uid) continue;
        rows.push({
          kind: 'TIME_OFF',
          sortTs: new Date(item.createdAt).getTime() || 0,
          item,
        });
      }
    }

    if (typeFilter === 'ALL' || typeFilter === 'ABSENCES') {
      for (const item of absenceReports) {
        if (uid && item.userId !== uid) continue;
        rows.push({
          kind: 'ABSENCE',
          sortTs: new Date(item.createdAt).getTime() || 0,
          item,
        });
      }
    }

    return rows
      .filter((row) => {
        if (statusFilter === 'ALL') return true;
        const st = row.item.status;
        if (statusFilter === 'PENDING') {
          return st === 'PENDING' || st === 'CLARIFICATION_REQUESTED' || st === 'REPORTED' || st === 'ACKNOWLEDGED';
        }
        if (statusFilter === 'APPROVED') {
          return st === 'APPROVED' || st === 'RESOLVED';
        }
        return st === 'REJECTED';
      })
      .sort((a, b) => b.sortTs - a.sortTs);
  }, [availabilityRequests, leaveRequests, absenceReports, user?.id, typeFilter, statusFilter]);

  const confirmWithdraw = (kind: 'AVAILABILITY' | 'TIME_OFF', requestId: string) => {
    const run = async () => {
      try {
        if (kind === 'AVAILABILITY') {
          await withdrawAvailabilityRequest(requestId, accessToken || undefined);
        } else {
          await withdrawTimeOffRequest(requestId, accessToken || undefined);
        }
      } catch (err: any) {
        Alert.alert('Cannot Withdraw', err.message || 'Action failed.');
      }
    };
    Alert.alert('Withdraw Request?', 'This pending request will be cancelled cleanly.', [
      { text: 'Keep Request', style: 'cancel' },
      { text: 'Withdraw', style: 'destructive', onPress: () => void run() },
    ]);
  };

  const handleSubmitCancellation = async () => {
    if (!cancelTargetId) return;
    if (cancelReason.trim().length < 2) {
      Alert.alert('Reason Required', 'Please provide a brief reason to cancel approved leave.');
      return;
    }
    try {
      await requestTimeOffCancellation(cancelTargetId, cancelReason.trim(), accessToken || undefined);
      setCancelTargetId(null);
      setCancelReason('');
      Alert.alert('Cancellation Requested', 'Your manager has been notified to review this cancellation.');
    } catch (err: any) {
      Alert.alert('Request Failed', err.message || 'Could not request cancellation.');
    }
  };

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
      <View style={styles.topBar}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backButton} hitSlop={8}>
          <Ionicons name="arrow-back" size={20} color="#0F172A" />
        </TouchableOpacity>
        <View style={{ flex: 1, marginLeft: 12 }}>
          <Text style={styles.topBarTitle}>My Requests</Text>
          <Text style={styles.topBarSubtitle}>Personal availability, time-off & absence history</Text>
        </View>
      </View>

      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void refreshData()} tintColor="#2563EB" />
        }
      >
        <ResponsiveContainer variant="form" padded={false}>
          {/* Type Filters */}
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 8 }}>
            <View style={styles.filterRow}>
              {(
                [
                  { key: 'ALL', label: 'All' },
                  { key: 'AVAILABILITY', label: 'Availability' },
                  { key: 'TIME_OFF', label: 'Time Off' },
                  { key: 'ABSENCES', label: 'Absences' },
                ] as const
              ).map((f) => (
                <TouchableOpacity
                  key={f.key}
                  style={[styles.filterChip, typeFilter === f.key && styles.filterChipActive]}
                  onPress={() => setTypeFilter(f.key)}
                >
                  <Text
                    style={[
                      styles.filterChipText,
                      typeFilter === f.key && styles.filterChipTextActive,
                    ]}
                  >
                    {f.label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          </ScrollView>

          {/* Status Filters */}
          <View style={styles.statusTabsRow}>
            {(['ALL', 'PENDING', 'APPROVED', 'REJECTED'] as const).map((st) => (
              <TouchableOpacity
                key={st}
                style={[styles.statusTab, statusFilter === st && styles.statusTabActive]}
                onPress={() => setStatusFilter(st)}
              >
                <Text
                  style={[styles.statusTabText, statusFilter === st && styles.statusTabTextActive]}
                >
                  {st === 'ALL' ? 'All Status' : st.charAt(0) + st.slice(1).toLowerCase()}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          {myRows.length === 0 ? (
            <View style={styles.emptyCard}>
              <Ionicons name="folder-open-outline" size={28} color="#94A3B8" />
              <Text style={styles.emptyTitle}>No Requests Found</Text>
              <Text style={styles.emptySub}>
                Submit an availability change, time-off request, or absence report from My Availability.
              </Text>
            </View>
          ) : (
            myRows.map((row) => {
              const badge = statusBadgeStyle(row.item.status);
              const submittedStr = new Date(row.item.createdAt).toLocaleDateString();

              if (row.kind === 'AVAILABILITY') {
                const it = row.item;
                const changedCount = it.requestedDays.filter((d) => !d.isAvailable).length;
                return (
                  <View key={`av-${it.id}`} style={styles.card}>
                    <View style={styles.cardHeader}>
                      <View style={styles.typeBadge}>
                        <Ionicons name="calendar-outline" size={13} color="#2563EB" />
                        <Text style={styles.typeBadgeText}>Recurring Availability</Text>
                      </View>
                      <View style={[styles.statusBadge, { backgroundColor: badge.bg }]}>
                        <Text style={[styles.statusBadgeText, { color: badge.text }]}>
                          {badge.label}
                        </Text>
                      </View>
                    </View>

                    <Text style={styles.cardTitle}>
                      Effective {it.effectiveFrom}
                      {it.effectiveTo ? ` – ${it.effectiveTo}` : ' (Ongoing)'}
                    </Text>
                    <Text style={styles.cardMeta}>
                      {changedCount > 0
                        ? `${changedCount} day(s) marked unavailable`
                        : 'Custom weekly schedule windows'}{' '}
                      • Submitted {submittedStr}
                    </Text>
                    <Text style={styles.cardReason}>"{it.reason}"</Text>

                    {(it.clarificationPrompt || it.managerComment) && (
                      <View style={styles.commentBox}>
                        <Text style={styles.commentLabel}>
                          {it.status === 'CLARIFICATION_REQUESTED'
                            ? 'Manager Question'
                            : 'Manager Comment'}
                          {it.decisionAt
                            ? ` • Decided ${new Date(it.decisionAt).toLocaleDateString()}`
                            : ''}
                        </Text>
                        <Text style={styles.commentText}>
                          {it.clarificationPrompt || it.managerComment}
                        </Text>
                      </View>
                    )}

                    {(it.status === 'PENDING' || it.status === 'CLARIFICATION_REQUESTED') && (
                      <TouchableOpacity
                        style={styles.withdrawBtn}
                        onPress={() => confirmWithdraw('AVAILABILITY', it.id)}
                      >
                        <Text style={styles.withdrawBtnText}>Withdraw Request</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                );
              }

              if (row.kind === 'TIME_OFF') {
                const it = row.item;
                return (
                  <View key={`to-${it.id}`} style={styles.card}>
                    <View style={styles.cardHeader}>
                      <View style={styles.typeBadge}>
                        <Ionicons name="airplane-outline" size={13} color="#0284C7" />
                        <Text style={[styles.typeBadgeText, { color: '#0284C7' }]}>
                          Time Off ({it.leaveType})
                        </Text>
                      </View>
                      <View style={[styles.statusBadge, { backgroundColor: badge.bg }]}>
                        <Text style={[styles.statusBadgeText, { color: badge.text }]}>
                          {badge.label}
                        </Text>
                      </View>
                    </View>

                    <Text style={styles.cardTitle}>
                      {it.startDate} to {it.endDate}
                      {it.isPartialDay && it.startTime ? ` (${it.startTime}–${it.endTime})` : ''}
                    </Text>
                    <Text style={styles.cardMeta}>Submitted {submittedStr}</Text>
                    {it.reason ? <Text style={styles.cardReason}>"{it.reason}"</Text> : null}

                    {it.cancellationStatus && (
                      <View style={styles.cancelNoteBox}>
                        <Text style={styles.cancelNoteText}>
                          Cancellation: {it.cancellationStatus}
                          {it.cancellationReason ? ` — "${it.cancellationReason}"` : ''}
                        </Text>
                      </View>
                    )}

                    {(it.clarificationPrompt || it.managerComment) && (
                      <View style={styles.commentBox}>
                        <Text style={styles.commentLabel}>
                          {it.status === 'CLARIFICATION_REQUESTED'
                            ? 'Manager Question'
                            : 'Manager Comment'}
                          {it.decisionAt
                            ? ` • Decided ${new Date(it.decisionAt).toLocaleDateString()}`
                            : ''}
                        </Text>
                        <Text style={styles.commentText}>
                          {it.clarificationPrompt || it.managerComment}
                        </Text>
                      </View>
                    )}

                    {(it.status === 'PENDING' || it.status === 'CLARIFICATION_REQUESTED') && (
                      <TouchableOpacity
                        style={styles.withdrawBtn}
                        onPress={() => confirmWithdraw('TIME_OFF', it.id)}
                      >
                        <Text style={styles.withdrawBtnText}>Withdraw Request</Text>
                      </TouchableOpacity>
                    )}

                    {it.status === 'APPROVED' && it.cancellationStatus !== 'REQUESTED' && (
                      <TouchableOpacity
                        style={styles.withdrawBtn}
                        onPress={() => {
                          setCancelTargetId(it.id);
                          setCancelReason('');
                        }}
                      >
                        <Text style={styles.withdrawBtnText}>Request Leave Cancellation</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                );
              }

              const ab = row.item;
              return (
                <View key={`ab-${ab.id}`} style={styles.card}>
                  <View style={styles.cardHeader}>
                    <View style={[styles.typeBadge, { backgroundColor: '#FEF2F2' }]}>
                      <Ionicons name="warning-outline" size={13} color="#B91C1C" />
                      <Text style={[styles.typeBadgeText, { color: '#B91C1C' }]}>
                        Absence ({ab.category})
                      </Text>
                    </View>
                    <View style={[styles.statusBadge, { backgroundColor: badge.bg }]}>
                      <Text style={[styles.statusBadgeText, { color: badge.text }]}>
                        {badge.label}
                      </Text>
                    </View>
                  </View>

                  <Text style={styles.cardTitle}>
                    {ab.absenceDate}
                    {ab.absenceTime ? ` at ${ab.absenceTime}` : ''}
                  </Text>
                  <Text style={styles.cardMeta}>Reported {submittedStr}</Text>
                  <Text style={styles.cardReason}>"{ab.explanation}"</Text>
                  {ab.managerNotes && (
                    <View style={styles.commentBox}>
                      <Text style={styles.commentLabel}>Manager Note</Text>
                      <Text style={styles.commentText}>{ab.managerNotes}</Text>
                    </View>
                  )}
                </View>
              );
            })
          )}
        </ResponsiveContainer>
      </ScrollView>

      {/* Approved Leave Cancellation Reason Modal */}
      <Modal
        visible={cancelTargetId !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setCancelTargetId(null)}
      >
        <Pressable style={styles.modalBackdrop} onPress={() => setCancelTargetId(null)}>
          <Pressable style={styles.modalCard} onPress={() => {}}>
            <Text style={styles.modalTitle}>Request Leave Cancellation</Text>
            <Text style={styles.modalSub}>
              Approved leave cannot be deleted directly. Your manager must approve the cancellation first.
            </Text>
            <TextInput
              style={styles.modalInput}
              value={cancelReason}
              onChangeText={setCancelReason}
              placeholder="Reason for cancelling approved leave..."
              multiline
            />
            <View style={styles.modalActions}>
              <TouchableOpacity
                style={styles.modalSecondary}
                onPress={() => setCancelTargetId(null)}
              >
                <Text style={styles.modalSecondaryText}>Keep Leave</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.modalPrimary}
                onPress={() => void handleSubmitCancellation()}
              >
                <Text style={styles.modalPrimaryText}>Submit Request</Text>
              </TouchableOpacity>
            </View>
          </Pressable>
        </Pressable>
      </Modal>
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
  container: { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 40 },
  filterRow: { flexDirection: 'row', gap: 8 },
  filterChip: {
    paddingHorizontal: 13,
    paddingVertical: 7,
    borderRadius: 999,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  filterChipActive: { backgroundColor: '#2563EB', borderColor: '#2563EB' },
  filterChipText: { fontSize: 12, fontWeight: '700', color: '#334155' },
  filterChipTextActive: { color: '#FFFFFF' },
  statusTabsRow: { flexDirection: 'row', gap: 6, marginBottom: 14 },
  statusTab: {
    flex: 1,
    paddingVertical: 7,
    borderRadius: 8,
    backgroundColor: '#E2E8F0',
    alignItems: 'center',
  },
  statusTabActive: { backgroundColor: '#0F172A' },
  statusTabText: { fontSize: 11, fontWeight: '700', color: '#475569' },
  statusTabTextActive: { color: '#FFFFFF' },
  emptyCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 28,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  emptyTitle: { fontSize: 15, fontWeight: '800', color: '#0F172A', marginTop: 10 },
  emptySub: { fontSize: 12, color: '#64748B', textAlign: 'center', marginTop: 4, lineHeight: 17 },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 15,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 12,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8,
    gap: 8,
  },
  typeBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
  },
  typeBadgeText: { fontSize: 11, fontWeight: '800', color: '#2563EB' },
  statusBadge: { paddingHorizontal: 9, paddingVertical: 4, borderRadius: 999 },
  statusBadgeText: { fontSize: 10, fontWeight: '800' },
  cardTitle: { fontSize: 15, fontWeight: '800', color: '#0F172A' },
  cardMeta: { fontSize: 12, color: '#64748B', marginTop: 2 },
  cardReason: { fontSize: 13, color: '#334155', marginTop: 8, fontStyle: 'italic' },
  commentBox: {
    marginTop: 10,
    backgroundColor: '#F8FAFC',
    borderRadius: 10,
    padding: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  commentLabel: { fontSize: 11, fontWeight: '800', color: '#475569' },
  commentText: { fontSize: 13, color: '#0F172A', marginTop: 2 },
  cancelNoteBox: {
    marginTop: 8,
    backgroundColor: '#FFFBEB',
    padding: 8,
    borderRadius: 8,
  },
  cancelNoteText: { fontSize: 12, fontWeight: '700', color: '#92400E' },
  withdrawBtn: {
    marginTop: 10,
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#CBD5E1',
    backgroundColor: '#F8FAFC',
  },
  withdrawBtnText: { fontSize: 12, fontWeight: '700', color: '#334155' },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
    justifyContent: 'center',
    padding: 20,
  },
  modalCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 18,
    maxWidth: 460,
    width: '100%',
    alignSelf: 'center',
  },
  modalTitle: { fontSize: 16, fontWeight: '800', color: '#0F172A' },
  modalSub: { fontSize: 12, color: '#64748B', marginTop: 4, lineHeight: 17 },
  modalInput: {
    marginTop: 12,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 10,
    padding: 10,
    minHeight: 74,
    textAlignVertical: 'top',
    fontSize: 13,
    color: '#0F172A',
  },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10, marginTop: 14 },
  modalSecondary: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#F1F5F9',
  },
  modalSecondaryText: { fontSize: 13, fontWeight: '700', color: '#334155' },
  modalPrimary: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#2563EB',
  },
  modalPrimaryText: { fontSize: 13, fontWeight: '800', color: '#FFFFFF' },
});
