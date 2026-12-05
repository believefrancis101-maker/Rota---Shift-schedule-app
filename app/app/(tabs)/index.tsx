import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Alert,
  RefreshControl,
  Platform,
  Share,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter, useFocusEffect } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { getActiveOrgRole, isActiveOrgManager, useAuthStore } from '../../store/auth';
import {
  useScheduleStore,
  ShiftScheduleItem,
  getTrialStatusInfo,
  activeDepartmentNames,
} from '../../store/schedule';
import { useActivityFeed } from '../../hooks/useShifts';
import { ResponsiveContainer } from '../../components/ResponsiveLayout';
import {
  WeekDayStrip,
  SearchBarField,
  ShiftCoverageCard,
  getCurrentWeekDays,
  isSameDayDate,
} from '../../components/ScheduleWidgets';
import { ShiftFormSheet } from '../../components/ShiftFormSheet';
import { ShiftDetailSheet } from '../../components/ShiftDetailSheet';
import { EmailVerificationBanner } from '../../components/EmailVerificationBanner';
import { EmailVerificationModal } from '../../components/EmailVerificationModal';
import { useVerificationResend } from '../../hooks/useVerificationResend';
import {
  ListSkeleton,
  OfflineBanner,
  ErrorStateCard,
  EmptyStateCard,
} from '../../components/StateViews';
import { COPY } from '../../constants/copy';
import { useResponsiveLayout } from '../../utils/responsive';

function getCountdownParts(targetIso: string, nowMs: number) {
  const diff = Math.max(0, new Date(targetIso).getTime() - nowMs);
  const days = Math.floor(diff / (1000 * 60 * 60 * 24));
  const hours = Math.floor((diff / (1000 * 60 * 60)) % 24);
  const mins = Math.floor((diff / (1000 * 60)) % 60);
  const secs = Math.floor((diff / 1000) % 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    days: `${pad(days)} day`,
    hours: `${pad(hours)} hrs`,
    mins: `${pad(mins)} mins`,
    secs: `${pad(secs)} sec`,
  };
}

