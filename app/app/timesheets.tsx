import React, { useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Alert,
  Share,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '../store/auth';
import { useScheduleStore, formatEmployeeIdBadge } from '../store/schedule';
import { ResponsiveContainer } from '../components/ResponsiveLayout';

export default function TimesheetsScreen() {
  const router = useRouter();
  const { user, accessToken } = useAuthStore();
  const { companyName, teamMembers, timeEntries, approveTimeEntry } = useScheduleStore();
  const isCompany = user?.role === 'OWNER' || user?.role === 'MANAGER';
  const [selectedEmployeeKey, setSelectedEmployeeKey] = useState<string>('ALL');

  const employeeFilters = useMemo(() => {
    const byKey = new Map<string, { key: string; label: string; idBadge: string }>();
    for (const m of teamMembers) {
      if (m.membershipStatus === 'REJECTED') continue;
      const uid = m.userId || m.id;
      if (!byKey.has(uid)) {
        byKey.set(uid, {
          key: uid,
          label: m.name,
          idBadge: formatEmployeeIdBadge(m),
        });
      }
    }
    for (const e of timeEntries) {
      const uid = e.userId || e.id;
      if (e.userId && !byKey.has(uid)) {
        byKey.set(uid, {
          key: uid,
          label: e.staffName,
          idBadge: formatEmployeeIdBadge(e),
        });
      }
    }
    return Array.from(byKey.values());
  }, [teamMembers, timeEntries]);

  const filteredEntries = useMemo(() => {
    if (selectedEmployeeKey === 'ALL') return timeEntries;
    return timeEntries.filter((e) => (e.userId || e.id) === selectedEmployeeKey);
  }, [timeEntries, selectedEmployeeKey]);

  if (!isCompany) {
    return (
      <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
        <View style={styles.restrictedBox}>
          <Ionicons name="lock-closed" size={40} color="#2563EB" />
          <Text style={styles.restrictedTitle}>Organization Access Only</Text>
          <Text style={styles.restrictedSub}>Timesheet payroll exports are available to company managers.</Text>
        </View>
      </SafeAreaView>
    );
  }

  const calcWorkedHours = (clockIn: string, clockOut?: string, breakMins: number = 0) => {
    const end = clockOut ? new Date(clockOut).getTime() : Date.now();
    const grossHrs = Math.max(0, (end - new Date(clockIn).getTime()) / 3600000);
    return Math.max(0, grossHrs - breakMins / 60);
  };

  const totalHours = filteredEntries.reduce(
    (sum, t) => sum + calcWorkedHours(t.clockInAt, t.clockOutAt, t.breakMinutes),
    0
  );

  const handleExportCSV = async () => {
    const header =
      'Team Member Name,Rota Employee ID,Company Staff ID,Role,Clock In,Clock Out,Break (mins),Worked Hours,Status,Approved\n';
    const rows = filteredEntries
      .map((t) => {
        const hrs = calcWorkedHours(t.clockInAt, t.clockOutAt, t.breakMinutes).toFixed(2);
        return `"${t.staffName}","${t.rotaEmployeeId || ''}","${t.companyStaffId || ''}","${t.roleRequired}","${t.clockInAt}","${t.clockOutAt || 'ACTIVE'}",${t.breakMinutes},${hrs},${t.status},${t.isApproved}`;
      })
      .join('\n');
    const csv = header + rows;

    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `rota-timesheets-${new Date().toISOString().split('T')[0]}.csv`;
      link.click();
      URL.revokeObjectURL(url);
      Alert.alert('CSV Downloaded', 'Timesheet payroll CSV has been exported.');
      return;
    }

    try {
      await Share.share({ message: csv, title: `${companyName} Timesheets CSV` });
    } catch {
      Alert.alert('Timesheet CSV', csv);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
      <View style={styles.topBar}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backButton} hitSlop={8}>
          <Ionicons name="arrow-back" size={20} color="#0F172A" />
        </TouchableOpacity>
        <View style={{ flex: 1, marginLeft: 12 }}>
          <Text style={styles.topBarTitle}>Timesheets & Payroll</Text>
          <Text style={styles.topBarSubtitle}>{companyName}</Text>
        </View>
        <TouchableOpacity style={styles.exportBtn} onPress={handleExportCSV}>
          <Ionicons name="download-outline" size={16} color="#FFFFFF" style={{ marginRight: 5 }} />
          <Text style={styles.exportBtnText}>Export CSV</Text>
        </TouchableOpacity>
      </View>

      <ScrollView style={styles.container} contentContainerStyle={styles.scrollContent}>
        <ResponsiveContainer variant="dashboard" padded={false}>
        <View style={styles.summaryCard}>
          <View style={styles.summaryCol}>
            <Text style={styles.summaryNum}>{totalHours.toFixed(1)}h</Text>
            <Text style={styles.summaryLabel}>Total Logged</Text>
          </View>
          <View style={styles.summaryDivider} />
          <View style={styles.summaryCol}>
            <Text style={styles.summaryNum}>
              {filteredEntries.filter((e) => e.status !== 'CLOCKED_OUT').length}
            </Text>
            <Text style={styles.summaryLabel}>On Shift Now</Text>
          </View>
          <View style={styles.summaryDivider} />
          <View style={styles.summaryCol}>
            <Text style={styles.summaryNum}>
              {filteredEntries.filter((e) => e.isApproved).length}/{filteredEntries.length}
            </Text>
            <Text style={styles.summaryLabel}>Approved</Text>
          </View>
        </View>

        {employeeFilters.length > 0 && (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ marginBottom: 12 }}
            contentContainerStyle={{ gap: 8 }}
          >
            <TouchableOpacity
              style={[
                { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 10, borderWidth: 1, borderColor: '#DBEAFE', backgroundColor: '#FFFFFF' },
                selectedEmployeeKey === 'ALL' && { backgroundColor: '#EFF6FF', borderColor: '#2563EB' },
              ]}
              onPress={() => setSelectedEmployeeKey('ALL')}
            >
              <Text style={{ fontSize: 12, fontWeight: '700', color: selectedEmployeeKey === 'ALL' ? '#1D4ED8' : '#475569' }}>
                All Employees ({timeEntries.length})
              </Text>
            </TouchableOpacity>
            {employeeFilters.map((emp) => {
              const active = selectedEmployeeKey === emp.key;
              return (
                <TouchableOpacity
                  key={emp.key}
                  style={[
                    { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 10, borderWidth: 1, borderColor: '#DBEAFE', backgroundColor: '#FFFFFF' },
                    active && { backgroundColor: '#EFF6FF', borderColor: '#2563EB' },
                  ]}
                  onPress={() => setSelectedEmployeeKey(emp.key)}
                >
                  <Text style={{ fontSize: 12, fontWeight: '700', color: active ? '#1D4ED8' : '#475569' }}>
                    {emp.label}{emp.idBadge ? ` (${emp.idBadge})` : ''}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </ScrollView>
        )}

        {filteredEntries.map((entry) => {
          const hrs = calcWorkedHours(entry.clockInAt, entry.clockOutAt, entry.breakMinutes);
          const isLive = entry.status !== 'CLOCKED_OUT';
          const idBadge = formatEmployeeIdBadge(entry);

          return (
            <View key={entry.id} style={styles.entryCard}>
              <View style={styles.entryTop}>
                <View style={{ flex: 1 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                    <Text style={styles.staffName}>{entry.staffName}</Text>
                    {Boolean(idBadge) && (
                      <View style={{ backgroundColor: '#EFF6FF', borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 }}>
                        <Text style={{ fontSize: 10, fontWeight: '700', color: '#1D4ED8' }}>{idBadge}</Text>
                      </View>
                    )}
                  </View>
                  <Text style={styles.roleSub}>
                    {entry.roleRequired} • {entry.locationNote}
                  </Text>
                </View>

                <View style={[styles.badge, isLive ? styles.badgeLive : styles.badgeDone]}>
                  <Text style={[styles.badgeText, isLive ? styles.badgeLiveText : styles.badgeDoneText]}>
                    {entry.status.replace('_', ' ')}
                  </Text>
                </View>
              </View>

              <View style={styles.metricsRow}>
                <Text style={styles.metricText}>
                  In: {new Date(entry.clockInAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </Text>
                <Text style={styles.metricText}>
                  Break: {entry.breakMinutes}m
                </Text>
                <Text style={styles.metricBold}>{hrs.toFixed(2)} hrs</Text>
              </View>

              {entry.isApproved ? (
                <View style={styles.approvedRow}>
                  <Ionicons name="checkmark-circle" size={15} color="#059669" />
                  <Text style={styles.approvedText}>Approved for Payroll</Text>
                </View>
              ) : (
                <TouchableOpacity
                  style={styles.approveBtn}
                  onPress={async () => {
                    try {
                      await approveTimeEntry(entry.id, accessToken || undefined);
                    } catch (err: any) {
                      Alert.alert('Read-Only Workspace', err.message);
                    }
                  }}
                >
                  <Text style={styles.approveBtnText}>Approve Timesheet Entry</Text>
                </TouchableOpacity>
              )}
            </View>
          );
        })}
        </ResponsiveContainer>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: '#F0F4FF' },
  restrictedBox: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 32 },
  restrictedTitle: { fontSize: 18, fontWeight: '800', color: '#0F172A', marginTop: 12 },
  restrictedSub: { fontSize: 13, color: '#64748B', textAlign: 'center', marginTop: 4 },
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
  exportBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#2563EB',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
  },
  exportBtnText: { color: '#FFFFFF', fontSize: 12, fontWeight: '800' },
  container: { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 40 },
  summaryCard: {
    flexDirection: 'row',
    backgroundColor: '#2563EB',
    borderRadius: 20,
    padding: 18,
    marginBottom: 16,
  },
  summaryCol: { flex: 1, alignItems: 'center' },
  summaryDivider: { width: 1, backgroundColor: 'rgba(255,255,255,0.22)' },
  summaryNum: { fontSize: 20, fontWeight: '900', color: '#FFFFFF' },
  summaryLabel: { fontSize: 11, color: '#DBEAFE', marginTop: 2, fontWeight: '600' },
  entryCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 16,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    marginBottom: 12,
  },
  entryTop: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: 10 },
  staffName: { fontSize: 16, fontWeight: '800', color: '#0F172A' },
  roleSub: { fontSize: 12, color: '#64748B', marginTop: 2 },
  badge: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8 },
  badgeLive: { backgroundColor: '#ECFDF5' },
  badgeDone: { backgroundColor: '#EFF6FF' },
  badgeText: { fontSize: 10, fontWeight: '800' },
  badgeLiveText: { color: '#059669' },
  badgeDoneText: { color: '#2563EB' },
  metricsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    backgroundColor: '#F8FAFF',
    padding: 10,
    borderRadius: 10,
    marginBottom: 12,
  },
  metricText: { fontSize: 12, color: '#475569', fontWeight: '600' },
  metricBold: { fontSize: 13, color: '#2563EB', fontWeight: '800' },
  approvedRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  approvedText: { fontSize: 12, fontWeight: '700', color: '#059669' },
  approveBtn: {
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    paddingVertical: 10,
    borderRadius: 10,
    alignItems: 'center',
  },
  approveBtnText: { fontSize: 13, fontWeight: '700', color: '#2563EB' },
});
