import React, { useState } from 'react';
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
import { useAuthStore } from '../store/auth';
import { useScheduleStore, ShiftDisputeItem } from '../store/schedule';
import { FieldError, FormErrorBanner } from '../components/FieldError';
import { KeyboardSafeView } from '../components/KeyboardSafeView';
import { ResponsiveContainer } from '../components/ResponsiveLayout';
import { validateRequiredText } from '../utils/validation';

export default function ShiftDisputeScreen() {
  const router = useRouter();
  const { shiftId } = useLocalSearchParams<{ shiftId?: string }>();
  const { user } = useAuthStore();
  const { shifts, submitDispute } = useScheduleStore();

  const targetShift = shifts.find((s) => s.id === shiftId) || shifts.find((s) => s.isMyShift) || shifts[0];
  const [category, setCategory] = useState<ShiftDisputeItem['category']>('SCHEDULE_DISPUTE');
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const categories: { key: ShiftDisputeItem['category']; label: string; icon: keyof typeof Ionicons.glyphMap }[] = [
    { key: 'SCHEDULE_DISPUTE', label: 'Schedule Dispute', icon: 'alert-circle-outline' },
    { key: 'CONFLICT', label: 'Time Conflict', icon: 'time-outline' },
    { key: 'HOURS_ERROR', label: 'Hours Error', icon: 'calculator-outline' },
    { key: 'ADMIN_REQUEST', label: 'Admin Request', icon: 'chatbox-ellipses-outline' },
  ];

  const handleSubmit = async () => {
    if (!targetShift) {
      setFormError('No shift selected. Return to your schedule and open a shift to dispute.');
      return;
    }
    const errMsg = validateRequiredText(reason, 'Explanation / details', 10);
    if (errMsg) {
      setReasonError(errMsg);
      setFormError('Please provide at least 10 characters describing the issue for Admin review.');
      return;
    }
    setReasonError(null);
    setFormError(null);

    try {
      await submitDispute(
        targetShift.id,
        targetShift.roleRequired,
        user?.name || targetShift.assignedStaffName || 'Team Member',
        category,
        reason.trim()
      );
    } catch (err: any) {
      setFormError(err.message);
      Alert.alert('Cannot Submit Request', err.message);
      return;
    }

    Alert.alert(
      'Request Submitted to Admin',
      'Your schedule dispute/request has been sent to your organization manager for review.',
      [{ text: 'Back to Schedule', onPress: () => router.back() }]
    );
  };

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
      <KeyboardSafeView>
        <View style={styles.topBar}>
          <TouchableOpacity onPress={() => router.back()} style={styles.backButton} hitSlop={8}>
            <Ionicons name="arrow-back" size={20} color="#0F172A" />
          </TouchableOpacity>
          <View style={{ flex: 1, marginLeft: 12 }}>
            <Text style={styles.topBarTitle}>Dispute & Admin Request</Text>
            <Text style={styles.topBarSubtitle}>Escalate schedule issues to Admin</Text>
          </View>
        </View>

        <ScrollView
          style={styles.container}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: 160 }]}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
        >
          <ResponsiveContainer variant="form" padded={false}>
          {targetShift && (
            <View style={styles.shiftSummaryCard}>
              <Text style={styles.summaryLabel}>SHIFT IN QUESTION</Text>
              <Text style={styles.summaryRole}>{targetShift.roleRequired}</Text>
              <Text style={styles.summaryDept}>
                {targetShift.department} • {new Date(targetShift.startTime).toLocaleDateString()}
              </Text>
            </View>
          )}

          <View style={styles.formCard}>
            <FormErrorBanner message={formError} />
            <Text style={styles.inputLabel}>Request Category</Text>
            <View style={styles.catGrid}>
              {categories.map((cat) => {
                const selected = category === cat.key;
                return (
                  <TouchableOpacity
                    key={cat.key}
                    style={[styles.catChip, selected && styles.catChipSelected]}
                    onPress={() => setCategory(cat.key)}
                  >
                    <Ionicons
                      name={cat.icon}
                      size={16}
                      color={selected ? '#FFFFFF' : '#2563EB'}
                      style={{ marginRight: 6 }}
                    />
                    <Text style={[styles.catChipText, selected && styles.catChipTextSelected]}>
                      {cat.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <Text style={[styles.inputLabel, { marginTop: 18 }]}>Explanation / Details *</Text>
            <TextInput
              style={[styles.reasonInput, reasonError && styles.reasonInputError]}
              placeholder="Explain the conflict, incorrect hours, or change request (min 10 chars)..."
              placeholderTextColor="#94A3B8"
              multiline
              value={reason}
              onChangeText={(val) => {
                setReason(val);
                if (reasonError) setReasonError(null);
                if (formError) setFormError(null);
              }}
              textAlignVertical="top"
            />
            <FieldError message={reasonError} />
            <Text style={styles.charCount}>{reason.trim().length}/10 min characters</Text>

            <TouchableOpacity style={styles.submitBtn} onPress={handleSubmit} activeOpacity={0.85}>
              <Ionicons name="paper-plane" size={16} color="#FFFFFF" style={{ marginRight: 8 }} />
              <Text style={styles.submitBtnText}>Send Request to Admin</Text>
            </TouchableOpacity>
          </View>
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
    paddingVertical: 14,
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
  container: { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 40 },
  shiftSummaryCard: {
    backgroundColor: '#2563EB',
    borderRadius: 20,
    padding: 18,
    marginBottom: 16,
  },
  summaryLabel: { fontSize: 10, fontWeight: '800', color: '#BFDBFE', letterSpacing: 1, marginBottom: 4 },
  summaryRole: { fontSize: 18, fontWeight: '800', color: '#FFFFFF', marginBottom: 3 },
  summaryDept: { fontSize: 12, color: '#DBEAFE', fontWeight: '500' },
  formCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 18,
    borderWidth: 1,
    borderColor: '#DBEAFE',
  },
  inputLabel: { fontSize: 13, fontWeight: '700', color: '#1E293B', marginBottom: 10 },
  catGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  catChip: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 10,
  },
  catChipSelected: { backgroundColor: '#2563EB', borderColor: '#2563EB' },
  catChipText: { fontSize: 12, fontWeight: '700', color: '#2563EB' },
  catChipTextSelected: { color: '#FFFFFF' },
  reasonInput: {
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 14,
    padding: 14,
    height: 120,
    fontSize: 14,
    color: '#0F172A',
    marginBottom: 4,
  },
  reasonInputError: {
    borderColor: '#DC2626',
    backgroundColor: '#FEF2F2',
  },
  charCount: {
    fontSize: 11,
    color: '#64748B',
    textAlign: 'right',
    marginBottom: 14,
  },
  submitBtn: {
    flexDirection: 'row',
    backgroundColor: '#2563EB',
    height: 52,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
  },
  submitBtnText: { color: '#FFFFFF', fontSize: 15, fontWeight: '800' },
});