export default function HomeScreen() {
  const router = useRouter();
  const layout = useResponsiveLayout();
  const homeScrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const { user, accessToken, upsertMembership, setMemberships, switchOrganization } = useAuthStore();
  const {
    teamId,
    companyName,
    subscriptionStatus,
    trialEndsAt,
    departmentItems,
    orgRoles,
    shifts,
    teamMembers,
    localPersonalInvites,
    swapOffers,
    timeEntries,
    leaveRequests,
    activityFeed,
    incomingPersonalInvites,
    selectedDepartment,
    calendarView,
    selectedDayIndex,
    scheduleFilter,
    searchQuery,
    unitsConfigured,
    schedulePublished,
    readActivityIds,
    syncStatus,
    syncError,
    hasSyncedOnce,
    scrollPositions,
    setSelectedDepartment,
    setCalendarView,
    setSelectedDayIndex,
    setScheduleFilter,
    setTeamFilter,
    setSearchQuery,
    markUnitsConfigured,
    publishSchedule,
    setScrollPosition,
    requestSwap,
    respondToSwapOffer,
    pickupShift,
    revertPeerSwap,
    joinCompanyByInvite,
    lookupPendingInvitesByEmail,
    syncFromServer,
    clockInShift,
    toggleBreakEntry,
    clockOutEntry,
    copyPreviousWeekShifts,
  } = useScheduleStore();
  const { data: feedPages } = useActivityFeed();

  const [nowMs, setNowMs] = useState(Date.now());
  const [refreshing, setRefreshing] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [createSheetVisible, setCreateSheetVisible] = useState(false);
  const [activeDetailShift, setActiveDetailShift] = useState<ShiftScheduleItem | null>(null);
  const [selectedStaffTeamId, setSelectedStaffTeamId] = useState<string>('ALL');
  const [checkingInvites, setCheckingInvites] = useState(false);
  const [verifyModalVisible, setVerifyModalVisible] = useState(false);
  const [verifyGateSubtitle, setVerifyGateSubtitle] = useState<string | null>(null);
  const {
    resending: resendingVerification,
    cooldownSeconds: resendCooldown,
    notice: verificationNotice,
    handleResend: handleResendVerification,
    clearNotice: clearVerificationNotice,
  } = useVerificationResend();
  const pendingPostVerifyActionRef = useRef<(() => void) | null>(null);
  const [discoveredInvites, setDiscoveredInvites] = useState<
    {
      id: string;
      teamId: string;
      teamName: string;
      inviteCode: string;
      role: 'MANAGER' | 'STAFF';
      skillArea?: string;
      token?: string;
      serverIssuedToken?: boolean;
    }[]
  >([]);

  // Clear stale verification gate subtitle once user email is verified
  useEffect(() => {
    if (user?.emailVerified !== false) {
      clearVerificationNotice();
      setVerifyGateSubtitle(null);
    }
  }, [user?.emailVerified, clearVerificationNotice]);

  const openVerificationModal = (subtitle?: string | null, onVerified?: () => void) => {
    pendingPostVerifyActionRef.current = onVerified || null;
    setVerifyGateSubtitle(subtitle || null);
    setVerifyModalVisible(true);
  };

  const requireVerifiedForAction = (onAllowed: () => void, subtitle = COPY.emailVerification.gatePromptSub) => {
    if (user?.emailVerified === false) {
      openVerificationModal(subtitle, onAllowed);
      return;
    }
    onAllowed();
  };

  // Tick every second for live countdown on Staff Next Shift / Upcoming Shifts
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const activeOrgId = (user?.teamId || '').trim();
  const activeOrgRole = getActiveOrgRole(user, activeOrgId);

  const refreshWorkspace = useCallback(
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
            if (Array.isArray(mems) && mems.length > 0) {
              setMemberships(mems);
            }
          }
        );
      } finally {
        if (showSpinner) setRefreshing(false);
      }
    },
    [user?.id, accessToken, activeOrgRole, activeOrgId, user?.name, syncFromServer, setMemberships]
  );

  // Hydrate live shifts, memberships & invites on focus and restore scroll position
  useFocusEffect(
    useCallback(() => {
      void refreshWorkspace(false);
      const savedY = scrollPositions.home;
      if (savedY > 0) {
        requestAnimationFrame(() => homeScrollRef.current?.scrollTo({ y: savedY, animated: false }));
      }
      const poll = setInterval(() => {
        void refreshWorkspace(false);
      }, 12000);
      return () => clearInterval(poll);
    }, [refreshWorkspace])
  );

  const currentUserName = user?.name || 'User';
  const firstName = currentUserName.split(' ')[0] || 'User';
  const currentUserRole = activeOrgRole || 'STAFF';
  const isOwner = Boolean(activeOrgId && activeOrgRole === 'OWNER');
  const isCompany = isActiveOrgManager(user, activeOrgId);
  const trialInfo = getTrialStatusInfo(subscriptionStatus, trialEndsAt);

  const requireWritableWorkspace = (onAllowed: () => void) => {
    if (trialInfo.isReadOnly) {
      if (isOwner) {
        Alert.alert(
          'Workspace is Read-Only',
          COPY.trial.readOnlyAlertBody,
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'View Plans', onPress: () => router.push('/billing') },
          ]
        );
      } else {
        Alert.alert(
          'Workspace is Read-Only',
          'This workspace is currently read-only. Please contact your organisation Owner regarding billing or subscription renewal.',
          [{ text: 'OK' }]
        );
      }
      return;
    }
    onAllowed();
  };

  const openInviteFlow = () => {
    requireWritableWorkspace(() => requireVerifiedForAction(() => router.push('/invite-staff')));
  };

  const handleStaffSwapPress = (shift: ShiftScheduleItem) => {
    Alert.alert(
      'How would you like to swap?',
      'Peers can accept and auto-complete clean swaps immediately without waiting for admin approval.',
      [
        {
          text: 'Send to Peers (Auto-Swap)',
          onPress: async () => {
            try {
              await requestSwap(shift.id, undefined, 'PEER', currentUserName);
              Alert.alert(
                'Peer Swap Posted',
                'Teammates can now accept this shift. Clean peer swaps complete automatically and notify the team.'
              );
            } catch (err: any) {
              Alert.alert('Schedule Paused', err.message);
            }
          },
        },
        {
          text: 'Send to Admin',
          onPress: async () => {
            try {
              await requestSwap(shift.id, undefined, 'ADMIN', currentUserName);
              Alert.alert(
                'Sent to Admin',
                'Your swap request has been routed directly to your organization admin.'
              );
            } catch (err: any) {
              Alert.alert('Schedule Paused', err.message);
            }
          },
        },
        { text: 'Cancel', style: 'cancel' },
      ]
    );
  };

  // ══════════════════════════════════════════════════════════════════
  // WORKER / STAFF DASHBOARD (Inspired by Welcome Pedro Screenshot)
  // ══════════════════════════════════════════════════════════════════
  if (!isCompany) {
    const rawMemberships =
      user?.memberships !== undefined
        ? user.memberships
        : user?.teamId
          ? [
            {
              teamId: user.teamId,
              teamName: user.teamName || companyName,
              role: user.role || 'STAFF',
              membershipStatus: user.membershipStatus || 'ACTIVE',
            },
          ]
          : [];
    const userMemberships = rawMemberships;
    const isUnassignedWorker = userMemberships.length === 0;
    const combinedFoundInvites =
      discoveredInvites.length > 0 ? discoveredInvites : incomingPersonalInvites;

    const handleCheckForInvites = async () => {
      if (!user?.email) return;
      setCheckingInvites(true);
      try {
        const list = await lookupPendingInvitesByEmail(user.email);
        setDiscoveredInvites(list);
        if (accessToken && !accessToken.startsWith('demo_')) {
          await syncFromServer(accessToken, 'STAFF', '', currentUserName);
        }
        if (list.length === 0) {
          Alert.alert(
            'No Invite Found Yet',
            `Share ${user.email} with your manager or ask for your company invite code.`
          );
        }
      } finally {
        setCheckingInvites(false);
      }
    };

    if (isUnassignedWorker) {
      return (
        <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
          <ScrollView
            style={styles.container}
            contentContainerStyle={[
              styles.scrollContent,
              { paddingHorizontal: layout.horizontalPadding },
            ]}
            showsVerticalScrollIndicator={false}
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={() => {
                  void refreshWorkspace(true);
                }}
                tintColor="#2563EB"
              />
            }
          >
            <ResponsiveContainer variant="dashboard" padded={false}>
              <View style={styles.staffTopHeader}>
                <View style={{ flex: 1, marginRight: 10 }}>
                  <Text style={styles.staffWelcomeTitle}>Welcome {firstName}</Text>
                  <Text style={styles.staffOrgSub}>Waiting for Workplace Invite</Text>
                </View>
                <TouchableOpacity
                  style={styles.staffAvatarRing}
                  onPress={() => router.push('/profile')}
                >
                  <Text style={styles.staffTopAvatarText}>
                    {currentUserName.substring(0, 2).toUpperCase()}
                  </Text>
                </TouchableOpacity>
              </View>

              {user?.emailVerified === false && (
                <EmailVerificationBanner
                  email={user.email}
                  onVerifyPress={() => openVerificationModal(null)}
                  onResendPress={() => void handleResendVerification()}
                  resending={resendingVerification} cooldownSeconds={resendCooldown}
                  notice={verificationNotice}
                />
              )}

              {combinedFoundInvites.length > 0 && (
                <View style={{ marginBottom: 16, gap: 10 }}>
                  <Text style={styles.staffSectionLabel}>Invitation Found for Your Email!</Text>
                  {combinedFoundInvites.map((inv) => {
                    const hasInviteProof =
                      inv.serverIssuedToken === true &&
                      typeof inv.token === 'string' &&
                      /^[a-f0-9]{64}$/i.test(inv.token);
                    return (
                      <View key={inv.id} style={styles.foundInviteCard}>
                        <View style={{ flex: 1, marginRight: 10 }}>
                          <Text style={styles.foundInviteOrg}>{inv.teamName}</Text>
                          <Text style={styles.foundInviteMeta}>
                            Role: {inv.role}
                            {inv.skillArea ? ` • ${inv.skillArea}` : ''}
                          </Text>
                        </View>
                        <TouchableOpacity
                          style={styles.acceptFoundInviteBtn}
                          onPress={async () => {
                            try {
                              const hadActiveOrg = Boolean((user?.teamId || '').trim());
                              const joined = await joinCompanyByInvite(
                                inv.inviteCode,
                                currentUserName,
                                user?.email,
                                accessToken || undefined,
                                hasInviteProof ? inv.token : undefined
                              );
                              const connected =
                                hasInviteProof && joined.membershipStatus === 'ACTIVE';
                              await upsertMembership({
                                teamId: joined.teamId,
                                teamName: joined.companyName,
                                role: joined.role,
                                membershipStatus: connected ? 'ACTIVE' : 'PENDING',
                                joinedAt: new Date().toISOString(),
                              });
                              if (accessToken && !accessToken.startsWith('demo_')) {
                                await syncFromServer(
                                  accessToken,
                                  'STAFF',
                                  '',
                                  currentUserName,
                                  setMemberships
                                );
                                if (connected && !hadActiveOrg && joined.teamId) {
                                  const switched = await switchOrganization(joined.teamId);
                                  const nextToken = useAuthStore.getState().accessToken;
                                  if (nextToken && !nextToken.startsWith('demo_') && switched.teamId === joined.teamId) {
                                    await syncFromServer(
                                      nextToken,
                                      switched.role,
                                      switched.teamId,
                                      currentUserName
                                    );
                                  }
                                }
                              }
                              Alert.alert(
                                connected ? 'Connected!' : 'Join Request Submitted',
                                connected
                                  ? `Welcome to ${joined.companyName}. Your shifts are now synced.`
                                  : `Your request to ${joined.companyName} is pending admin approval.`
                              );
                            } catch (err: any) {
                              Alert.alert('Invitation Error', err?.message || 'Could not process invitation.');
                            }
                          }}
                        >
                          <Text style={styles.acceptFoundInviteText}>
                            {hasInviteProof ? 'Accept' : 'Request to Join'}
                          </Text>
                        </TouchableOpacity>
                      </View>
                    );
                  })}
                </View>
              )}

              <View style={styles.waitingHeroCard}>
                <View style={styles.waitingIconCircle}>
                  <Ionicons name="business-outline" size={30} color="#2563EB" />
                </View>
                <Text style={styles.waitingTitle}>Not Connected to a Company Yet</Text>
                <Text style={styles.waitingDesc}>
                  Once you join a company, your home dashboard, live shift countdowns, time clock,
                  and open pickups will appear here. When your manager sends an invitation to{' '}
                  <Text style={{ fontWeight: '800', color: '#0F172A' }}>{user?.email || 'your email'}</Text>,
                  it will show up automatically — or enter your company invite code below.
                </Text>

                <TouchableOpacity
                  style={styles.waitingPrimaryBtn}
                  onPress={() => router.push('/join-team')}
                >
                  <Ionicons name="key-outline" size={16} color="#FFFFFF" style={{ marginRight: 7 }} />
                  <Text style={styles.waitingPrimaryBtnText}>Enter Company Code / Link</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={styles.waitingSecondaryBtn}
                  onPress={handleCheckForInvites}
                  disabled={checkingInvites}
                >
                  <Ionicons name="refresh" size={15} color="#2563EB" style={{ marginRight: 6 }} />
                  <Text style={styles.waitingSecondaryBtnText}>
                    {checkingInvites ? 'Checking...' : 'Check Again for Invites'}
                  </Text>
                </TouchableOpacity>
              </View>

              <TouchableOpacity
                style={styles.staffUtilityBar}
                onPress={() => router.push('/availability-leave')}
                activeOpacity={0.85}
              >
                <View style={styles.staffUtilityIcon}>
                  <Ionicons name="calendar-number-outline" size={18} color="#2563EB" />
                </View>
                <View style={{ flex: 1, marginLeft: 12 }}>
                  <Text style={styles.staffUtilityTitle}>Set Your Weekly Availability</Text>
                  <Text style={styles.staffUtilitySub}>
                    Pre-set preferred work days so managers can schedule you right away
                  </Text>
                </View>
                <Ionicons name="chevron-forward" size={18} color="#2563EB" />
              </TouchableOpacity>
            </ResponsiveContainer>
          </ScrollView>
          <EmailVerificationModal
            visible={verifyModalVisible}
            onClose={() => {
              setVerifyModalVisible(false);
              pendingPostVerifyActionRef.current = null;
            }}
            contextSubtitle={verifyGateSubtitle}
          />
        </SafeAreaView>
      );
    }

    const matchesSelectedTeam = (shift: ShiftScheduleItem) =>
      selectedStaffTeamId === 'ALL' || shift.teamId === selectedStaffTeamId;

    const myShifts = shifts
      .filter(
        (s) =>
          s.status !== 'OPEN' &&
          matchesSelectedTeam(s) &&
          (s.isMyShift ||
            (Boolean(user?.id) && s.assignedUserId === user?.id) ||
            (!s.assignedUserId &&
              Boolean(user?.email) &&
              s.invitedEmail?.toLowerCase() === user?.email.toLowerCase()))
      )
      .sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());

    const openPickupShifts = shifts
      .filter((s) => s.status === 'OPEN' && matchesSelectedTeam(s))
      .sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());

    const nextShift = myShifts[0];
    const upcomingShifts = myShifts.slice(1);
    const pendingOffers = swapOffers.filter((o) => o.status === 'PENDING_PEER');

    return (
      <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
        <ScrollView
          style={styles.container}
          contentContainerStyle={[
            styles.scrollContent,
            { paddingHorizontal: layout.horizontalPadding },
          ]}
          showsVerticalScrollIndicator={false}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => {
                void refreshWorkspace(true);
              }}
              tintColor="#2563EB"
            />
          }
        >
          <ResponsiveContainer variant="dashboard" padded={false}>
            {/* Top Staff Header (Inspired by Image 4: "Welcome Pedro" + Avatar) */}
            <View style={styles.staffTopHeader}>
              <View style={{ flex: 1, marginRight: 10 }}>
                <Text style={styles.staffWelcomeTitle}>Welcome {firstName}</Text>
                <Text style={styles.staffOrgSub} numberOfLines={1}>
                  {userMemberships.length > 1
                    ? `${userMemberships.length} Connected Companies • Unified Rota`
                    : `${userMemberships[0]?.teamName || companyName} • Staff Portal`}
                </Text>
              </View>
              <TouchableOpacity
                style={styles.staffAvatarRing}
                onPress={() => router.push('/profile')}
              >
                <Text style={styles.staffTopAvatarText}>
                  {currentUserName.substring(0, 2).toUpperCase()}
                </Text>
              </TouchableOpacity>
            </View>

            {user?.emailVerified === false && (
              <EmailVerificationBanner
                email={user.email}
                onVerifyPress={() => openVerificationModal(null)}
                onResendPress={() => void handleResendVerification()}
                resending={resendingVerification} cooldownSeconds={resendCooldown}
                notice={verificationNotice}
              />
            )}

            {/* Connected Organizations Strip + Join Another Company */}
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.companyFilterStrip}
            >
              <TouchableOpacity
                style={[
                  styles.companyFilterChip,
                  selectedStaffTeamId === 'ALL' && styles.companyFilterChipActive,
                ]}
                onPress={() => setSelectedStaffTeamId('ALL')}
              >
                <Text
                  style={[
                    styles.companyFilterChipText,
                    selectedStaffTeamId === 'ALL' && styles.companyFilterChipTextActive,
                  ]}
                >
                  All Companies ({userMemberships.length})
                </Text>
              </TouchableOpacity>

              {userMemberships.map((mem) => {
                const activeChip = selectedStaffTeamId === mem.teamId;
                return (
                  <TouchableOpacity
                    key={mem.teamId}
                    style={[styles.companyFilterChip, activeChip && styles.companyFilterChipActive]}
                    onPress={() => setSelectedStaffTeamId(mem.teamId)}
                  >
                    <Text
                      style={[
                        styles.companyFilterChipText,
                        activeChip && styles.companyFilterChipTextActive,
                      ]}
                    >
                      {mem.teamName}
                      {mem.membershipStatus === 'PENDING' ? ' (Pending)' : ''}
                    </Text>
                  </TouchableOpacity>
                );
              })}

              <TouchableOpacity
                style={styles.joinCompanyChip}
                onPress={() => router.push('/join-team')}
              >
                <Ionicons name="add-circle-outline" size={14} color="#2563EB" style={{ marginRight: 4 }} />
                <Text style={styles.joinCompanyChipText}>Join Company</Text>
              </TouchableOpacity>
            </ScrollView>

            {(selectedStaffTeamId === 'ALL'
              ? userMemberships.find((m) => m.teamId === (user?.teamId || ''))?.membershipStatus === 'PENDING'
              : userMemberships.find((m) => m.teamId === selectedStaffTeamId)?.membershipStatus === 'PENDING') && (
              <View style={styles.pendingMembershipBanner}>
                <Ionicons name="hourglass-outline" size={18} color="#2563EB" />
                <Text style={styles.pendingMembershipText}>
                  Your request to join {companyName} is pending organization approval.
                </Text>
              </View>
            )}

            {trialInfo.isReadOnly && (
              <View style={styles.pendingMembershipBanner}>
                <Ionicons name="lock-closed-outline" size={18} color="#2563EB" />
                <Text style={styles.pendingMembershipText}>
                  Organization schedule is currently in read-only mode. Contact your administrator.
                </Text>
              </View>
            )}

            {/* NEXT SHIFT HERO CARD (Blue Theme + Live Countdown + Action CTAs) */}
            <Text style={styles.staffSectionLabel}>Next Shift</Text>
            {nextShift ? (
              (() => {
                const cd = getCountdownParts(nextShift.startTime, nowMs);
                const isSwapping = nextShift.status === 'SWAP_REQUESTED';
                const isDisputed = nextShift.status === 'DISPUTED';

                return (
                  <View style={styles.nextShiftCard}>
                    <View style={styles.heroCircleTop} />
                    <View style={styles.nextShiftTopRow}>
                      <View style={styles.nextShiftIconBox}>
                        <Ionicons name="medkit" size={22} color="#2563EB" />
                      </View>
                      <View style={{ flex: 1, marginLeft: 12 }}>
                        <View style={styles.heroCompanyTag}>
                          <Ionicons name="business" size={10} color="#FFFFFF" style={{ marginRight: 4 }} />
                          <Text style={styles.heroCompanyTagText} numberOfLines={1}>
                            {nextShift.teamName || companyName}
                          </Text>
                        </View>
                        <Text style={styles.nextShiftTitle}>{nextShift.roleRequired}</Text>
                        <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 2 }}>
                          <Ionicons name="location-outline" size={13} color="#DBEAFE" />
                          <Text style={styles.nextShiftLocation}>
                            {' '}
                            {nextShift.location || nextShift.department}
                          </Text>
                        </View>
                      </View>
                    </View>

                    {/* 4-Box Countdown Strip */}
                    <View style={styles.countdownRow}>
                      {[cd.days, cd.hours, cd.mins, cd.secs].map((val, i) => (
                        <View key={i} style={styles.countdownBoxHero}>
                          <Text style={styles.countdownTextHero}>{val}</Text>
                        </View>
                      ))}
                    </View>

                    {/* Live Time Clock Controls (Clock In / Break / Clock Out) */}
                    {(() => {
                      const activeEntry = timeEntries.find(
                        (e) =>
                          e.status !== 'CLOCKED_OUT' &&
                          (e.shiftId === nextShift.id ||
                            (Boolean(user?.id) && e.userId === user?.id))
                      );

                      if (!activeEntry) {
                        return (
                          <TouchableOpacity
                            style={styles.clockInMainBtn}
                            onPress={() => {
                              clockInShift(nextShift.id, currentUserName, nextShift.roleRequired, 'Verified Mobile GPS', {
                                teamId: nextShift.teamId || user?.teamId,
                                userId: user?.id,
                                membershipId: user?.membershipId,
                                rotaEmployeeId: user?.rotaEmployeeId,
                                companyStaffId: user?.companyStaffId ?? null,
                              });
                              Alert.alert('Clocked In', 'Your live shift timer has started.');
                            }}
                          >
                            <Ionicons name="play-circle" size={18} color="#2563EB" style={{ marginRight: 6 }} />
                            <Text style={styles.clockInMainBtnText}>Clock In to Shift</Text>
                          </TouchableOpacity>
                        );
                      }

                      const elapsedMins = Math.max(
                        1,
                        Math.floor((nowMs - new Date(activeEntry.clockInAt).getTime()) / 60000)
                      );
                      const hrs = Math.floor(elapsedMins / 60);
                      const mins = elapsedMins % 60;

                      return (
                        <View style={styles.liveClockStrip}>
                          <View style={{ flex: 1 }}>
                            <Text style={styles.liveClockTitle}>
                              {activeEntry.status === 'ON_BREAK' ? 'On Break' : 'Clocked In Live'}
                            </Text>
                            <Text style={styles.liveClockTime}>
                              Elapsed: {hrs}h {mins}m • Break {activeEntry.breakMinutes}m
                            </Text>
                          </View>
                          <TouchableOpacity
                            style={styles.breakBtn}
                            onPress={() => toggleBreakEntry(activeEntry.id)}
                          >
                            <Text style={styles.breakBtnText}>
                              {activeEntry.status === 'ON_BREAK' ? 'Resume' : 'Break'}
                            </Text>
                          </TouchableOpacity>
                          <TouchableOpacity
                            style={styles.clockOutBtn}
                            onPress={() => {
                              clockOutEntry(activeEntry.id);
                              Alert.alert('Clocked Out', 'Time entry saved to company timesheet.');
                            }}
                          >
                            <Text style={styles.clockOutBtnText}>Clock Out</Text>
                          </TouchableOpacity>
                        </View>
                      );
                    })()}

                    {/* Staff Actions: Swap or Dispute with Admin */}
                    <View style={styles.nextShiftActions}>
                      <TouchableOpacity
                        style={[styles.whiteHeroBtn, isSwapping && { opacity: 0.75 }]}
                        disabled={isSwapping}
                        onPress={() => handleStaffSwapPress(nextShift)}
                      >
                        <Ionicons name="swap-horizontal" size={15} color="#2563EB" style={{ marginRight: 5 }} />
                        <Text style={styles.whiteHeroBtnText}>
                          {isSwapping ? 'Swap Pending' : 'Swap Shift'}
                        </Text>
                      </TouchableOpacity>

                      <TouchableOpacity
                        style={styles.outlineHeroBtn}
                        onPress={() =>
                          router.push({
                            pathname: '/shift-dispute',
                            params: { shiftId: nextShift.id },
                          })
                        }
                      >
                        <Ionicons name="alert-circle-outline" size={15} color="#FFFFFF" style={{ marginRight: 5 }} />
                        <Text style={styles.outlineHeroBtnText}>
                          {isDisputed ? 'Dispute Sent' : 'Dispute / Admin'}
                        </Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                );
              })()
            ) : (
              <View style={styles.emptyStaffCard}>
                <Ionicons name="calendar-outline" size={32} color="#2563EB" />
                <Text style={styles.emptyStaffTitle}>No Shifts Assigned Yet</Text>
                <Text style={styles.emptyStaffSub}>
                  Your organization admin will publish your upcoming shifts soon.
                </Text>
                <TouchableOpacity
                  style={[styles.waitingSecondaryBtn, { marginTop: 14, width: 'auto', paddingHorizontal: 18 }]}
                  onPress={() => {
                    void refreshWorkspace(true);
                  }}
                  disabled={refreshing}
                >
                  <Ionicons name="refresh" size={15} color="#2563EB" style={{ marginRight: 6 }} />
                  <Text style={styles.waitingSecondaryBtnText}>
                    {refreshing ? 'Refreshing...' : 'Refresh Schedule'}
                  </Text>
                </TouchableOpacity>
              </View>
            )}

            {/* Staff Quick Actions: My Availability, Time Off, My Requests, Report Absence */}
            <TouchableOpacity
              style={styles.staffUtilityBar}
              onPress={() => router.push('/availability-leave')}
              activeOpacity={0.85}
            >
              <View style={styles.staffUtilityIcon}>
                <Ionicons name="calendar-number-outline" size={18} color="#2563EB" />
              </View>
              <View style={{ flex: 1, marginLeft: 12 }}>
                <Text style={styles.staffUtilityTitle}>My Availability & Requests</Text>
                <Text style={styles.staffUtilitySub}>
                  View approved availability, request time off, or track requests
                </Text>
              </View>
              <Ionicons name="chevron-forward" size={18} color="#2563EB" />
            </TouchableOpacity>
            <View style={{ flexDirection: 'row', gap: 8, marginBottom: 14 }}>
              <TouchableOpacity
                style={{
                  flex: 1,
                  backgroundColor: '#FFFFFF',
                  borderRadius: 12,
                  paddingVertical: 10,
                  paddingHorizontal: 10,
                  borderWidth: 1,
                  borderColor: '#DBEAFE',
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6,
                }}
                onPress={() => router.push('/request-time-off')}
              >
                <Ionicons name="airplane-outline" size={15} color="#2563EB" />
                <Text style={{ fontSize: 12, fontWeight: '700', color: '#1E40AF' }}>Time Off</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={{
                  flex: 1,
                  backgroundColor: '#FFFFFF',
                  borderRadius: 12,
                  paddingVertical: 10,
                  paddingHorizontal: 10,
                  borderWidth: 1,
                  borderColor: '#DBEAFE',
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6,
                }}
                onPress={() => router.push('/my-requests')}
              >
                <Ionicons name="list-outline" size={15} color="#2563EB" />
                <Text style={{ fontSize: 12, fontWeight: '700', color: '#1E40AF' }}>My Requests</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={{
                  flex: 1,
                  backgroundColor: '#FEF2F2',
                  borderRadius: 12,
                  paddingVertical: 10,
                  paddingHorizontal: 10,
                  borderWidth: 1,
                  borderColor: '#FECACA',
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6,
                }}
                onPress={() => router.push('/report-absence')}
              >
                <Ionicons name="warning-outline" size={15} color="#B91C1C" />
                <Text style={{ fontSize: 12, fontWeight: '700', color: '#B91C1C' }}>Absence</Text>
              </TouchableOpacity>
            </View>

            {/* INCOMING SWAP REQUESTS FOR STAFF TO ACCEPT / REJECT */}
            {pendingOffers.length > 0 && (
              <>
                <Text style={styles.staffSectionLabel}>Swap Requests for You</Text>
                {pendingOffers.map((offer) => (
                  <View key={offer.id} style={styles.offerCard}>
                    <View style={styles.offerHeader}>
                      <View style={styles.offerBadge}>
                        <Ionicons name="swap-horizontal" size={12} color="#2563EB" />
                        <Text style={styles.offerBadgeText}>Peer Swap Offer</Text>
                      </View>
                      <Text style={styles.offerDate}>
                        {new Date(offer.startTime).toLocaleDateString()}
                      </Text>
                    </View>

                    <Text style={styles.offerTitle}>{offer.roleRequired}</Text>
                    <Text style={styles.offerFrom}>
                      From {offer.fromStaffName} • {offer.department}
                    </Text>
                    <Text style={styles.offerReason}>"{offer.reason}"</Text>

                    <View style={styles.offerActionsRow}>
                      <TouchableOpacity
                        style={styles.acceptSwapBtn}
                        onPress={async () => {
                          const res = await respondToSwapOffer(
                            offer.id,
                            'ACCEPT',
                            {
                              userId: user?.id,
                              name: currentUserName,
                              rotaEmployeeId: user?.rotaEmployeeId,
                              companyStaffId: user?.companyStaffId ?? null,
                            }
                          );
                          if (res.autoApproved) {
                            Alert.alert(
                              'Swap Completed & Team Notified',
                              `You picked up ${offer.roleRequired} from ${offer.fromStaffName}. No admin wait needed — the team feed has been notified.`
                            );
                          } else {
                            Alert.alert(
                              'Escalated to Admin',
                              res.conflictMessage ||
                              'A schedule overlap or approved leave conflict requires admin review.'
                            );
                          }
                        }}
                      >
                        <Ionicons name="checkmark-circle" size={15} color="#FFFFFF" style={{ marginRight: 5 }} />
                        <Text style={styles.acceptSwapText}>Accept Swap</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={styles.rejectSwapBtn}
                        onPress={() => {
                          respondToSwapOffer(offer.id, 'REJECT');
                          Alert.alert('Swap Declined', 'You declined this swap offer.');
                        }}
                      >
                        <Text style={styles.rejectSwapText}>Reject</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                ))}
              </>
            )}

            {/* UPCOMING SHIFTS (Inspired by Image 4: Teplus / Swapce clean white countdown cards) */}
            <Text style={styles.staffSectionLabel}>Upcoming Shift</Text>
            <View style={{ gap: 12 }}>
              {upcomingShifts.map((shift) => {
                const cd = getCountdownParts(shift.startTime, nowMs);
                return (
                  <View key={shift.id} style={styles.upcomingCard}>
                    <View style={styles.upcomingHeader}>
                      <View style={styles.upcomingIconCircle}>
                        <Ionicons name="briefcase-outline" size={20} color="#2563EB" />
                      </View>
                      <View style={{ flex: 1, marginLeft: 12 }}>
                        <View style={styles.upcomingCompanyPill}>
                          <Text style={styles.upcomingCompanyPillText} numberOfLines={1}>
                            {shift.teamName || companyName}
                          </Text>
                        </View>
                        <Text style={styles.upcomingTitle}>{shift.roleRequired}</Text>
                        <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 2 }}>
                          <Ionicons name="location-outline" size={12} color="#64748B" />
                          <Text style={styles.upcomingLoc}>
                            {' '}
                            {shift.location || shift.department}
                          </Text>
                        </View>
                      </View>
                      <TouchableOpacity
                        style={styles.upcomingDisputeIcon}
                        onPress={() =>
                          router.push({ pathname: '/shift-dispute', params: { shiftId: shift.id } })
                        }
                      >
                        <Ionicons name="chatbox-ellipses-outline" size={16} color="#2563EB" />
                      </TouchableOpacity>
                    </View>

                    {/* 4-Box Countdown */}
                    <View style={styles.countdownRow}>
                      {[cd.days, cd.hours, cd.mins, cd.secs].map((val, idx) => (
                        <View key={idx} style={styles.countdownBoxLight}>
                          <Text style={styles.countdownTextLight}>{val}</Text>
                        </View>
                      ))}
                    </View>

                    <View style={styles.upcomingFooterRow}>
                      <TouchableOpacity
                        style={styles.upcomingActionLink}
                        onPress={() => handleStaffSwapPress(shift)}
                      >
                        <Ionicons name="swap-horizontal" size={14} color="#2563EB" style={{ marginRight: 4 }} />
                        <Text style={styles.upcomingActionText}>Request Swap</Text>
                      </TouchableOpacity>

                      <TouchableOpacity
                        style={styles.upcomingActionLink}
                        onPress={() =>
                          router.push({ pathname: '/shift-dispute', params: { shiftId: shift.id } })
                        }
                      >
                        <Ionicons name="alert-circle-outline" size={14} color="#64748B" style={{ marginRight: 4 }} />
                        <Text style={[styles.upcomingActionText, { color: '#64748B' }]}>Dispute</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                );
              })}
            </View>

            {/* OPEN SHIFTS AVAILABLE FOR SELF-PICKUP (MULTI-COMPANY SAFE) */}
            {openPickupShifts.length > 0 && (
              <>
                <Text style={styles.staffSectionLabel}>Open Shifts Available</Text>
                <View style={{ gap: 10 }}>
                  {openPickupShifts.map((shift) => (
                    <View key={shift.id} style={styles.openPickupCard}>
                      <View style={{ flex: 1, marginRight: 10 }}>
                        <View style={styles.upcomingCompanyPill}>
                          <Text style={styles.upcomingCompanyPillText}>
                            {shift.teamName || companyName} • OPEN
                          </Text>
                        </View>
                        <Text style={styles.upcomingTitle}>{shift.roleRequired}</Text>
                        <Text style={styles.upcomingLoc}>
                          {new Date(shift.startTime).toLocaleDateString([], {
                            weekday: 'short',
                            month: 'short',
                            day: 'numeric',
                          })}{' '}
                          •{' '}
                          {new Date(shift.startTime).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}{' '}
                          • {shift.department}
                        </Text>
                      </View>
                      <TouchableOpacity
                        style={styles.claimOpenBtn}
                        onPress={async () => {
                          try {
                            await pickupShift(shift.id, currentUserName, accessToken || undefined);
                            Alert.alert(
                              'Shift Claimed!',
                              `"${shift.roleRequired}" (${shift.teamName || companyName}) is now on your schedule.`
                            );
                          } catch (err: any) {
                            Alert.alert('Cannot Claim Shift', err.message);
                          }
                        }}
                      >
                        <Text style={styles.claimOpenBtnText}>Claim</Text>
                      </TouchableOpacity>
                    </View>
                  ))}
                </View>
              </>
            )}
          </ResponsiveContainer>
        </ScrollView>
        <EmailVerificationModal
          visible={verifyModalVisible}
          onClose={() => {
            setVerifyModalVisible(false);
            pendingPostVerifyActionRef.current = null;
          }}
          contextSubtitle={verifyGateSubtitle}
        />
      </SafeAreaView>
    );
  }

  // ══════════════════════════════════════════════════════════════════
  // COMPANY / ORGANIZATION ADMIN DASHBOARD
  // ══════════════════════════════════════════════════════════════════
  const weekDays = getCurrentWeekDays();
  const selectedDayDate = weekDays[selectedDayIndex]?.date || new Date();
  const q = searchQuery.trim().toLowerCase();

  const allFeedIds = [
    ...activityFeed.map((a) => a.id),
    ...(feedPages?.pages.flatMap((p) => (Array.isArray(p.items) ? p.items.map((i: any) => i.id) : [])) ||
      []),
  ];
  const readSet = new Set(readActivityIds);
  const unreadInboxCount = Array.from(new Set(allFeedIds)).filter((id) => !readSet.has(id)).length;

  const joinedTeamMembers = teamMembers.filter(
    (m) => m.role !== 'OWNER' && m.membershipStatus === 'ACTIVE'
  );
  const pendingApprovalsMembers = teamMembers.filter((m) => m.membershipStatus === 'PENDING');
  const joinedEmails = new Set(teamMembers.map((m) => m.email.toLowerCase()));
  const notJoinedInvites = localPersonalInvites.filter(
    (inv) => !joinedEmails.has(inv.email.toLowerCase())
  );

  const currentOrgId = activeOrgId || (!user ? teamId : '') || 'org-local';
  const orgBranches = activeDepartmentNames(departmentItems, currentOrgId, 'Branches');
  const orgDepartments = activeDepartmentNames(departmentItems, currentOrgId, 'Departments');
  const orgLocations = activeDepartmentNames(departmentItems, currentOrgId, 'Locations');
  const activeOrgRoles = orgRoles.filter(
    (r) => (!r.orgId || r.orgId === currentOrgId) && !r.archived
  );

  const orgSetupItems = [
    { key: 'branches' as const, label: 'Branches', done: orgBranches.length > 0 },
    { key: 'departments' as const, label: 'Departments', done: orgDepartments.length > 0 },
    { key: 'locations' as const, label: 'Locations', done: orgLocations.length > 0 },
    { key: 'roles' as const, label: 'Roles', done: activeOrgRoles.length > 0 },
  ];
  const orgSetupDoneCount = orgSetupItems.filter((item) => item.done).length;
  const orgSetupPct = Math.round((orgSetupDoneCount / orgSetupItems.length) * 100);
  const firstPendingSetupTab =
    orgSetupItems.find((item) => !item.done)?.key || 'branches';
  const orgConfiguredSummaryParts = [
    orgBranches.length > 0 ? `${orgBranches.length} branch${orgBranches.length === 1 ? '' : 'es'}` : null,
    orgDepartments.length > 0
      ? `${orgDepartments.length} department${orgDepartments.length === 1 ? '' : 's'}`
      : null,
    orgLocations.length > 0
      ? `${orgLocations.length} location${orgLocations.length === 1 ? '' : 's'}`
      : null,
    activeOrgRoles.length > 0
      ? `${activeOrgRoles.length} role${activeOrgRoles.length === 1 ? '' : 's'}`
      : null,
  ].filter(Boolean);

  const orgShifts = currentOrgId
    ? shifts.filter((s) => !s.teamId || s.teamId === currentOrgId)
    : shifts;

  const isNewAccountState = joinedTeamMembers.length === 0 && orgShifts.length === 0;

  const openShiftsCount = orgShifts.filter((s) => s.status === 'OPEN').length;
  const activeClockedEntries = timeEntries.filter((e) => e.status !== 'CLOCKED_OUT');
  const onShiftNowCount = activeClockedEntries.length;

  // Per-department split for currently clocked-in team members
  const unitSplitCounts: Record<string, number> = {};
  for (const entry of activeClockedEntries) {
    const matchedShift = orgShifts.find((s) => s.id === entry.shiftId);
    const unitName = matchedShift?.department || 'General';
    unitSplitCounts[unitName] = (unitSplitCounts[unitName] || 0) + 1;
  }
  const unitSplitList = Object.entries(unitSplitCounts);

  const shiftCountByDay = weekDays.map(
    (d) =>
      orgShifts.filter(
        (s) =>
          (selectedDepartment === 'ALL' || s.department === selectedDepartment) &&
          isSameDayDate(s.startTime, d.date)
      ).length
  );

  const filteredScheduleShifts = orgShifts.filter((shift) => {
    if (selectedDepartment !== 'ALL' && shift.department !== selectedDepartment) return false;
    if (scheduleFilter === 'OPEN' && shift.status !== 'OPEN') return false;
    if (calendarView === 'GRID' && !isSameDayDate(shift.startTime, selectedDayDate)) return false;
    if (
      q &&
      !shift.roleRequired.toLowerCase().includes(q) &&
      !shift.department.toLowerCase().includes(q) &&
      !shift.assignedStaffName.toLowerCase().includes(q)
    ) {
      return false;
    }
    return true;
  });

  const recentPeerSwaps = activityFeed
    .filter((item) => item.type === 'PEER_SWAP_COMPLETED')
    .slice(0, 3);

  const handleExportTimesheetsCsv = async () => {
    setOverflowOpen(false);
    const header = 'Team Member,Rota Employee ID,Company Staff ID,Role,Clock In,Clock Out,Break (mins),Status\n';
    const rows = timeEntries
      .map(
        (t) =>
          `"${t.staffName}","${t.rotaEmployeeId || ''}","${t.companyStaffId || ''}","${t.roleRequired}","${t.clockInAt}","${t.clockOutAt || 'ACTIVE'}",${t.breakMinutes},${t.status}`
      )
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
      Alert.alert('CSV Exported', 'Timesheets CSV has been downloaded.');
      return;
    }
    try {
      await Share.share({ message: csv, title: `${companyName} Timesheets CSV` });
    } catch {
      router.push('/timesheets');
    }
  };

  const handleCopyWeek = () => {
    setOverflowOpen(false);
    requireWritableWorkspace(async () => {
      const count = await copyPreviousWeekShifts();
      Alert.alert(COPY.adminHome.copyWeekSuccessTitle, COPY.adminHome.copyWeekSuccessBody(count));
    });
  };

  // Setup checklist progress derived strictly from live organization data
  const setupStep1Done = orgSetupDoneCount > 0;
  const setupStep2Done = joinedTeamMembers.length > 0;
  const setupStep3Unlocked = joinedTeamMembers.length > 0;
  const setupStep3Done = orgShifts.length > 0;
  const setupStep4Unlocked = orgShifts.length > 0;
  const setupStep4Done = schedulePublished;
  const currentChecklistStep: 1 | 2 | 3 | 4 = !setupStep1Done
    ? 1
    : !setupStep2Done
      ? 2
      : !setupStep3Done
        ? 3
        : 4;
  const completedStepsCount = [setupStep1Done, setupStep2Done, setupStep3Done, setupStep4Done].filter(
    Boolean
  ).length;
  const setupProgressPct = Math.round((completedStepsCount / 4) * 100);

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'left', 'right']}>
      <ScrollView
        ref={homeScrollRef}
        style={styles.container}
        contentContainerStyle={[
          styles.scrollContent,
          { paddingHorizontal: layout.horizontalPadding, paddingBottom: isNewAccountState ? 40 : 104 },
        ]}
        showsVerticalScrollIndicator={false}
        onScroll={(e) => setScrollPosition('home', e.nativeEvent.contentOffset.y)}
        scrollEventThrottle={100}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              void refreshWorkspace(true);
            }}
            tintColor="#2563EB"
          />
        }
      >
        <ResponsiveContainer variant="dashboard" padded={false}>
          {/* 1. TOP BAR: Org name & role on left; Invite icon & Inbox bell with unread dot on right */}
          <View style={styles.adminTopBar}>
            <View style={{ flex: 1, marginRight: 12 }}>
              <Text style={styles.adminOrgTitle} numberOfLines={1}>
                {companyName || COPY.brand.name}
              </Text>
              <Text style={styles.adminRoleSub}>
                {currentUserRole === 'OWNER' ? COPY.brand.orgAdminRole : COPY.brand.managerRole}
                {currentUserName ? ` • ${currentUserName}` : ''}
              </Text>
            </View>

            <View style={styles.topIconRow}>
              <TouchableOpacity
                style={styles.topIconBtn}
                onPress={openInviteFlow}
                accessibilityRole="button"
                accessibilityLabel={COPY.adminHome.inviteA11y}
                hitSlop={6}
              >
                <Ionicons name="person-add-outline" size={20} color="#1D4ED8" />
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.topIconBtn}
                onPress={() => router.push('/(tabs)/feed')}
                accessibilityRole="button"
                accessibilityLabel={COPY.adminHome.inboxA11y}
                hitSlop={6}
              >
                <Ionicons name="notifications-outline" size={20} color="#1D4ED8" />
                {unreadInboxCount > 0 && <View style={styles.bellUnreadDot} />}
              </TouchableOpacity>
            </View>
          </View>

          {/* 2. TRIAL BANNER (Shown ONLY during trial or when expired) */}
          {trialInfo.isReadOnly ? (
            <View style={styles.expiredBanner}>
              <View style={styles.expiredIconWrap}>
                <Ionicons name="lock-closed" size={18} color="#DC2626" />
              </View>
              <View style={{ flex: 1, marginLeft: 10 }}>
                <Text style={styles.expiredTitle}>{COPY.trial.expiredTitle}</Text>
                <Text style={styles.expiredSub}>
                  {isOwner
                    ? COPY.trial.expiredSub
                    : 'Please contact your organisation Owner regarding billing and plan renewal.'}
                </Text>
              </View>
              {isOwner ? (
                <TouchableOpacity
                  style={styles.expiredBtn}
                  onPress={() => router.push('/billing')}
                  accessibilityRole="button"
                  accessibilityLabel={COPY.adminHome.upgradeA11y}
                >
                  <Text style={styles.expiredBtnText}>{COPY.trial.upgrade}</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ) : trialInfo.isTrialing ? (
            <View style={styles.trialBanner}>
              <View style={styles.trialDotWrap}>
                <Ionicons name="sparkles" size={16} color="#1D4ED8" />
              </View>
              <Text style={styles.trialBannerText}>
                {COPY.trial.daysLeft(trialInfo.daysRemaining)}
                {!isOwner ? ' · Contact organisation Owner for billing' : ''}
              </Text>
              {isOwner ? (
                <TouchableOpacity
                  style={styles.trialUpgradeLink}
                  onPress={() => router.push('/billing')}
                  accessibilityRole="button"
                  accessibilityLabel={COPY.adminHome.upgradeA11y}
                  hitSlop={6}
                >
                  <Text style={styles.trialUpgradeText}>{COPY.trial.upgrade}</Text>
                  <Ionicons name="arrow-forward" size={14} color="#FFFFFF" />
                </TouchableOpacity>
              ) : null}
            </View>
          ) : null}

          {syncStatus === 'OFFLINE' && <OfflineBanner onRetry={() => void refreshWorkspace(true)} />}

          {user?.emailVerified === false && (
            <EmailVerificationBanner
              email={user.email}
              onVerifyPress={() => openVerificationModal(null)}
              onResendPress={() => void handleResendVerification()}
              resending={resendingVerification} cooldownSeconds={resendCooldown}
              notice={verificationNotice}
            />
          )}

          {/* 3. ORGANIZATION SETUP PROGRESS CARD (Replaces branch chip bar when setup is incomplete) */}
          {orgSetupDoneCount < orgSetupItems.length && (
            <TouchableOpacity
              style={styles.orgSetupBannerCard}
              onPress={() =>
                requireWritableWorkspace(() =>
                  router.push(`/org-config?tab=${firstPendingSetupTab}`)
                )
              }
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel={`Complete your organization setup, ${orgSetupPct}% completed`}
            >
              <View style={styles.orgSetupBannerTop}>
                <View style={{ flex: 1, marginRight: 8 }}>
                  <Text style={styles.orgSetupBannerTitle}>Complete your organization setup</Text>
                  <Text style={styles.orgSetupBannerSub}>
                    Add your branches, departments, locations & roles for accurate scheduling
                  </Text>
                </View>
                <View style={styles.orgSetupPctBadge}>
                  <Text style={styles.orgSetupPctText}>{orgSetupPct}% completed</Text>
                </View>
              </View>

              <View style={styles.orgSetupTrack}>
                <View
                  style={[
                    styles.orgSetupFill,
                    { width: `${Math.max(4, orgSetupPct)}%` },
                  ]}
                />
              </View>

              <View style={styles.orgSetupPillRow}>
                {orgSetupItems.map((item) => (
                  <View
                    key={item.key}
                    style={[
                      styles.orgSetupPill,
                      item.done && styles.orgSetupPillDone,
                    ]}
                  >
                    <Ionicons
                      name={item.done ? 'checkmark-circle' : 'ellipse-outline'}
                      size={13}
                      color={item.done ? '#059669' : '#64748B'}
                    />
                    <Text
                      style={[
                        styles.orgSetupPillText,
                        item.done && styles.orgSetupPillTextDone,
                      ]}
                    >
                      {item.label}
                    </Text>
                  </View>
                ))}
              </View>
            </TouchableOpacity>
          )}

          {/* 4A. NEW ORGANIZATION STATE: Setup Checklist + Progress Bar + Empty Schedule */}
          {isNewAccountState ? (
            <>
              <View style={styles.setupCard}>
                <View style={styles.setupHeaderRow}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.setupTitle}>{COPY.setup.title}</Text>
                    <Text style={styles.setupSub}>{COPY.setup.subtitle}</Text>
                  </View>
                  <Text style={styles.setupProgressText}>
                    {COPY.setup.progressLabel(completedStepsCount, 4)}
                  </Text>
                </View>

                <View style={styles.setupBarTrack}>
                  <View style={[styles.setupBarFill, { width: `${setupProgressPct}%` }]} />
                </View>

                {/* Step 1: Add departments (Current step with primary CTA when 0 departments) */}
                {currentChecklistStep === 1 ? (
                  <View style={styles.setupStepBlock}>
                    <View style={styles.setupStepRowNoBorder}>
                      <View style={[styles.stepCircle, styles.stepCircleActive]}>
                        <Text style={[styles.stepNumText, { color: '#FFFFFF' }]}>1</Text>
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.stepTitle}>
                          Set up organization structure
                        </Text>
                        <Text style={styles.stepDesc}>
                          Add your branches, departments, locations & job roles
                        </Text>
                      </View>
                    </View>
                    <TouchableOpacity
                      style={styles.setupPrimaryBtn}
                      onPress={() =>
                        requireWritableWorkspace(() => router.push('/org-config?tab=branches'))
                      }
                      accessibilityRole="button"
                      accessibilityLabel="Configure organization"
                    >
                      <Ionicons name="add-circle" size={16} color="#FFFFFF" style={{ marginRight: 7 }} />
                      <Text style={styles.setupPrimaryBtnText}>
                        Configure organization
                      </Text>
                    </TouchableOpacity>
                  </View>
                ) : (
                  <TouchableOpacity
                    style={styles.setupStepRow}
                    onPress={() => router.push('/org-config?tab=branches')}
                    accessibilityRole="button"
                    accessibilityLabel="Configure organization"
                  >
                    <View style={[styles.stepCircle, setupStep1Done && styles.stepCircleDone]}>
                      {setupStep1Done ? (
                        <Ionicons name="checkmark" size={14} color="#FFFFFF" />
                      ) : (
                        <Text style={styles.stepNumText}>1</Text>
                      )}
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.stepTitle}>
                        Set up organization structure
                      </Text>
                      <Text style={styles.stepDesc}>
                        {orgConfiguredSummaryParts.length > 0
                          ? `${orgConfiguredSummaryParts.join(' • ')} configured`
                          : 'Tap to add branches, departments & roles'}
                      </Text>
                    </View>
                    <Text style={styles.stepActionLink}>Manage</Text>
                  </TouchableOpacity>
                )}

                {/* Step 2: Invite your team (Primary button when current step) */}
                {currentChecklistStep === 2 ? (
                  <View style={styles.setupStepBlock}>
                    <View style={styles.setupStepRowNoBorder}>
                      <View style={[styles.stepCircle, styles.stepCircleActive]}>
                        <Text style={[styles.stepNumText, { color: '#FFFFFF' }]}>2</Text>
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.stepTitle}>{COPY.setup.steps.inviteTeam.title}</Text>
                        <Text style={styles.stepDesc}>
                          {notJoinedInvites.length > 0
                            ? `${notJoinedInvites.length} invite${notJoinedInvites.length > 1 ? 's' : ''} sent • waiting for team member to join`
                            : COPY.setup.steps.inviteTeam.subtitle}
                        </Text>
                      </View>
                    </View>
                    <TouchableOpacity
                      style={styles.setupPrimaryBtn}
                      onPress={openInviteFlow}
                      accessibilityRole="button"
                      accessibilityLabel={COPY.setup.steps.inviteTeam.cta}
                    >
                      <Ionicons name="person-add" size={16} color="#FFFFFF" style={{ marginRight: 7 }} />
                      <Text style={styles.setupPrimaryBtnText}>{COPY.setup.steps.inviteTeam.cta}</Text>
                    </TouchableOpacity>
                  </View>
                ) : (
                  <TouchableOpacity
                    style={styles.setupStepRow}
                    onPress={openInviteFlow}
                    accessibilityRole="button"
                    accessibilityLabel={COPY.setup.steps.inviteTeam.title}
                  >
                    <View style={[styles.stepCircle, setupStep2Done && styles.stepCircleDone]}>
                      {setupStep2Done ? (
                        <Ionicons name="checkmark" size={14} color="#FFFFFF" />
                      ) : (
                        <Text style={styles.stepNumText}>2</Text>
                      )}
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.stepTitle}>{COPY.setup.steps.inviteTeam.title}</Text>
                      <Text style={styles.stepDesc}>
                        {notJoinedInvites.length > 0
                          ? `${notJoinedInvites.length} invite${notJoinedInvites.length > 1 ? 's' : ''} sent`
                          : COPY.setup.steps.inviteTeam.subtitle}
                      </Text>
                    </View>
                    <Text style={styles.stepActionLink}>{COPY.team.inviteAction}</Text>
                  </TouchableOpacity>
                )}

                {/* Step 3: Create your first shift (Locked until a team member joins) */}
                <TouchableOpacity
                  style={[styles.setupStepRow, !setupStep3Unlocked && styles.setupStepLocked]}
                  disabled={!setupStep3Unlocked}
                  onPress={() => setCreateSheetVisible(true)}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: !setupStep3Unlocked }}
                >
                  <View style={[styles.stepCircle, setupStep3Done && styles.stepCircleDone]}>
                    {!setupStep3Unlocked ? (
                      <Ionicons name="lock-closed" size={13} color="#64748B" />
                    ) : setupStep3Done ? (
                      <Ionicons name="checkmark" size={14} color="#FFFFFF" />
                    ) : (
                      <Text style={styles.stepNumText}>3</Text>
                    )}
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.stepTitle, !setupStep3Unlocked && { color: '#64748B' }]}>
                      {COPY.setup.steps.createFirstShift.title}
                    </Text>
                    <Text style={styles.stepDesc}>
                      {setupStep3Unlocked
                        ? COPY.setup.steps.createFirstShift.subtitle
                        : COPY.setup.steps.createFirstShift.lockedHint}
                    </Text>
                  </View>
                </TouchableOpacity>

                {/* Step 4: Publish the schedule */}
                <TouchableOpacity
                  style={[
                    styles.setupStepRow,
                    { borderBottomWidth: 0 },
                    !setupStep4Unlocked && styles.setupStepLocked,
                  ]}
                  disabled={!setupStep4Unlocked}
                  onPress={async () => {
                    try {
                      await publishSchedule();
                      Alert.alert('Schedule Published', 'Your team can now view the live Schedule.');
                    } catch (err: any) {
                      Alert.alert(COPY.trial.readOnlyAlertTitle, err.message);
                    }
                  }}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: !setupStep4Unlocked }}
                >
                  <View style={[styles.stepCircle, setupStep4Done && styles.stepCircleDone]}>
                    {!setupStep4Unlocked ? (
                      <Ionicons name="lock-closed" size={13} color="#64748B" />
                    ) : setupStep4Done ? (
                      <Ionicons name="checkmark" size={14} color="#FFFFFF" />
                    ) : (
                      <Text style={styles.stepNumText}>4</Text>
                    )}
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.stepTitle, !setupStep4Unlocked && { color: '#64748B' }]}>
                      {COPY.setup.steps.publishSchedule.title}
                    </Text>
                    <Text style={styles.stepDesc}>{COPY.setup.steps.publishSchedule.subtitle}</Text>
                  </View>
                </TouchableOpacity>
              </View>

              {pendingApprovalsMembers.length > 0 && (
                <TouchableOpacity
                  style={styles.pendingAlertStrip}
                  onPress={() => {
                    setTeamFilter('PENDING');
                    router.push('/(tabs)/team');
                  }}
                >
                  <Ionicons name="person-circle-outline" size={20} color="#1D4ED8" />
                  <Text style={styles.pendingAlertText}>
                    {pendingApprovalsMembers.length} pending team member request
                    {pendingApprovalsMembers.length > 1 ? 's' : ''} ready for approval
                  </Text>
                  <Text style={styles.pendingAlertAction}>Review</Text>
                </TouchableOpacity>
              )}

              {/* Empty state for Schedule below setup checklist */}
              <Text style={styles.sectionTitle}>{COPY.schedule.title}</Text>
              <Text style={styles.sectionSubtitle}>{COPY.schedule.subtitle}</Text>
              <View style={{ marginTop: 10 }}>
                <EmptyStateCard
                  icon="calendar-outline"
                  title={COPY.schedule.emptyTitle}
                  subtitle={COPY.schedule.emptyNewAccountSub}
                />
              </View>
            </>
          ) : (
            /* 4B. ACTIVE STATE */
            <>
              {/* a) Needs attention row: 3 tappable tiles */}
              <Text style={styles.groupHeading}>{COPY.adminHome.needsAttention}</Text>
              <View style={styles.attentionRow}>
                <TouchableOpacity
                  style={styles.attentionTile}
                  onPress={() => {
                    setTeamFilter('PENDING');
                    router.push('/(tabs)/team');
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`${COPY.adminHome.approvalsTile}: ${pendingApprovalsMembers.length}`}
                >
                  <Text style={styles.attentionValue}>{pendingApprovalsMembers.length}</Text>
                  <Text style={styles.attentionTitle}>{COPY.adminHome.approvalsTile}</Text>
                  <Text style={styles.attentionSub} numberOfLines={1}>
                    {COPY.adminHome.approvalsSub}
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={styles.attentionTile}
                  onPress={() => {
                    setScheduleFilter('OPEN');
                    router.push('/(tabs)/shifts');
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`${COPY.adminHome.openShiftsTile}: ${openShiftsCount}`}
                >
                  <Text style={[styles.attentionValue, openShiftsCount > 0 && { color: '#B45309' }]}>
                    {openShiftsCount}
                  </Text>
                  <Text style={styles.attentionTitle}>{COPY.adminHome.openShiftsTile}</Text>
                  <Text style={styles.attentionSub} numberOfLines={1}>
                    {COPY.adminHome.openShiftsSub}
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={styles.attentionTile}
                  onPress={() => {
                    setTeamFilter('INVITED');
                    router.push('/(tabs)/team');
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`${COPY.adminHome.notJoinedTile}: ${notJoinedInvites.length}`}
                >
                  <Text style={styles.attentionValue}>{notJoinedInvites.length}</Text>
                  <Text style={styles.attentionTitle}>{COPY.adminHome.notJoinedTile}</Text>
                  <Text style={styles.attentionSub} numberOfLines={1}>
                    {COPY.adminHome.notJoinedSub}
                  </Text>
                </TouchableOpacity>
              </View>

              {/* Manager Quick Strip: Schedule Builder, Requests & Team Availability */}
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 10, marginBottom: 14 }}>
                <TouchableOpacity
                  style={{
                    flex: 1,
                    backgroundColor: '#2563EB',
                    borderRadius: 14,
                    padding: 11,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 7,
                  }}
                  onPress={() => router.push('/schedule-builder')}
                >
                  <Ionicons name="calendar-outline" size={18} color="#FFFFFF" />
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 12, fontWeight: '800', color: '#FFFFFF' }}>
                      Schedule Builder
                    </Text>
                    <Text style={{ fontSize: 10, color: '#DBEAFE' }} numberOfLines={1}>
                      Build & publish
                    </Text>
                  </View>
                </TouchableOpacity>
                <TouchableOpacity
                  style={{
                    flex: 1,
                    backgroundColor: '#FFFFFF',
                    borderRadius: 14,
                    padding: 11,
                    borderWidth: 1,
                    borderColor: '#DBEAFE',
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 7,
                  }}
                  onPress={() => router.push('/manager-requests')}
                >
                  <Ionicons name="checkmark-done-circle-outline" size={18} color="#2563EB" />
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 12, fontWeight: '800', color: '#0F172A' }}>
                      Requests
                    </Text>
                    <Text style={{ fontSize: 10, color: '#64748B' }} numberOfLines={1}>
                      Leave & absences
                    </Text>
                  </View>
                </TouchableOpacity>
                <TouchableOpacity
                  style={{
                    flex: 1,
                    backgroundColor: '#FFFFFF',
                    borderRadius: 14,
                    padding: 11,
                    borderWidth: 1,
                    borderColor: '#DBEAFE',
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 7,
                  }}
                  onPress={() => router.push('/team-availability')}
                >
                  <Ionicons name="people-outline" size={18} color="#2563EB" />
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 12, fontWeight: '800', color: '#0F172A' }}>
                      Availability
                    </Text>
                    <Text style={{ fontSize: 10, color: '#64748B' }} numberOfLines={1}>
                      Team patterns
                    </Text>
                  </View>
                </TouchableOpacity>
              </View>

              {/* b) On shift now card w/ count, per-unit split, avatar stack & overflow menu */}
              <View style={styles.onShiftCard}>
                <View style={styles.onShiftTopRow}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
                    <View style={styles.liveGreenDot} />
                    <View style={{ flex: 1 }}>
                      <Text style={styles.onShiftTitle}>
                        {onShiftNowCount} {COPY.adminHome.onShiftNow}
                      </Text>
                      <Text style={styles.onShiftSub}>
                        {COPY.adminHome.onShiftSubtitle(onShiftNowCount)}
                      </Text>
                    </View>
                  </View>

                  {/* Avatar stack */}
                  {activeClockedEntries.length > 0 && (
                    <View style={styles.avatarStack}>
                      {activeClockedEntries.slice(0, 4).map((entry, idx) => (
                        <View
                          key={entry.id}
                          style={[styles.stackAvatar, idx > 0 && { marginLeft: -10 }]}
                        >
                          <Text style={styles.stackAvatarText}>
                            {entry.staffName.substring(0, 2).toUpperCase()}
                          </Text>
                        </View>
                      ))}
                      {activeClockedEntries.length > 4 && (
                        <View style={[styles.stackAvatar, styles.stackMore, { marginLeft: -10 }]}>
                          <Text style={styles.stackMoreText}>+{activeClockedEntries.length - 4}</Text>
                        </View>
                      )}
                    </View>
                  )}

                  {/* Overflow menu trigger */}
                  <TouchableOpacity
                    style={styles.overflowBtn}
                    onPress={() => setOverflowOpen((v) => !v)}
                    accessibilityRole="button"
                    accessibilityLabel={COPY.adminHome.overflowA11y}
                    hitSlop={6}
                  >
                    <Ionicons name="ellipsis-horizontal" size={20} color="#334155" />
                  </TouchableOpacity>
                </View>

                {unitSplitList.length > 0 && (
                  <View style={styles.unitSplitRow}>
                    {unitSplitList.map(([unitName, count]) => (
                      <View key={unitName} style={styles.unitSplitChip}>
                        <Text style={styles.unitSplitText}>
                          {unitName}: {count}
                        </Text>
                      </View>
                    ))}
                  </View>
                )}

                {overflowOpen && (
                  <View style={styles.overflowMenu}>
                    <TouchableOpacity
                      style={styles.overflowMenuItem}
                      onPress={() => void handleExportTimesheetsCsv()}
                    >
                      <Ionicons name="download-outline" size={17} color="#1D4ED8" />
                      <Text style={styles.overflowMenuText}>{COPY.adminHome.overflowExportCsv}</Text>
                    </TouchableOpacity>
                    <View style={styles.overflowDivider} />
                    <TouchableOpacity
                      style={styles.overflowMenuItem}
                      onPress={handleCopyWeek}
                    >
                      <Ionicons name="copy-outline" size={17} color="#1D4ED8" />
                      <Text style={styles.overflowMenuText}>{COPY.adminHome.overflowCopyWeek}</Text>
                    </TouchableOpacity>
                  </View>
                )}
              </View>

              {/* Recent Peer Swaps quick revert if any */}
              {recentPeerSwaps.length > 0 && (
                <View style={styles.peerSwapsCard}>
                  <View style={styles.peerSwapsHeader}>
                    <View style={styles.peerSwapsTitleRow}>
                      <Ionicons name="swap-horizontal" size={16} color="#2563EB" />
                      <Text style={styles.peerSwapsTitle}>{COPY.adminHome.recentPeerSwaps}</Text>
                    </View>
                    <TouchableOpacity onPress={() => router.push('/(tabs)/feed')}>
                      <Text style={styles.peerSwapsFeedLink}>{COPY.adminHome.allInboxLink}</Text>
                    </TouchableOpacity>
                  </View>
                  {recentPeerSwaps.map((swapItem) => (
                    <View key={swapItem.id} style={styles.peerSwapRow}>
                      <View style={{ flex: 1, marginRight: 10 }}>
                        <Text style={styles.peerSwapMsg} numberOfLines={2}>
                          {swapItem.message}
                        </Text>
                      </View>
                      <TouchableOpacity
                        style={styles.revertBtn}
                        onPress={() =>
                          requireWritableWorkspace(async () => {
                            await revertPeerSwap(swapItem.id);
                            Alert.alert('Peer Swap Reverted', 'Shift restored to original assignee.');
                          })
                        }
                      >
                        <Text style={styles.revertBtnText}>{COPY.adminHome.revertSwap}</Text>
                      </TouchableOpacity>
                    </View>
                  ))}
                </View>
              )}

              {/* c) Schedule Section: List/Week toggle, Search, 7-day strip & Shift cards */}
              <View style={styles.scheduleSectionHeader}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.sectionTitle}>{COPY.schedule.title}</Text>
                  <Text style={styles.sectionSubtitle}>{COPY.schedule.subtitle}</Text>
                </View>

                <View style={styles.inlineSegmented}>
                  <TouchableOpacity
                    style={[styles.inlineSegBtn, calendarView === 'LIST' && styles.inlineSegBtnActive]}
                    onPress={() => setCalendarView('LIST')}
                  >
                    <Text style={[styles.inlineSegText, calendarView === 'LIST' && styles.inlineSegTextActive]}>
                      {COPY.schedule.listToggle}
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.inlineSegBtn, calendarView === 'GRID' && styles.inlineSegBtnActive]}
                    onPress={() => setCalendarView('GRID')}
                  >
                    <Text style={[styles.inlineSegText, calendarView === 'GRID' && styles.inlineSegTextActive]}>
                      {COPY.schedule.weekToggle}
                    </Text>
                  </TouchableOpacity>
                </View>
              </View>

              <SearchBarField
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder={COPY.schedule.searchPlaceholder}
              />

              <WeekDayStrip
                selectedDayIndex={selectedDayIndex}
                onSelectDay={(idx) => {
                  setSelectedDayIndex(idx);
                  if (calendarView !== 'GRID') setCalendarView('GRID');
                }}
                shiftCountByDay={shiftCountByDay}
              />

              {syncStatus === 'LOADING' && !hasSyncedOnce ? (
                <ListSkeleton rows={3} />
              ) : syncStatus === 'ERROR' && shifts.length === 0 ? (
                <ErrorStateCard message={syncError} onRetry={() => void refreshWorkspace(true)} />
              ) : filteredScheduleShifts.length === 0 ? (
                <EmptyStateCard
                  icon="calendar-clear-outline"
                  title={COPY.schedule.emptyTitle}
                  subtitle={
                    shifts.length > 0 ? COPY.schedule.emptyFilteredSub : COPY.schedule.emptyActiveAdminSub
                  }
                  actionLabel={
                    shifts.length > 0 ? COPY.schedule.clearFiltersCta : COPY.schedule.createShiftCta
                  }
                  onAction={() => {
                    if (shifts.length > 0) {
                      setSelectedDepartment('ALL');
                      setScheduleFilter('ALL');
                      setSearchQuery('');
                      setCalendarView('LIST');
                    } else {
                      setCreateSheetVisible(true);
                    }
                  }}
                />
              ) : (
                <View style={{ gap: 12 }}>
                  {filteredScheduleShifts.map((shift) => (
                    <ShiftCoverageCard
                      key={shift.id}
                      shift={shift}
                      onPress={() => setActiveDetailShift(shift)}
                    />
                  ))}
                </View>
              )}
            </>
          )}
        </ResponsiveContainer>
      </ScrollView>

      {/* Floating "New shift" FAB, bottom right, visible in Active state */}
      {!isNewAccountState && (
        <TouchableOpacity
          style={[
            styles.fab,
            { right: Math.max(16, layout.horizontalPadding) },
            trialInfo.isReadOnly && { opacity: 0.7 },
          ]}
          onPress={() => requireWritableWorkspace(() => setCreateSheetVisible(true))}
          activeOpacity={0.9}
          accessibilityRole="button"
          accessibilityLabel={COPY.adminHome.newShiftFab}
        >
          <Ionicons name="add" size={20} color="#FFFFFF" />
          <Text style={styles.fabText}>{COPY.adminHome.newShiftFab}</Text>
        </TouchableOpacity>
      )}

      {/* Bottom Sheets: Create New Shift (prefilled) & Shift Detail / Reassign */}
      <ShiftFormSheet
        visible={createSheetVisible}
        onClose={() => setCreateSheetVisible(false)}
        initialDepartment={selectedDepartment}
        initialDayIndex={selectedDayIndex}
      />
      <ShiftDetailSheet
        shift={activeDetailShift}
        visible={Boolean(activeDetailShift)}
        onClose={() => setActiveDetailShift(null)}
      />
      <EmailVerificationModal
        visible={verifyModalVisible}
        onClose={() => {
          setVerifyModalVisible(false);
          pendingPostVerifyActionRef.current = null;
        }}
        contextSubtitle={verifyGateSubtitle}
        onVerified={() => {
          const next = pendingPostVerifyActionRef.current;
          pendingPostVerifyActionRef.current = null;
          next?.();
        }}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: '#F0F4FF' },
  container: { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 40 },

  /* ─── STAFF DASHBOARD (Image 4 Inspiration) ─── */
  staffTopHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 20,
    marginTop: 6,
  },
  staffWelcomeTitle: { fontSize: 26, fontWeight: '900', color: '#0F172A' },
  staffOrgSub: { fontSize: 13, color: '#64748B', marginTop: 2, fontWeight: '600' },
  staffAvatarRing: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: '#2563EB',
    borderWidth: 2.5,
    borderColor: '#BFDBFE',
    justifyContent: 'center',
    alignItems: 'center',
  },
  staffTopAvatarText: { color: '#FFFFFF', fontSize: 16, fontWeight: '800' },
  pendingMembershipBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    borderRadius: 14,
    padding: 12,
    marginBottom: 16,
    gap: 8,
  },
  pendingMembershipText: { flex: 1, fontSize: 12, color: '#1D4ED8', fontWeight: '600' },
  staffSectionLabel: { fontSize: 16, fontWeight: '800', color: '#0F172A', marginBottom: 10, marginTop: 6 },
  nextShiftCard: {
    backgroundColor: '#2563EB',
    borderRadius: 22,
    padding: 18,
    marginBottom: 20,
    overflow: 'hidden',
    shadowColor: '#2563EB',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.25,
    shadowRadius: 16,
    elevation: 6,
  },
  nextShiftTopRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 16 },
  nextShiftIconBox: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: '#FFFFFF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  nextShiftTitle: { fontSize: 18, fontWeight: '800', color: '#FFFFFF' },
  nextShiftLocation: { fontSize: 12, color: '#DBEAFE', fontWeight: '500' },
  countdownRow: { flexDirection: 'row', gap: 8, marginBottom: 14 },
  countdownBoxHero: {
    flex: 1,
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
    paddingVertical: 9,
    borderRadius: 10,
    alignItems: 'center',
  },
  countdownTextHero: { fontSize: 12, fontWeight: '800', color: '#FFFFFF' },
  nextShiftActions: { flexDirection: 'row', gap: 10 },
  whiteHeroBtn: {
    flex: 1,
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
    paddingVertical: 12,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  whiteHeroBtnText: { fontSize: 13, fontWeight: '800', color: '#2563EB' },
  outlineHeroBtn: {
    flex: 1,
    flexDirection: 'row',
    backgroundColor: 'rgba(255, 255, 255, 0.16)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.4)',
    paddingVertical: 12,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  outlineHeroBtnText: { fontSize: 13, fontWeight: '700', color: '#FFFFFF' },
  emptyStaffCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 28,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    marginBottom: 20,
  },
  emptyStaffTitle: { fontSize: 16, fontWeight: '800', color: '#0F172A', marginTop: 10 },
  emptyStaffSub: { fontSize: 12, color: '#64748B', textAlign: 'center', marginTop: 4 },
  offerCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 16,
    borderWidth: 1.5,
    borderColor: '#BFDBFE',
    marginBottom: 18,
  },
  offerHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  offerBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    gap: 4,
  },
  offerBadgeText: { fontSize: 11, fontWeight: '800', color: '#2563EB' },
  offerDate: { fontSize: 11, fontWeight: '700', color: '#64748B' },
  offerTitle: { fontSize: 16, fontWeight: '800', color: '#0F172A' },
  offerFrom: { fontSize: 12, color: '#64748B', marginTop: 2, marginBottom: 6 },
  offerReason: { fontSize: 12, color: '#334155', fontStyle: 'italic', marginBottom: 12 },
  offerActionsRow: { flexDirection: 'row', gap: 10 },
  acceptSwapBtn: {
    flex: 2,
    flexDirection: 'row',
    backgroundColor: '#2563EB',
    paddingVertical: 11,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  acceptSwapText: { color: '#FFFFFF', fontSize: 13, fontWeight: '800' },
  rejectSwapBtn: {
    flex: 1,
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    paddingVertical: 11,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  rejectSwapText: { color: '#DC2626', fontSize: 13, fontWeight: '700' },
  upcomingCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 16,
    borderWidth: 1,
    borderColor: '#DBEAFE',
  },
  upcomingHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: 12 },
  upcomingIconCircle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  upcomingTitle: { fontSize: 16, fontWeight: '800', color: '#0F172A' },
  upcomingLoc: { fontSize: 12, color: '#64748B' },
  upcomingDisputeIcon: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  countdownBoxLight: {
    flex: 1,
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    paddingVertical: 8,
    borderRadius: 10,
    alignItems: 'center',
  },
  countdownTextLight: { fontSize: 11, fontWeight: '700', color: '#334155' },
  upcomingFooterRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    borderTopWidth: 1,
    borderTopColor: '#F1F5F9',
    paddingTop: 10,
  },
  upcomingActionLink: { flexDirection: 'row', alignItems: 'center' },
  upcomingActionText: { fontSize: 12, fontWeight: '700', color: '#2563EB' },

  /* ─── COMPANY DASHBOARD ─── */
  heroCard: {
    backgroundColor: '#2563EB',
    borderRadius: 24,
    padding: 20,
    marginBottom: 14,
    overflow: 'hidden',
  },
  heroCircleTop: {
    position: 'absolute',
    width: 160,
    height: 160,
    borderRadius: 80,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    top: -50,
    right: -40,
  },
  heroCircleBottom: {
    position: 'absolute',
    width: 120,
    height: 120,
    borderRadius: 60,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    bottom: -40,
    left: -20,
  },
  heroTopRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 },
  companyBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.18)',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 10,
    maxWidth: '58%',
  },
  companyNameText: { fontSize: 12, fontWeight: '700', color: '#FFFFFF', marginLeft: 6 },
  planPillBtn: {
    backgroundColor: 'rgba(255, 255, 255, 0.22)',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 10,
  },
  planPillText: { fontSize: 11, fontWeight: '800', color: '#FFFFFF' },
  userRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 16 },
  avatarCircle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: 'rgba(255, 255, 255, 0.22)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  avatarInitials: { color: '#FFFFFF', fontSize: 16, fontWeight: '800' },
  greetingText: { fontSize: 11, color: '#DBEAFE', fontWeight: '600' },
  userNameText: { fontSize: 18, fontWeight: '800', color: '#FFFFFF' },
  statsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.14)',
    borderRadius: 16,
    paddingVertical: 11,
  },
  statBox: { flex: 1, alignItems: 'center' },
  statDivider: { width: 1, height: 22, backgroundColor: 'rgba(255, 255, 255, 0.22)' },
  statValue: { fontSize: 17, fontWeight: '800', color: '#FFFFFF' },
  statAlertDot: { width: 7, height: 7, borderRadius: 3.5, backgroundColor: '#FBBF24', marginLeft: 4 },
  statLabel: { fontSize: 11, color: '#DBEAFE', marginTop: 2, fontWeight: '600' },
  pendingReviewBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderWidth: 1.5,
    borderColor: '#BFDBFE',
    borderRadius: 16,
    padding: 13,
    marginBottom: 14,
  },
  pendingReviewIconWrap: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  pendingReviewTitle: { fontSize: 14, fontWeight: '800', color: '#0F172A' },
  pendingReviewSubtitle: { fontSize: 11, color: '#64748B', marginTop: 2 },
  reviewChip: { backgroundColor: '#2563EB', paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8 },
  reviewChipText: { color: '#FFFFFF', fontSize: 11, fontWeight: '800' },
  actionHubRow: { flexDirection: 'row', gap: 12, marginBottom: 18 },
  actionCard: {
    flex: 1,
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 15,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    justifyContent: 'space-between',
  },
  actionCardTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 },
  actionCardIconPrimary: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: '#2563EB',
    justifyContent: 'center',
    alignItems: 'center',
  },
  actionCardIconSecondary: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  badgeBlue: { backgroundColor: '#EFF6FF', paddingHorizontal: 7, paddingVertical: 3, borderRadius: 6 },
  badgeBlueText: { fontSize: 9, fontWeight: '800', color: '#2563EB', textTransform: 'uppercase' },
  actionCardTitle: { fontSize: 15, fontWeight: '800', color: '#0F172A', marginBottom: 3 },
  actionCardDesc: { fontSize: 11, color: '#64748B', marginBottom: 12 },
  actionBtnPrimary: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#2563EB',
    paddingVertical: 9,
    borderRadius: 10,
    gap: 4,
  },
  actionBtnPrimaryText: { color: '#FFFFFF', fontSize: 12, fontWeight: '700' },
  actionBtnSecondary: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    paddingVertical: 9,
    borderRadius: 10,
    gap: 5,
  },
  actionBtnSecondaryText: { color: '#2563EB', fontSize: 12, fontWeight: '700' },
  scheduleHeaderRow: { marginBottom: 10 },
  sectionTitle: { fontSize: 18, fontWeight: '800', color: '#0F172A' },
  sectionSubtitle: { fontSize: 12, color: '#64748B', marginTop: 2 },
  segmentedToggle: {
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 4,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: '#DBEAFE',
  },
  toggleBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 9,
    borderRadius: 10,
  },
  toggleBtnActive: { backgroundColor: '#2563EB' },
  toggleBtnText: { fontSize: 13, fontWeight: '700', color: '#64748B' },
  toggleBtnTextActive: { color: '#FFFFFF' },
  deptScrollView: { marginBottom: 14 },
  deptChip: {
    paddingHorizontal: 13,
    paddingVertical: 7,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 10,
    marginRight: 8,
  },
  deptChipSelected: { borderColor: '#2563EB', backgroundColor: '#EFF6FF' },
  deptChipText: { fontSize: 12, fontWeight: '600', color: '#64748B' },
  deptChipTextSelected: { color: '#2563EB', fontWeight: '700' },
  gridContainer: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 16,
    borderWidth: 1,
    borderColor: '#DBEAFE',
  },
  weekRibbon: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 14 },
  dayTab: { flex: 1, alignItems: 'center', paddingVertical: 8, borderRadius: 10 },
  dayTabSelected: { backgroundColor: '#2563EB' },
  dayTabText: { fontSize: 10, fontWeight: '700', color: '#64748B' },
  dayTabTextSelected: { color: '#DBEAFE' },
  dayTabNum: { fontSize: 14, fontWeight: '800', color: '#0F172A', marginTop: 2 },
  dayTabNumSelected: { color: '#FFFFFF' },
  timeSlotSection: { marginBottom: 14 },
  slotTitleText: { fontSize: 13, fontWeight: '800', color: '#1E293B', marginBottom: 8 },
  slotShiftCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F8FAFF',
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    marginBottom: 6,
  },
  slotShiftRole: { fontSize: 14, fontWeight: '800', color: '#0F172A' },
  slotShiftDept: { fontSize: 11, color: '#64748B', marginTop: 2 },
  openGapBox: {
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    borderStyle: 'dashed',
    borderRadius: 10,
    padding: 12,
    alignItems: 'center',
  },
  openGapText: { fontSize: 12, fontWeight: '700', color: '#2563EB' },
  scheduleList: { gap: 12 },
  shiftCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 16,
    borderWidth: 1,
    borderColor: '#DBEAFE',
  },
  shiftCardTop: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 8 },
  deptBadge: { backgroundColor: '#EFF6FF', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8 },
  deptBadgeText: { fontSize: 10, fontWeight: '700', color: '#1D4ED8' },
  statusBadge: { backgroundColor: '#F1F5F9', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8 },
  statusBadgeText: { fontSize: 10, fontWeight: '700', color: '#334155' },
  shiftRoleTitle: { fontSize: 16, fontWeight: '800', color: '#0F172A', marginBottom: 4 },
  timeLineText: { fontSize: 12, color: '#64748B', marginBottom: 12 },
  staffRow: { flexDirection: 'row', alignItems: 'center' },
  staffAvatar: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#2563EB',
    justifyContent: 'center',
    alignItems: 'center',
  },
  staffAvatarText: { color: '#FFFFFF', fontSize: 11, fontWeight: '800' },
  staffNameText: { fontSize: 13, fontWeight: '700', color: '#0F172A' },
  staffRoleText: { fontSize: 11, color: '#64748B' },
  modifyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 8,
  },
  modifyBtnText: { fontSize: 12, fontWeight: '700', color: '#2563EB' },
  reminderBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFBEB',
    borderWidth: 1.5,
    borderColor: '#FDE68A',
    borderRadius: 16,
    padding: 13,
    marginBottom: 14,
  },
  reminderIconWrap: {
    width: 36,
    height: 36,
    borderRadius: 12,
    backgroundColor: '#FEF3C7',
    justifyContent: 'center',
    alignItems: 'center',
  },
  reminderTitle: { fontSize: 13, fontWeight: '800', color: '#92400E' },
  reminderSub: { fontSize: 11, color: '#B45309', marginTop: 1 },
  reminderBtn: { backgroundColor: '#D97706', paddingHorizontal: 11, paddingVertical: 6, borderRadius: 8 },
  reminderBtnText: { color: '#FFFFFF', fontSize: 11, fontWeight: '800' },
  expiredBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FEF2F2',
    borderWidth: 1.5,
    borderColor: '#FECACA',
    borderRadius: 16,
    padding: 13,
    marginBottom: 14,
  },
  expiredIconWrap: {
    width: 36,
    height: 36,
    borderRadius: 12,
    backgroundColor: '#FEE2E2',
    justifyContent: 'center',
    alignItems: 'center',
  },
  expiredTitle: { fontSize: 13, fontWeight: '800', color: '#991B1B' },
  expiredSub: { fontSize: 11, color: '#B91C1C', marginTop: 1 },
  expiredBtn: { backgroundColor: '#DC2626', paddingHorizontal: 11, paddingVertical: 6, borderRadius: 8 },
  expiredBtnText: { color: '#FFFFFF', fontSize: 11, fontWeight: '800' },
  clockInMainBtn: {
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
    paddingVertical: 12,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 10,
  },
  clockInMainBtnText: { fontSize: 14, fontWeight: '800', color: '#2563EB' },
  liveClockStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
    borderRadius: 12,
    padding: 10,
    marginBottom: 10,
    gap: 6,
  },
  liveClockTitle: { fontSize: 12, fontWeight: '800', color: '#FFFFFF' },
  liveClockTime: { fontSize: 11, color: '#DBEAFE', fontWeight: '600' },
  breakBtn: {
    backgroundColor: 'rgba(255, 255, 255, 0.24)',
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
  },
  breakBtnText: { color: '#FFFFFF', fontSize: 11, fontWeight: '800' },
  clockOutBtn: {
    backgroundColor: '#FFFFFF',
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
  },
  clockOutBtnText: { color: '#2563EB', fontSize: 11, fontWeight: '800' },
  staffUtilityBar: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 14,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    marginBottom: 18,
  },
  staffUtilityIcon: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  staffUtilityTitle: { fontSize: 14, fontWeight: '800', color: '#0F172A' },
  staffUtilitySub: { fontSize: 11, color: '#64748B', marginTop: 1 },
  companyOpsRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 18,
  },
  companyOpsBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 12,
    paddingVertical: 10,
    paddingHorizontal: 10,
    gap: 6,
  },
  liveGreenDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#10B981' },
  companyOpsText: { fontSize: 12, fontWeight: '700', color: '#0F172A' },
  copyWeekBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    borderRadius: 12,
    paddingVertical: 10,
    paddingHorizontal: 14,
  },
  copyWeekText: { fontSize: 12, fontWeight: '800', color: '#2563EB' },
  peerSwapsCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 14,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    marginBottom: 16,
  },
  peerSwapsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  peerSwapsTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  peerSwapsTitle: { fontSize: 13, fontWeight: '800', color: '#0F172A' },
  peerSwapsFeedLink: { fontSize: 12, fontWeight: '700', color: '#2563EB' },
  peerSwapRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F8FAFF',
    borderRadius: 12,
    padding: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginTop: 6,
  },
  peerSwapMsg: { fontSize: 12, fontWeight: '600', color: '#1E293B', lineHeight: 17 },
  peerSwapMeta: { fontSize: 10, fontWeight: '600', color: '#64748B', marginTop: 3 },
  revertBtn: {
    backgroundColor: '#FFF7ED',
    borderWidth: 1,
    borderColor: '#FDBA74',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  revertBtnText: { fontSize: 11, fontWeight: '800', color: '#C2410C' },
  companyFilterStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 14,
  },
  companyFilterChip: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 16,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  companyFilterChipActive: {
    backgroundColor: '#2563EB',
    borderColor: '#2563EB',
  },
  companyFilterChipText: { fontSize: 12, fontWeight: '700', color: '#1E40AF' },
  companyFilterChipTextActive: { color: '#FFFFFF' },
  joinCompanyChip: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#93C5FD',
    borderStyle: 'dashed',
    borderRadius: 16,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  joinCompanyChipText: { fontSize: 12, fontWeight: '800', color: '#2563EB' },
  heroCompanyTag: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 8,
    marginBottom: 4,
  },
  heroCompanyTagText: { fontSize: 10, fontWeight: '800', color: '#FFFFFF' },
  upcomingCompanyPill: {
    alignSelf: 'flex-start',
    backgroundColor: '#EFF6FF',
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
    marginBottom: 3,
  },
  upcomingCompanyPillText: { fontSize: 10, fontWeight: '800', color: '#2563EB' },
  openPickupCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    borderColor: '#BFDBFE',
  },
  claimOpenBtn: {
    backgroundColor: '#2563EB',
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 10,
  },
  claimOpenBtnText: { fontSize: 12, fontWeight: '800', color: '#FFFFFF' },
  waitingHeroCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 22,
    padding: 22,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    alignItems: 'center',
    marginBottom: 16,
  },
  waitingIconCircle: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 14,
  },
  waitingTitle: { fontSize: 18, fontWeight: '800', color: '#0F172A', textAlign: 'center', marginBottom: 8 },
  waitingDesc: { fontSize: 13, color: '#475569', textAlign: 'center', lineHeight: 20, marginBottom: 18 },
  waitingPrimaryBtn: {
    flexDirection: 'row',
    backgroundColor: '#2563EB',
    width: '100%',
    height: 48,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 10,
  },
  waitingPrimaryBtnText: { color: '#FFFFFF', fontSize: 14, fontWeight: '800' },
  waitingSecondaryBtn: {
    flexDirection: 'row',
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    width: '100%',
    height: 44,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  waitingSecondaryBtnText: { color: '#2563EB', fontSize: 13, fontWeight: '700' },
  foundInviteCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ECFDF5',
    borderWidth: 1.5,
    borderColor: '#6EE7B7',
    borderRadius: 16,
    padding: 14,
  },
  foundInviteOrg: { fontSize: 15, fontWeight: '800', color: '#065F46' },
  foundInviteMeta: { fontSize: 12, color: '#047857', marginTop: 2 },
  acceptFoundInviteBtn: {
    backgroundColor: '#059669',
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 10,
  },
  acceptFoundInviteText: { color: '#FFFFFF', fontSize: 12, fontWeight: '800' },

  /* ─── REDESIGNED ADMIN HOME STYLES ─── */
  adminTopBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 4,
    marginBottom: 12,
  },
  adminOrgTitle: { fontSize: 21, fontWeight: '900', color: '#0F172A' },
  adminRoleSub: { fontSize: 12, fontWeight: '600', color: '#475569', marginTop: 2 },
  topIconRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  topIconBtn: {
    width: 44,
    height: 44,
    borderRadius: 14,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    justifyContent: 'center',
    alignItems: 'center',
  },
  bellUnreadDot: {
    position: 'absolute',
    top: 9,
    right: 9,
    width: 9,
    height: 9,
    borderRadius: 4.5,
    backgroundColor: '#DC2626',
    borderWidth: 1.5,
    borderColor: '#FFFFFF',
  },
  trialBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginBottom: 12,
    gap: 8,
  },
  trialDotWrap: {
    width: 30,
    height: 30,
    borderRadius: 10,
    backgroundColor: '#DBEAFE',
    justifyContent: 'center',
    alignItems: 'center',
  },
  trialBannerText: { flex: 1, fontSize: 13, fontWeight: '800', color: '#1E3A8A' },
  trialUpgradeLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#2563EB',
    minHeight: 38,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 10,
  },
  trialUpgradeText: { fontSize: 12, fontWeight: '800', color: '#FFFFFF' },
  orgSetupBannerCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 14,
    borderWidth: 1.5,
    borderColor: '#BFDBFE',
    marginBottom: 14,
  },
  orgSetupBannerTop: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 10,
  },
  orgSetupBannerTitle: { fontSize: 14, fontWeight: '800', color: '#0F172A' },
  orgSetupBannerSub: { fontSize: 11.5, color: '#64748B', marginTop: 2, lineHeight: 16 },
  orgSetupPctBadge: {
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
  },
  orgSetupPctText: { fontSize: 11, fontWeight: '800', color: '#1D4ED8' },
  orgSetupTrack: {
    height: 7,
    backgroundColor: '#E2E8F0',
    borderRadius: 4,
    overflow: 'hidden',
    marginBottom: 10,
  },
  orgSetupFill: {
    height: '100%',
    backgroundColor: '#2563EB',
    borderRadius: 4,
  },
  orgSetupPillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  orgSetupPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  orgSetupPillDone: {
    backgroundColor: '#ECFDF5',
    borderColor: '#A7F3D0',
  },
  orgSetupPillText: { fontSize: 11, fontWeight: '600', color: '#475569' },
  orgSetupPillTextDone: { color: '#065F46', fontWeight: '700' },
  setupCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 18,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    marginBottom: 18,
  },
  setupHeaderRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
    marginBottom: 12,
  },
  setupTitle: { fontSize: 17, fontWeight: '900', color: '#0F172A' },
  setupSub: { fontSize: 12, color: '#475569', marginTop: 2 },
  setupProgressText: {
    fontSize: 11,
    fontWeight: '800',
    color: '#1D4ED8',
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
  },
  setupBarTrack: {
    height: 7,
    backgroundColor: '#E2E8F0',
    borderRadius: 4,
    overflow: 'hidden',
    marginBottom: 12,
  },
  setupBarFill: { height: 7, backgroundColor: '#2563EB', borderRadius: 4 },
  setupStepRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 56,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
  },
  setupStepBlock: {
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
  },
  setupStepRowNoBorder: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  setupStepLocked: { opacity: 0.65 },
  stepCircle: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    justifyContent: 'center',
    alignItems: 'center',
  },
  stepCircleActive: { backgroundColor: '#2563EB', borderColor: '#2563EB' },
  stepCircleDone: { backgroundColor: '#059669', borderColor: '#059669' },
  stepNumText: { fontSize: 12, fontWeight: '800', color: '#1D4ED8' },
  stepTitle: { fontSize: 14, fontWeight: '800', color: '#0F172A' },
  stepDesc: { fontSize: 12, color: '#475569', marginTop: 2 },
  stepActionLink: { fontSize: 12, fontWeight: '800', color: '#2563EB' },
  setupPrimaryBtn: {
    marginTop: 10,
    minHeight: 46,
    borderRadius: 12,
    backgroundColor: '#2563EB',
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
  },
  setupPrimaryBtnText: { color: '#FFFFFF', fontSize: 14, fontWeight: '800' },
  pendingAlertStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    borderRadius: 14,
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 10,
    marginBottom: 16,
  },
  pendingAlertText: { flex: 1, fontSize: 12, fontWeight: '700', color: '#1E3A8A' },
  pendingAlertAction: { fontSize: 12, fontWeight: '800', color: '#2563EB' },
  groupHeading: { fontSize: 15, fontWeight: '800', color: '#0F172A', marginBottom: 10 },
  attentionRow: { flexDirection: 'row', gap: 10, marginBottom: 16 },
  attentionTile: {
    flex: 1,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 16,
    padding: 12,
    minHeight: 82,
    justifyContent: 'space-between',
  },
  attentionValue: { fontSize: 22, fontWeight: '900', color: '#2563EB' },
  attentionTitle: { fontSize: 12, fontWeight: '800', color: '#0F172A', marginTop: 4 },
  attentionSub: { fontSize: 10, color: '#475569', marginTop: 1 },
  onShiftCard: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 18,
    padding: 14,
    marginBottom: 18,
  },
  onShiftTopRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  onShiftTitle: { fontSize: 15, fontWeight: '800', color: '#0F172A' },
  onShiftSub: { fontSize: 11, color: '#475569', marginTop: 1 },
  avatarStack: { flexDirection: 'row', alignItems: 'center' },
  stackAvatar: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: '#2563EB',
    borderWidth: 2,
    borderColor: '#FFFFFF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  stackAvatarText: { color: '#FFFFFF', fontSize: 10, fontWeight: '800' },
  stackMore: { backgroundColor: '#EFF6FF' },
  stackMoreText: { color: '#1D4ED8', fontSize: 10, fontWeight: '800' },
  overflowBtn: {
    width: 44,
    height: 44,
    borderRadius: 12,
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    justifyContent: 'center',
    alignItems: 'center',
  },
  unitSplitRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 },
  unitSplitChip: {
    backgroundColor: '#EFF6FF',
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  unitSplitText: { fontSize: 11, fontWeight: '700', color: '#1D4ED8' },
  overflowMenu: {
    marginTop: 10,
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 12,
    overflow: 'hidden',
  },
  overflowMenuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 46,
    paddingHorizontal: 14,
  },
  overflowMenuText: { fontSize: 13, fontWeight: '700', color: '#0F172A' },
  overflowDivider: { height: 1, backgroundColor: '#DBEAFE' },
  scheduleSectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    marginBottom: 12,
  },
  inlineSegmented: {
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 12,
    padding: 3,
  },
  inlineSegBtn: {
    minHeight: 38,
    paddingHorizontal: 12,
    borderRadius: 9,
    justifyContent: 'center',
    alignItems: 'center',
  },
  inlineSegBtnActive: { backgroundColor: '#2563EB' },
  inlineSegText: { fontSize: 12, fontWeight: '700', color: '#475569' },
  inlineSegTextActive: { color: '#FFFFFF' },
  fab: {
    position: 'absolute',
    bottom: 16,
    minHeight: 50,
    paddingHorizontal: 18,
    borderRadius: 25,
    backgroundColor: '#2563EB',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    shadowColor: '#2563EB',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.35,
    shadowRadius: 12,
    elevation: 8,
  },
  fabText: { color: '#FFFFFF', fontSize: 14, fontWeight: '800' },
});
