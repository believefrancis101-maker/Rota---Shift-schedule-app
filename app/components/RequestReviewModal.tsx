import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  Modal,
  Pressable,
  ScrollView,
  TouchableOpacity,
  TextInput,
  StyleSheet,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import {
  AvailabilityChangeRequestItem,
  TimeOffRequestItem,
} from '../store/schedule';

const DAY_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export type ReviewTarget =
  | { kind: 'AVAILABILITY'; item: AvailabilityChangeRequestItem }
  | { kind: 'TIME_OFF'; item: TimeOffRequestItem };

interface RequestReviewModalProps {
  visible: boolean;
  target: ReviewTarget | null;
  priorHistoryCount: number;
  onClose: () => void;
  onSubmitReview: (params: {
    decision:
      | 'APPROVE'
      | 'REJECT'
      | 'REQUEST_CLARIFICATION'
      | 'APPROVE_CANCELLATION'
      | 'REJECT_CANCELLATION';
    managerComment?: string;
    clarificationPrompt?: string;
  }) => Promise<void>;
}

export function RequestReviewModal({
  visible,
  target,
  priorHistoryCount,
  onClose,
  onSubmitReview,
}: RequestReviewModalProps) {
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setComment('');
    setSubmitting(false);
  }, [target?.item?.id, visible]);

  if (!target) return null;

  const isAvail = target.kind === 'AVAILABILITY';
  const item = target.item;
  const isCancellationPending =
    target.kind === 'TIME_OFF' &&
    target.item.status === 'APPROVED' &&
    target.item.cancellationStatus === 'REQUESTED';
  const canStandardReview =
    item.status === 'PENDING' || item.status === 'CLARIFICATION_REQUESTED';

  const handleAction = async (
    decision:
      | 'APPROVE'
      | 'REJECT'
      | 'REQUEST_CLARIFICATION'
      | 'APPROVE_CANCELLATION'
      | 'REJECT_CANCELLATION'
  ) => {
    if (
      (decision === 'REJECT' || decision === 'REJECT_CANCELLATION') &&
      comment.trim().length < 2
    ) {
      Alert.alert(
        'Comment Required',
        'Please enter a manager comment explaining why this request is rejected.'
      );
      return;
    }
    if (decision === 'REQUEST_CLARIFICATION' && comment.trim().length < 2) {
      Alert.alert(
        'Clarification Question Required',
        'Please enter a question or clarification prompt for the employee.'
      );
      return;
    }

    setSubmitting(true);
    try {
      await onSubmitReview({
        decision,
        managerComment: comment.trim() || undefined,
        clarificationPrompt:
          decision === 'REQUEST_CLARIFICATION' ? comment.trim() : undefined,
      });
      onClose();
    } catch (err: any) {
      Alert.alert('Review Error', err.message || 'Could not process review.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={styles.sheet} onPress={() => {}}>
          <View style={styles.header}>
            <View style={{ flex: 1 }}>
              <Text style={styles.headerTitle}>
                {isAvail ? 'Availability Change Review' : 'Time-Off Request Review'}
              </Text>
              <Text style={styles.headerSub}>
                {item.staffName}
                {item.rotaEmployeeId ? ` • ${item.rotaEmployeeId}` : ''}
                {item.companyStaffId ? ` • Staff #${item.companyStaffId}` : ''}
              </Text>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn} hitSlop={8}>
              <Ionicons name="close" size={20} color="#475569" />
            </TouchableOpacity>
          </View>

          <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ paddingBottom: 16 }}>
            <View style={styles.metaRow}>
              <Text style={styles.metaPill}>Status: {item.status}</Text>
              <Text style={styles.metaPill}>
                Submitted {new Date(item.createdAt).toLocaleDateString()}
              </Text>
              <Text style={styles.metaPill}>Prior requests: {priorHistoryCount}</Text>
            </View>

            {isAvail ? (
              <>
                <View style={styles.sectionCard}>
                  <Text style={styles.sectionLabel}>EFFECTIVE DATES & REASON</Text>
                  <Text style={styles.boldValue}>
                    From {target.item.effectiveFrom}
                    {target.item.effectiveTo ? ` until ${target.item.effectiveTo}` : ' (Ongoing)'}
                  </Text>
                  <Text style={styles.reasonText}>"{target.item.reason}"</Text>
                </View>

                <View style={styles.sectionCard}>
                  <Text style={styles.sectionLabel}>CURRENT VS REQUESTED AVAILABILITY</Text>
                  {target.item.requestedDays.map((reqDay) => {
                    const prevList =
                      target.item.currentAvailability || target.item.previousSnapshot || [];
                    const prevDay = prevList.find(
                      (p: any) => Number(p.dayIndex ?? p.day_of_week) === reqDay.dayIndex
                    );
                    const prevSummary = prevDay
                      ? prevDay.isAvailable ?? prevDay.is_available
                        ? prevDay.startTime || prevDay.start_time
                          ? `${prevDay.startTime || prevDay.start_time}-${prevDay.endTime || prevDay.end_time}`
                          : prevDay.preferredWindow || prevDay.preferred_window || 'ALL'
                        : 'Off'
                      : 'Default';
                    const nextSummary = reqDay.isAvailable
                      ? reqDay.startTime && reqDay.endTime
                        ? `${reqDay.startTime}-${reqDay.endTime}`
                        : reqDay.preferredWindow || 'ALL'
                      : 'Unavailable';

                    return (
                      <View key={reqDay.dayIndex} style={styles.diffRow}>
                        <Text style={styles.diffDay}>{DAY_SHORT[reqDay.dayIndex] || 'Day'}</Text>
                        <Text style={styles.diffPrev} numberOfLines={1}>
                          {prevSummary}
                        </Text>
                        <Ionicons name="arrow-forward" size={13} color="#64748B" />
                        <Text
                          style={[
                            styles.diffNext,
                            !reqDay.isAvailable && { color: '#B91C1C' },
                          ]}
                          numberOfLines={1}
                        >
                          {nextSummary}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              </>
            ) : (
              <View style={styles.sectionCard}>
                <Text style={styles.sectionLabel}>TIME-OFF DETAILS</Text>
                <Text style={styles.boldValue}>
                  {target.item.leaveType} • {target.item.startDate} to {target.item.endDate}
                  {target.item.isPartialDay && target.item.startTime
                    ? ` (${target.item.startTime}–${target.item.endTime})`
                    : ''}
                </Text>
                {target.item.reason ? (
                  <Text style={styles.reasonText}>"{target.item.reason}"</Text>
                ) : null}
                {target.item.explanation ? (
                  <Text style={styles.extraNote}>{target.item.explanation}</Text>
                ) : null}
                {isCancellationPending && (
                  <View style={styles.warnBox}>
                    <Text style={styles.warnTitle}>Employee Requested Cancellation</Text>
                    <Text style={styles.warnText}>
                      Reason: "{target.item.cancellationReason || 'No reason provided'}"
                    </Text>
                  </View>
                )}
              </View>
            )}

            {/* Conflicting Published Shifts */}
            {Array.isArray(item.conflictingShifts) && item.conflictingShifts.length > 0 && (
              <View style={styles.conflictBox}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Ionicons name="warning-outline" size={17} color="#B45309" />
                  <Text style={styles.conflictTitle}>
                    {item.conflictingShifts.length} Conflicting Published Shift(s)
                  </Text>
                </View>
                <Text style={styles.conflictSub}>
                  Approving preserves existing shift assignments and flags them for coverage resolution.
                </Text>
                {item.conflictingShifts.map((sh) => (
                  <Text key={sh.id} style={styles.conflictShiftLine}>
                    • {sh.roleRequired} ({new Date(sh.startTime).toLocaleDateString()}{' '}
                    {new Date(sh.startTime).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                    )
                  </Text>
                ))}
              </View>
            )}

            {(item.managerComment || item.clarificationPrompt || item.decisionAt) && (
              <View style={styles.sectionCard}>
                <Text style={styles.sectionLabel}>PREVIOUS REVIEW AUDIT</Text>
                {item.decisionAt ? (
                  <Text style={styles.auditMeta}>
                    Decided {new Date(item.decisionAt).toLocaleString()}
                    {item.reviewedByName ? ` by ${item.reviewedByName}` : ''}
                  </Text>
                ) : null}
                {item.managerComment ? (
                  <Text style={styles.extraNote}>Comment: {item.managerComment}</Text>
                ) : null}
                {item.clarificationPrompt ? (
                  <Text style={styles.extraNote}>Clarification: {item.clarificationPrompt}</Text>
                ) : null}
              </View>
            )}

            {(canStandardReview || isCancellationPending) && (
              <View style={styles.actionCard}>
                <Text style={styles.sectionLabel}>
                  MANAGER COMMENT (Required for Reject / Clarification)
                </Text>
                <TextInput
                  style={styles.commentInput}
                  value={comment}
                  onChangeText={setComment}
                  multiline
                  placeholder="Write comment or clarification prompt for employee..."
                  placeholderTextColor="#94A3B8"
                />

                {submitting ? (
                  <ActivityIndicator color="#2563EB" style={{ marginVertical: 12 }} />
                ) : isCancellationPending ? (
                  <View style={styles.btnRow}>
                    <TouchableOpacity
                      style={[styles.btn, styles.btnApprove]}
                      onPress={() => void handleAction('APPROVE_CANCELLATION')}
                    >
                      <Text style={styles.btnPrimaryText}>Approve Cancellation</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.btn, styles.btnReject]}
                      onPress={() => void handleAction('REJECT_CANCELLATION')}
                    >
                      <Text style={styles.btnRejectText}>Keep Leave (Reject)</Text>
                    </TouchableOpacity>
                  </View>
                ) : (
                  <>
                    <View style={styles.btnRow}>
                      <TouchableOpacity
                        style={[styles.btn, styles.btnApprove]}
                        onPress={() => void handleAction('APPROVE')}
                      >
                        <Ionicons name="checkmark-circle" size={16} color="#FFFFFF" />
                        <Text style={styles.btnPrimaryText}>Approve</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={[styles.btn, styles.btnReject]}
                        onPress={() => void handleAction('REJECT')}
                      >
                        <Ionicons name="close-circle-outline" size={16} color="#B91C1C" />
                        <Text style={styles.btnRejectText}>Reject</Text>
                      </TouchableOpacity>
                    </View>
                    <TouchableOpacity
                      style={styles.clarifyBtn}
                      onPress={() => void handleAction('REQUEST_CLARIFICATION')}
                    >
                      <Ionicons name="help-circle-outline" size={15} color="#1D4ED8" />
                      <Text style={styles.clarifyBtnText}>Request Clarification</Text>
                    </TouchableOpacity>
                  </>
                )}
              </View>
            )}
          </ScrollView>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.5)',
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    padding: 18,
    maxHeight: '88%',
    maxWidth: 620,
    width: '100%',
    alignSelf: 'center',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
    paddingBottom: 12,
    marginBottom: 12,
  },
  headerTitle: { fontSize: 17, fontWeight: '800', color: '#0F172A' },
  headerSub: { fontSize: 12, color: '#475569', marginTop: 2, fontWeight: '600' },
  closeBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#F1F5F9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  metaRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 12 },
  metaPill: {
    fontSize: 11,
    fontWeight: '700',
    color: '#334155',
    backgroundColor: '#F1F5F9',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
  },
  sectionCard: {
    backgroundColor: '#F8FAFC',
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 10,
  },
  sectionLabel: { fontSize: 10, fontWeight: '800', color: '#64748B', letterSpacing: 0.4, marginBottom: 4 },
  boldValue: { fontSize: 14, fontWeight: '800', color: '#0F172A' },
  reasonText: { fontSize: 13, color: '#334155', marginTop: 4, fontStyle: 'italic' },
  extraNote: { fontSize: 12, color: '#475569', marginTop: 4 },
  auditMeta: { fontSize: 11, fontWeight: '700', color: '#475569' },
  diffRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 5,
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  diffDay: { width: 34, fontSize: 12, fontWeight: '800', color: '#0F172A' },
  diffPrev: { flex: 1, fontSize: 12, color: '#64748B' },
  diffNext: { flex: 1, fontSize: 12, fontWeight: '800', color: '#047857', textAlign: 'right' },
  warnBox: {
    marginTop: 8,
    backgroundColor: '#FFFBEB',
    borderRadius: 8,
    padding: 8,
    borderWidth: 1,
    borderColor: '#FDE68A',
  },
  warnTitle: { fontSize: 12, fontWeight: '800', color: '#92400E' },
  warnText: { fontSize: 12, color: '#B45309', marginTop: 2 },
  conflictBox: {
    backgroundColor: '#FFFBEB',
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: '#FDE68A',
    marginBottom: 10,
  },
  conflictTitle: { fontSize: 13, fontWeight: '800', color: '#92400E' },
  conflictSub: { fontSize: 12, color: '#B45309', marginTop: 3 },
  conflictShiftLine: { fontSize: 12, fontWeight: '700', color: '#78350F', marginTop: 4 },
  actionCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: '#CBD5E1',
  },
  commentInput: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 10,
    padding: 10,
    minHeight: 68,
    textAlignVertical: 'top',
    fontSize: 13,
    color: '#0F172A',
    marginTop: 4,
    marginBottom: 10,
  },
  btnRow: { flexDirection: 'row', gap: 10 },
  btn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: 10,
    gap: 6,
  },
  btnApprove: { backgroundColor: '#059669' },
  btnReject: { backgroundColor: '#FEF2F2', borderWidth: 1, borderColor: '#FECACA' },
  btnPrimaryText: { fontSize: 13, fontWeight: '800', color: '#FFFFFF' },
  btnRejectText: { fontSize: 13, fontWeight: '800', color: '#B91C1C' },
  clarifyBtn: {
    marginTop: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    gap: 6,
  },
  clarifyBtnText: { fontSize: 12, fontWeight: '800', color: '#1D4ED8' },
});
