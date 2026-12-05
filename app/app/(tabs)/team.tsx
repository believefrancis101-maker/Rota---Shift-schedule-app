import React, { useCallback, useRef, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  StyleSheet,
  Alert,
  RefreshControl,
  Platform,
  Share,
  Modal,
  TextInput,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { getActiveOrgRole, isActiveOrgManager, useAuthStore } from '../../store/auth';
import {
  useScheduleStore,
  resolveDepartmentLabel,
  formatEmployeeIdBadge,
  formatEmployeeDetailsLine,
  TeamMemberItem,
} from '../../store/schedule';
import { ResponsiveContainer } from '../../components/ResponsiveLayout';
import { DepartmentFilterBar, SearchBarField } from '../../components/ScheduleWidgets';
import { EmailVerificationModal } from '../../components/EmailVerificationModal';
import { ListSkeleton, OfflineBanner, ErrorStateCard, EmptyStateCard } from '../../components/StateViews';
import { COPY } from '../../constants/copy';
import { useResponsiveLayout } from '../../utils/responsive';
import { getBrowserInviteUrl } from '../../utils/api';

export default function TeamScreen() {
  const router = useRouter();
  const layout = useResponsiveLayout();
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const { user, accessToken, setMemberships } = useAuthStore();
  const [verifyModalVisible, setVerifyModalVisible] = useState(false);
  const {
    teamId,
    companyName,
    teamMembers,
    localPersonalInvites,
    departments,
    departmentLabelByOrg,
    selectedDepartment,
    setSelectedDepartment,
    teamFilter,
    setTeamFilter,
    searchQuery,
    setSearchQuery,
    syncStatus,
    syncError,
    hasSyncedOnce,
    syncFromServer,
    approveMember,
    rejectMember,
    updateMemberCompanyStaffId,
    scrollPositions,
    setScrollPosition,
  } = useScheduleStore();

  const [refreshing, setRefreshing] = useState(false);
  const [editingMember, setEditingMember] = useState<TeamMemberItem | null>(null);
  const [staffIdDraft, setStaffIdDraft] = useState('');
  const [savingStaffId, setSavingStaffId] = useState(false);

  const activeOrgId = (user?.teamId || '').trim();
  const activeOrgRole = getActiveOrgRole(user, activeOrgId);

  const refreshTeam = useCallback(
    async (showSpinner = false) => {
      if (!user || !accessToken || accessToken.startsWith('demo_')) return;
      if (showSpinner) setRefreshing(true);
      try {
        await syncFromServer(
          accessToken,
          activeOrgRole || 'STAFF',
          activeOrgId,
          user.name,
          (mems) => {
            if (Array.isArray(mems) && mems.length > 0) setMemberships(mems);
          }
        );
      } finally {
        if (showSpinner) setRefreshing(false);
      }
    },
    [user?.id, accessToken, activeOrgRole, activeOrgId, user?.name, syncFromServer, setMemberships]
  );

  useFocusEffect(
    useCallback(() => {
      void refreshTeam(false);
      const savedY = scrollPositions.team;
      if (savedY > 0) {
        requestAnimationFrame(() => scrollRef.current?.scrollTo({ y: savedY, animated: false }));
      }
    }, [refreshTeam])
  );

  const isCompany = isActiveOrgManager(user, activeOrgId);
  const q = searchQuery.trim().toLowerCase();
  const matchesUnit = (text?: string) =>
    selectedDepartment === 'ALL' || (text || '').toLowerCase().includes(selectedDepartment.toLowerCase());

  const activeMembers = teamMembers.filter((m) => m.membershipStatus === 'ACTIVE');
  const pendingMembers = teamMembers.filter((m) => m.membershipStatus === 'PENDING');

  const joinedEmails = new Set(teamMembers.map((m) => m.email.toLowerCase()));
  const unacceptedInvites = localPersonalInvites.filter(
    (inv) => !joinedEmails.has(inv.email.toLowerCase())
  );

  const filteredAll = teamMembers.filter(
    (m) =>
      m.membershipStatus !== 'REJECTED' &&
      matchesUnit(m.skillArea) &&
      (!q ||
        m.name.toLowerCase().includes(q) ||
        m.email.toLowerCase().includes(q) ||
        m.skillArea.toLowerCase().includes(q) ||
        (m.rotaEmployeeId || '').toLowerCase().includes(q) ||
        (m.companyStaffId || '').toLowerCase().includes(q) ||
        (m.assignedBranch || '').toLowerCase().includes(q))
  );
  const filteredPending = pendingMembers.filter(
    (m) =>
      matchesUnit(m.skillArea) &&
      (!q ||
        m.name.toLowerCase().includes(q) ||
        m.email.toLowerCase().includes(q) ||
        (m.rotaEmployeeId || '').toLowerCase().includes(q) ||
        (m.companyStaffId || '').toLowerCase().includes(q))
  );
  const filteredInvited = unacceptedInvites.filter(
    (inv) =>
      matchesUnit(inv.skillArea) &&
      (!q ||
        inv.fullName.toLowerCase().includes(q) ||
        inv.email.toLowerCase().includes(q) ||
        (inv.companyStaffId || '').toLowerCase().includes(q))
  );

  const handleSaveStaffId = async () => {
    if (!editingMember) return;
    setSavingStaffId(true);
    try {
      await updateMemberCompanyStaffId(
        editingMember.userId || editingMember.id,
        staffIdDraft.trim() || null,
        accessToken || undefined
      );
      setEditingMember(null);
    } catch (err: any) {
      Alert.alert('Could Not Update Staff ID', err.message || 'Duplicate or invalid Company Staff ID.');
    } finally {
      setSavingStaffId(false);
    }
  };

  const handleCopyInviteLink = async (deepLink: string, email: string) => {
    const webUrl = getBrowserInviteUrl(deepLink.replace('rota://', '/'));
    const link = webUrl || deepLink;
    if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(link);
      Alert.alert('Invite link copied', `Invite link for ${email} copied to clipboard.`);
      return;
    }
    try {
      await Share.share({ message: `Join ${companyName} on Rota: ${link}` });
    } catch {
      Alert.alert('Invite Link', link);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
      <ScrollView
        ref={scrollRef}
        style={styles.container}
        contentContainerStyle={[styles.scrollContent, { paddingHorizontal: layout.horizontalPadding }]}
        onScroll={(e) => setScrollPosition('team', e.nativeEvent.contentOffset.y)}
        scrollEventThrottle={100}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void refreshTeam(true)} tintColor="#2563EB" />
        }
      >
        <ResponsiveContainer variant="dashboard" padded={false}>
          <View style={styles.headerRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.pageTitle}>{COPY.team.title}</Text>
              <Text style={styles.pageSub}>{COPY.team.subtitle(companyName)}</Text>
            </View>
            {isCompany && (
              <TouchableOpacity
                style={styles.addMemberBtn}
                onPress={() => {
                  if (user?.emailVerified === false) {
                    setVerifyModalVisible(true);
                    return;
                  }
                  router.push('/invite-staff');
                }}
                accessibilityRole="button"
                accessibilityLabel={COPY.team.addMemberBtn}
              >
                <Ionicons name="person-add" size={16} color="#FFFFFF" />
                <Text style={styles.addMemberText}>{COPY.team.addMemberBtn}</Text>
              </TouchableOpacity>
            )}
          </View>

          {syncStatus === 'OFFLINE' && <OfflineBanner onRetry={() => void refreshTeam(true)} />}

          <DepartmentFilterBar
            departments={departments}
            selectedDepartment={selectedDepartment}
            onSelect={setSelectedDepartment}
            horizontalPadding={layout.horizontalPadding}
            departmentLabelPlural={resolveDepartmentLabel(departmentLabelByOrg, activeOrgId || (!user ? teamId : '')).plural}
          />

          <SearchBarField
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="Search team members or pending invites..."
          />

          {/* Sub-filter pills: All / Pending / Invited (admin/manager only for pending & invited) */}
          {isCompany && (
            <View style={styles.filterRow}>
              {[
                { key: 'ALL' as const, label: `${COPY.team.filters.all} (${activeMembers.length + pendingMembers.length})` },
                { key: 'PENDING' as const, label: `${COPY.team.filters.pending} (${pendingMembers.length})` },
                { key: 'INVITED' as const, label: `${COPY.team.filters.invited} (${unacceptedInvites.length})` },
              ].map((pill) => {
                const active = teamFilter === pill.key;
                return (
                  <TouchableOpacity
                    key={pill.key}
                    style={[styles.filterPill, active && styles.filterPillActive]}
                    onPress={() => setTeamFilter(pill.key)}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                  >
                    <Text style={[styles.filterPillText, active && styles.filterPillTextActive]}>
                      {pill.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          )}

          {syncStatus === 'LOADING' && !hasSyncedOnce ? (
            <ListSkeleton rows={3} />
          ) : syncStatus === 'ERROR' && teamMembers.length === 0 ? (
            <ErrorStateCard message={syncError} onRetry={() => void refreshTeam(true)} />
          ) : isCompany && teamFilter === 'PENDING' ? (
            filteredPending.length === 0 ? (
              <EmptyStateCard
                icon="checkmark-done-circle-outline"
                title={COPY.team.emptyPendingTitle}
                subtitle={COPY.team.emptyPendingSub}
              />
            ) : (
              <View style={{ gap: 10 }}>
                {filteredPending.map((member) => {
                  const idBadge = formatEmployeeIdBadge(member);
                  return (
                  <View key={member.id} style={styles.memberCard}>
                    <View style={styles.memberRow}>
                      <View style={styles.avatar}>
                        <Text style={styles.avatarText}>{member.name.substring(0, 2).toUpperCase()}</Text>
                      </View>
                      <View style={{ flex: 1 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                          <Text style={styles.memberName}>{member.name}</Text>
                          {Boolean(idBadge) && (
                            <View style={{ backgroundColor: '#EFF6FF', borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 }}>
                              <Text style={{ fontSize: 10, fontWeight: '700', color: '#1D4ED8' }}>{idBadge}</Text>
                            </View>
                          )}
                        </View>
                        <Text style={styles.memberMeta}>
                          {member.assignedBranch ? `${member.assignedBranch} · ` : ''}{member.email}
                        </Text>
                      </View>
                      <View style={styles.pendingChip}>
                        <Text style={styles.pendingChipText}>Pending</Text>
                      </View>
                    </View>
                    <View style={styles.actionRow}>
                      <TouchableOpacity
                        style={styles.approveBtn}
                        onPress={async () => {
                          try {
                            await approveMember(member.id, accessToken || undefined);
                            Alert.alert('Approved', `${member.name} joined your Team.`);
                          } catch (err: any) {
                            Alert.alert(COPY.trial.readOnlyAlertTitle, err.message);
                          }
                        }}
                      >
                        <Text style={styles.approveBtnText}>{COPY.team.approveBtn}</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={styles.declineBtn}
                        onPress={async () => {
                          try {
                            await rejectMember(member.id, accessToken || undefined);
                          } catch (err: any) {
                            Alert.alert(COPY.trial.readOnlyAlertTitle, err.message);
                          }
                        }}
                      >
                        <Text style={styles.declineBtnText}>{COPY.team.declineBtn}</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                );
                })}
              </View>
            )
          ) : isCompany && teamFilter === 'INVITED' ? (
            filteredInvited.length === 0 ? (
              <EmptyStateCard
                icon="mail-open-outline"
                title={COPY.team.emptyInvitedTitle}
                subtitle={COPY.team.emptyInvitedSub}
                actionLabel={COPY.team.addMemberBtn}
                onAction={() => {
                  if (user?.emailVerified === false) {
                    setVerifyModalVisible(true);
                    return;
                  }
                  router.push('/invite-staff');
                }}
              />
            ) : (
              <View style={{ gap: 10 }}>
                {filteredInvited.map((inv) => (
                  <View key={inv.id} style={styles.memberCard}>
                    <View style={styles.memberRow}>
                      <View style={[styles.avatar, { backgroundColor: '#EFF6FF' }]}>
                        <Text style={[styles.avatarText, { color: '#2563EB' }]}>
                          {inv.fullName.substring(0, 2).toUpperCase()}
                        </Text>
                      </View>
                      <View style={{ flex: 1 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                          <Text style={styles.memberName}>{inv.fullName}</Text>
                          {Boolean(inv.companyStaffId) && (
                            <View style={{ backgroundColor: '#EFF6FF', borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 }}>
                              <Text style={{ fontSize: 10, fontWeight: '700', color: '#1D4ED8' }}>{inv.companyStaffId}</Text>
                            </View>
                          )}
                        </View>
                        <Text style={styles.memberMeta}>
                          {inv.assignedBranch ? `${inv.assignedBranch} · ` : ''}{inv.skillArea} · {inv.email}
                        </Text>
                      </View>
                      <View style={styles.invitedChip}>
                        <Text style={styles.invitedChipText}>Not joined</Text>
                      </View>
                    </View>
                    <TouchableOpacity
                      style={styles.copyLinkBtn}
                      onPress={() => void handleCopyInviteLink(inv.deepLink, inv.email)}
                    >
                      <Ionicons name="link-outline" size={16} color="#2563EB" />
                      <Text style={styles.copyLinkText}>{COPY.team.resendInviteBtn}</Text>
                    </TouchableOpacity>
                  </View>
                ))}
              </View>
            )
          ) : filteredAll.length === 0 ? (
            <EmptyStateCard
              icon="people-outline"
              title={COPY.team.emptyAllTitle}
              subtitle={isCompany ? COPY.team.emptyAllSub : 'Connect with an organization to view your teammates here.'}
              actionLabel={isCompany ? COPY.team.addMemberBtn : undefined}
              onAction={
                isCompany
                  ? () => {
                      if (user?.emailVerified === false) {
                        setVerifyModalVisible(true);
                        return;
                      }
                      router.push('/invite-staff');
                    }
                  : undefined
              }
            />
          ) : (
            <View style={{ gap: 10 }}>
              {filteredAll.map((member) => {
                const isPending = member.membershipStatus === 'PENDING';
                const idBadge = formatEmployeeIdBadge(member);
                const detailsLine = formatEmployeeDetailsLine(member);
                return (
                  <View key={member.id} style={styles.memberCard}>
                    <View style={styles.memberRow}>
                      <View style={styles.avatar}>
                        <Text style={styles.avatarText}>{member.name.substring(0, 2).toUpperCase()}</Text>
                      </View>
                      <View style={{ flex: 1 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                          <Text style={styles.memberName}>{member.name}</Text>
                          {Boolean(idBadge) && (
                            <View style={{ backgroundColor: '#EFF6FF', borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 }}>
                              <Text style={{ fontSize: 10, fontWeight: '700', color: '#1D4ED8' }}>{idBadge}</Text>
                            </View>
                          )}
                        </View>
                        <Text style={styles.memberMeta}>
                          {detailsLine} · {member.email}
                        </Text>
                      </View>
                      <View style={isPending ? styles.pendingChip : styles.activeChip}>
                        <Text style={isPending ? styles.pendingChipText : styles.activeChipText}>
                          {isPending ? 'Pending' : member.role === 'OWNER' ? 'Admin' : 'Active'}
                        </Text>
                      </View>
                    </View>
                    {isCompany && (
                      <TouchableOpacity
                        style={{ alignSelf: 'flex-start', marginTop: 8, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8, backgroundColor: '#F8FAFF', borderWidth: 1, borderColor: '#DBEAFE', flexDirection: 'row', alignItems: 'center', gap: 5 }}
                        onPress={() => {
                          setEditingMember(member);
                          setStaffIdDraft(member.companyStaffId || '');
                        }}
                      >
                        <Ionicons name="id-card-outline" size={14} color="#2563EB" />
                        <Text style={{ fontSize: 11, fontWeight: '700', color: '#1D4ED8' }}>
                          {member.companyStaffId ? `Edit Staff ID (${member.companyStaffId})` : 'Set Company Staff ID'}
                        </Text>
                      </TouchableOpacity>
                    )}
                  </View>
                );
              })}
            </View>
          )}
        </ResponsiveContainer>
      </ScrollView>

      <Modal visible={Boolean(editingMember)} transparent animationType="fade" onRequestClose={() => setEditingMember(null)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(15, 23, 42, 0.45)', justifyContent: 'center', padding: 20 }}>
          <View style={{ backgroundColor: '#FFFFFF', borderRadius: 16, padding: 18, maxWidth: 420, width: '100%', alignSelf: 'center' }}>
            <Text style={{ fontSize: 16, fontWeight: '800', color: '#0F172A' }}>
              Company Staff ID — {editingMember?.name}
            </Text>
            {Boolean(editingMember?.rotaEmployeeId) && (
              <Text style={{ fontSize: 12, color: '#64748B', marginTop: 4 }}>
                Immutable Rota ID: {editingMember?.rotaEmployeeId}
              </Text>
            )}
            <TextInput
              style={{ marginTop: 12, borderWidth: 1, borderColor: '#DBEAFE', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14, color: '#0F172A' }}
              placeholder="e.g. EMP-001 (leave blank to clear)"
              placeholderTextColor="#94A3B8"
              autoCapitalize="characters"
              value={staffIdDraft}
              onChangeText={setStaffIdDraft}
            />
            <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 10, marginTop: 14 }}>
              <TouchableOpacity
                style={{ paddingHorizontal: 14, paddingVertical: 9, borderRadius: 10, backgroundColor: '#F1F5F9' }}
                onPress={() => setEditingMember(null)}
              >
                <Text style={{ fontSize: 13, fontWeight: '700', color: '#475569' }}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={{ paddingHorizontal: 16, paddingVertical: 9, borderRadius: 10, backgroundColor: '#2563EB', opacity: savingStaffId ? 0.6 : 1 }}
                disabled={savingStaffId}
                onPress={() => void handleSaveStaffId()}
              >
                <Text style={{ fontSize: 13, fontWeight: '700', color: '#FFFFFF' }}>
                  {savingStaffId ? 'Saving...' : 'Save Staff ID'}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      <EmailVerificationModal
        visible={verifyModalVisible}
        onClose={() => setVerifyModalVisible(false)}
        contextSubtitle={COPY.emailVerification.gatePromptSub}
        onVerified={() => router.push('/invite-staff')}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: '#F0F4FF' },
  container: { flex: 1 },
  scrollContent: { paddingTop: 12, paddingBottom: 40 },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    marginBottom: 14,
  },
  pageTitle: { fontSize: 22, fontWeight: '900', color: '#0F172A' },
  pageSub: { fontSize: 12, color: '#475569', marginTop: 2 },
  addMemberBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: '#2563EB',
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 12,
  },
  addMemberText: { color: '#FFFFFF', fontSize: 13, fontWeight: '800' },
  filterRow: { flexDirection: 'row', gap: 8, marginBottom: 14 },
  filterPill: {
    flex: 1,
    minHeight: 44,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 6,
  },
  filterPillActive: { backgroundColor: '#2563EB', borderColor: '#2563EB' },
  filterPillText: { fontSize: 12, fontWeight: '700', color: '#475569' },
  filterPillTextActive: { color: '#FFFFFF' },
  memberCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 14,
    borderWidth: 1,
    borderColor: '#DBEAFE',
  },
  memberRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  avatar: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: '#2563EB',
    justifyContent: 'center',
    alignItems: 'center',
  },
  avatarText: { color: '#FFFFFF', fontSize: 13, fontWeight: '800' },
  memberName: { fontSize: 14, fontWeight: '800', color: '#0F172A' },
  memberMeta: { fontSize: 12, color: '#475569', marginTop: 2 },
  activeChip: { backgroundColor: '#ECFDF5', paddingHorizontal: 9, paddingVertical: 4, borderRadius: 8 },
  activeChipText: { fontSize: 11, fontWeight: '800', color: '#065F46' },
  pendingChip: { backgroundColor: '#FFFBEB', paddingHorizontal: 9, paddingVertical: 4, borderRadius: 8 },
  pendingChipText: { fontSize: 11, fontWeight: '800', color: '#92400E' },
  invitedChip: { backgroundColor: '#EFF6FF', paddingHorizontal: 9, paddingVertical: 4, borderRadius: 8 },
  invitedChipText: { fontSize: 11, fontWeight: '800', color: '#1D4ED8' },
  actionRow: { flexDirection: 'row', gap: 10, marginTop: 12 },
  approveBtn: {
    flex: 1,
    minHeight: 44,
    backgroundColor: '#2563EB',
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  approveBtnText: { color: '#FFFFFF', fontSize: 13, fontWeight: '800' },
  declineBtn: {
    flex: 1,
    minHeight: 44,
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  declineBtnText: { color: '#DC2626', fontSize: 13, fontWeight: '800' },
  copyLinkBtn: {
    marginTop: 10,
    minHeight: 44,
    flexDirection: 'row',
    gap: 6,
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  copyLinkText: { color: '#1D4ED8', fontSize: 13, fontWeight: '700' },
});
