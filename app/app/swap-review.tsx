import React, { useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Alert,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { getActiveOrgRole, useAuthStore } from '../store/auth';
import {
  useScheduleStore,
  ShiftScheduleItem,
  getMemberAvailabilityStatus,
  formatEmployeeIdBadge,
} from '../store/schedule';
import { ResponsiveContainer } from '../components/ResponsiveLayout';

type ReviewTab = 'SWAPS' | 'STAFF' | 'LEAVE' | 'DISPUTES';

export default function PendingReviewScreen() {
  const router = useRouter();
  const { user, accessToken } = useAuthStore();
  const {
    teamId,
    shifts,
    teamMembers,
    disputes,
    leaveRequests,
    employeeAvailabilityByKey,
    approveSwap,
    rejectSwap,
    approveMember,
    rejectMember,
    resolveDispute,
    reviewLeaveRequest,
  } = useScheduleStore();

  const [activeTab, setActiveTab] = useState<ReviewTab>('SWAPS');
  const [selectedReplacementStaffId, setSelectedReplacementStaffId] = useState<Record<string, string>>({});

  const activeOrgId = (user?.teamId || '').trim();
  const isOwner = Boolean(activeOrgId && getActiveOrgRole(user, activeOrgId) === 'OWNER');
  const currentUserName = user?.name || 'Manager';
  const pendingSwaps = shifts.filter(
    (s) => s.status === 'SWAP_REQUESTED' && s.swapRoutedTo !== 'PEER'
  );
  const pendingStaff = teamMembers.filter((m) => m.membershipStatus === 'PENDING');
  const pendingLeave = leaveRequests.filter((l) => l.status === 'PENDING');
  const pendingDisputes = disputes.filter((d) => d.status === 'PENDING');
  const activeMembers = teamMembers.filter((m) => m.membershipStatus === 'ACTIVE');

  const totalPending =
    pendingSwaps.length + pendingStaff.length + pendingLeave.length + pendingDisputes.length;

  const handleApproveSwap = async (shift: ShiftScheduleItem) => {
    const replacementId = selectedReplacementStaffId[shift.id] || activeMembers[0]?.id;
    const replacementMember = activeMembers.find((m) => m.id === replacementId);
    if (!replacementMember) {
      Alert.alert('Select Team Member', 'Choose an active team member from this organization.');
      return;
    }
    try {
      await approveSwap(shift.id, {
        userId: replacementMember.userId || replacementMember.id,
        name: replacementMember.name,
        rotaEmployeeId: replacementMember.rotaEmployeeId,
        companyStaffId: replacementMember.companyStaffId ?? null,
      });
      const idBadge = formatEmployeeIdBadge(replacementMember);
      Alert.alert(
        'Swap Approved',
        `Shift "${shift.roleRequired}" reassigned to ${replacementMember.name}${idBadge ? ` (${idBadge})` : ''}.`
      );
    } catch (err: any) {
      Alert.alert('Could Not Approve Swap', err.message);
    }
  };

  const handleRejectSwap = async (shift: ShiftScheduleItem) => {
    try {
      await rejectSwap(shift.id, 'Shift coverage request declined by manager.');
      Alert.alert('Swap Declined', `Shift remains assigned to ${shift.assignedStaffName}.`);
    } catch (err: any) {
      Alert.alert('Read-Only Workspace', err.message);
    }
  };

  const handleApproveMember = async (memberId: string, name: string) => {
    try {
      await approveMember(memberId, accessToken || undefined);
      Alert.alert('Team Member Approved', `${name} is now an active member of your Team.`);
    } catch (err: any) {
      const msg = isOwner
        ? err.message
        : `${err.message} Please contact your organisation Owner regarding billing or seat limits.`;
      Alert.alert(
        'Action Blocked',
        msg,
        isOwner
          ? [
              { text: 'OK' },
              { text: 'View Plans', onPress: () => router.push('/billing') },
            ]
          : [{ text: 'OK' }]
      );
    }
  };

  const handleRejectMember = async (memberId: string, name: string) => {
    try {
      await rejectMember(memberId, accessToken || undefined);
      Alert.alert('Request Rejected', `${name}'s join request was declined.`);
    } catch (err: any) {
      Alert.alert('Read-Only Workspace', err.message);
    }
  };

  const handleReviewLeave = async (id: string, decision: 'APPROVED' | 'REJECTED') => {
    try {
      await reviewLeaveRequest(id, decision);
      Alert.alert(
        decision === 'APPROVED' ? 'Leave Approved' : 'Leave Declined',
        `Time-off request marked as ${decision.toLowerCase()}.`
      );
    } catch (err: any) {
      Alert.alert('Read-Only Workspace', err.message);
    }
  };

  const handleResolveDispute = async (id: string, decision: 'RESOLVED' | 'REJECTED') => {
    try {
      await resolveDispute(
        id,
        decision,
        decision === 'RESOLVED' ? 'Reviewed and adjusted by admin.' : 'Schedule confirmed as published.'
      );
      Alert.alert(decision === 'RESOLVED' ? 'Dispute Resolved' : 'Request Declined');
    } catch (err: any) {
      Alert.alert('Read-Only Workspace', err.message);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
      <View style={styles.topBar}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backButton} hitSlop={8}>
          <Ionicons name="arrow-back" size={20} color="#0F172A" />
        </TouchableOpacity>
        <View style={{ flex: 1, marginLeft: 12 }}>
          <Text style={styles.topBarTitle}>Pending Approvals</Text>
          <Text style={styles.topBarSubtitle}>Swaps, Team, Leave & Disputes</Text>
        </View>
        {totalPending > 0 && (
          <View style={styles.countBadge}>
            <Text style={styles.countBadgeText}>{totalPending} Open</Text>
          </View>
        )}
      </View>

      {/* Segmented Category Tabs */}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.tabScroll} contentContainerStyle={styles.tabRow}>
        {[
          { key: 'SWAPS', label: `Swaps (${pendingSwaps.length})` },
          { key: 'STAFF', label: `Team (${pendingStaff.length})` },
          { key: 'LEAVE', label: `Leave (${pendingLeave.length})` },
          { key: 'DISPUTES', label: `Disputes (${pendingDisputes.length})` },
        ].map((t) => (
          <TouchableOpacity
            key={t.key}
            style={[styles.tabPill, activeTab === t.key && styles.tabPillActive]}
            onPress={() => setActiveTab(t.key as ReviewTab)}
          >
            <Text style={[styles.tabPillText, activeTab === t.key && styles.tabPillTextActive]}>
              {t.label}
            </Text>
          </TouchableOpacity>
        ))}
      </ScrollView>

      <ScrollView style={styles.container} contentContainerStyle={styles.scrollContent}>
        <ResponsiveContainer variant="dashboard" padded={false}>
        {activeTab === 'SWAPS' && (
          pendingSwaps.length === 0 ? (
            <EmptyBox title="No Pending Swaps" desc="All shift swap requests have been reviewed." />
          ) : (
            pendingSwaps.map((swapShift) => {
              const replacementId =
                selectedReplacementStaffId[swapShift.id] || activeMembers[0]?.id;

              return (
                <View key={swapShift.id} style={styles.reviewCard}>
                  <View style={styles.cardTop}>
                    <View style={styles.deptBadge}>
                      <Text style={styles.deptBadgeText}>{swapShift.department}</Text>
                    </View>
                    <View style={styles.pendingTag}>
                      <Text style={styles.pendingTagText}>Swap Requested</Text>
                    </View>
                  </View>

                  <Text style={styles.roleTitle}>{swapShift.roleRequired}</Text>
                  <Text style={styles.metaText}>
                    Requested by: {swapShift.assignedStaffName}
                    {swapShift.rotaEmployeeId ? ` (${swapShift.rotaEmployeeId})` : ''} • {new Date(swapShift.startTime).toLocaleDateString()}
                  </Text>
                  {swapShift.notes && <Text style={styles.notesBox}>{swapShift.notes}</Text>}

                  <Text style={styles.selectorLabel}>Assign Covering Team Member:</Text>
                  <View style={styles.chipWrap}>
                    {activeMembers.map((member) => {
                      const selected = replacementId === member.id;
                      const idBadge = formatEmployeeIdBadge(member);
                      const avail = getMemberAvailabilityStatus(
                        {
                          teamId: activeOrgId,
                          userId: member.userId || member.id,
                          invitedEmail: member.email,
                          staffName: member.name,
                        },
                        swapShift.startTime,
                        employeeAvailabilityByKey
                      );
                      return (
                        <TouchableOpacity
                          key={member.id}
                          style={[styles.staffChip, selected && styles.staffChipSelected]}
                          onPress={() =>
                            setSelectedReplacementStaffId((prev) => ({ ...prev, [swapShift.id]: member.id }))
                          }
                        >
                          <Text style={[styles.staffChipText, selected && styles.staffChipTextSelected]}>
                            {member.name}
                            {idBadge ? ` (${idBadge})` : ''}
                            {member.assignedBranch ? ` · ${member.assignedBranch}` : ''} • {avail.label}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>

                  <View style={styles.actionRow}>
                    <TouchableOpacity style={styles.approveBtn} onPress={() => handleApproveSwap(swapShift)}>
                      <Ionicons name="checkmark-circle" size={16} color="#FFFFFF" style={{ marginRight: 6 }} />
                      <Text style={styles.approveBtnText}>Approve Swap</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={styles.rejectBtn} onPress={() => handleRejectSwap(swapShift)}>
                      <Text style={styles.rejectBtnText}>Decline</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              );
            })
          )
        )}

        {activeTab === 'STAFF' && (
          pendingStaff.length === 0 ? (
            <EmptyBox title="No Join Requests" desc="No pending team members waiting for approval." />
          ) : (
            pendingStaff.map((member) => (
              <View key={member.id} style={styles.reviewCard}>
                <View style={styles.memberRow}>
                  <View style={styles.memberAvatar}>
                    <Text style={styles.memberAvatarText}>
                      {member.name.substring(0, 2).toUpperCase()}
                    </Text>
                  </View>
                  <View style={{ flex: 1, marginLeft: 12 }}>
                    <Text style={styles.roleTitle}>{member.name}</Text>
                    <Text style={styles.metaText}>{member.email}</Text>
                    <View style={[styles.deptBadge, { alignSelf: 'flex-start', marginTop: 4 }]}>
                      <Text style={styles.deptBadgeText}>
                        Requested: {member.role} • {member.skillArea}
                      </Text>
                    </View>
                  </View>
                </View>

                <View style={styles.actionRow}>
                  <TouchableOpacity
                    style={styles.approveBtn}
                    onPress={() => handleApproveMember(member.id, member.name)}
                  >
                    <Ionicons name="person-add" size={15} color="#FFFFFF" style={{ marginRight: 6 }} />
                    <Text style={styles.approveBtnText}>Approve & Add to Team</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.rejectBtn}
                    onPress={() => handleRejectMember(member.id, member.name)}
                  >
                    <Text style={styles.rejectBtnText}>Reject</Text>
                  </TouchableOpacity>
                </View>
              </View>
            ))
          )
        )}

        {activeTab === 'LEAVE' && (
          pendingLeave.length === 0 ? (
            <EmptyBox title="No Leave Requests" desc="No pending PTO / time-off requests to review." />
          ) : (
            pendingLeave.map((req) => (
              <View key={req.id} style={styles.reviewCard}>
                <View style={styles.cardTop}>
                  <View style={styles.deptBadge}>
                    <Text style={styles.deptBadgeText}>{req.leaveType} LEAVE</Text>
                  </View>
                  <View style={styles.pendingTag}>
                    <Text style={styles.pendingTagText}>Pending PTO</Text>
                  </View>
                </View>

                <Text style={styles.roleTitle}>{req.staffName}</Text>
                <Text style={styles.metaText}>
                  Dates: {req.startDate} → {req.endDate}
                </Text>
                {req.reason ? <Text style={styles.notesBox}>{req.reason}</Text> : null}

                <View style={styles.actionRow}>
                  <TouchableOpacity
                    style={styles.approveBtn}
                    onPress={() => handleReviewLeave(req.id, 'APPROVED')}
                  >
                    <Text style={styles.approveBtnText}>Approve Leave</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.rejectBtn}
                    onPress={() => handleReviewLeave(req.id, 'REJECTED')}
                  >
                    <Text style={styles.rejectBtnText}>Decline</Text>
                  </TouchableOpacity>
                </View>
              </View>
            ))
          )
        )}

        {activeTab === 'DISPUTES' && (
          pendingDisputes.length === 0 ? (
            <EmptyBox title="No Open Disputes" desc="No pending shift disputes or schedule requests." />
          ) : (
            pendingDisputes.map((d) => (
              <View key={d.id} style={styles.reviewCard}>
                <View style={styles.cardTop}>
                  <View style={styles.deptBadge}>
                    <Text style={styles.deptBadgeText}>{d.category.replace('_', ' ')}</Text>
                  </View>
                  <View style={styles.pendingTag}>
                    <Text style={styles.pendingTagText}>Admin Review</Text>
                  </View>
                </View>

                <Text style={styles.roleTitle}>{d.roleRequired}</Text>
                <Text style={styles.metaText}>Submitted by: {d.staffName}</Text>
                <Text style={styles.notesBox}>"{d.reason}"</Text>

                <View style={styles.actionRow}>
                  <TouchableOpacity
                    style={styles.approveBtn}
                    onPress={() => handleResolveDispute(d.id, 'RESOLVED')}
                  >
                    <Ionicons name="checkmark-done" size={16} color="#FFFFFF" style={{ marginRight: 6 }} />
                    <Text style={styles.approveBtnText}>Resolve Request</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.rejectBtn}
                    onPress={() => handleResolveDispute(d.id, 'REJECTED')}
                  >
                    <Text style={styles.rejectBtnText}>Reject</Text>
                  </TouchableOpacity>
                </View>
              </View>
            ))
          )
        )}
        </ResponsiveContainer>
      </ScrollView>
    </SafeAreaView>
  );
}

function EmptyBox({ title, desc }: { title: string; desc: string }) {
  return (
    <View style={styles.emptyCard}>
      <View style={styles.emptyIconCircle}>
        <Ionicons name="checkmark-done" size={34} color="#2563EB" />
      </View>
      <Text style={styles.emptyTitle}>{title}</Text>
      <Text style={styles.emptyDesc}>{desc}</Text>
    </View>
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
  countBadge: { backgroundColor: '#EFF6FF', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 10 },
  countBadgeText: { fontSize: 11, fontWeight: '800', color: '#2563EB' },
  tabScroll: { maxHeight: 58, backgroundColor: '#FFFFFF', borderBottomWidth: 1, borderColor: '#DBEAFE' },
  tabRow: { flexDirection: 'row', paddingHorizontal: 16, paddingVertical: 10, gap: 8 },
  tabPill: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: '#F1F5F9',
    alignItems: 'center',
  },
  tabPillActive: { backgroundColor: '#2563EB' },
  tabPillText: { fontSize: 12, fontWeight: '700', color: '#475569' },
  tabPillTextActive: { color: '#FFFFFF' },
  container: { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 40 },
  reviewCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 16,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    marginBottom: 14,
  },
  cardTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  deptBadge: { backgroundColor: '#EFF6FF', paddingHorizontal: 9, paddingVertical: 4, borderRadius: 8 },
  deptBadgeText: { fontSize: 10, fontWeight: '700', color: '#1D4ED8' },
  pendingTag: { backgroundColor: '#FEF3C7', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8 },
  pendingTagText: { fontSize: 10, fontWeight: '700', color: '#B45309' },
  roleTitle: { fontSize: 16, fontWeight: '800', color: '#0F172A', marginBottom: 4 },
  metaText: { fontSize: 12, color: '#64748B', marginBottom: 10 },
  notesBox: {
    backgroundColor: '#F8FAFF',
    padding: 10,
    borderRadius: 10,
    fontSize: 12,
    color: '#334155',
    marginBottom: 12,
  },
  selectorLabel: { fontSize: 12, fontWeight: '700', color: '#334155', marginBottom: 8 },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 14 },
  staffChip: {
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 8,
  },
  staffChipSelected: { backgroundColor: '#EFF6FF', borderColor: '#2563EB' },
  staffChipText: { fontSize: 12, fontWeight: '600', color: '#475569' },
  staffChipTextSelected: { color: '#2563EB', fontWeight: '800' },
  memberRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 14 },
  memberAvatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#2563EB',
    justifyContent: 'center',
    alignItems: 'center',
  },
  memberAvatarText: { color: '#FFFFFF', fontSize: 14, fontWeight: '800' },
  actionRow: {
    flexDirection: 'row',
    gap: 10,
    borderTopWidth: 1,
    borderTopColor: '#EFF6FF',
    paddingTop: 12,
  },
  approveBtn: {
    flex: 2,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#2563EB',
    paddingVertical: 12,
    borderRadius: 12,
  },
  approveBtnText: { color: '#FFFFFF', fontSize: 13, fontWeight: '800' },
  rejectBtn: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    paddingVertical: 12,
    borderRadius: 12,
  },
  rejectBtnText: { color: '#DC2626', fontSize: 13, fontWeight: '700' },
  emptyCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 36,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    marginTop: 12,
  },
  emptyIconCircle: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 14,
  },
  emptyTitle: { fontSize: 17, fontWeight: '800', color: '#0F172A', marginBottom: 4 },
  emptyDesc: { fontSize: 13, color: '#64748B', textAlign: 'center' },
});
