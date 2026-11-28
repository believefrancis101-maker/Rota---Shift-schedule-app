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
import {
  useScheduleStore,
  DayAvailability,
  getEmployeeAvailabilityKey,
} from '../store/schedule';
import { FormErrorBanner } from '../components/FieldError';
import { KeyboardSafeView } from '../components/KeyboardSafeView';
import { ResponsiveContainer } from '../components/ResponsiveLayout';

const WINDOW_OPTIONS: Array<{ key: DayAvailability['preferredWindow']; label: string }> = [
  { key: 'ALL', label: 'All day' },
  { key: 'MORNING', label: 'Morning' },
  { key: 'AFTERNOON', label: 'Afternoon' },
  { key: 'EVENING', label: 'Evening' },
  { key: 'NIGHT', label: 'Night' },
  { key: 'CUSTOM', label: 'Custom HH:MM' },
];

export default function RequestAvailabilityScreen() {
  const router = useRouter();
  const { user, accessToken } = useAuthStore();
  const { availability, employeeAvailabilityByKey, teamId, submitAvailabilityRequest } =
    useScheduleStore();

  const activeTeamId = teamId || user?.teamId || '';
  const scopedKey = getEmployeeAvailabilityKey(activeTeamId, {
    userId: user?.id,
    staffName: user?.name,
  });
  const baseApproved = (scopedKey && employeeAvailabilityByKey[scopedKey]) || availability;

  const [draftDays, setDraftDays] = useState(
    baseApproved.map((d) => ({
      dayIndex: d.dayIndex,
      dayName: d.dayName,
      isAvailable: d.isAvailable,
      preferredWindow: d.preferredWindow,
      startTime: d.startTime || '09:00',
      endTime: d.endTime || '17:00',
    }))
  );
  const [effectiveFrom, setEffectiveFrom] = useState(
    new Date(Date.now() + 2 * 86400000).toISOString().split('T')[0]
  );
  const [isTemporary, setIsTemporary] = useState(false);
  const [effectiveTo, setEffectiveTo] = useState(
    new Date(Date.now() + 30 * 86400000).toISOString().split('T')[0]
  );
  const [reason, setReason] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const idempKey = useMemo(
    () => `avail_req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    []
  );

  const updateDraftDay = (
    dayIndex: number,
    patch: Partial<(typeof draftDays)[number]>
  ) => {
    setDraftDays((prev) =>
      prev.map((d) => (d.dayIndex === dayIndex ? { ...d, ...patch } : d))
    );
  };

  const handleSubmit = async () => {
    setFormError(null);
    const isoRe = /^\d{4}-\d{2}-\d{2}$/;
    const hhmmRe = /^([01]\d|2[0-3]):[0-5]\d$/;

    if (!isoRe.test(effectiveFrom.trim())) {
      setFormError('Effective start date must use YYYY-MM-DD format.');
      return;
    }
    if (isTemporary) {
      if (!isoRe.test(effectiveTo.trim())) {
        setFormError('Temporary end date must use YYYY-MM-DD format.');
        return;
      }
      if (effectiveTo.trim() < effectiveFrom.trim()) {
        setFormError('Temporary end date cannot be earlier than effective start date.');
        return;
      }
    }
    if (reason.trim().length < 3) {
      setFormError('Please provide a reason for your availability change request.');
      return;
    }

    for (const d of draftDays) {
      if (d.isAvailable && d.preferredWindow === 'CUSTOM') {
        if (!hhmmRe.test(d.startTime.trim()) || !hhmmRe.test(d.endTime.trim())) {
          setFormError(`${d.dayName}: custom hours must use 24-hour HH:MM format (e.g. 09:00 and 17:00).`);
          return;
        }
        if (d.startTime.trim() === d.endTime.trim()) {
          setFormError(`${d.dayName}: start time and end time cannot be identical.`);
          return;
        }
      }
    }

    setSubmitting(true);
    try {
      const result = await submitAvailabilityRequest(
        {
          effectiveFrom: effectiveFrom.trim(),
          effectiveTo: isTemporary ? effectiveTo.trim() : null,
          requestedDays: draftDays.map((d) => ({
            dayIndex: d.dayIndex,
            isAvailable: d.isAvailable,
            preferredWindow: d.preferredWindow,
            startTime: d.isAvailable && d.preferredWindow === 'CUSTOM' ? d.startTime.trim() : null,
            endTime: d.isAvailable && d.preferredWindow === 'CUSTOM' ? d.endTime.trim() : null,
          })),
          reason: reason.trim(),
          idempotencyKey: idempKey,
        },
        accessToken || undefined
      );

      const conflictNote =
        result.conflictingShifts.length > 0
          ? ` Note: ${result.conflictingShifts.length} already published shift(s) conflict with this pattern — your manager will review coverage.`
          : '';

      Alert.alert(
        'Availability Request Submitted',
        `Your request is pending manager approval. Your approved schedule stays active until then.${conflictNote}`,
        [{ text: 'View My Requests', onPress: () => router.replace('/my-requests') }]
      );
    } catch (err: any) {
      setFormError(err.message || 'Could not submit availability change request.');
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
            <Text style={styles.topBarTitle}>Request Availability Change</Text>
            <Text style={styles.topBarSubtitle}>Requires manager approval before taking effect</Text>
          </View>
        </View>

        <ScrollView
          style={styles.container}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: 120 }]}
          keyboardShouldPersistTaps="handled"
        >
          <ResponsiveContainer variant="form" padded={false}>
            <FormErrorBanner message={formError} />

            {/* Effective Dates & Reason */}
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Effective Period & Reason</Text>

              <Text style={styles.label}>Effective From (YYYY-MM-DD)</Text>
              <TextInput
                style={styles.input}
                value={effectiveFrom}
                onChangeText={setEffectiveFrom}
                placeholder="2026-12-01"
                placeholderTextColor="#94A3B8"
              />

              <View style={styles.switchRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.switchLabel}>Temporary change?</Text>
                  <Text style={styles.switchSub}>Set an end date if this change is temporary</Text>
                </View>
                <Switch
                  value={isTemporary}
                  onValueChange={setIsTemporary}
                  trackColor={{ false: '#CBD5E1', true: '#93C5FD' }}
                  thumbColor={isTemporary ? '#2563EB' : '#F8FAFC'}
                />
              </View>

              {isTemporary && (
                <>
                  <Text style={styles.label}>Effective Until (YYYY-MM-DD)</Text>
                  <TextInput
                    style={styles.input}
                    value={effectiveTo}
                    onChangeText={setEffectiveTo}
                    placeholder="2026-12-31"
                    placeholderTextColor="#94A3B8"
                  />
                </>
              )}

              <Text style={styles.label}>Reason for Availability Change *</Text>
              <TextInput
                style={[styles.input, styles.textArea]}
                value={reason}
                onChangeText={setReason}
                multiline
                placeholder="e.g. Evening university lectures on Tuesdays starting next month"
                placeholderTextColor="#94A3B8"
              />
            </View>

            {/* Weekly Pattern Editor */}
            <Text style={styles.sectionTitle}>Requested Weekly Schedule (Mon–Sun)</Text>
            {draftDays.map((day) => (
              <View key={day.dayIndex} style={styles.dayCard}>
                <View style={styles.dayHeader}>
                  <Text style={styles.dayName}>{day.dayName}</Text>
                  <View style={styles.availSwitchWrap}>
                    <Text
                      style={[
                        styles.availLabel,
                        { color: day.isAvailable ? '#047857' : '#B91C1C' },
                      ]}
                    >
                      {day.isAvailable ? 'Available' : 'Unavailable'}
                    </Text>
                    <Switch
                      value={day.isAvailable}
                      onValueChange={(val) => updateDraftDay(day.dayIndex, { isAvailable: val })}
                      trackColor={{ false: '#FCA5A5', true: '#86EFAC' }}
                      thumbColor={day.isAvailable ? '#059669' : '#DC2626'}
                    />
                  </View>
                </View>

                {day.isAvailable && (
                  <>
                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      style={{ marginTop: 10 }}
                    >
                      <View style={styles.chipRow}>
                        {WINDOW_OPTIONS.map((w) => {
                          const active = day.preferredWindow === w.key;
                          return (
                            <TouchableOpacity
                              key={w.key}
                              style={[styles.chip, active && styles.chipActive]}
                              onPress={() =>
                                updateDraftDay(day.dayIndex, { preferredWindow: w.key })
                              }
                            >
                              <Text style={[styles.chipText, active && styles.chipTextActive]}>
                                {w.label}
                              </Text>
                            </TouchableOpacity>
                          );
                        })}
                      </View>
                    </ScrollView>

                    {day.preferredWindow === 'CUSTOM' && (
                      <View style={styles.customHoursRow}>
                        <View style={{ flex: 1 }}>
                          <Text style={styles.smallLabel}>From (HH:MM)</Text>
                          <TextInput
                            style={styles.input}
                            value={day.startTime}
                            onChangeText={(t) => updateDraftDay(day.dayIndex, { startTime: t })}
                            placeholder="09:00"
                          />
                        </View>
                        <View style={{ flex: 1 }}>
                          <Text style={styles.smallLabel}>To (HH:MM)</Text>
                          <TextInput
                            style={styles.input}
                            value={day.endTime}
                            onChangeText={(t) => updateDraftDay(day.dayIndex, { endTime: t })}
                            placeholder="17:00"
                          />
                        </View>
                      </View>
                    )}
                  </>
                )}
              </View>
            ))}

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
                {submitting ? 'Submitting Request...' : 'Submit Availability Request'}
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
    marginBottom: 16,
  },
  cardTitle: { fontSize: 15, fontWeight: '800', color: '#0F172A', marginBottom: 10 },
  label: { fontSize: 12, fontWeight: '700', color: '#334155', marginTop: 10, marginBottom: 6 },
  smallLabel: { fontSize: 11, fontWeight: '700', color: '#475569', marginBottom: 4 },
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
  textArea: { minHeight: 80, textAlignVertical: 'top' },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 14,
    paddingVertical: 4,
    gap: 12,
  },
  switchLabel: { fontSize: 13, fontWeight: '700', color: '#0F172A' },
  switchSub: { fontSize: 11, color: '#64748B', marginTop: 1 },
  sectionTitle: { fontSize: 15, fontWeight: '800', color: '#0F172A', marginBottom: 10 },
  dayCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 10,
  },
  dayHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  dayName: { fontSize: 14, fontWeight: '800', color: '#0F172A' },
  availSwitchWrap: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  availLabel: { fontSize: 12, fontWeight: '700' },
  chipRow: { flexDirection: 'row', gap: 8 },
  chip: {
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 999,
    backgroundColor: '#F1F5F9',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  chipActive: { backgroundColor: '#2563EB', borderColor: '#2563EB' },
  chipText: { fontSize: 12, fontWeight: '700', color: '#334155' },
  chipTextActive: { color: '#FFFFFF' },
  customHoursRow: { flexDirection: 'row', gap: 10, marginTop: 10 },
  submitBtn: {
    marginTop: 10,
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
