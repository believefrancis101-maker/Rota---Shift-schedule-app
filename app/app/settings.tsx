import React, { useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  TextInput,
  Switch,
  Alert,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '../store/auth';
import { useScheduleStore } from '../store/schedule';
import { FieldError } from '../components/FieldError';
import { KeyboardSafeView } from '../components/KeyboardSafeView';
import { ResponsiveContainer } from '../components/ResponsiveLayout';
import { validateRequiredText } from '../utils/validation';

export default function SettingsScreen() {
  const router = useRouter();
  const { user } = useAuthStore();
  const {
    departments,
    userSettings,
    addDepartment,
    removeDepartment,
    updateUserSettings,
  } = useScheduleStore();

  const isCompany = user?.role === 'OWNER' || user?.role === 'MANAGER';
  const [newDeptName, setNewDeptName] = useState('');
  const [deptError, setDeptError] = useState<string | null>(null);

  const handleAddDepartment = () => {
    const errMsg = validateRequiredText(newDeptName, 'Department / site name', 2);
    if (errMsg) {
      setDeptError(errMsg);
      return;
    }
    const trimmed = newDeptName.trim();
    if (departments.some((d) => d.toLowerCase() === trimmed.toLowerCase())) {
      setDeptError(`"${trimmed}" already exists in your work sites.`);
      return;
    }
    try {
      addDepartment(trimmed);
      setNewDeptName('');
      setDeptError(null);
    } catch (err: any) {
      setDeptError(err.message);
      Alert.alert('Read-Only Workspace', err.message);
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
          <Text style={styles.topBarTitle}>Settings & Preferences</Text>
          <Text style={styles.topBarSubtitle}>Notifications, Quiet Hours & Workspace</Text>
        </View>
      </View>

      <ScrollView
        style={styles.container}
        contentContainerStyle={[styles.scrollContent, { paddingBottom: 160 }]}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        <ResponsiveContainer variant="form" padded={false}>
        {/* Notifications & Quiet Hours */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Notifications & Quiet Hours</Text>

          <View style={styles.settingRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.settingLabel}>Shift Change Alerts</Text>
              <Text style={styles.settingSub}>Push alerts when shifts are published or updated</Text>
            </View>
            <Switch
              value={userSettings.notifyShiftChanges}
              onValueChange={(v) => updateUserSettings({ notifyShiftChanges: v })}
              trackColor={{ false: '#CBD5E1', true: '#93C5FD' }}
              thumbColor={userSettings.notifyShiftChanges ? '#2563EB' : '#F8FAFC'}
            />
          </View>

          <View style={styles.settingRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.settingLabel}>Swap Offer Alerts</Text>
              <Text style={styles.settingSub}>Real-time notification on peer swap updates</Text>
            </View>
            <Switch
              value={userSettings.notifySwapRequests}
              onValueChange={(v) => updateUserSettings({ notifySwapRequests: v })}
              trackColor={{ false: '#CBD5E1', true: '#93C5FD' }}
              thumbColor={userSettings.notifySwapRequests ? '#2563EB' : '#F8FAFC'}
            />
          </View>

          <View style={[styles.settingRow, { borderBottomWidth: 0 }]}>
            <View style={{ flex: 1 }}>
              <Text style={styles.settingLabel}>Quiet Hours ({userSettings.quietHoursStart} - {userSettings.quietHoursEnd})</Text>
              <Text style={styles.settingSub}>Pause non-urgent notifications overnight</Text>
            </View>
            <Switch
              value={userSettings.quietHoursEnabled}
              onValueChange={(v) => updateUserSettings({ quietHoursEnabled: v })}
              trackColor={{ false: '#CBD5E1', true: '#93C5FD' }}
              thumbColor={userSettings.quietHoursEnabled ? '#2563EB' : '#F8FAFC'}
            />
          </View>
        </View>

        {/* Custom Departments (Company Only - delegates to unified Department model) */}
        {isCompany && (
          <View style={styles.card}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
              <Text style={styles.cardTitle}>Departments</Text>
              <TouchableOpacity onPress={() => router.push('/org-config?tab=departments')}>
                <Text style={{ fontSize: 12, fontWeight: '700', color: '#2563EB' }}>Rename / Reorder</Text>
              </TouchableOpacity>
            </View>
            <Text style={styles.cardSub}>
              Customize departments available across your Schedule and Team.
            </Text>

            <View style={{ flexDirection: 'row', gap: 8, marginBottom: deptError ? 4 : 14 }}>
              <TextInput
                style={[styles.deptInput, deptError && { borderColor: '#DC2626', backgroundColor: '#FEF2F2' }]}
                placeholder="e.g. Retail Floor, Main Kitchen..."
                placeholderTextColor="#94A3B8"
                value={newDeptName}
                onChangeText={(val) => {
                  setNewDeptName(val);
                  if (deptError) setDeptError(null);
                }}
              />
              <TouchableOpacity style={styles.addBtn} onPress={handleAddDepartment}>
                <Text style={styles.addBtnText}>Add</Text>
              </TouchableOpacity>
            </View>
            {deptError ? (
              <View style={{ marginBottom: 10 }}>
                <FieldError message={deptError} />
              </View>
            ) : null}

            <View style={{ gap: 8 }}>
              {departments.map((dept) => (
                <View key={dept} style={styles.deptRow}>
                  <Ionicons name="business-outline" size={16} color="#2563EB" />
                  <Text style={styles.deptName}>{dept}</Text>
                  <TouchableOpacity
                    onPress={() => {
                      try {
                        removeDepartment(dept);
                      } catch (err: any) {
                        Alert.alert('Read-Only', err.message);
                      }
                    }}
                  >
                    <Ionicons name="trash-outline" size={16} color="#DC2626" />
                  </TouchableOpacity>
                </View>
              ))}
            </View>
          </View>
        )}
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
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 18,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    marginBottom: 16,
  },
  cardTitle: { fontSize: 16, fontWeight: '800', color: '#0F172A', marginBottom: 4 },
  cardSub: { fontSize: 12, color: '#64748B', marginBottom: 14 },
  settingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
  },
  settingLabel: { fontSize: 14, fontWeight: '700', color: '#0F172A' },
  settingSub: { fontSize: 11, color: '#64748B', marginTop: 2 },
  deptInput: {
    flex: 1,
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 12,
    paddingHorizontal: 12,
    height: 44,
    fontSize: 14,
    color: '#0F172A',
  },
  addBtn: {
    backgroundColor: '#2563EB',
    paddingHorizontal: 18,
    borderRadius: 12,
    justifyContent: 'center',
  },
  addBtnText: { color: '#FFFFFF', fontWeight: '800', fontSize: 13 },
  deptRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F8FAFF',
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    gap: 10,
  },
  deptName: { flex: 1, fontSize: 13, fontWeight: '700', color: '#1E293B' },
});
