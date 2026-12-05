import React, { useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  TextInput,
  Switch,
  Alert,
  ActivityIndicator,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '../store/auth';
import { useScheduleStore, TimeOffRequestItem } from '../store/schedule';
import { FieldError, FormErrorBanner } from '../components/FieldError';
import { KeyboardSafeView } from '../components/KeyboardSafeView';
import { ResponsiveContainer } from '../components/ResponsiveLayout';
import { validateLeaveDateRange } from '../utils/validation';

const LEAVE_TYPES: Array<{ key: TimeOffRequestItem['leaveType']; label: string }> = [
  { key: 'ANNUAL', label: 'Annual Leave' },
  { key: 'SICK', label: 'Sick Leave' },
  { key: 'PERSONAL', label: 'Personal' },
  { key: 'MEDICAL', label: 'Medical' },
  { key: 'UNPAID', label: 'Unpaid' },
  { key: 'OTHER', label: 'Other' },
];

export default function RequestTimeOffScreen() {
  const router = useRouter();
  const { user, accessToken } = useAuthStore();
  const { shifts, teamId, submitTimeOffRequest } = useScheduleStore();

  const [startDate, setStartDate] = useState(
    new Date(Date.now() + 3 * 86400000).toISOString().split('T')[0]
  );
  const [endDate, setEndDate] = useState(
    new Date(Date.now() + 4 * 86400000).toISOString().split('T')[0]
  );
  const [isPartialDay, setIsPartialDay] = useState(false);
  const [startTime, setStartTime] = useState('09:00');
  const [endTime, setEndTime] = useState('13:00');
  const [leaveType, setLeaveType] = useState<TimeOffRequestItem['leaveType']>('ANNUAL');
  const [reason, setReason] = useState('');
  const [explanation, setExplanation] = useState('');
  const [dateErrors, setDateErrors] = useState<{ start?: string | null; end?: string | null }>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const idempKey = useMemo(
    () => `timeoff_req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    []
  );

  // Live preview of conflicting published shifts assigned to the employee
  const activeTeamId = (user?.teamId || '').trim();
  const conflictingShiftsPreview = useMemo(() => {
    const cleanStart = startDate.trim();
    const cleanEnd = endDate.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanStart) || !/^\d{4}-\d{2}-\d{2}$/.test(cleanEnd)) {
      return [];
    }
    return shifts.filter((s) => {
      if (activeTeamId && s.teamId && s.teamId !== activeTeamId) return false;
      const isMine =
        s.isMyShift ||
        (user?.id && s.assignedUserId === user.id) ||
        (user?.name && s.assignedStaffName.toLowerCase() === user.name.toLowerCase());
      if (!isMine || s.status === 'OPEN' || s.status === 'DRAFT') return false;
      const sDate = s.startTime.split('T')[0];
      return sDate >= cleanStart && sDate <= cleanEnd;
    });
  }, [shifts, activeTeamId, user?.id, user?.name, startDate, endDate]);

  const handleSubmit = async () => {
    setFormError(null);
    const { startError, endError } = validateLeaveDateRange(startDate, endDate);
    if (startError || endError) {
      setDateErrors({ start: startError, end: endError });
      setFormError('Please enter valid start and end dates (YYYY-MM-DD).');
      return;
    }
    setDateErrors({});

    if (isPartialDay) {
      const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
      if (!hhmm.test(startTime.trim()) || !hhmm.test(endTime.trim())) {
        setFormError('Partial-day leave requires start and end times in 24-hour HH:MM format.');
        return;
      }
      if (endTime.trim() <= startTime.trim()) {
        setFormError('Partial-day end time must be after start time.');
        return;
      }
    }

    if (reason.trim().length < 2) {
      setFormError('Please provide a reason for your time-off request.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await submitTimeOffRequest(
        {
          startDate: startDate.trim(),
          endDate: endDate.trim(),
          isPartialDay,
          startTime: isPartialDay ? startTime.trim() : null,
          endTime: isPartialDay ? endTime.trim() : null,
          leaveType,
          reason: reason.trim(),
          explanation: explanation.trim() || undefined,
          idempotencyKey: idempKey,
        },
        accessToken || undefined
      );

      const conflictText =
        res.conflictingShifts.length > 0
          ? ` ${res.conflictingShifts.length} published shift(s) fall in this window and will remain assigned until a manager reviews coverage.`
          : '';

      Alert.alert(
        'Time-Off Request Sent',
        `Submitted for manager approval.${conflictText}`,
        [{ text: 'View My Requests', onPress: () => router.replace('/my-requests') }]
      );
    } catch (err: any) {
      setFormError(err.message || 'Could not submit time-off request.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
      <KeyboardSafeView>
        <View style={styles.topBar}>
          <TouchableOpacity onPress={() => router.back()} style={styles.backButton} hitSlop={8}>
            <Ionicons name="arrow-back" size={20} color="#0F172A" />
          </TouchableOpacity>
          <View style={{ flex: 1, marginLeft: 12 }}>
            <Text style={styles.topBarTitle}>Request Time Off</Text>
            <Text style={styles.topBarSubtitle}>Specific dates or partial-day leave</Text>
          </View>
        </View>

        <ScrollView
          style={styles.container}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: 120 }]}
          keyboardShouldPersistTaps="handled"
        >
          <ResponsiveContainer variant="form" padded={false}>
            <FormErrorBanner message={formError} />

            <View style={styles.card}>
              <Text style={styles.label}>Leave Type</Text>
              <View style={styles.chipWrap}>
                {LEAVE_TYPES.map((lt) => {
                  const active = leaveType === lt.key;
                  return (
                    <TouchableOpacity
                      key={lt.key}
                      style={[styles.chip, active && styles.chipActive]}
                      onPress={() => setLeaveType(lt.key)}
                    >
                      <Text style={[styles.chipText, active && styles.chipTextActive]}>
                        {lt.label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>

              <View style={styles.dateRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.label}>Start Date (YYYY-MM-DD)</Text>
                  <TextInput
                    style={styles.input}
                    value={startDate}
                    onChangeText={setStartDate}
                    placeholder="2026-12-09"
                  />
                  <FieldError message={dateErrors.start} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.label}>End Date (YYYY-MM-DD)</Text>
                  <TextInput
                    style={styles.input}
                    value={endDate}
                    onChangeText={setEndDate}
                    placeholder="2026-12-10"
                  />
                  <FieldError message={dateErrors.end} />
                </View>
              </View>

              <View style={styles.switchRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.switchLabel}>Partial-day time off?</Text>
                  <Text style={styles.switchSub}>Request specific hours instead of full day(s)</Text>
                </View>
                <Switch
                  value={isPartialDay}
                  onValueChange={setIsPartialDay}
                  trackColor={{ false: '#CBD5E1', true: '#93C5FD' }}
                  thumbColor={isPartialDay ? '#2563EB' : '#F8FAFC'}
                />
              </View>

              {isPartialDay && (
                <View style={styles.dateRow}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.label}>From (HH:MM)</Text>
                    <TextInput
                      style={styles.input}
                      value={startTime}
                      onChangeText={setStartTime}
                      placeholder="09:00"
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.label}>To (HH:MM)</Text>
                    <TextInput
                      style={styles.input}
                      value={endTime}
                      onChangeText={setEndTime}
                      placeholder="13:00"
                    />
                  </View>
                </View>
              )}

              <Text style={styles.label}>Reason *</Text>
              <TextInput
                style={styles.input}
                value={reason}
                onChangeText={setReason}
                placeholder="e.g. Family travel / Dentist appointment"
                placeholderTextColor="#94A3B8"
              />

              <Text style={styles.label}>Additional Notes (Optional)</Text>
              <TextInput
                style={[styles.input, styles.textArea]}
                value={explanation}
                onChangeText={setExplanation}
                multiline
                placeholder="Optional details for your manager..."
                placeholderTextColor="#94A3B8"
              />
            </View>

            {/* Conflict Preview Card */}
            {conflictingShiftsPreview.length > 0 && (
              <View style={styles.conflictPreviewCard}>
                <View style={styles.conflictHeader}>
                  <Ionicons name="alert-circle-outline" size={18} color="#B45309" />
                  <Text style={styles.conflictTitle}>
                    {conflictingShiftsPreview.length} Published Shift
                    {conflictingShiftsPreview.length > 1 ? 's' : ''} in This Range
                  </Text>
                </View>
                <Text style={styles.conflictSub}>
                  Submitting will notify your manager about these shifts. Your assignments are never removed automatically.
                </Text>
                {conflictingShiftsPreview.slice(0, 4).map((sh) => (
                  <View key={sh.id} style={styles.conflictShiftRow}>
                    <Text style={styles.conflictShiftRole}>{sh.roleRequired}</Text>
                    <Text style={styles.conflictShiftDate}>
                      {new Date(sh.startTime).toLocaleDateString()} •{' '}
                      {new Date(sh.startTime).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </Text>
                  </View>
                ))}
              </View>
            )}

            <TouchableOpacity
              style={[styles.submitBtn, submitting && { opacity: 0.7 }]}
              disabled={submitting}
              onPress={() => void handleSubmit()}
              accessibilityRole="button"
            >
              {submitting ? (
                <ActivityIndicator color="#FFFFFF" size="small" />
              ) : (
                <Ionicons name="paper-plane" size={16} color="#FFFFFF" />
              )}
              <Text style={styles.submitBtnText}>
                {submitting ? 'Submitting...' : 'Submit Time-Off Request'}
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
  scrollContent: { padding: 16 },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 14,
  },
  label: { fontSize: 12, fontWeight: '700', color: '#334155', marginTop: 12, marginBottom: 6 },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    backgroundColor: '#F1F5F9',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  chipActive: { backgroundColor: '#2563EB', borderColor: '#2563EB' },
  chipText: { fontSize: 12, fontWeight: '700', color: '#334155' },
  chipTextActive: { color: '#FFFFFF' },
  dateRow: { flexDirection: 'row', gap: 10 },
  input: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    color: '#0F172A',
  },
  textArea: { minHeight: 76, textAlignVertical: 'top' },
  switchRow: { flexDirection: 'row', alignItems: 'center', marginTop: 14, gap: 10 },
  switchLabel: { fontSize: 13, fontWeight: '700', color: '#0F172A' },
  switchSub: { fontSize: 11, color: '#64748B', marginTop: 1 },
  conflictPreviewCard: {
    backgroundColor: '#FFFBEB',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#FDE68A',
    marginBottom: 14,
  },
  conflictHeader: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  conflictTitle: { fontSize: 13, fontWeight: '800', color: '#92400E' },
  conflictSub: { fontSize: 12, color: '#B45309', marginTop: 4, lineHeight: 16 },
  conflictShiftRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 8,
    paddingTop: 6,
    borderTopWidth: 1,
    borderTopColor: '#FDE68A',
  },
  conflictShiftRole: { fontSize: 12, fontWeight: '700', color: '#78350F' },
  conflictShiftDate: { fontSize: 12, color: '#92400E' },
  submitBtn: {
    backgroundColor: '#2563EB',
    borderRadius: 14,
    paddingVertical: 15,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  submitBtnText: { fontSize: 15, fontWeight: '800', color: '#FFFFFF' },
});
