import React, { useEffect, useMemo, useState } from 'react';
import {
  Modal,
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { KeyboardSafeView } from './KeyboardSafeView';
import { useAuthStore } from '../store/auth';
import {
  useScheduleStore,
  ShiftScheduleItem,
  getMemberAvailabilityStatus,
  resolveDepartmentLabel,
  formatEmployeeIdBadge,
  formatEmployeeDetailsLine,
} from '../store/schedule';
import { COPY } from '../constants/copy';
import { useResponsiveLayout } from '../utils/responsive';

interface ShiftDetailSheetProps {
  shift: ShiftScheduleItem | null;
  visible: boolean;
  onClose: () => void;
}

/**
 * Bottom sheet for inspecting a shift card and quickly reassigning, editing, or deleting it.
 */
export function ShiftDetailSheet({ shift, visible, onClose }: ShiftDetailSheetProps) {
  const layout = useResponsiveLayout();
  const { user, accessToken } = useAuthStore();
  const {
    teamId,
    departments,
    departmentLabelByOrg,
    teamMembers,
    employeeAvailabilityByKey,
    updateShiftRotation,
    deleteShiftRotation,
  } = useScheduleStore();
  const activeOrgId = (user?.teamId || '').trim();
  const resolvedOrgId = activeOrgId || (!user ? teamId : '') || 'org-local';
  const customDeptSingular = useMemo(() => {
    return resolveDepartmentLabel(departmentLabelByOrg, resolvedOrgId).singular;
  }, [departmentLabelByOrg, resolvedOrgId]);

  const assignableMembers = useMemo(
    () => teamMembers.filter((m) => m.membershipStatus !== 'REJECTED'),
    [teamMembers]
  );

  const [roleTitle, setRoleTitle] = useState('');
  const [unit, setUnit] = useState('');
  const [selectedMemberId, setSelectedMemberId] = useState<string>('OPEN');
  const [slotsNeeded, setSlotsNeeded] = useState(1);
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!shift) return;
    setRoleTitle(shift.roleRequired);
    setUnit(shift.department);
    let nextMemberId = 'OPEN';
    if (shift.status !== 'OPEN') {
      if (shift.assignedUserId) {
        const byId = assignableMembers.find(
          (m) => m.id === shift.assignedUserId || m.userId === shift.assignedUserId
        );
        if (byId) nextMemberId = byId.id;
      }
      if (nextMemberId === 'OPEN' && shift.invitedEmail) {
        const byEmail = assignableMembers.find(
          (m) => m.email.toLowerCase() === shift.invitedEmail!.toLowerCase()
        );
        if (byEmail) nextMemberId = byEmail.id;
      }
    }
    setSelectedMemberId(nextMemberId);
    setSlotsNeeded(shift.slotsNeeded ?? 1);
    setNotes(shift.notes || '');
  }, [shift, assignableMembers]);

  if (!shift) return null;

  const selectedMemberObj =
    selectedMemberId !== 'OPEN'
      ? assignableMembers.find((m) => m.id === selectedMemberId)
      : undefined;

  const start = new Date(shift.startTime);
  const end = new Date(shift.endTime);
  const isNight = start.getHours() >= 19 || start.getHours() < 6;
  const isOpen = selectedMemberId === 'OPEN' || !selectedMemberObj;
  const filledCount = isOpen ? 0 : Math.min(slotsNeeded, shift.slotsFilled ?? 1);
  const openCount = Math.max(0, slotsNeeded - filledCount);
  const coveragePct = Math.min(100, Math.round((filledCount / Math.max(1, slotsNeeded)) * 100));

  const handleSave = async () => {
    if (roleTitle.trim().length < 2) {
      Alert.alert('Invalid Role', 'Please provide a role title (min 2 characters).');
      return;
    }
    const isMe = Boolean(
      selectedMemberObj &&
        user?.id &&
        (selectedMemberObj.id === user.id || selectedMemberObj.userId === user.id)
    );

    setSaving(true);
    try {
      await updateShiftRotation(
        shift.id,
        {
          teamId: shift.teamId || user?.teamId,
          roleRequired: roleTitle.trim(),
          department: unit || shift.department,
          assignedStaffName: isOpen ? COPY.schedule.unassignedSlot : selectedMemberObj.name,
          assignedUserId: isOpen ? undefined : (selectedMemberObj.userId || selectedMemberObj.id),
          assignedMembershipId: isOpen ? undefined : selectedMemberObj.membershipId,
          rotaEmployeeId: isOpen ? undefined : selectedMemberObj.rotaEmployeeId,
          companyStaffId: isOpen ? null : (selectedMemberObj.companyStaffId ?? null),
          invitedEmail: isOpen ? undefined : selectedMemberObj.email,
          status: isOpen ? 'OPEN' : 'PUBLISHED',
          notes: notes.trim(),
          isMyShift: isMe,
          slotsNeeded,
          slotsFilled: isOpen ? 0 : 1,
        },
        accessToken || undefined
      );
      onClose();
    } catch (err: any) {
      Alert.alert(COPY.trial.readOnlyAlertTitle, err.message || 'Could not update shift.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = () => {
    Alert.alert('Delete shift?', `Remove "${shift.roleRequired}" from your Schedule?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          try {
            await deleteShiftRotation(shift.id, accessToken || undefined);
            onClose();
          } catch (err: any) {
            Alert.alert(COPY.trial.readOnlyAlertTitle, err.message || 'Could not delete shift.');
          }
        },
      },
    ]);
  };

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <KeyboardSafeView>
        <View style={styles.backdrop}>
          <View
            style={[
              styles.sheet,
              {
                maxWidth: layout.isTabletOrDesktop ? 560 : '100%',
                alignSelf: 'center',
                width: '100%',
                maxHeight: Math.round(layout.height * 0.9),
              },
            ]}
          >
            <View style={styles.handle} />
            <View style={styles.sheetHeader}>
              <View style={{ flex: 1 }}>
                <Text style={styles.sheetTitle}>{COPY.sheets.shiftDetailsTitle}</Text>
                <Text style={styles.sheetSub}>
                  {start.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} •{' '}
                  {start.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} –{' '}
                  {end.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </Text>
              </View>
              <TouchableOpacity
                onPress={handleDelete}
                style={styles.deleteIconBtn}
                accessibilityRole="button"
                accessibilityLabel={COPY.sheets.deleteShiftBtn}
                hitSlop={8}
              >
                <Ionicons name="trash-outline" size={18} color="#DC2626" />
              </TouchableOpacity>
              <TouchableOpacity
                onPress={onClose}
                style={styles.closeBtn}
                accessibilityRole="button"
                accessibilityLabel="Close shift details sheet"
                hitSlop={8}
              >
                <Ionicons name="close" size={20} color="#475569" />
              </TouchableOpacity>
            </View>

            <ScrollView
              showsVerticalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ paddingBottom: 24 }}
            >
              {(shift.needsCoverage || shift.conflictFlag) && (
                <View
                  style={{
                    backgroundColor: '#FFFBEB',
                    borderWidth: 1,
                    borderColor: '#FDE68A',
                    borderRadius: 12,
                    padding: 12,
                    marginBottom: 12,
                    flexDirection: 'row',
                    alignItems: 'flex-start',
                    gap: 8,
                  }}
                >
                  <Ionicons name="warning-outline" size={18} color="#B45309" />
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 13, fontWeight: '800', color: '#92400E' }}>
                      {shift.needsCoverage ? 'Needs Coverage' : 'Schedule Conflict Flag'}
                    </Text>
                    <Text style={{ fontSize: 12, color: '#B45309', marginTop: 2 }}>
                      {shift.conflictReason ||
                        'Approved leave or reported absence affects this shift. Reassign or unassign to Open below.'}
                    </Text>
                  </View>
                </View>
              )}

              {/* Coverage summary bar */}
              <View style={styles.coverageCard}>
                <View style={styles.coverageTop}>
                  <View style={styles.dayNightBadge}>
                    <Ionicons
                      name={isNight ? 'moon' : 'sunny'}
                      size={13}
                      color={isNight ? '#1E3A8A' : '#B45309'}
                    />
                    <Text style={styles.dayNightText}>
                      {isNight ? COPY.schedule.nightShiftLabel : COPY.schedule.dayShiftLabel}
                    </Text>
                  </View>
                  <View style={[styles.statusChip, openCount === 0 ? styles.fullChip : styles.openChip]}>
                    <Text style={[styles.statusChipText, openCount === 0 ? styles.fullChipText : styles.openChipText]}>
                      {openCount === 0 ? COPY.schedule.coverageFull : COPY.schedule.coverageOpen(openCount)}
                    </Text>
                  </View>
                </View>

                <Text style={styles.coverageLabel}>
                  Coverage: {filledCount}/{slotsNeeded} assigned
                </Text>
                <View style={styles.barTrack}>
                  <View style={[styles.barFill, { width: `${coveragePct}%` }]} />
                </View>
              </View>

              <Text style={styles.label}>{COPY.sheets.roleLabel}</Text>
              <TextInput
                style={styles.input}
                value={roleTitle}
                onChangeText={setRoleTitle}
                placeholder={COPY.sheets.rolePlaceholder}
                placeholderTextColor="#64748B"
              />

              <Text style={styles.label}>{COPY.sheets.departmentLabel(customDeptSingular)}</Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <View style={styles.chipRow}>
                  {departments.map((d) => {
                    const active = unit === d;
                    return (
                      <TouchableOpacity
                        key={d}
                        style={[styles.chip, active && styles.chipActive]}
                        onPress={() => setUnit(d)}
                      >
                        <Text style={[styles.chipText, active && styles.chipTextActive]}>{d}</Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </ScrollView>

              <View style={styles.slotsRow}>
                <Text style={[styles.label, { flex: 1, marginBottom: 0 }]}>
                  {COPY.sheets.slotsNeededLabel}
                </Text>
                <View style={styles.stepper}>
                  <TouchableOpacity
                    style={styles.stepBtn}
                    onPress={() => setSlotsNeeded((n) => Math.max(1, n - 1))}
                    accessibilityLabel="Decrease slots needed"
                  >
                    <Ionicons name="remove" size={18} color="#2563EB" />
                  </TouchableOpacity>
                  <Text style={styles.stepValue}>{slotsNeeded}</Text>
                  <TouchableOpacity
                    style={styles.stepBtn}
                    onPress={() => setSlotsNeeded((n) => Math.min(12, n + 1))}
                    accessibilityLabel="Increase slots needed"
                  >
                    <Ionicons name="add" size={18} color="#2563EB" />
                  </TouchableOpacity>
                </View>
              </View>

              <Text style={styles.label}>{COPY.sheets.assignMemberLabel}</Text>
              <View style={{ gap: 8 }}>
                {assignableMembers.map((member) => {
                  const active = selectedMemberId === member.id;
                  const idBadge = formatEmployeeIdBadge(member);
                  const detailsLine = formatEmployeeDetailsLine(member);
                  const avail = getMemberAvailabilityStatus(
                    {
                      teamId: activeOrgId || (!user ? teamId : undefined),
                      userId: member.userId || member.id,
                      invitedEmail: member.email,
                      staffName: member.name,
                    },
                    shift.startTime,
                    employeeAvailabilityByKey
                  );
                  return (
                    <TouchableOpacity
                      key={member.id}
                      style={[styles.memberRow, active && styles.memberRowActive]}
                      onPress={() => setSelectedMemberId(member.id)}
                    >
                      <View style={{ flex: 1 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                          <Text style={[styles.memberName, active && { color: '#1D4ED8' }]}>
                            {member.name}
                          </Text>
                          {Boolean(idBadge) && (
                            <View style={{ backgroundColor: '#EFF6FF', borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 }}>
                              <Text style={{ fontSize: 10, fontWeight: '700', color: '#1D4ED8' }}>{idBadge}</Text>
                            </View>
                          )}
                        </View>
                        <Text style={styles.memberMeta}>
                          {detailsLine ? `${detailsLine} · ` : ''}{avail.label}
                        </Text>
                      </View>
                      {active && <Ionicons name="checkmark-circle" size={20} color="#2563EB" />}
                    </TouchableOpacity>
                  );
                })}

                <TouchableOpacity
                  style={[styles.memberRow, isOpen && styles.memberRowActive]}
                  onPress={() => setSelectedMemberId('OPEN')}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.memberName, isOpen && { color: '#1D4ED8' }]}>
                      {COPY.sheets.makeOpenOption}
                    </Text>
                    <Text style={styles.memberMeta}>Unassigned open shift slot</Text>
                  </View>
                  {isOpen && <Ionicons name="checkmark-circle" size={20} color="#2563EB" />}
                </TouchableOpacity>
              </View>

              <Text style={[styles.label, { marginTop: 14 }]}>{COPY.sheets.notesLabel}</Text>
              <TextInput
                style={[styles.input, { minHeight: 70, textAlignVertical: 'top' }]}
                value={notes}
                onChangeText={setNotes}
                multiline
                placeholder={COPY.sheets.notesPlaceholder}
                placeholderTextColor="#64748B"
              />

              <TouchableOpacity
                style={[styles.submitBtn, saving && { opacity: 0.7 }]}
                onPress={handleSave}
                disabled={saving}
              >
                <Text style={styles.submitBtnText}>
                  {saving ? 'Saving...' : COPY.sheets.reassignBtn}
                </Text>
              </TouchableOpacity>
            </ScrollView>
          </View>
        </View>
      </KeyboardSafeView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 20,
  },
  handle: {
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#CBD5E1',
    alignSelf: 'center',
    marginBottom: 12,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 12,
  },
  sheetTitle: { fontSize: 19, fontWeight: '800', color: '#0F172A' },
  sheetSub: { fontSize: 12, color: '#475569', marginTop: 2 },
  deleteIconBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#FEF2F2',
    justifyContent: 'center',
    alignItems: 'center',
  },
  closeBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#F1F5F9',
    justifyContent: 'center',
    alignItems: 'center',
  },
  coverageCard: {
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 14,
    padding: 12,
    marginBottom: 8,
  },
  coverageTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  dayNightBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
  },
  dayNightText: { fontSize: 11, fontWeight: '700', color: '#1E3A8A' },
  statusChip: { paddingHorizontal: 9, paddingVertical: 4, borderRadius: 8 },
  openChip: { backgroundColor: '#FEF3C7' },
  fullChip: { backgroundColor: '#ECFDF5' },
  statusChipText: { fontSize: 11, fontWeight: '800' },
  openChipText: { color: '#92400E' },
  fullChipText: { color: '#065F46' },
  coverageLabel: { fontSize: 12, fontWeight: '700', color: '#334155', marginTop: 8, marginBottom: 6 },
  barTrack: { height: 7, backgroundColor: '#E2E8F0', borderRadius: 4, overflow: 'hidden' },
  barFill: { height: 7, backgroundColor: '#2563EB', borderRadius: 4 },
  label: { fontSize: 13, fontWeight: '700', color: '#1E293B', marginTop: 12, marginBottom: 6 },
  input: {
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 11,
    fontSize: 14,
    color: '#0F172A',
    minHeight: 46,
  },
  chipRow: { flexDirection: 'row', gap: 8 },
  chip: {
    minHeight: 40,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    backgroundColor: '#F8FAFF',
    justifyContent: 'center',
  },
  chipActive: { borderColor: '#2563EB', backgroundColor: '#EFF6FF' },
  chipText: { fontSize: 12, fontWeight: '600', color: '#475569' },
  chipTextActive: { color: '#1D4ED8', fontWeight: '800' },
  slotsRow: { flexDirection: 'row', alignItems: 'center', marginTop: 12 },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  stepBtn: {
    width: 44,
    height: 44,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#BFDBFE',
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  stepValue: { fontSize: 16, fontWeight: '800', color: '#0F172A', minWidth: 22, textAlign: 'center' },
  memberRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 52,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    backgroundColor: '#F8FAFF',
  },
  memberRowActive: { borderColor: '#2563EB', backgroundColor: '#EFF6FF' },
  memberName: { fontSize: 13, fontWeight: '700', color: '#0F172A' },
  memberMeta: { fontSize: 11, color: '#64748B', marginTop: 2 },
  submitBtn: {
    marginTop: 18,
    minHeight: 50,
    borderRadius: 14,
    backgroundColor: '#2563EB',
    justifyContent: 'center',
    alignItems: 'center',
  },
  submitBtnText: { color: '#FFFFFF', fontSize: 15, fontWeight: '800' },
});
