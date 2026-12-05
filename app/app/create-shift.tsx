import React, { useState, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  TextInput,
  Alert,
  Platform,
  KeyboardAvoidingView,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { isActiveOrgManager, useAuthStore } from '../store/auth';
import {
  useScheduleStore,
  detectLocalShiftConflicts,
  getMemberAvailabilityStatus,
  activeDepartmentNames,
  formatEmployeeIdBadge,
  formatEmployeeDetailsLine,
} from '../store/schedule';
import { FieldError, FormErrorBanner } from '../components/FieldError';
import { KeyboardSafeView } from '../components/KeyboardSafeView';
import { OrgRolePicker } from '../components/OrgRolePicker';
import { ResponsiveContainer } from '../components/ResponsiveLayout';
import { validateRequiredText } from '../utils/validation';

const DAYS_OF_WEEK = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export default function CreateShiftScreen() {
  const router = useRouter();
  const { editId } = useLocalSearchParams<{ editId?: string }>();
  const { user, accessToken } = useAuthStore();
  const {
    teamId,
    shifts,
    departmentItems,
    selectedBranch,
    teamMembers,
    leaveRequests,
    employeeAvailabilityByKey,
    createShiftRotation,
    updateShiftRotation,
    deleteShiftRotation,
  } = useScheduleStore();

  const activeOrgId = (user?.teamId || '').trim();
  const isAuthenticatedUser = Boolean(user && accessToken && !accessToken.startsWith('demo_'));
  const hasManagerAccess = !isAuthenticatedUser || isActiveOrgManager(user, activeOrgId);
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

  const existingShift = editId ? shifts.find((s) => s.id === editId) : undefined;
  const assignableMembers = teamMembers.filter((m) => m.membershipStatus !== 'REJECTED');
  const activeMembers = teamMembers.filter((m) => m.membershipStatus === 'ACTIVE');

  const todayJsDay = new Date().getDay();
  const initialDayIdx = todayJsDay === 0 ? 6 : todayJsDay - 1;

  const [roleTitle, setRoleTitle] = useState(existingShift?.roleRequired || '');
  const [branch, setBranch] = useState(
    existingShift?.branch ||
      (selectedBranch !== 'ALL' && orgBranches.includes(selectedBranch)
        ? selectedBranch
        : orgBranches[0] || '')
  );
  const [department, setDepartment] = useState(
    existingShift?.department || orgDepts[0] || ''
  );
  const [location, setLocation] = useState(
    existingShift?.location || orgLocations[0] || ''
  );
  const [selectedDayIdx, setSelectedDayIdx] = useState<number>(initialDayIdx);
  const initialSelectedMemberId = useMemo(() => {
    if (existingShift) {
      if (existingShift.status === 'OPEN') return 'OPEN';
      if (existingShift.assignedUserId) {
        const byId = assignableMembers.find(
          (m) => m.id === existingShift.assignedUserId || m.userId === existingShift.assignedUserId
        );
        if (byId) return byId.id;
      }
      if (existingShift.invitedEmail) {
        const byEmail = assignableMembers.find(
          (m) => m.email.toLowerCase() === existingShift.invitedEmail!.toLowerCase()
        );
        if (byEmail) return byEmail.id;
      }
      return 'OPEN';
    }
    return activeMembers[0]?.id || assignableMembers[0]?.id || 'OPEN';
  }, [existingShift?.id]);
  const [selectedMemberId, setSelectedMemberId] = useState<string>(initialSelectedMemberId);
  const selectedMemberObj = useMemo(
    () => (selectedMemberId !== 'OPEN' ? assignableMembers.find((m) => m.id === selectedMemberId) : undefined),
    [selectedMemberId, assignableMembers]
  );
  const [rotationPattern] = useState(existingShift?.rotationPattern || '4-On 4-Off Rotation');
  const [shiftTimePreset, setShiftTimePreset] = useState<'MORNING' | 'EVENING' | 'NIGHT'>('MORNING');
  const [notes, setNotes] = useState(existingShift?.notes || '');
  const [roleError, setRoleError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const computedWindow = useMemo(() => {
    const today = new Date();
    const curJsDay = today.getDay();
    const diffToMonday = today.getDate() - curJsDay + (curJsDay === 0 ? -6 : 1);
    const targetDate = new Date(today.setDate(diffToMonday + selectedDayIdx));

    let startHour = 7;
    let endHour = 15;
    if (shiftTimePreset === 'EVENING') {
      startHour = 15;
      endHour = 23;
    } else if (shiftTimePreset === 'NIGHT') {
      startHour = 23;
      endHour = 7;
    }
    const start = new Date(targetDate);
    start.setHours(startHour, 0, 0, 0);
    const end = new Date(targetDate);
    end.setHours(endHour, 0, 0, 0);
    if (endHour <= startHour) {
      end.setDate(end.getDate() + 1);
    }
    return { startIso: start.toISOString(), endIso: end.toISOString() };
  }, [selectedDayIdx, shiftTimePreset]);

  // Real-Time Conflict, Fatigue, Overtime, Leave & Weekly Availability check
  const conflictAlerts = useMemo(
    () =>
      detectLocalShiftConflicts(
        {
          id: existingShift?.id,
          teamId: currentOrgId,
          assignedUserId: selectedMemberObj?.userId || selectedMemberObj?.id,
          invitedEmail: selectedMemberObj?.email,
          assignedStaffName: selectedMemberObj?.name || 'Unassigned (Open)',
          startTime: existingShift?.startTime || computedWindow.startIso,
          endTime: existingShift?.endTime || computedWindow.endIso,
        },
        shifts,
        leaveRequests,
        employeeAvailabilityByKey
      ),
    [selectedMemberObj, currentOrgId, computedWindow, existingShift, shifts, leaveRequests, employeeAvailabilityByKey]
  );

  const handleSave = async () => {
    const errMsg = validateRequiredText(roleTitle, 'Role required', 2);
    if (errMsg) {
      setRoleError(errMsg);
      setFormError('Please fill in the required role title before publishing.');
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

    const saveNow = async () => {
      try {
        if (existingShift) {
          await updateShiftRotation(
            existingShift.id,
            {
              teamId: existingShift.teamId || user?.teamId,
              roleRequired: roleTitle.trim(),
              department,
              ...(branch.trim() ? { branch: branch.trim() } : {}),
              ...(location.trim() ? { location: location.trim() } : {}),
              assignedStaffName: isOpen ? 'Unassigned (Open)' : selectedMemberObj.name,
              assignedUserId: isOpen ? undefined : (selectedMemberObj.userId || selectedMemberObj.id),
              assignedMembershipId: isOpen ? undefined : selectedMemberObj.membershipId,
              rotaEmployeeId: isOpen ? undefined : selectedMemberObj.rotaEmployeeId,
              companyStaffId: isOpen ? null : (selectedMemberObj.companyStaffId ?? null),
              invitedEmail: isOpen ? undefined : selectedMemberObj.email,
              rotationPattern,
              status: isOpen ? 'OPEN' : 'PUBLISHED',
              notes: notes.trim() || existingShift.notes,
              isMyShift: isMe,
            },
            accessToken || undefined
          );
          Alert.alert('Shift Updated', `"${roleTitle}" has been updated and reassigned.`, [
            { text: 'OK', onPress: () => router.back() },
          ]);
          return;
        }

        await createShiftRotation(
          {
            teamId: activeOrgId || undefined,
            teamName: user?.teamName,
            roleRequired: roleTitle.trim(),
            department: department.trim() || 'General',
            ...(branch.trim() ? { branch: branch.trim() } : {}),
            ...(location.trim() ? { location: location.trim() } : {}),
            startTime: computedWindow.startIso,
            endTime: computedWindow.endIso,
            assignedStaffName: isOpen ? 'Unassigned (Open)' : selectedMemberObj.name,
            assignedUserId: isOpen ? undefined : (selectedMemberObj.userId || selectedMemberObj.id),
            assignedMembershipId: isOpen ? undefined : selectedMemberObj.membershipId,
            rotaEmployeeId: isOpen ? undefined : selectedMemberObj.rotaEmployeeId,
            companyStaffId: isOpen ? null : (selectedMemberObj.companyStaffId ?? null),
            assignedStaffRole: isMe ? 'Organization admin' : 'Team Member',
            invitedEmail: isOpen ? undefined : selectedMemberObj.email,
            rotationPattern,
            status: isOpen ? 'OPEN' : 'PUBLISHED',
            notes: notes.trim() || 'Shift handover notes at workstation.',
            isMyShift: isMe,
          },
          accessToken || undefined
        );

        Alert.alert('Shift Published', `"${roleTitle}" rotation is now live on your team schedule.`, [
          { text: 'OK', onPress: () => router.back() },
        ]);
      } catch (err: any) {
        setFormError(err.message);
        Alert.alert('Could Not Publish Shift', err.message);
      }
    };

    if (conflictAlerts.length > 0) {
      Alert.alert(
        'Schedule Conflict / Availability Alert',
        conflictAlerts.map((a) => `• ${a.message}`).join('\n'),
        [
          { text: 'Adjust Shift', style: 'cancel' },
          { text: 'Publish Anyway', style: 'destructive', onPress: saveNow },
        ]
      );
      return;
    }

    await saveNow();
  };

  const handleDelete = () => {
    if (!existingShift) return;
    Alert.alert('Remove Shift?', `Are you sure you want to delete "${existingShift.roleRequired}"?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          try {
            await deleteShiftRotation(existingShift.id, accessToken || undefined);
            router.back();
          } catch (err: any) {
            Alert.alert('Read-Only Workspace', err.message);
          }
        },
      },
    ]);
  };

  if (!hasManagerAccess) {
    return (
      <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
        <View style={{ flex: 1, justifyContent: 'center', padding: 24, gap: 12 }}>
          <Text style={{ fontSize: 18, fontWeight: '800', color: '#0F172A' }}>
            Manager or Owner Access Required
          </Text>
          <Text style={{ fontSize: 14, color: '#475569', lineHeight: 20 }}>
            You need active Manager or Owner access for the selected organisation to create or edit shifts.
          </Text>
          <TouchableOpacity
            style={{
              alignSelf: 'flex-start',
              backgroundColor: '#2563EB',
              paddingHorizontal: 16,
              paddingVertical: 10,
              borderRadius: 10,
            }}
            onPress={() => router.back()}
          >
            <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>Go Back</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
      <KeyboardSafeView>
        <View style={styles.topBar}>
          <TouchableOpacity onPress={() => router.back()} style={styles.backButton} hitSlop={8}>
            <Ionicons name="arrow-back" size={20} color="#0F172A" />
          </TouchableOpacity>
          <View style={{ flex: 1, marginLeft: 12 }}>
            <Text style={styles.topBarTitle}>
              {existingShift ? 'Modify & Reassign Shift' : 'Schedule Shift Rotation'}
            </Text>
            <Text style={styles.topBarSubtitle}>Live Team Availability & Conflict Checks</Text>
          </View>
          {existingShift && (
            <TouchableOpacity onPress={handleDelete} style={styles.deleteBtn} hitSlop={8}>
              <Ionicons name="trash-outline" size={18} color="#DC2626" />
            </TouchableOpacity>
          )}
        </View>

        <ScrollView
          style={styles.container}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: 160 }]}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
        >
          <ResponsiveContainer variant="form" padded={false}>
          {/* Role Title */}
          <View style={styles.formSection}>
            <FormErrorBanner message={formError} />
            <Text style={styles.inputLabel}>Role Required *</Text>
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
          </View>

          {/* Day & Shift Window (Evaluates Availability live!) */}
          <View style={styles.formSection}>
            <Text style={styles.inputLabel}>Shift Day & Window</Text>
            <View style={styles.dayRibbon}>
              {DAYS_OF_WEEK.map((dayName, idx) => (
                <TouchableOpacity
                  key={dayName}
                  style={[styles.dayPill, selectedDayIdx === idx && styles.dayPillSelected]}
                  onPress={() => setSelectedDayIdx(idx)}
                >
                  <Text style={[styles.dayPillText, selectedDayIdx === idx && styles.dayPillTextSelected]}>
                    {dayName}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <View style={styles.presetHourRow}>
              <TouchableOpacity
                style={[styles.hourBox, shiftTimePreset === 'MORNING' && styles.hourBoxSelected]}
                onPress={() => setShiftTimePreset('MORNING')}
              >
                <Text style={[styles.hourTitle, shiftTimePreset === 'MORNING' && styles.hourTextSelected]}>
                  Morning
                </Text>
                <Text style={styles.hourTime}>07:00 - 15:00</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.hourBox, shiftTimePreset === 'EVENING' && styles.hourBoxSelected]}
                onPress={() => setShiftTimePreset('EVENING')}
              >
                <Text style={[styles.hourTitle, shiftTimePreset === 'EVENING' && styles.hourTextSelected]}>
                  Evening
                </Text>
                <Text style={styles.hourTime}>15:00 - 23:00</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.hourBox, shiftTimePreset === 'NIGHT' && styles.hourBoxSelected]}
                onPress={() => setShiftTimePreset('NIGHT')}
              >
                <Text style={[styles.hourTitle, shiftTimePreset === 'NIGHT' && styles.hourTextSelected]}>
                  Night
                </Text>
                <Text style={styles.hourTime}>23:00 - 07:00</Text>
              </TouchableOpacity>
            </View>
          </View>

          {/* Assign / Reassign Active Staff with Live Availability Badges */}
          <View style={styles.formSection}>
            <Text style={styles.inputLabel}>Assign Team Member (With Live Availability)</Text>
            <View style={{ gap: 8 }}>
              {assignableMembers.map((member) => {
                const selected = selectedMemberId === member.id;
                const idBadge = formatEmployeeIdBadge(member);
                const detailsLine = formatEmployeeDetailsLine(member);
                const avail = getMemberAvailabilityStatus(
                  {
                    teamId: currentOrgId,
                    userId: member.userId || member.id,
                    invitedEmail: member.email,
                    staffName: member.name,
                  },
                  existingShift?.startTime || computedWindow.startIso,
                  employeeAvailabilityByKey
                );
                return (
                  <TouchableOpacity
                    key={member.id}
                    style={[styles.staffOptionRow, selected && styles.staffOptionRowSelected]}
                    onPress={() => setSelectedMemberId(member.id)}
                  >
                    <View style={{ flex: 1 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                        <Text style={[styles.gridOptionText, selected && styles.gridOptionTextSelected]}>
                          {member.name}
                        </Text>
                        {Boolean(idBadge) && (
                          <View style={{ backgroundColor: '#EFF6FF', borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 }}>
                            <Text style={{ fontSize: 10, fontWeight: '700', color: '#1D4ED8' }}>{idBadge}</Text>
                          </View>
                        )}
                      </View>
                      <Text style={{ fontSize: 11, color: member.membershipStatus === 'PENDING' ? '#D97706' : '#64748B', marginTop: 2 }}>
                        {detailsLine}
                      </Text>
                    </View>

                    <View
                      style={[
                        styles.availBadge,
                        avail.tone === 'OFF'
                          ? { backgroundColor: '#FEF2F2' }
                          : avail.tone === 'WARN'
                          ? { backgroundColor: '#FFFBEB' }
                          : { backgroundColor: '#ECFDF5' },
                      ]}
                    >
                      <View
                        style={[
                          styles.availDot,
                          avail.tone === 'OFF'
                            ? { backgroundColor: '#DC2626' }
                            : avail.tone === 'WARN'
                            ? { backgroundColor: '#D97706' }
                            : { backgroundColor: '#059669' },
                        ]}
                      />
                      <Text
                        style={[
                          styles.availText,
                          avail.tone === 'OFF'
                            ? { color: '#DC2626' }
                            : avail.tone === 'WARN'
                            ? { color: '#B45309' }
                            : { color: '#059669' },
                        ]}
                      >
                        {avail.label}
                      </Text>
                    </View>
                  </TouchableOpacity>
                );
              })}
              <TouchableOpacity
                style={[
                  styles.gridOption,
                  selectedMemberId === 'OPEN' && styles.gridOptionSelected,
                ]}
                onPress={() => setSelectedMemberId('OPEN')}
              >
                <Text
                  style={[
                    styles.gridOptionText,
                    selectedMemberId === 'OPEN' && styles.gridOptionTextSelected,
                  ]}
                >
                  Leave Open for Team Pickup
                </Text>
              </TouchableOpacity>
            </View>
          </View>

          {/* Branch, Department & Location (Multi-Branch Shift Scoping) */}
          {orgBranches.length > 0 && (
            <View style={styles.formSection}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: 8 }}>
                <Text style={styles.inputLabel}>Branch *</Text>
                <TouchableOpacity onPress={() => router.push('/org-config?tab=branches')}>
                  <Text style={{ fontSize: 11, fontWeight: '700', color: '#2563EB' }}>+ Manage</Text>
                </TouchableOpacity>
              </View>
              <View style={styles.optionGrid}>
                {orgBranches.map((b) => (
                  <TouchableOpacity
                    key={b}
                    style={[styles.gridOption, branch === b && styles.gridOptionSelected]}
                    onPress={() => setBranch(b)}
                  >
                    <Text style={[styles.gridOptionText, branch === b && styles.gridOptionTextSelected]}>
                      {b}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
          )}

          <View style={styles.formSection}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: 8 }}>
              <Text style={styles.inputLabel}>Department</Text>
              <TouchableOpacity onPress={() => router.push('/org-config?tab=departments')}>
                <Text style={{ fontSize: 11, fontWeight: '700', color: '#2563EB' }}>+ Manage</Text>
              </TouchableOpacity>
            </View>
            <View style={styles.optionGrid}>
              {orgDepts.length === 0 ? (
                <Text style={{ fontSize: 12, color: '#64748B' }}>
                  No departments added yet — shift defaults to General.
                </Text>
              ) : (
                orgDepts.map((dept) => (
                  <TouchableOpacity
                    key={dept}
                    style={[styles.gridOption, department === dept && styles.gridOptionSelected]}
                    onPress={() => setDepartment(dept)}
                  >
                    <Text style={[styles.gridOptionText, department === dept && styles.gridOptionTextSelected]}>
                      {dept}
                    </Text>
                  </TouchableOpacity>
                ))
              )}
            </View>
          </View>

          {orgLocations.length > 0 && (
            <View style={styles.formSection}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: 8 }}>
                <Text style={styles.inputLabel}>Location (Optional)</Text>
                <TouchableOpacity onPress={() => router.push('/org-config?tab=locations')}>
                  <Text style={{ fontSize: 11, fontWeight: '700', color: '#2563EB' }}>+ Manage</Text>
                </TouchableOpacity>
              </View>
              <View style={styles.optionGrid}>
                {orgLocations.map((loc) => (
                  <TouchableOpacity
                    key={loc}
                    style={[styles.gridOption, location === loc && styles.gridOptionSelected]}
                    onPress={() => setLocation(location === loc ? '' : loc)}
                  >
                    <Text style={[styles.gridOptionText, location === loc && styles.gridOptionTextSelected]}>
                      {loc}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
          )}

          {/* Real-Time Conflict, Fatigue & Availability Warnings */}
          {conflictAlerts.length > 0 && (
            <View style={styles.conflictBox}>
              <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 6 }}>
                <Ionicons name="warning" size={17} color="#B45309" style={{ marginRight: 6 }} />
                <Text style={styles.conflictTitle}>Compliance & Availability Warnings</Text>
              </View>
              {conflictAlerts.map((alert, i) => (
                <Text key={i} style={styles.conflictLine}>
                  • [{alert.type}] {alert.message}
                </Text>
              ))}
            </View>
          )}

          {/* Notes */}
          <View style={styles.formSection}>
            <Text style={styles.inputLabel}>Shift Notes (Optional)</Text>
            <TextInput
              style={[styles.textInput, { height: 75, textAlignVertical: 'top' }]}
              placeholder="Handover instructions or unit checklist..."
              placeholderTextColor="#94A3B8"
              value={notes}
              onChangeText={setNotes}
              multiline
            />
          </View>

          <TouchableOpacity style={styles.primaryPublishBtn} onPress={handleSave}>
            <Ionicons name="checkmark-circle" size={18} color="#FFFFFF" style={{ marginRight: 6 }} />
            <Text style={styles.primaryPublishBtnText}>
              {existingShift ? 'Save Shift Changes' : 'Publish Shift Rotation'}
            </Text>
          </TouchableOpacity>
          </ResponsiveContainer>
        </ScrollView>
      </KeyboardSafeView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: '#F0F4FF' },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderColor: '#DBEAFE',
  },
  backButton: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  topBarTitle: { fontSize: 17, fontWeight: '800', color: '#0F172A' },
  topBarSubtitle: { fontSize: 12, color: '#64748B', marginTop: 1 },
  deleteBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: '#FEF2F2',
    justifyContent: 'center',
    alignItems: 'center',
  },
  container: { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 40 },
  formSection: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 16,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    marginBottom: 14,
  },
  inputLabel: { fontSize: 13, fontWeight: '700', color: '#1E293B', marginBottom: 8 },
  textInput: {
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 11,
    fontSize: 14,
    color: '#0F172A',
  },
  presetChipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 },
  presetChip: { backgroundColor: '#EFF6FF', paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8 },
  presetChipText: { fontSize: 11, fontWeight: '700', color: '#2563EB' },
  dayRibbon: { flexDirection: 'row', gap: 5, marginBottom: 10 },
  dayPill: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    alignItems: 'center',
  },
  dayPillSelected: { backgroundColor: '#2563EB', borderColor: '#2563EB' },
  dayPillText: { fontSize: 11, fontWeight: '700', color: '#475569' },
  dayPillTextSelected: { color: '#FFFFFF' },
  optionGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  staffOptionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 11,
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 12,
  },
  staffOptionRowSelected: { backgroundColor: '#EFF6FF', borderColor: '#2563EB' },
  availBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    gap: 5,
  },
  availDot: { width: 6, height: 6, borderRadius: 3 },
  availText: { fontSize: 10, fontWeight: '800' },
  gridOption: {
    paddingHorizontal: 12,
    paddingVertical: 9,
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 10,
  },
  gridOptionSelected: { backgroundColor: '#EFF6FF', borderColor: '#2563EB' },
  gridOptionText: { fontSize: 12, color: '#334155', fontWeight: '700' },
  gridOptionTextSelected: { color: '#2563EB', fontWeight: '800' },
  presetHourRow: { flexDirection: 'row', gap: 8 },
  hourBox: {
    flex: 1,
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 12,
    padding: 12,
    alignItems: 'center',
  },
  hourBoxSelected: { backgroundColor: '#EFF6FF', borderColor: '#2563EB' },
  hourTitle: { fontSize: 13, fontWeight: '800', color: '#475569', marginBottom: 3 },
  hourTextSelected: { color: '#2563EB' },
  hourTime: { fontSize: 11, color: '#64748B' },
  conflictBox: {
    backgroundColor: '#FFFBEB',
    borderWidth: 1.5,
    borderColor: '#FDE68A',
    borderRadius: 16,
    padding: 14,
    marginBottom: 14,
  },
  conflictTitle: { fontSize: 13, fontWeight: '800', color: '#92400E' },
  conflictLine: { fontSize: 12, color: '#B45309', lineHeight: 18 },
  primaryPublishBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#2563EB',
    paddingVertical: 15,
    borderRadius: 14,
    marginTop: 8,
  },
  primaryPublishBtnText: { color: '#FFFFFF', fontSize: 15, fontWeight: '800' },
});
