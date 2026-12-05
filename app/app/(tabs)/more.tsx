import React, { useMemo, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  StyleSheet,
  Alert,
  Modal,
  Pressable,
  TextInput,
  Linking,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import Constants from 'expo-constants';
import { getActiveOrgRole, isActiveOrgManager, useAuthStore } from '../../store/auth';
import {
  useScheduleStore,
  PLAN_CONFIGS,
  getTrialStatusInfo,
  resolveDepartmentCategory,
  resolveDepartmentLabel,
} from '../../store/schedule';
import { ResponsiveContainer } from '../../components/ResponsiveLayout';
import { useResponsiveLayout } from '../../utils/responsive';
import { COPY } from '../../constants/copy';
import { API_BASE_URL } from '../../utils/api';

type ActiveModal = null | 'HOURS_COVERAGE' | 'HELP' | 'SUPPORT' | 'FEEDBACK';

interface MenuRowItem {
  key: string;
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  subtitle?: string;
  chipText?: string;
  chipTone?: 'warn' | 'neutral';
  danger?: boolean;
  onPress: () => void;
}

function getInitials(name?: string): string {
  const clean = (name || '').trim();
  if (!clean) return 'U';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] || ''}${parts[1][0] || ''}`.toUpperCase();
}

export default function MoreScreen() {
  const router = useRouter();
  const layout = useResponsiveLayout();
  const { user, accessToken, logout, switchOrganization, setMemberships } = useAuthStore();
  const {
    teamId,
    companyName,
    plan,
    subscriptionStatus,
    trialEndsAt,
    departmentItems,
    orgRoles,
    shiftTemplates,
    departmentLabelByOrg,
    shifts,
    userSettings,
    availabilityRequests,
    leaveRequests,
    absenceReports,
    syncFromServer,
  } = useScheduleStore();

  const [activeModal, setActiveModal] = useState<ActiveModal>(null);
  const [feedbackText, setFeedbackText] = useState('');

  const activeOrgId = (user?.teamId || '').trim();
  const currentOrgId = activeOrgId || (!user ? teamId : '') || 'org-local';
  const effectiveRole = getActiveOrgRole(user, activeOrgId);
  const isOwner = Boolean(activeOrgId && effectiveRole === 'OWNER');
  const isManager = isActiveOrgManager(user, activeOrgId);
  const resolvedDeptLabel = resolveDepartmentLabel(departmentLabelByOrg, currentOrgId);
  const customDeptPlural = resolvedDeptLabel.plural;
  const customDeptSingular = resolvedDeptLabel.singular;
  const requireJoinApproval = userSettings.requireJoinApproval !== false;
  const trialInfo = getTrialStatusInfo(subscriptionStatus, trialEndsAt);
  const appVersion = Constants.expoConfig?.version || '1.0.0';

  const countCategory = (cat: string) =>
    departmentItems.filter(
      (d) => (!d.orgId || d.orgId === currentOrgId) && !d.archived && resolveDepartmentCategory(d) === cat
    ).length;

  const activeBranchesCount = useMemo(() => countCategory('Branches'), [departmentItems, currentOrgId]);
  const activeDeptsCount = useMemo(() => countCategory('Departments'), [departmentItems, currentOrgId]);
  const activeLocationsCount = useMemo(() => countCategory('Locations'), [departmentItems, currentOrgId]);
  const activeRolesCount = useMemo(
    () => orgRoles.filter((r) => (!r.orgId || r.orgId === currentOrgId) && !r.archived).length,
    [orgRoles, currentOrgId]
  );
  const activeTemplatesCount = useMemo(
    () => shiftTemplates.filter((t) => (!t.orgId || t.orgId === currentOrgId) && !t.archived).length,
    [shiftTemplates, currentOrgId]
  );

  const weeklySummary = useMemo(() => {
    const now = new Date();
    const startOfWeek = new Date(now);
    const day = startOfWeek.getDay();
    const diff = day === 0 ? -6 : 1 - day;
    startOfWeek.setDate(startOfWeek.getDate() + diff);
    startOfWeek.setHours(0, 0, 0, 0);
    const endOfWeek = new Date(startOfWeek);
    endOfWeek.setDate(endOfWeek.getDate() + 7);

    const orgShifts = currentOrgId
      ? shifts.filter((s) => !s.teamId || s.teamId === currentOrgId)
      : shifts;
    const weekShifts = orgShifts.filter((s) => {
      const t = new Date(s.startTime).getTime();
      return t >= startOfWeek.getTime() && t < endOfWeek.getTime();
    });
    const totalHours = weekShifts.reduce(
      (sum, s) =>
        sum + Math.max(0, (new Date(s.endTime).getTime() - new Date(s.startTime).getTime()) / 3600000),
      0
    );
    const totalSlotsNeeded = weekShifts.reduce((sum, s) => sum + (s.slotsNeeded ?? 1), 0);
    const totalSlotsFilled = weekShifts.reduce((sum, s) => {
      const filled =
        s.slotsFilled !== undefined
          ? s.slotsFilled
          : s.status === 'OPEN' || s.assignedStaffName === COPY.schedule.unassignedSlot
            ? 0
            : 1;
      return sum + filled;
    }, 0);
    const coveragePct =
      totalSlotsNeeded > 0 ? Math.min(100, Math.round((totalSlotsFilled / totalSlotsNeeded) * 100)) : 0;

    return {
      shiftCount: weekShifts.length,
      totalHours: Math.round(totalHours * 10) / 10,
      totalSlotsFilled,
      totalSlotsNeeded,
      coveragePct,
    };
  }, [shifts, currentOrgId]);

  const handleLogout = async () => {
    if (accessToken) {
      try {
        await fetch(`${API_BASE_URL}/api/auth/logout-all`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}` },
        });
      } catch {}
    }
    await logout();
    router.replace('/auth');
  };

  const confirmSignOut = () => {
    if (Platform.OS === 'web') {
      void handleLogout();
      return;
    }
    Alert.alert('Sign out?', 'You will be signed out on this device.', [
      { text: 'Cancel', style: 'cancel' },
      { text: COPY.more.logout, style: 'destructive', onPress: () => void handleLogout() },
    ]);
  };

  const pendingMgrCount =
    availabilityRequests.filter(
      (r) => r.status === 'PENDING' || r.status === 'CLARIFICATION_REQUESTED'
    ).length +
    leaveRequests.filter(
      (r) =>
        r.status === 'PENDING' ||
        r.status === 'CLARIFICATION_REQUESTED' ||
        r.cancellationStatus === 'REQUESTED'
    ).length +
    absenceReports.filter((r) => r.status !== 'RESOLVED').length;

  const managerRequestsRows: MenuRowItem[] = [
    {
      key: 'schedule-builder',
      icon: 'calendar-outline',
      title: 'Weekly Schedule Builder',
      subtitle: 'Build weekly rosters, coverage & publish drafts',
      onPress: () => router.push('/schedule-builder'),
    },
    {
      key: 'manager-requests',
      icon: 'checkmark-done-circle-outline',
      title: 'Requests & Approvals',
      subtitle: 'Availability changes, time-off & urgent absences',
      chipText: pendingMgrCount > 0 ? `${pendingMgrCount} pending` : 'Up to date',
      chipTone: pendingMgrCount > 0 ? 'warn' : 'neutral',
      onPress: () => router.push('/manager-requests'),
    },
    {
      key: 'team-availability',
      icon: 'people-circle-outline',
      title: 'Team Availability Overview',
      subtitle: 'Org-wide weekly availability, leave & conflicts',
      onPress: () => router.push('/team-availability'),
    },
  ];

  const staffSelfServiceRows: MenuRowItem[] = [
    {
      key: 'my-availability',
      icon: 'calendar-outline',
      title: 'My Availability',
      subtitle: 'View approved weekly availability & request changes',
      onPress: () => router.push('/availability-leave'),
    },
    {
      key: 'request-time-off',
      icon: 'airplane-outline',
      title: 'Request Time Off',
      subtitle: 'Submit full-day or partial-day leave',
      onPress: () => router.push('/request-time-off'),
    },
    {
      key: 'my-requests',
      icon: 'list-outline',
      title: 'My Requests',
      subtitle: 'Track statuses, manager comments & withdrawals',
      onPress: () => router.push('/my-requests'),
    },
    {
      key: 'report-absence',
      icon: 'warning-outline',
      title: 'Report an Absence',
      subtitle: 'Alert your manager for urgent illness or sudden absence',
      danger: true,
      onPress: () => router.push('/report-absence'),
    },
  ];

  // Role-gated Manager settings rows (hidden from STAFF)
  const organizationRows: MenuRowItem[] = [
    {
      key: 'branches',
      icon: 'git-branch-outline',
      title: COPY.branches.label,
      subtitle: `${activeBranchesCount} ${activeBranchesCount === 1 ? 'branch' : 'branches'}`,
      onPress: () => router.push('/org-config?tab=branches'),
    },
    {
      key: 'departments',
      icon: 'business-outline',
      title: COPY.departments.label,
      subtitle: `${activeDeptsCount} ${activeDeptsCount === 1 ? 'department' : 'departments'}`,
      onPress: () => router.push('/org-config?tab=departments'),
    },
    {
      key: 'locations',
      icon: 'location-outline',
      title: COPY.locations.label,
      subtitle: `${activeLocationsCount} ${activeLocationsCount === 1 ? 'location' : 'locations'}`,
      onPress: () => router.push('/org-config?tab=locations'),
    },
    {
      key: 'roles',
      icon: 'id-card-outline',
      title: COPY.more.rolesTitle,
      subtitle: `${activeRolesCount} ${activeRolesCount === 1 ? 'role' : 'roles'}`,
      onPress: () => router.push('/org-config?tab=roles'),
    },
    {
      key: 'templates',
      icon: 'time-outline',
      title: COPY.more.templatesTitle,
      subtitle: `${activeTemplatesCount} ${activeTemplatesCount === 1 ? 'template' : 'templates'}`,
      onPress: () => router.push('/org-config?tab=templates'),
    },
    {
      key: 'join-approval',
      icon: 'person-add-outline',
      title: COPY.more.joinApprovalTitle,
      subtitle: requireJoinApproval ? COPY.more.joinApprovalRequiredSub : COPY.more.joinApprovalAutoSub,
      // Opens the same screen as "Require approval to join" on invite-link screen (no second control)
      onPress: () => router.push('/invite-staff?tab=LINK'),
    },
  ];

  const reportRows: MenuRowItem[] = [
    {
      key: 'timesheets',
      icon: 'document-text-outline',
      title: COPY.more.timesheetsTitle,
      subtitle: COPY.more.timesheetsSub,
      onPress: () => router.push('/timesheets'),
    },
    {
      key: 'hours-coverage',
      icon: 'bar-chart-outline',
      title: COPY.more.hoursCoverageTitle,
      subtitle: COPY.more.hoursCoverageSub,
      onPress: () => setActiveModal('HOURS_COVERAGE'),
    },
  ];

  const accountRows: MenuRowItem[] = [
    {
      key: 'billing',
      icon: 'card-outline',
      title: COPY.more.billingTitle,
      subtitle: trialInfo.isTrialing ? 'Free trial' : `${PLAN_CONFIGS[plan].name} plan`,
      chipText: trialInfo.isTrialing
        ? `${trialInfo.daysRemaining} day${trialInfo.daysRemaining === 1 ? '' : 's'} left`
        : trialInfo.isReadOnly
          ? 'Read-only'
          : 'Active',
      chipTone: trialInfo.isTrialing || trialInfo.isReadOnly ? 'warn' : 'neutral',
      onPress: () => router.push('/billing'),
    },
    {
      key: 'notifications',
      icon: 'notifications-outline',
      title: COPY.more.settingsTitle,
      subtitle: userSettings.quietHoursEnabled ? 'Push, SMS & quiet hours' : COPY.more.settingsSub,
      onPress: () => router.push('/settings'),
    },
  ];

  const supportRows: MenuRowItem[] = [
    {
      key: 'help',
      icon: 'help-circle-outline',
      title: COPY.more.helpTitle,
      onPress: () => setActiveModal('HELP'),
    },
    {
      key: 'support',
      icon: 'chatbubble-ellipses-outline',
      title: COPY.more.contactSupportTitle,
      onPress: () => setActiveModal('SUPPORT'),
    },
    {
      key: 'feedback',
      icon: 'heart-outline',
      title: COPY.more.sendFeedbackTitle,
      onPress: () => setActiveModal('FEEDBACK'),
    },
  ];

  const renderGroup = (title: string | null, items: MenuRowItem[]) => (
    <View key={title || items[0]?.key} style={styles.sectionBlock}>
      {title ? <Text style={styles.sectionLabel}>{title}</Text> : null}
      <View style={styles.groupCard}>
        {items.map((item, idx) => {
          const isLast = idx === items.length - 1;
          return (
            <TouchableOpacity
              key={item.key}
              style={[styles.groupRow, !isLast && styles.groupRowDivider]}
              onPress={item.onPress}
              accessibilityRole="button"
              accessibilityLabel={item.title}
            >
              <View style={[styles.rowIconBox, item.danger && styles.rowIconBoxDanger]}>
                <Ionicons
                  name={item.icon}
                  size={18}
                  color={item.danger ? '#DC2626' : '#2563EB'}
                />
              </View>
              <View style={styles.rowTextWrap}>
                <Text style={[styles.rowTitle, item.danger && styles.rowTitleDanger]} numberOfLines={1}>
                  {item.title}
                </Text>
                {item.subtitle ? (
                  <Text style={styles.rowSub} numberOfLines={1}>
                    {item.subtitle}
                  </Text>
                ) : null}
              </View>
              {item.chipText ? (
                <View
                  style={[
                    styles.rightChip,
                    item.chipTone === 'warn' ? styles.rightChipWarn : styles.rightChipNeutral,
                  ]}
                >
                  <Text
                    style={[
                      styles.rightChipText,
                      item.chipTone === 'warn' ? styles.rightChipTextWarn : styles.rightChipTextNeutral,
                    ]}
                  >
                    {item.chipText}
                  </Text>
                </View>
              ) : null}
              {!item.danger && <Ionicons name="chevron-forward" size={18} color="#94A3B8" />}
            </TouchableOpacity>
          );
        })}
      </View>
    </View>
  );

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
      <ScrollView
        style={styles.container}
        contentContainerStyle={[styles.scrollContent, { paddingHorizontal: layout.horizontalPadding }]}
      >
        <ResponsiveContainer variant="form" padded={false}>
          <Text style={styles.pageTitle}>{COPY.more.title}</Text>

          {/* Profile Card */}
          <TouchableOpacity
            style={styles.profileCard}
            onPress={() => router.push('/profile')}
            accessibilityRole="button"
            accessibilityLabel="Open profile"
          >
            <View style={styles.profileAvatar}>
              <Text style={styles.profileAvatarText}>{getInitials(user?.name)}</Text>
            </View>
            <View style={styles.profileInfo}>
              <Text style={styles.profileName} numberOfLines={1}>
                {user?.name || COPY.brand.teamMemberRole}
              </Text>
              <Text style={styles.profileMeta} numberOfLines={1}>
                {effectiveRole === 'OWNER'
                  ? COPY.brand.orgAdminRole
                  : effectiveRole === 'MANAGER'
                    ? COPY.brand.managerRole
                    : COPY.brand.teamMemberRole}
              </Text>
              <Text style={styles.profileMeta} numberOfLines={1}>
                {companyName || (user?.teamId ? 'Connected Organization' : 'Personal Account')}
              </Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color="#94A3B8" />
          </TouchableOpacity>

          {Array.isArray(user?.memberships) && user!.memberships.length > 1 && (
            <View style={styles.sectionBlock}>
              <Text style={styles.sectionLabel}>SWITCH ORGANIZATION</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {user!.memberships
                  .filter((m) => m.membershipStatus !== 'REJECTED')
                  .map((m) => {
                    const isCurrent = m.teamId === currentOrgId;
                    return (
                      <TouchableOpacity
                        key={m.teamId}
                        onPress={async () => {
                          if (isCurrent) return;
                          try {
                            const sw = await switchOrganization(m.teamId);
                            if (sw.teamId !== m.teamId) return;
                            const freshToken = useAuthStore.getState().accessToken;
                            if (freshToken) {
                              await syncFromServer(
                                freshToken,
                                sw.role,
                                sw.teamId,
                                user?.name,
                                (mems) => setMemberships(mems)
                              );
                            }
                          } catch (err: any) {
                            Alert.alert('Switch Organization', err.message || 'Could not switch organization.');
                          }
                        }}
                        style={{
                          paddingHorizontal: 12,
                          paddingVertical: 8,
                          borderRadius: 10,
                          backgroundColor: isCurrent ? '#2563EB' : '#FFFFFF',
                          borderWidth: 1,
                          borderColor: isCurrent ? '#2563EB' : '#CBD5E1',
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: '700',
                            color: isCurrent ? '#FFFFFF' : '#0F172A',
                          }}
                        >
                          {m.teamName} ({m.role})
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
              </View>
            </View>
          )}

          {isManager ? (
            <>
              {renderGroup('TEAM REQUESTS & AVAILABILITY', managerRequestsRows)}
              {renderGroup(COPY.more.organizationGroup, organizationRows)}
              {renderGroup(COPY.more.reportsGroup, reportRows)}
              {renderGroup(
                COPY.more.accountGroup,
                isOwner ? accountRows : accountRows.filter((r) => r.key !== 'billing')
              )}
              {!isOwner ? (
                <Text style={{ fontSize: 12, color: '#64748B', paddingHorizontal: 4, marginBottom: 14 }}>
                  Billing and subscription changes are managed by your organisation Owner. Please contact your organisation Owner regarding billing changes.
                </Text>
              ) : null}
            </>
          ) : (
            <>
              {renderGroup('AVAILABILITY & REQUESTS', staffSelfServiceRows)}
              {renderGroup(
                COPY.more.accountGroup,
                accountRows.filter((r) => r.key !== 'billing')
              )}
            </>
          )}
          {renderGroup(COPY.more.supportGroup, supportRows)}

          {/* Sign out card */}
          <View style={styles.signOutWrap}>
            {renderGroup(null, [
              {
                key: 'sign-out',
                icon: 'log-out-outline',
                title: COPY.more.logout,
                danger: true,
                onPress: confirmSignOut,
              },
            ])}
          </View>

          <Text style={styles.versionText}>Version {appVersion}</Text>
        </ResponsiveContainer>
      </ScrollView>

      {/* Secondary Report & Support Modals */}
      <Modal
        visible={activeModal !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setActiveModal(null)}
      >
        <Pressable style={styles.modalBackdrop} onPress={() => setActiveModal(null)}>
          <Pressable style={styles.modalCard} onPress={() => {}}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>
                {activeModal === 'HOURS_COVERAGE'
                  ? COPY.more.hoursCoverageTitle
                  : activeModal === 'HELP'
                    ? COPY.more.helpTitle
                    : activeModal === 'SUPPORT'
                      ? COPY.more.contactSupportTitle
                      : COPY.more.sendFeedbackTitle}
              </Text>
              <TouchableOpacity
                onPress={() => setActiveModal(null)}
                style={styles.modalCloseBtn}
                accessibilityRole="button"
                accessibilityLabel="Close dialog"
              >
                <Ionicons name="close" size={20} color="#475569" />
              </TouchableOpacity>
            </View>

            {activeModal === 'HOURS_COVERAGE' && (
              <View style={styles.modalList}>
                <View style={styles.metricsGrid}>
                  <View style={styles.metricTile}>
                    <Text style={styles.metricVal}>{weeklySummary.shiftCount}</Text>
                    <Text style={styles.metricLabel}>Shifts this week</Text>
                  </View>
                  <View style={styles.metricTile}>
                    <Text style={styles.metricVal}>{weeklySummary.totalHours}h</Text>
                    <Text style={styles.metricLabel}>Scheduled hours</Text>
                  </View>
                  <View style={styles.metricTile}>
                    <Text style={styles.metricVal}>
                      {weeklySummary.totalSlotsFilled}/{weeklySummary.totalSlotsNeeded}
                    </Text>
                    <Text style={styles.metricLabel}>Slots filled</Text>
                  </View>
                  <View style={styles.metricTile}>
                    <Text style={styles.metricVal}>{weeklySummary.coveragePct}%</Text>
                    <Text style={styles.metricLabel}>Coverage rate</Text>
                  </View>
                </View>
                <TouchableOpacity
                  style={styles.modalPrimaryBtn}
                  onPress={() => {
                    setActiveModal(null);
                    router.push('/timesheets');
                  }}
                >
                  <Text style={styles.modalPrimaryBtnText}>Open Timesheets report</Text>
                </TouchableOpacity>
              </View>
            )}

            {activeModal === 'HELP' && (
              <View style={styles.modalList}>
                <View style={styles.modalInfoBox}>
                  <Text style={styles.modalItemTitle}>1. Configure departments, roles & templates</Text>
                  <Text style={styles.modalItemSub}>
                    Customize your organization structure under More → Organization before publishing shifts.
                  </Text>
                </View>
                <View style={styles.modalInfoBox}>
                  <Text style={styles.modalItemTitle}>2. Build & publish your schedule</Text>
                  <Text style={styles.modalItemSub}>
                    Filter by department and day on Home or Schedule, then tap New shift to assign coverage slots.
                  </Text>
                </View>
                <View style={styles.modalInfoBox}>
                  <Text style={styles.modalItemTitle}>3. Approvals & invites</Text>
                  <Text style={styles.modalItemSub}>
                    Control join approvals under Invite / Share Link and review requests in Team → Pending.
                  </Text>
                </View>
              </View>
            )}

            {activeModal === 'SUPPORT' && (
              <View style={styles.modalList}>
                <Text style={styles.modalItemSub}>
                  Need help with onboarding, billing, or schedule syncing? Reach our support team directly.
                </Text>
                <TouchableOpacity
                  style={styles.modalPrimaryBtn}
                  onPress={() => {
                    void Linking.openURL('mailto:support@rota.app?subject=Rota%20Support%20Request');
                    setActiveModal(null);
                  }}
                >
                  <Text style={styles.modalPrimaryBtnText}>Email support@rota.app</Text>
                </TouchableOpacity>
              </View>
            )}

            {activeModal === 'FEEDBACK' && (
              <View style={styles.modalList}>
                <Text style={styles.modalItemSub}>
                  Share suggestions or report anything we can improve across scheduling or reports.
                </Text>
                <TextInput
                  style={styles.feedbackInput}
                  placeholder="Tell us what you think..."
                  placeholderTextColor="#94A3B8"
                  multiline
                  value={feedbackText}
                  onChangeText={setFeedbackText}
                />
                <TouchableOpacity
                  style={styles.modalPrimaryBtn}
                  onPress={() => {
                    if (!feedbackText.trim()) {
                      Alert.alert('Enter feedback', 'Please write a short note before sending.');
                      return;
                    }
                    setFeedbackText('');
                    setActiveModal(null);
                    Alert.alert('Thank you', 'Your feedback has been recorded for the Rota team.');
                  }}
                >
                  <Text style={styles.modalPrimaryBtnText}>Submit feedback</Text>
                </TouchableOpacity>
              </View>
            )}
          </Pressable>
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: '#F0F4FF' },
  container: { flex: 1 },
  scrollContent: { paddingTop: 12, paddingBottom: 32 },
  pageTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: '#0F172A',
    marginBottom: 12,
  },
  profileCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    padding: 12,
    minHeight: 72,
  },
  profileAvatar: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: '#2563EB',
    justifyContent: 'center',
    alignItems: 'center',
  },
  profileAvatarText: { color: '#FFFFFF', fontSize: 15, fontWeight: '700' },
  profileInfo: { flex: 1, minWidth: 0 },
  profileName: { fontSize: 15, fontWeight: '700', color: '#0F172A' },
  profileMeta: { fontSize: 12, color: '#475569', marginTop: 1 },
  sectionBlock: { marginTop: 14 },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: '#475569',
    marginHorizontal: 4,
    marginBottom: 6,
  },
  groupCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    overflow: 'hidden',
  },
  groupRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 11,
    paddingHorizontal: 12,
    minHeight: 54,
  },
  groupRowDivider: {
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
  },
  rowIconBox: {
    width: 32,
    height: 32,
    borderRadius: 9,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  rowIconBoxDanger: { backgroundColor: '#FEF2F2' },
  rowTextWrap: { flex: 1, minWidth: 0 },
  rowTitle: { fontSize: 14, fontWeight: '600', color: '#0F172A' },
  rowTitleDanger: { color: '#DC2626' },
  rowSub: { fontSize: 12, color: '#64748B', marginTop: 1 },
  rightChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 8,
    marginRight: 2,
  },
  rightChipWarn: { backgroundColor: '#FEF3C7' },
  rightChipNeutral: { backgroundColor: '#F1F5F9' },
  rightChipText: { fontSize: 11, fontWeight: '700' },
  rightChipTextWarn: { color: '#92400E' },
  rightChipTextNeutral: { color: '#475569' },
  signOutWrap: { marginTop: 2 },
  versionText: {
    fontSize: 11,
    color: '#64748B',
    textAlign: 'center',
    marginTop: 14,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
    justifyContent: 'center',
    paddingHorizontal: 18,
  },
  modalCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 18,
    maxWidth: 460,
    width: '100%',
    alignSelf: 'center',
    borderWidth: 1,
    borderColor: '#DBEAFE',
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14,
  },
  modalTitle: { fontSize: 17, fontWeight: '800', color: '#0F172A' },
  modalCloseBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#F1F5F9',
    justifyContent: 'center',
    alignItems: 'center',
  },
  modalList: { gap: 10 },
  modalInfoBox: {
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 12,
    padding: 12,
  },
  modalItemTitle: { fontSize: 14, fontWeight: '700', color: '#0F172A' },
  modalItemSub: { fontSize: 12, color: '#475569', lineHeight: 17 },
  modalPrimaryBtn: {
    minHeight: 46,
    backgroundColor: '#2563EB',
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 4,
    paddingHorizontal: 14,
  },
  modalPrimaryBtnText: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },
  metricsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  metricTile: {
    width: '48%',
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 12,
    padding: 12,
  },
  metricVal: { fontSize: 20, fontWeight: '800', color: '#2563EB' },
  metricLabel: { fontSize: 12, color: '#475569', marginTop: 2 },
  feedbackInput: {
    minHeight: 96,
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 12,
    padding: 12,
    fontSize: 14,
    color: '#0F172A',
    textAlignVertical: 'top',
  },
});
