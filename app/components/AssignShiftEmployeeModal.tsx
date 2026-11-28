import React, { useMemo } from 'react';
import {
  Modal,
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  Pressable,
  StyleSheet,
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import {
  ShiftScheduleItem,
  TeamMemberItem,
  MemberWeeklyStatItem,
  detectLocalShiftConflicts,
  getMemberAvailabilityStatus,
  useScheduleStore,
} from '../store/schedule';

interface AssignShiftEmployeeModalProps {
  visible: boolean;
  shift: ShiftScheduleItem | null;
  members: TeamMemberItem[];
  memberStats: MemberWeeklyStatItem[];
  onClose: () => void;
  onAssignMember: (member: TeamMemberItem) => Promise<void>;
}

export function AssignShiftEmployeeModal({
  visible,
  shift,
  members,
  memberStats,
  onClose,
  onAssignMember,
}: AssignShiftEmployeeModalProps) {
  const { shifts, leaveRequests, employeeAvailabilityByKey, teamId } = useScheduleStore();

  const evaluatedMembers = useMemo(() => {
    if (!shift) return [];
    const shiftDurHrs = Math.max(
      0,
      (new Date(shift.endTime).getTime() - new Date(shift.startTime).getTime()) / 3600000
    );
    return members
      .filter((m) => m.membershipStatus !== 'REJECTED')
      .map((member) => {
        const uid = member.userId || member.id;
        const conflicts = detectLocalShiftConflicts(
          {
            id: shift.id,
            teamId: shift.teamId || teamId,
            assignedUserId: uid,
            invitedEmail: member.email,
            assignedStaffName: member.name,
            startTime: shift.startTime,
            endTime: shift.endTime,
          },
          shifts,
          leaveRequests,
          employeeAvailabilityByKey
        );
        const avail = getMemberAvailabilityStatus(
          {
            teamId: shift.teamId || teamId,
            userId: uid,
            invitedEmail: member.email,
            staffName: member.name,
          },
          shift.startTime,
          employeeAvailabilityByKey
        );
        const stats = memberStats.find((ms) => ms.userId === uid);
        const hasBlockingError = conflicts.some((c) => c.severity === 'ERROR');
        const wouldExceedHours = stats
          ? stats.scheduledHours + shiftDurHrs > stats.maxWeeklyHours
          : false;
        const wouldExceedDays = stats
          ? stats.workingDaysCount >= stats.maxWorkingDays
          : false;
        const isEligible = !hasBlockingError && avail.tone !== 'OFF';
        return {
          member,
          conflicts,
          avail,
          stats,
          hasBlockingError,
          wouldExceedHours,
          wouldExceedDays,
          isEligible,
        };
      })
      .sort((a, b) => Number(b.isEligible) - Number(a.isEligible));
  }, [shift, members, memberStats, shifts, leaveRequests, employeeAvailabilityByKey, teamId]);

  if (!shift) return null;

  const handleSelect = (entry: (typeof evaluatedMembers)[number]) => {
    if (entry.hasBlockingError) {
      Alert.alert(
        'Cannot Assign Employee',
        entry.conflicts
          .filter((c) => c.severity === 'ERROR')
          .map((c) => `• ${c.message}`)
          .join('\n')
      );
      return;
    }

    const warnings: string[] = [];
    if (entry.avail.tone !== 'OK') warnings.push(`Availability: ${entry.avail.label}`);
    if (entry.wouldExceedDays) warnings.push('Would exceed weekly working-day limit');
    if (entry.wouldExceedHours) warnings.push('Would exceed weekly hours limit');
    for (const c of entry.conflicts.filter((x) => x.severity === 'WARNING')) {
      warnings.push(c.message);
    }

    if (warnings.length > 0) {
      Alert.alert(
        'Assign with Warning?',
        warnings.map((w) => `• ${w}`).join('\n'),
        [
          { text: 'Choose Another', style: 'cancel' },
          {
            text: 'Assign Anyway',
            style: 'destructive',
            onPress: () => void onAssignMember(entry.member),
          },
        ]
      );
      return;
    }

    void onAssignMember(entry.member);
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={styles.sheet} onPress={() => {}}>
          <View style={styles.header}>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>Assign Eligible Employee</Text>
              <Text style={styles.sub}>
                {shift.roleRequired} • {new Date(shift.startTime).toLocaleDateString()} (
                {new Date(shift.startTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}–
                {new Date(shift.endTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})
              </Text>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn} hitSlop={8}>
              <Ionicons name="close" size={20} color="#475569" />
            </TouchableOpacity>
          </View>

          <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ paddingBottom: 16 }}>
            {evaluatedMembers.map((entry) => {
              const { member, stats, avail, hasBlockingError, wouldExceedHours, wouldExceedDays, isEligible } = entry;
              return (
                <TouchableOpacity
                  key={member.id}
                  style={[
                    styles.row,
                    hasBlockingError && styles.rowBlocked,
                    isEligible && styles.rowEligible,
                  ]}
                  onPress={() => handleSelect(entry)}
                >
                  <View style={{ flex: 1 }}>
                    <View style={styles.nameLine}>
                      <Text style={styles.name}>{member.name}</Text>
                      {member.rotaEmployeeId ? (
                        <View style={styles.idPill}>
                          <Text style={styles.idPillText}>{member.rotaEmployeeId}</Text>
                        </View>
                      ) : null}
                      <View
                        style={[
                          styles.statusBadge,
                          hasBlockingError
                            ? styles.badgeErr
                            : isEligible
                              ? styles.badgeOk
                              : styles.badgeWarn,
                        ]}
                      >
                        <Text
                          style={[
                            styles.badgeText,
                            hasBlockingError
                              ? { color: '#B91C1C' }
                              : isEligible
                                ? { color: '#047857' }
                                : { color: '#B45309' },
                          ]}
                        >
                          {hasBlockingError ? 'Conflict' : isEligible ? 'Eligible' : avail.label}
                        </Text>
                      </View>
                    </View>
                    <Text style={styles.meta}>
                      {member.skillArea}
                      {stats
                        ? ` • ${stats.workingDaysCount}/${stats.maxWorkingDays} days • ${stats.scheduledHours}/${stats.maxWeeklyHours}h`
                        : ''}
                    </Text>
                    {(wouldExceedDays || wouldExceedHours || entry.conflicts.length > 0) && (
                      <Text style={styles.warnLine} numberOfLines={2}>
                        {entry.conflicts[0]?.message ||
                          (wouldExceedHours
                            ? 'Adding this shift exceeds weekly hours limit'
                            : 'Adding this shift exceeds working-day target')}
                      </Text>
                    )}
                  </View>
                  <Ionicons
                    name={hasBlockingError ? 'ban-outline' : 'person-add-outline'}
                    size={18}
                    color={hasBlockingError ? '#DC2626' : '#2563EB'}
                  />
                </TouchableOpacity>
              );
            })}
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
    maxHeight: '84%',
    maxWidth: 580,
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
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 8,
    gap: 10,
  },
  rowEligible: { borderColor: '#BFDBFE', backgroundColor: '#F8FAFF' },
  rowBlocked: { borderColor: '#FECACA', backgroundColor: '#FEF2F2', opacity: 0.85 },
  nameLine: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  name: { fontSize: 14, fontWeight: '800', color: '#0F172A' },
  idPill: { backgroundColor: '#EFF6FF', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6 },
  idPillText: { fontSize: 10, fontWeight: '700', color: '#1D4ED8' },
  statusBadge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999 },
  badgeOk: { backgroundColor: '#ECFDF5' },
  badgeWarn: { backgroundColor: '#FFFBEB' },
  badgeErr: { backgroundColor: '#FEE2E2' },
  badgeText: { fontSize: 10, fontWeight: '800' },
  meta: { fontSize: 12, color: '#475569', marginTop: 3 },
  warnLine: { fontSize: 11, color: '#B45309', marginTop: 3, fontWeight: '600' },
});
