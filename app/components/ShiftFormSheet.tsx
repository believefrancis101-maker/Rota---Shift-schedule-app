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
import { FieldError, FormErrorBanner } from './FieldError';
import { OrgRolePicker } from './OrgRolePicker';
import { useAuthStore } from '../store/auth';
import {
  useScheduleStore,
  detectLocalShiftConflicts,
  getMemberAvailabilityStatus,
  activeDepartmentNames,
  formatEmployeeIdBadge,
  formatEmployeeDetailsLine,
} from '../store/schedule';
import { COPY } from '../constants/copy';
import { validateRequiredText } from '../utils/validation';
import { useResponsiveLayout } from '../utils/responsive';

const DAYS_OF_WEEK = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

interface ShiftFormSheetProps {
  visible: boolean;
  onClose: () => void;
  initialDepartment?: string;
  initialDayIndex?: number;
  weekStartIso?: string;
  initialMemberId?: string;
  initialStatus?: 'DRAFT' | 'PUBLISHED';
}

/**
 * Slide-up bottom sheet for creating a new shift, prefilled with the active Unit, Week & Day filter.
 */
export function ShiftFormSheet({
  visible,
  onClose,
  initialDepartment,
  initialDayIndex,
  weekStartIso,
  initialMemberId,
  initialStatus = 'PUBLISHED',
}: ShiftFormSheetProps) {
  const layout = useResponsiveLayout();
  const { user, accessToken } = useAuthStore();
  const {
    teamId,
    shifts,
    departmentItems,
    orgRoles,
    shiftTemplates,
    teamMembers,
    leaveRequests,
    employeeAvailabilityByKey,
    selectedDepartment,
    selectedBranch,
    selectedDayIndex,
    createShiftRotation,
  } = useScheduleStore();

  const activeOrgId = (user?.teamId || '').trim();
  const currentOrgId = activeOrgId || (!user ? teamId : '') || 'org-local';
  const orgBranches = useMemo(
    () => activeDepartmentNames(departmentItems, currentOrgId, 'Branches'),
    [departmentItems, currentOrgId]
  );
  const orgDepts = useMemo(
    () => activeDepartmentNames(departmentItems, currentOrgId, 'Departments'),
    [departmentItems, currentOrgId]
  );
  const orgLocations = useMemo(
    () => activeDepartmentNames(departmentItems, currentOrgId, 'Locations'),
    [departmentItems, currentOrgId]
  );

  const activeOrgRoles = useMemo(
    () =>
      orgRoles
        .filter((r) => !r.archived && (!r.orgId || r.orgId === currentOrgId))
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [orgRoles, currentOrgId]
  );

  const activeShiftTemplates = useMemo(
    () =>
      shiftTemplates
        .filter((t) => !t.archived && (!t.orgId || t.orgId === currentOrgId))
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [shiftTemplates, currentOrgId]
  );

  const assignableMembers = useMemo(
    () => teamMembers.filter((m) => m.membershipStatus !== 'REJECTED'),
    [teamMembers]
  );

  const [roleTitle, setRoleTitle] = useState('');
  const [branch, setBranch] = useState(orgBranches[0] || '');
  const [unit, setUnit] = useState(orgDepts[0] || '');
  const [location, setLocation] = useState(orgLocations[0] || '');
  const [dayIdx, setDayIdx] = useState(selectedDayIndex);
  const [windowPreset, setWindowPreset] = useState<'MORNING' | 'EVENING' | 'NIGHT'>('MORNING');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [selectedMemberId, setSelectedMemberId] = useState<string>('OPEN');
  const [saveAsDraft, setSaveAsDraft] = useState(initialStatus === 'DRAFT');
  const [slotsNeeded, setSlotsNeeded] = useState(1);
  const [notes, setNotes] = useState('');
  const [roleError, setRoleError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Prefill Branch, Department, Location & Day every time the sheet opens
  useEffect(() => {
    if (!visible) return;
    const preferredBranch = selectedBranch;
    const resolvedBranch =
      preferredBranch && preferredBranch !== 'ALL' && orgBranches.includes(preferredBranch)
        ? preferredBranch
        : orgBranches[0] || '';
    const preferredUnit = initialDepartment || selectedDepartment;
    const resolvedUnit =
      preferredUnit && preferredUnit !== 'ALL' && orgDepts.includes(preferredUnit)
        ? preferredUnit
        : orgDepts[0] || '';

    const activeFirst = assignableMembers.find((m) => m.membershipStatus === 'ACTIVE');
    setRoleTitle(activeOrgRoles[0]?.name || '');
    setBranch(resolvedBranch);
    setUnit(resolvedUnit);
    setLocation(orgLocations[0] || '');
    setDayIdx(typeof initialDayIndex === 'number' ? initialDayIndex : selectedDayIndex);
    setSelectedTemplateId(activeShiftTemplates[0]?.id || null);
    setWindowPreset('MORNING');
    setSelectedMemberId(initialMemberId || activeFirst?.id || 'OPEN');
    setSaveAsDraft(initialStatus === 'DRAFT');
    setSlotsNeeded(1);
    setNotes('');
    setRoleError(null);
    setFormError(null);
  }, [visible, initialDepartment, initialDayIndex, initialMemberId, initialStatus, selectedDepartment, selectedBranch, selectedDayIndex, orgBranches, orgDepts, orgLocations]);

  const computedWindow = useMemo(() => {
    let baseDate: Date;
    if (weekStartIso && /^\d{4}-\d{2}-\d{2}$/.test(weekStartIso)) {
      const [wy, wm, wd] = weekStartIso.split('-').map(Number);
      baseDate = new Date(wy, (wm || 1) - 1, (wd || 1) + dayIdx);
    } else {
      const now = new Date();
      const curJsDay = now.getDay();
      const diffToMonday = now.getDate() - curJsDay + (curJsDay === 0 ? -6 : 1);
      baseDate = new Date(now.getFullYear(), now.getMonth(), diffToMonday + dayIdx);
    }

    let startHour = 7;
    let startMin = 0;
    let endHour = 15;
    let endMin = 0;
    const chosenTpl = selectedTemplateId
      ? activeShiftTemplates.find((t) => t.id === selectedTemplateId)
      : undefined;

    if (chosenTpl) {
      const [sh, sm] = chosenTpl.startTime.split(':').map(Number);
      const [eh, em] = chosenTpl.endTime.split(':').map(Number);
      if (!isNaN(sh)) startHour = sh;
      if (!isNaN(sm)) startMin = sm;
      if (!isNaN(eh)) endHour = eh;
      if (!isNaN(em)) endMin = em;
    } else if (windowPreset === 'EVENING') {
      startHour = 15;
      endHour = 23;
    } else if (windowPreset === 'NIGHT') {
      startHour = 23;
      endHour = 7;
    }
    const start = new Date(baseDate);
    start.setHours(startHour, startMin, 0, 0);
    const end = new Date(baseDate);
    end.setHours(endHour, endMin, 0, 0);
    if (end.getTime() <= start.getTime()) {
      end.setDate(end.getDate() + 1);
    }
    return { startIso: start.toISOString(), endIso: end.toISOString(), patternName: chosenTpl?.name || 'Standard' };
  }, [dayIdx, windowPreset, selectedTemplateId, activeShiftTemplates]);

  const selectedMemberObj = useMemo(
    () => (selectedMemberId !== 'OPEN' ? assignableMembers.find((m) => m.id === selectedMemberId) : undefined),
    [selectedMemberId, assignableMembers]
  );

  const conflictAlerts = useMemo(
    () =>
      detectLocalShiftConflicts(
        {
          teamId: currentOrgId,
          assignedUserId: selectedMemberObj?.userId || selectedMemberObj?.id,
          invitedEmail: selectedMemberObj?.email,
          assignedStaffName: selectedMemberObj?.name || COPY.schedule.unassignedSlot,
          startTime: computedWindow.startIso,
          endTime: computedWindow.endIso,
        },
        shifts,
        leaveRequests,
        employeeAvailabilityByKey
      ),
    [selectedMemberObj, currentOrgId, computedWindow, shifts, leaveRequests, employeeAvailabilityByKey]
  );

  const handleSave = async () => {
    const errMsg = validateRequiredText(roleTitle, COPY.sheets.roleLabel.replace(' *', ''), 2);
    if (errMsg) {
      setRoleError(errMsg);
      setFormError('Please enter a shift role before saving.');
      return;
    }
    setRoleError(null);
    setFormError(null);

    const isOpen = selectedMemberId === 'OPEN' || !selectedMemberObj;
    const isMe = Boolean(
      selectedMemberObj &&
        user?.id &&
        (selectedMemberObj.id === user.id || selectedMemberObj.userId === user.id)
    );

    const executeCreate = async () => {
      setSaving(true);
      try {
        await createShiftRotation(
          {
            teamId: activeOrgId || undefined,
            teamName: user?.teamName,
            roleRequired: roleTitle.trim(),
            department: unit.trim() || 'General',
            ...(branch.trim() ? { branch: branch.trim() } : {}),
            ...(location.trim() ? { location: location.trim() } : {}),
            startTime: computedWindow.startIso,
            endTime: computedWindow.endIso,
            assignedStaffName: isOpen ? COPY.schedule.unassignedSlot : selectedMemberObj.name,
            assignedUserId: isOpen ? undefined : (selectedMemberObj.userId || selectedMemberObj.id),
            assignedMembershipId: isOpen ? undefined : selectedMemberObj.membershipId,
            rotaEmployeeId: isOpen ? undefined : selectedMemberObj.rotaEmployeeId,
            companyStaffId: isOpen ? null : (selectedMemberObj.companyStaffId ?? null),
            assignedStaffRole: isMe ? COPY.brand.orgAdminRole : COPY.brand.teamMemberRole,
            invitedEmail: isOpen ? undefined : selectedMemberObj.email,
            rotationPattern: computedWindow.patternName,
            status: isOpen ? 'OPEN' : saveAsDraft ? 'DRAFT' : 'PUBLISHED',
            notes: notes.trim() || 'Shift handover notes at workstation.',
            isMyShift: isMe,
            slotsNeeded,
            slotsFilled: isOpen ? 0 : 1,
          },
          accessToken || undefined
        );
        onClose();
      } catch (err: any) {
        setFormError(err.message || 'Could not save shift.');
      } finally {
        setSaving(false);
      }
    };

    if (conflictAlerts.length > 0) {
      Alert.alert(
        'Schedule Conflict / Availability Alert',
        conflictAlerts.map((a) => `• ${a.message}`).join('\n'),
        [
          { text: 'Adjust', style: 'cancel' },
          { text: 'Publish Anyway', style: 'destructive', onPress: () => void executeCreate() },
        ]
      );
      return;
    }

    await executeCreate();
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
              <Text style={styles.sheetTitle}>{COPY.sheets.newShiftTitle}</Text>
              <TouchableOpacity
                onPress={onClose}
                style={styles.closeBtn}
                accessibilityRole="button"
                accessibilityLabel="Close new shift sheet"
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
              <FormErrorBanner message={formError} />

              <Text style={styles.label}>{COPY.sheets.roleLabel}</Text>
              <OrgRolePicker
                value={roleTitle}
                onChange={(val) => {
                  setRoleTitle(val);
                  if (roleError) setRoleError(null);
                  if (formError) setFormError(null);
                }}
                placeholder="Select a role"
                error={Boolean(roleError)}
                accessibilityLabel="Select shift role"
              />
              <FieldError message={roleError} />

              {orgBranches.length > 0 && (
                <>
                  <Text style={styles.label}>Branch *</Text>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 4 }}>
                    <View style={styles.chipRow}>
                      {orgBranches.map((b) => {
                        const active = branch === b;
                        return (
                          <TouchableOpacity
                            key={b}
                            style={[styles.chip, active && styles.chipActive]}
                            onPress={() => setBranch(b)}
                          >
                            <Text style={[styles.chipText, active && styles.chipTextActive]}>{b}</Text>
                          </TouchableOpacity>
                        );
                      })}
                    </View>
                  </ScrollView>
                </>
              )}

              <Text style={styles.label}>Department</Text>
              {orgDepts.length === 0 ? (
                <Text style={{ fontSize: 12, color: '#64748B', marginBottom: 4 }}>
                  No departments configured yet — shift will default to General.
                </Text>
              ) : (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 4 }}>
                  <View style={styles.chipRow}>
                    {orgDepts.map((d) => {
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
              )}

              {orgLocations.length > 0 && (
                <>
                  <Text style={styles.label}>Location (Optional)</Text>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 4 }}>
                    <View style={styles.chipRow}>
                      {orgLocations.map((loc) => {
                        const active = location === loc;
                        return (
                          <TouchableOpacity
                            key={loc}
                            style={[styles.chip, active && styles.chipActive]}
                            onPress={() => setLocation(active ? '' : loc)}
                          >
                            <Text style={[styles.chipText, active && styles.chipTextActive]}>{loc}</Text>
                          </TouchableOpacity>
                        );
                      })}
                    </View>
                  </ScrollView>
                </>
              )}

              <Text style={styles.label}>{COPY.sheets.dayLabel}</Text>
              <View style={styles.dayRow}>
                {DAYS_OF_WEEK.map((label, idx) => {
                  const active = dayIdx === idx;
                  return (
                    <TouchableOpacity
                      key={label}
                      style={[styles.dayBtn, active && styles.dayBtnActive]}
                      onPress={() => setDayIdx(idx)}
                    >
                      <Text style={[styles.dayBtnText, active && styles.dayBtnTextActive]}>
                        {label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>

              <Text style={styles.label}>{COPY.sheets.windowLabel}</Text>
              {activeShiftTemplates.length > 0 ? (
                <View style={styles.windowRow}>
                  {activeShiftTemplates.map((tpl) => {
                    const active = selectedTemplateId === tpl.id;
                    const startHr = Number(tpl.startTime.split(':')[0] || 9);
                    const night = startHr >= 19 || startHr < 6;
                    return (
                      <TouchableOpacity
                        key={tpl.id}
                        style={[styles.windowBtn, active && styles.windowBtnActive]}
                        onPress={() => setSelectedTemplateId(tpl.id)}
                      >
                        <Ionicons
                          name={night ? 'moon-outline' : 'sunny-outline'}
                          size={15}
                          color={active ? '#2563EB' : '#475569'}
                        />
                        <Text style={[styles.windowTitle, active && { color: '#1D4ED8' }]} numberOfLines={1}>
                          {tpl.name}
                        </Text>
                        <Text style={styles.windowSub}>
                          {tpl.startTime} - {tpl.endTime}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              ) : (
                <View style={styles.windowRow}>
                  {[
                    { key: 'MORNING' as const, label: 'Day', sub: '07:00 - 15:00', icon: 'sunny-outline' as const },
                    { key: 'EVENING' as const, label: 'Evening', sub: '15:00 - 23:00', icon: 'partly-sunny-outline' as const },
                    { key: 'NIGHT' as const, label: 'Night', sub: '23:00 - 07:00', icon: 'moon-outline' as const },
                  ].map((opt) => {
                    const active = windowPreset === opt.key;
                    return (
                      <TouchableOpacity
                        key={opt.key}
                        style={[styles.windowBtn, active && styles.windowBtnActive]}
                        onPress={() => {
                          setSelectedTemplateId(null);
                          setWindowPreset(opt.key);
                        }}
                      >
                        <Ionicons name={opt.icon} size={15} color={active ? '#2563EB' : '#475569'} />
                        <Text style={[styles.windowTitle, active && { color: '#1D4ED8' }]}>{opt.label}</Text>
                        <Text style={styles.windowSub}>{opt.sub}</Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              )}

              <View style={styles.slotsRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.label}>Shift Status</Text>
                  <Text style={styles.slotsSub}>
                    Save as Draft for Review → Publish, or publish immediately
                  </Text>
                </View>
                <View style={{ flexDirection: 'row', gap: 6 }}>
                  <TouchableOpacity
                    style={[styles.chip, saveAsDraft && styles.chipActive]}
                    onPress={() => setSaveAsDraft(true)}
                  >
                    <Text style={[styles.chipText, saveAsDraft && styles.chipTextActive]}>
                      Draft
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.chip, !saveAsDraft && styles.chipActive]}
                    onPress={() => setSaveAsDraft(false)}
                  >
                    <Text style={[styles.chipText, !saveAsDraft && styles.chipTextActive]}>
                      Publish
                    </Text>
                  </TouchableOpacity>
                </View>
              </View>

              <View style={styles.slotsRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.label}>{COPY.sheets.slotsNeededLabel}</Text>
                  <Text style={styles.slotsSub}>Target team members for this shift</Text>
                </View>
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
                      teamId: currentOrgId,
                      userId: member.userId || member.id,
                      invitedEmail: member.email,
                      staffName: member.name,
                    },
                    computedWindow.startIso,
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
                  style={[
                    styles.memberRow,
                    selectedMemberId === 'OPEN' && styles.memberRowActive,
                  ]}
                  onPress={() => setSelectedMemberId('OPEN')}
                >
                  <View style={{ flex: 1 }}>
                    <Text
                      style={[
                        styles.memberName,
                        selectedMemberId === 'OPEN' && { color: '#1D4ED8' },
                      ]}
                    >
                      {COPY.sheets.makeOpenOption}
                    </Text>
                    <Text style={styles.memberMeta}>Available for open pickup in Schedule</Text>
                  </View>
                  {selectedMemberId === 'OPEN' && (
                    <Ionicons name="checkmark-circle" size={20} color="#2563EB" />
                  )}
                </TouchableOpacity>
              </View>

              {conflictAlerts.length > 0 && (
                <View style={styles.conflictBox}>
                  {conflictAlerts.map((c, idx) => (
                    <Text key={idx} style={styles.conflictText}>
                      • {c.message}
                    </Text>
                  ))}
                </View>
              )}

              <Text style={[styles.label, { marginTop: 14 }]}>{COPY.sheets.notesLabel}</Text>
              <TextInput
                style={[styles.input, { minHeight: 72, textAlignVertical: 'top' }]}
                placeholder={COPY.sheets.notesPlaceholder}
                placeholderTextColor="#64748B"
                multiline
                value={notes}
                onChangeText={setNotes}
              />

              <TouchableOpacity
                style={[styles.submitBtn, saving && { opacity: 0.7 }]}
                onPress={handleSave}
                disabled={saving}
              >
                <Text style={styles.submitBtnText}>
                  {saving ? 'Saving...' : COPY.sheets.publishShiftBtn}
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
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  sheetTitle: { fontSize: 19, fontWeight: '800', color: '#0F172A' },
  closeBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#F1F5F9',
    justifyContent: 'center',
    alignItems: 'center',
  },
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
  inputError: { borderColor: '#DC2626', backgroundColor: '#FEF2F2' },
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
  dayRow: { flexDirection: 'row', gap: 6 },
  dayBtn: {
    flex: 1,
    minHeight: 44,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    backgroundColor: '#F8FAFF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  dayBtnActive: { backgroundColor: '#2563EB', borderColor: '#2563EB' },
  dayBtnText: { fontSize: 12, fontWeight: '700', color: '#475569' },
  dayBtnTextActive: { color: '#FFFFFF' },
  windowRow: { flexDirection: 'row', gap: 8 },
  windowBtn: {
    flex: 1,
    minHeight: 56,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    backgroundColor: '#F8FAFF',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
  },
  windowBtnActive: { borderColor: '#2563EB', backgroundColor: '#EFF6FF' },
  windowTitle: { fontSize: 12, fontWeight: '800', color: '#0F172A', marginTop: 2 },
  windowSub: { fontSize: 10, color: '#64748B', marginTop: 1 },
  slotsRow: { flexDirection: 'row', alignItems: 'center', marginTop: 10 },
  slotsSub: { fontSize: 11, color: '#64748B' },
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
  conflictBox: {
    marginTop: 10,
    backgroundColor: '#FFFBEB',
    borderWidth: 1,
    borderColor: '#FDE68A',
    borderRadius: 10,
    padding: 10,
  },
  conflictText: { fontSize: 12, color: '#92400E', lineHeight: 17 },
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
