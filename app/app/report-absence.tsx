import React, { useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  TextInput,
  Alert,
  ActivityIndicator,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '../store/auth';
import { useScheduleStore, AbsenceReportItem } from '../store/schedule';
import { FormErrorBanner } from '../components/FieldError';
import { KeyboardSafeView } from '../components/KeyboardSafeView';
import { ResponsiveContainer } from '../components/ResponsiveLayout';

const CATEGORIES: Array<{ key: AbsenceReportItem['category']; label: string }> = [
  { key: 'SICK_UNABLE', label: 'Sick / Unable to work' },
  { key: 'URGENT_INCIDENT', label: 'Urgent Personal Incident' },
  { key: 'LATE_ARRIVAL', label: 'Severe delay / Late' },
  { key: 'FAMILY_CARE', label: 'Family care' },
  { key: 'OTHER', label: 'Other urgent reason' },
];

export default function ReportAbsenceScreen() {
  const router = useRouter();
  const { shiftId: paramShiftId } = useLocalSearchParams<{ shiftId?: string }>();
  const { user, accessToken } = useAuthStore();
  const { shifts, teamId, submitAbsenceReport } = useScheduleStore();

  const activeTeamId = (user?.teamId || '').trim();
  const myUpcomingShifts = useMemo(
    () =>
      shifts.filter((s) => {
        if (activeTeamId && s.teamId && s.teamId !== activeTeamId) return false;
        const isMine =
          s.isMyShift ||
          (user?.id && s.assignedUserId === user.id) ||
          (user?.name && s.assignedStaffName.toLowerCase() === user.name.toLowerCase());
        return isMine && s.status !== 'OPEN' && s.status !== 'DRAFT';
      }),
    [shifts, activeTeamId, user?.id, user?.name]
  );

  const initialShift = paramShiftId
    ? myUpcomingShifts.find((s) => s.id === paramShiftId) || null
    : myUpcomingShifts[0] || null;

  const [selectedShiftId, setSelectedShiftId] = useState<string | null>(initialShift?.id || null);
  const [absenceDate, setAbsenceDate] = useState(
    initialShift?.startTime.split('T')[0] || new Date().toISOString().split('T')[0]
  );
  const [absenceTime, setAbsenceTime] = useState(
    initialShift
      ? new Date(initialShift.startTime).toTimeString().slice(0, 5)
      : ''
  );
  const [category, setCategory] = useState<AbsenceReportItem['category']>('SICK_UNABLE');
  const [explanation, setExplanation] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const idempKey = useMemo(
    () => `abs_rep_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    []
  );

  const handleSubmit = async () => {
    setFormError(null);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(absenceDate.trim())) {
      setFormError('Absence date must use YYYY-MM-DD format.');
      return;
    }
    if (absenceTime.trim() && !/^([01]\d|2[0-3]):[0-5]\d$/.test(absenceTime.trim())) {
      setFormError('Optional time must use 24-hour HH:MM format.');
      return;
    }
    if (explanation.trim().length < 3) {
      setFormError('Please provide a brief explanation for your manager.');
      return;
    }

    setSubmitting(true);
    try {
      await submitAbsenceReport(
        {
          shiftId: selectedShiftId,
          absenceDate: absenceDate.trim(),
          absenceTime: absenceTime.trim() || null,
          category,
          explanation: explanation.trim(),
          idempotencyKey: idempKey,
        },
        accessToken || undefined
      );

      Alert.alert(
        'Urgent Absence Reported',
        'Managers have been notified immediately and any affected shift has been flagged for coverage.',
        [{ text: 'View My Requests', onPress: () => router.replace('/my-requests') }]
      );
    } catch (err: any) {
      setFormError(err.message || 'Could not report absence.');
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
            <Text style={styles.topBarTitle}>Report an Absence</Text>
            <Text style={styles.topBarSubtitle}>Immediate alert to managers & shift coverage flag</Text>
          </View>
        </View>

        <ScrollView
          style={styles.container}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: 120 }]}
          keyboardShouldPersistTaps="handled"
        >
          <ResponsiveContainer variant="form" padded={false}>
            <View style={styles.urgentNote}>
              <Ionicons name="notifications-outline" size={18} color="#B91C1C" />
              <Text style={styles.urgentNoteText}>
                This notifies managers urgently. Your shift remains assigned on the roster until your manager arranges coverage.
              </Text>
            </View>

            <FormErrorBanner message={formError} />

            {myUpcomingShifts.length > 0 && (
              <View style={styles.card}>
                <Text style={styles.label}>Affected Shift (Optional)</Text>
                <TouchableOpacity
                  style={[styles.shiftChip, selectedShiftId === null && styles.shiftChipActive]}
                  onPress={() => setSelectedShiftId(null)}
                >
                  <Text
                    style={[
                      styles.shiftChipText,
                      selectedShiftId === null && styles.shiftChipTextActive,
                    ]}
                  >
                    General date absence (no specific shift selected)
                  </Text>
                </TouchableOpacity>
                {myUpcomingShifts.slice(0, 6).map((sh) => {
                  const active = selectedShiftId === sh.id;
                  return (
                    <TouchableOpacity
                      key={sh.id}
                      style={[styles.shiftChip, active && styles.shiftChipActive]}
                      onPress={() => {
                        setSelectedShiftId(sh.id);
                        setAbsenceDate(sh.startTime.split('T')[0]);
                        setAbsenceTime(new Date(sh.startTime).toTimeString().slice(0, 5));
                      }}
                    >
                      <Text style={[styles.shiftChipText, active && styles.shiftChipTextActive]}>
                        {sh.roleRequired} • {new Date(sh.startTime).toLocaleDateString()}{' '}
                        {new Date(sh.startTime).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            )}

            <View style={styles.card}>
              <View style={styles.row}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.label}>Date (YYYY-MM-DD)</Text>
                  <TextInput
                    style={styles.input}
                    value={absenceDate}
                    onChangeText={setAbsenceDate}
                    placeholder="2026-11-28"
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.label}>Time (HH:MM, optional)</Text>
                  <TextInput
                    style={styles.input}
                    value={absenceTime}
                    onChangeText={setAbsenceTime}
                    placeholder="08:00"
                  />
                </View>
              </View>

              <Text style={styles.label}>Category</Text>
              <View style={styles.catWrap}>
                {CATEGORIES.map((c) => {
                  const active = category === c.key;
                  return (
                    <TouchableOpacity
                      key={c.key}
                      style={[styles.catChip, active && styles.catChipActive]}
                      onPress={() => setCategory(c.key)}
                    >
                      <Text style={[styles.catChipText, active && styles.catChipTextActive]}>
                        {c.label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>

              <Text style={styles.label}>Explanation *</Text>
              <TextInput
                style={[styles.input, styles.textArea]}
                value={explanation}
                onChangeText={setExplanation}
                multiline
                placeholder="Briefly describe your situation so managers can arrange coverage..."
                placeholderTextColor="#94A3B8"
              />
            </View>

            <TouchableOpacity
              style={[styles.submitBtn, submitting && { opacity: 0.7 }]}
              disabled={submitting}
              onPress={() => void handleSubmit()}
              accessibilityRole="button"
            >
              {submitting ? (
                <ActivityIndicator color="#FFFFFF" size="small" />
              ) : (
                <Ionicons name="alert-circle" size={18} color="#FFFFFF" />
              )}
              <Text style={styles.submitBtnText}>
                {submitting ? 'Sending Alert...' : 'Send Urgent Absence Report'}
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
    backgroundColor: '#FEE2E2',
    justifyContent: 'center',
    alignItems: 'center',
  },
  topBarTitle: { fontSize: 17, fontWeight: '800', color: '#0F172A' },
  topBarSubtitle: { fontSize: 12, color: '#64748B', marginTop: 1 },
  container: { flex: 1 },
  scrollContent: { padding: 16 },
  urgentNote: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    backgroundColor: '#FEF2F2',
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: '#FECACA',
    gap: 8,
    marginBottom: 14,
  },
  urgentNoteText: { flex: 1, fontSize: 12, color: '#991B1B', lineHeight: 17 },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 14,
  },
  label: { fontSize: 12, fontWeight: '700', color: '#334155', marginTop: 8, marginBottom: 6 },
  shiftChip: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 6,
  },
  shiftChipActive: { backgroundColor: '#EFF6FF', borderColor: '#2563EB' },
  shiftChipText: { fontSize: 12, fontWeight: '600', color: '#334155' },
  shiftChipTextActive: { color: '#1D4ED8', fontWeight: '800' },
  row: { flexDirection: 'row', gap: 10 },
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
  textArea: { minHeight: 84, textAlignVertical: 'top' },
  catWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  catChip: {
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 999,
    backgroundColor: '#F1F5F9',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  catChipActive: { backgroundColor: '#B91C1C', borderColor: '#B91C1C' },
  catChipText: { fontSize: 12, fontWeight: '700', color: '#334155' },
  catChipTextActive: { color: '#FFFFFF' },
  submitBtn: {
    backgroundColor: '#DC2626',
    borderRadius: 14,
    paddingVertical: 15,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  submitBtnText: { fontSize: 15, fontWeight: '800', color: '#FFFFFF' },
});
