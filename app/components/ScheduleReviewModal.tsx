import React, { useMemo, useState } from 'react';
import {
  Modal,
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  Pressable,
  StyleSheet,
  ActivityIndicator,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import {
  WeeklyReviewIssueItem,
  MemberWeeklyStatItem,
  WindowCoverageItem,
} from '../store/schedule';

interface ScheduleReviewModalProps {
  visible: boolean;
  weekLabel: string;
  draftCount: number;
  publishedCount: number;
  openCount: number;
  issues: WeeklyReviewIssueItem[];
  memberStats: MemberWeeklyStatItem[];
  coverageSummary: WindowCoverageItem[];
  onClose: () => void;
  onConfirmPublish: () => Promise<void>;
}

const ISSUE_META: Record<
  WeeklyReviewIssueItem['category'],
  { label: string; icon: keyof typeof Ionicons.glyphMap }
> = {
  INSUFFICIENT_STAFFING: { label: 'Insufficient Staffing', icon: 'people-outline' },
  LEAVE: { label: 'Approved Time-Off Conflicts', icon: 'airplane-outline' },
  AVAILABILITY: { label: 'Approved Availability Conflicts', icon: 'calendar-outline' },
  EXCESSIVE_DAYS: { label: 'Excessive Working Days', icon: 'today-outline' },
  WEEKLY_HOURS: { label: 'Weekly-Hour Violations', icon: 'time-outline' },
  OVERLAP: { label: 'Overlapping Shifts', icon: 'copy-outline' },
  FATIGUE: { label: 'Insufficient Rest Periods', icon: 'battery-half-outline' },
  COVERAGE_NEEDED: { label: 'Absence Coverage Required', icon: 'warning-outline' },
};

export function ScheduleReviewModal({
  visible,
  weekLabel,
  draftCount,
  publishedCount,
  openCount,
  issues,
  memberStats,
  onClose,
  onConfirmPublish,
}: ScheduleReviewModalProps) {
  const [publishing, setPublishing] = useState(false);

  const errorCount = issues.filter((i) => i.severity === 'ERROR').length;
  const warningCount = issues.filter((i) => i.severity === 'WARNING').length;

  const groupedIssues = useMemo(() => {
    const groups = new Map<WeeklyReviewIssueItem['category'], WeeklyReviewIssueItem[]>();
    for (const iss of issues) {
      const list = groups.get(iss.category) || [];
      list.push(iss);
      groups.set(iss.category, list);
    }
    return Array.from(groups.entries());
  }, [issues]);

  const handlePublish = async () => {
    setPublishing(true);
    try {
      await onConfirmPublish();
      onClose();
    } finally {
      setPublishing(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={styles.sheet} onPress={() => {}}>
          <View style={styles.header}>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>Schedule Review & Publish</Text>
              <Text style={styles.sub}>{weekLabel}</Text>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn} hitSlop={8}>
              <Ionicons name="close" size={20} color="#475569" />
            </TouchableOpacity>
          </View>

          <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ paddingBottom: 18 }}>
            {/* Status Banner */}
            <View
              style={[
                styles.statusCard,
                issues.length === 0 ? styles.statusReady : styles.statusWarn,
              ]}
            >
              <Ionicons
                name={issues.length === 0 ? 'checkmark-circle' : 'alert-circle'}
                size={20}
                color={issues.length === 0 ? '#047857' : '#B45309'}
              />
              <View style={{ flex: 1 }}>
                <Text
                  style={[
                    styles.statusTitle,
                    { color: issues.length === 0 ? '#047857' : '#92400E' },
                  ]}
                >
                  {issues.length === 0
                    ? 'Schedule Ready to Publish'
                    : `${issues.length} Review Item${issues.length === 1 ? '' : 's'} (${errorCount} error${errorCount === 1 ? '' : 's'}, ${warningCount} warning${warningCount === 1 ? '' : 's'})`}
                </Text>
                <Text style={styles.statusSub}>
                  {draftCount} draft shift{draftCount === 1 ? '' : 's'} queued • {publishedCount} already published • {openCount} open
                </Text>
              </View>
            </View>

            {/* Grouped Checks */}
            {groupedIssues.length > 0 ? (
              <View style={{ marginBottom: 14 }}>
                <Text style={styles.sectionLabel}>COMPLIANCE & COVERAGE CHECKLIST</Text>
                {groupedIssues.map(([category, items]) => {
                  const meta = ISSUE_META[category] || {
                    label: category,
                    icon: 'alert-circle-outline' as const,
                  };
                  const hasErr = items.some((x) => x.severity === 'ERROR');
                  return (
                    <View key={category} style={styles.issueGroup}>
                      <View style={styles.issueGroupTop}>
                        <Ionicons
                          name={meta.icon}
                          size={15}
                          color={hasErr ? '#DC2626' : '#B45309'}
                        />
                        <Text
                          style={[
                            styles.issueGroupTitle,
                            { color: hasErr ? '#B91C1C' : '#92400E' },
                          ]}
                        >
                          {meta.label} ({items.length})
                        </Text>
                      </View>
                      {items.map((item) => (
                        <Text key={item.id} style={styles.issueMsg}>
                          • {item.message}
                        </Text>
                      ))}
                    </View>
                  );
                })}
              </View>
            ) : (
              <View style={styles.cleanChecksBox}>
                <Text style={styles.cleanCheckLine}>• Staffing coverage meets targets</Text>
                <Text style={styles.cleanCheckLine}>• Zero approved time-off or availability conflicts</Text>
                <Text style={styles.cleanCheckLine}>• Working days, weekly hours & 11h rest periods within limits</Text>
              </View>
            )}

            {/* Employee Limits Summary */}
            {memberStats.length > 0 && (
              <View style={{ marginBottom: 16 }}>
                <Text style={styles.sectionLabel}>TEAM WORKING DAYS & WEEKLY HOURS</Text>
                <View style={styles.statsCard}>
                  {memberStats.map((ms, idx) => {
                    const over = ms.exceedsWorkingDays || ms.exceedsWeeklyHours;
                    return (
                      <View
                        key={ms.userId}
                        style={[
                          styles.statRow,
                          idx < memberStats.length - 1 && styles.statRowBorder,
                        ]}
                      >
                        <Text style={styles.statName} numberOfLines={1}>
                          {ms.staffName}
                        </Text>
                        <Text
                          style={[
                            styles.statMetrics,
                            over && { color: '#B91C1C', fontWeight: '800' },
                          ]}
                        >
                          {ms.workingDaysCount}/{ms.maxWorkingDays}d • {ms.scheduledHours}/{ms.maxWeeklyHours}h
                        </Text>
                      </View>
                    );
                  })}
                </View>
              </View>
            )}

            {/* Publish Confirmation */}
            <Text style={styles.preserveNote}>
              Publishing promotes draft shifts to live status and notifies assigned staff. Existing published shifts are preserved and never removed.
            </Text>

            <TouchableOpacity
              style={[styles.publishBtn, publishing && { opacity: 0.7 }]}
              disabled={publishing}
              onPress={() => void handlePublish()}
              accessibilityRole="button"
            >
              {publishing ? (
                <ActivityIndicator color="#FFFFFF" size="small" />
              ) : (
                <Ionicons name="send" size={16} color="#FFFFFF" />
              )}
              <Text style={styles.publishBtnText}>
                {draftCount > 0
                  ? `Confirm & Publish ${draftCount} Draft Shift${draftCount === 1 ? '' : 's'}`
                  : 'Confirm Schedule Published'}
              </Text>
            </TouchableOpacity>
          </ScrollView>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(15,23,42,0.5)', justifyContent: 'flex-end' },
  sheet: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    padding: 18,
    maxHeight: '88%',
    maxWidth: 600,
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
  title: { fontSize: 17, fontWeight: '800', color: '#0F172A' },
  sub: { fontSize: 12, color: '#64748B', marginTop: 2 },
  closeBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#F1F5F9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderRadius: 14,
    padding: 13,
    borderWidth: 1,
    marginBottom: 14,
  },
  statusReady: { backgroundColor: '#ECFDF5', borderColor: '#A7F3D0' },
  statusWarn: { backgroundColor: '#FFFBEB', borderColor: '#FDE68A' },
  statusTitle: { fontSize: 14, fontWeight: '800' },
  statusSub: { fontSize: 12, color: '#475569', marginTop: 2 },
  sectionLabel: { fontSize: 10, fontWeight: '800', color: '#64748B', letterSpacing: 0.4, marginBottom: 6 },
  issueGroup: {
    backgroundColor: '#FEFCE8',
    borderRadius: 12,
    padding: 11,
    borderWidth: 1,
    borderColor: '#FEF08A',
    marginBottom: 8,
  },
  issueGroupTop: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 4 },
  issueGroupTitle: { fontSize: 13, fontWeight: '800' },
  issueMsg: { fontSize: 12, color: '#334155', marginTop: 2, lineHeight: 17 },
  cleanChecksBox: {
    backgroundColor: '#F0FDF4',
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: '#BBF7D0',
    marginBottom: 14,
  },
  cleanCheckLine: { fontSize: 12, fontWeight: '600', color: '#166534', marginVertical: 2 },
  statsCard: {
    backgroundColor: '#F8FAFC',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    overflow: 'hidden',
  },
  statRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  statRowBorder: { borderBottomWidth: 1, borderBottomColor: '#E2E8F0' },
  statName: { flex: 1, fontSize: 13, fontWeight: '700', color: '#0F172A', marginRight: 8 },
  statMetrics: { fontSize: 12, fontWeight: '700', color: '#334155' },
  preserveNote: {
    fontSize: 11,
    color: '#64748B',
    textAlign: 'center',
    marginBottom: 10,
    lineHeight: 16,
  },
  publishBtn: {
    backgroundColor: '#059669',
    borderRadius: 14,
    paddingVertical: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  publishBtnText: { fontSize: 14, fontWeight: '800', color: '#FFFFFF' },
});
