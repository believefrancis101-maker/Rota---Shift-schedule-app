import React, { useCallback, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  TextInput,
  RefreshControl,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { isActiveOrgManager, useAuthStore } from '../store/auth';
import {
  useScheduleStore,
  getEmployeeAvailabilityKey,
} from '../store/schedule';
import { ResponsiveContainer } from '../components/ResponsiveLayout';

const DAY_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export default function TeamAvailabilityOverviewScreen() {
  const router = useRouter();
  const { user, accessToken } = useAuthStore();
  const {
    teamId,
    teamMembers,
    shifts,
    leaveRequests,
    employeeAvailabilityByKey,
    fetchRequestsBundle,
  } = useScheduleStore();

  const activeTeamId = teamId || user?.teamId || '';
  const hasManagerRole = isActiveOrgManager(user, activeTeamId);
  const [searchQuery, setSearchQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  const refreshData = useCallback(async () => {
    if (!hasManagerRole || !accessToken || accessToken.startsWith('demo_') || !activeTeamId) {
      return;
    }
    setRefreshing(true);
    try {
      await fetchRequestsBundle(accessToken, activeTeamId);
    } finally {
      setRefreshing(false);
    }
  }, [hasManagerRole, accessToken, activeTeamId, fetchRequestsBundle]);

  useFocusEffect(
    useCallback(() => {
      void refreshData();
    }, [refreshData])
  );

  if (!hasManagerRole) {
    return (
      <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
        <View style={styles.restrictedWrap}>
          <Ionicons name="lock-closed-outline" size={38} color="#DC2626" />
          <Text style={styles.restrictedTitle}>Manager Access Required</Text>
          <Text style={styles.restrictedSub}>
            Team-wide availability and approved leave rosters are only visible to Organization Owners and Managers.
          </Text>
          <TouchableOpacity style={styles.restrictedBtn} onPress={() => router.back()}>
            <Text style={styles.restrictedBtnText}>Go Back</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  const q = searchQuery.trim().toLowerCase();
  const activeMembers = useMemo(
    () =>
      teamMembers.filter((m) => {
        if (m.membershipStatus === 'REJECTED') return false;
        if (!q) return true;
        return (
          m.name.toLowerCase().includes(q) ||
          (m.rotaEmployeeId || '').toLowerCase().includes(q) ||
          (m.assignedBranch || '').toLowerCase().includes(q)
        );
      }),
    [teamMembers, q]
  );

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
      <View style={styles.topBar}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backButton} hitSlop={8}>
          <Ionicons name="arrow-back" size={20} color="#0F172A" />
        </TouchableOpacity>
        <View style={{ flex: 1, marginLeft: 12 }}>
          <Text style={styles.topBarTitle}>Team Availability Overview</Text>
          <Text style={styles.topBarSubtitle}>Approved schedules, approved leave & conflict flags</Text>
        </View>
        <TouchableOpacity
          style={styles.queueChip}
          onPress={() => router.push('/manager-requests')}
        >
          <Text style={styles.queueChipText}>Approvals</Text>
        </TouchableOpacity>
      </View>

      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void refreshData()} tintColor="#2563EB" />
        }
      >
        <ResponsiveContainer variant="dashboard" padded={false}>
          <View style={styles.searchWrap}>
            <Ionicons name="search" size={16} color="#64748B" />
            <TextInput
              style={styles.searchInput}
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder="Search employee name, ROT-xxxx, or branch..."
              placeholderTextColor="#94A3B8"
            />
          </View>

          {activeMembers.length === 0 ? (
            <View style={styles.emptyCard}>
              <Text style={styles.emptyTitle}>No Team Members Found</Text>
              <Text style={styles.emptySub}>Try adjusting your search query.</Text>
            </View>
          ) : (
            activeMembers.map((member) => {
              const uid = member.userId || member.id;
              const scopedKey = getEmployeeAvailabilityKey(activeTeamId, {
                userId: uid,
                memberId: member.id,
                invitedEmail: member.email,
                staffName: member.name,
              });
              const rules = (scopedKey && employeeAvailabilityByKey[scopedKey]) || [];
              const approvedLeave = leaveRequests.filter(
                (l) => l.userId === uid && l.status === 'APPROVED'
              );
              const flaggedShifts = shifts.filter(
                (s) =>
                  s.assignedUserId === uid &&
                  (s.conflictFlag || s.needsCoverage)
              );

              return (
                <View key={member.id} style={styles.memberCard}>
                  <View style={styles.memberHeader}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.memberName}>
                        {member.name}
                        {member.rotaEmployeeId ? ` (${member.rotaEmployeeId})` : ''}
                      </Text>
                      <Text style={styles.memberMeta}>
                        {member.role}
                        {member.assignedBranch ? ` • ${member.assignedBranch}` : ''}
                      </Text>
                    </View>
                    {flaggedShifts.length > 0 && (
                      <View style={styles.flagBadge}>
                        <Ionicons name="warning" size={12} color="#B45309" />
                        <Text style={styles.flagBadgeText}>
                          {flaggedShifts.length} Shift Conflict{flaggedShifts.length > 1 ? 's' : ''}
                        </Text>
                      </View>
                    )}
                  </View>

                  <View style={styles.daysGrid}>
                    {DAY_SHORT.map((label, idx) => {
                      const r = rules.find((d) => d.dayIndex === idx);
                      const isAvail = r ? r.isAvailable : true;
                      return (
                        <View
                          key={label}
                          style={[
                            styles.dayPill,
                            isAvail ? styles.dayPillOk : styles.dayPillOff,
                          ]}
                        >
                          <Text
                            style={[
                              styles.dayPillLabel,
                              isAvail ? styles.dayPillLabelOk : styles.dayPillLabelOff,
                            ]}
                          >
                            {label}
                          </Text>
                        </View>
                      );
                    })}
                  </View>

                  {approvedLeave.length > 0 && (
                    <View style={styles.leaveStrip}>
                      <Ionicons name="airplane-outline" size={13} color="#0369A1" />
                      <Text style={styles.leaveStripText}>
                        Approved time off: {approvedLeave.map((l) => `${l.startDate}–${l.endDate}`).join(', ')}
                      </Text>
                    </View>
                  )}
                </View>
              );
            })
          )}
        </ResponsiveContainer>
      </ScrollView>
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
  queueChip: {
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 10,
  },
  queueChipText: { fontSize: 12, fontWeight: '800', color: '#2563EB' },
  container: { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 40 },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 10,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 14,
  },
  searchInput: { flex: 1, paddingVertical: 9, paddingHorizontal: 8, fontSize: 13, color: '#0F172A' },
  emptyCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 26,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  emptyTitle: { fontSize: 15, fontWeight: '800', color: '#0F172A' },
  emptySub: { fontSize: 12, color: '#64748B', marginTop: 4 },
  memberCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 12,
  },
  memberHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 10 },
  memberName: { fontSize: 15, fontWeight: '800', color: '#0F172A' },
  memberMeta: { fontSize: 12, color: '#64748B', marginTop: 1 },
  flagBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#FFFBEB',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
  },
  flagBadgeText: { fontSize: 11, fontWeight: '800', color: '#B45309' },
  daysGrid: { flexDirection: 'row', gap: 6 },
  dayPill: { flex: 1, paddingVertical: 6, borderRadius: 8, alignItems: 'center' },
  dayPillOk: { backgroundColor: '#ECFDF5' },
  dayPillOff: { backgroundColor: '#FEF2F2' },
  dayPillLabel: { fontSize: 11, fontWeight: '800' },
  dayPillLabelOk: { color: '#047857' },
  dayPillLabelOff: { color: '#B91C1C' },
  leaveStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 10,
    backgroundColor: '#F0F9FF',
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderRadius: 8,
  },
  leaveStripText: { flex: 1, fontSize: 12, fontWeight: '600', color: '#0369A1' },
  restrictedWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 28,
  },
  restrictedTitle: { fontSize: 18, fontWeight: '800', color: '#0F172A', marginTop: 12 },
  restrictedSub: {
    fontSize: 13,
    color: '#64748B',
    textAlign: 'center',
    marginTop: 6,
    lineHeight: 19,
  },
  restrictedBtn: {
    marginTop: 18,
    backgroundColor: '#2563EB',
    paddingHorizontal: 20,
    paddingVertical: 11,
    borderRadius: 12,
  },
  restrictedBtnText: { fontSize: 14, fontWeight: '800', color: '#FFFFFF' },
});
