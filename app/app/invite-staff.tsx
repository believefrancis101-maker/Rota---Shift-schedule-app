import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  TextInput,
  Alert,
  Share,
  Platform,
  Switch,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { getActiveOrgRole, useAuthStore } from '../store/auth';
import { useScheduleStore, PLAN_CONFIGS, getTrialStatusInfo } from '../store/schedule';
import { FieldError, FormErrorBanner } from '../components/FieldError';
import { KeyboardSafeView } from '../components/KeyboardSafeView';
import { OrgRolePicker } from '../components/OrgRolePicker';
import { ResponsiveContainer } from '../components/ResponsiveLayout';
import { validateEmail, validateRequiredText } from '../utils/validation';
import { getBrowserInviteUrl } from '../utils/api';
import { PUBLIC_PLAN_CONFIG } from '../constants/plans';
import { COPY } from '../constants/copy';

export default function InviteStaffScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ tab?: string }>();
  const { user, accessToken } = useAuthStore();
  const {
    teamId,
    companyName,
    plan,
    seatsLimit,
    subscriptionStatus,
    trialEndsAt,
    inviteCode,
    teamMembers,
    userSettings,
    updateUserSettings,
    sendStaffInvite,
  } = useScheduleStore();

  const activeOrgId = (user?.teamId || '').trim();
  const activeOrgRole = getActiveOrgRole(user, activeOrgId);
  const isOwner = Boolean(activeOrgId && activeOrgRole === 'OWNER');
  const trialInfo = getTrialStatusInfo(subscriptionStatus, trialEndsAt);
  const requireJoinApproval = userSettings.requireJoinApproval !== false;

  const [selectedRole, setSelectedRole] = useState<'MANAGER' | 'STAFF'>('STAFF');
  const [inviteTab, setInviteTab] = useState<'EMAIL' | 'LINK'>(
    params.tab === 'LINK' ? 'LINK' : 'EMAIL'
  );

  useEffect(() => {
    if (params.tab === 'LINK') setInviteTab('LINK');
    else if (params.tab === 'EMAIL') setInviteTab('EMAIL');
  }, [params.tab]);
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [skillArea, setSkillArea] = useState('');
  const [companyStaffId, setCompanyStaffId] = useState('');
  const [sending, setSending] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [lastPersonalInvite, setLastPersonalInvite] = useState<{
    fullName: string;
    email: string;
    deepLink: string;
    openUrl?: string;
    webUrl: string | null;
    token: string;
    inviteCode: string;
    emailProvider?: string;
    emailDelivered?: boolean;
    emailError?: string | null;
  } | null>(null);
  const [copiedNotice, setCopiedNotice] = useState<string | null>(null);

  const copyTextToClipboard = async (text: string, label: string) => {
    if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(text);
        setCopiedNotice(`${label} copied! Paste it into another browser window to test.`);
        return;
      } catch {}
    }
    try {
      await Share.share({ message: text });
    } catch {
      Alert.alert(label, text);
    }
  };

  const activeCount = teamMembers.filter((m) => m.membershipStatus === 'ACTIVE').length;
  const pendingCount = teamMembers.filter((m) => m.membershipStatus === 'PENDING').length;
  const committedCount = activeCount + pendingCount;
  const availableCount = seatsLimit === null ? null : Math.max(0, seatsLimit - committedCount);
  const progressRatio = seatsLimit === null ? 0.15 : Math.min(1, committedCount / seatsLimit);
  const atLimit = seatsLimit !== null && committedCount >= seatsLimit;

  const handleSendInvite = async () => {
    const nErr = validateRequiredText(fullName, 'Full name', 2);
    const eErr = validateEmail(email, 'Colleague email');
    if (nErr || eErr) {
      setNameError(nErr);
      setEmailError(eErr);
      setFormError('Please enter your colleague’s full name and a valid email address.');
      return;
    }
    setNameError(null);
    setEmailError(null);
    setFormError(null);

    setSending(true);
    try {
      const cleanName = fullName.trim();
      const cleanEmail = email.trim();
      const cleanSkill = skillArea.trim();
      const cleanStaffId = companyStaffId.trim();
      const result = await sendStaffInvite(cleanEmail, selectedRole, accessToken || undefined, {
        fullName: cleanName,
        skillArea: cleanSkill || undefined,
        companyStaffId: cleanStaffId || undefined,
      });
      const webUrl = getBrowserInviteUrl(
        `/invite?token=${encodeURIComponent(result.token)}&code=${encodeURIComponent(result.inviteCode)}`
      );
      setLastPersonalInvite({
        fullName: cleanName,
        email: cleanEmail,
        deepLink: result.deepLink,
        openUrl: result.openUrl,
        webUrl,
        token: result.token,
        inviteCode: result.inviteCode,
        emailProvider: result.emailProvider,
        emailDelivered: result.emailDelivered,
        emailError: result.emailError,
      });
      setCopiedNotice(null);
      setFullName('');
      setEmail('');
      setSkillArea('');
      setCompanyStaffId('');
      const deliverySummary = result.emailError
        ? `Invite link created, but email delivery failed (${result.emailError}). Share the personal invite link below manually.`
        : result.emailDelivered
          ? `Invitation email sent via ${result.emailProvider || 'SMTP'} to ${cleanEmail}. They can tap the link in their inbox to set a password and sign up.`
          : `${cleanName} (${cleanEmail}) has been registered and added to your roster. Share their personal invite link below (configure SMTP in server/.env for live email delivery).`;
      Alert.alert(
        result.emailDelivered ? 'Invite Email Sent' : 'Personal Invite Ready',
        deliverySummary
      );
    } catch (err: any) {
      setFormError(err.message);
      const isSeatLimit = /seat limit|upgrade/i.test(err.message || '');
      const managerSeatMessage =
        isSeatLimit && !isOwner
          ? `${err.message} Please contact your organisation Owner regarding billing or seat upgrades.`
          : err.message;
      Alert.alert(
        isSeatLimit ? 'Seat Limit Reached' : 'Could Not Send Invite',
        managerSeatMessage,
        isSeatLimit && isOwner
          ? [
              { text: 'Cancel', style: 'cancel' },
              { text: 'Upgrade Plan', onPress: () => router.push('/billing') },
            ]
          : [{ text: 'OK' }]
      );
    } finally {
      setSending(false);
    }
  };

  const handleShareLink = async () => {
    const shareMessage = `Join ${companyName} on Rota!\n\nInvite Code: ${inviteCode}\nDeep Link: rota://invite?code=${inviteCode}`;
    try {
      await Share.share({ message: shareMessage });
    } catch {
      Alert.alert('Invite Code Ready', shareMessage);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
      <KeyboardSafeView>
        {/* Top Bar matching uploaded inspiration in our Blue system */}
        <View style={styles.topBar}>
          <TouchableOpacity onPress={() => router.back()} style={styles.backButton} hitSlop={8}>
            <Ionicons name="arrow-back" size={20} color="#0F172A" />
          </TouchableOpacity>
          <View style={{ flex: 1, marginLeft: 12 }}>
            <Text style={styles.topBarTitle}>Add team member</Text>
            <Text style={styles.topBarSubtitle}>{companyName}</Text>
          </View>
        </View>

        <ScrollView
          style={styles.container}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: 160 }]}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
        >
          <ResponsiveContainer variant="dashboard" padded={false}>
          {/* Seats Capacity Card (Inspired by Image 2 & 5) */}
          <View style={styles.seatsCard}>
            <View style={styles.seatsHeaderRow}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Text style={styles.seatsTitle}>Seats</Text>
                <View style={styles.planTag}>
                  <Text style={styles.planTagText}>
                    {trialInfo.isTrialing
                      ? COPY.trial.shortTrialPill(trialInfo.daysRemaining, PUBLIC_PLAN_CONFIG.trialDays).toUpperCase()
                      : PLAN_CONFIGS[plan].name.toUpperCase()}
                  </Text>
                </View>
              </View>

              <View style={{ flexDirection: 'row', alignItems: 'baseline' }}>
                <Text style={styles.committedBig}>{committedCount}</Text>
                <Text style={styles.committedSub}>
                  {seatsLimit === null ? ' active (Unlimited)' : ` of ${seatsLimit} committed`}
                </Text>
              </View>
            </View>

            {/* Progress Bar */}
            <View style={styles.progressTrack}>
              <View
                style={[
                  styles.progressFill,
                  {
                    width: `${Math.max(8, progressRatio * 100)}%`,
                    backgroundColor: atLimit ? '#DC2626' : '#2563EB',
                  },
                ]}
              />
            </View>

            {/* Seat Breakdown Legend */}
            <View style={styles.legendRow}>
              <View style={styles.legendItem}>
                <View style={[styles.legendDot, { backgroundColor: '#2563EB' }]} />
                <Text style={styles.legendText}>{activeCount} active</Text>
              </View>
              <View style={styles.legendItem}>
                <View style={[styles.legendDot, { backgroundColor: '#F59E0B' }]} />
                <Text style={styles.legendText}>{pendingCount} pending</Text>
              </View>
              <View style={styles.legendItem}>
                <View style={[styles.legendDot, { backgroundColor: '#CBD5E1' }]} />
                <Text style={styles.legendText}>
                  {availableCount === null ? 'Unlimited available' : `${availableCount} available`}
                </Text>
              </View>
            </View>

            {atLimit ? (
              isOwner ? (
                <TouchableOpacity
                  style={styles.upgradeBannerBtn}
                  onPress={() => router.push('/billing')}
                >
                  <Ionicons name="arrow-up-circle" size={16} color="#FFFFFF" style={{ marginRight: 6 }} />
                  <Text style={styles.upgradeBannerText}>
                    Seat limit reached — Upgrade plan for more team members
                  </Text>
                </TouchableOpacity>
              ) : (
                <View style={styles.upgradeBannerBtn}>
                  <Ionicons name="information-circle" size={16} color="#FFFFFF" style={{ marginRight: 6 }} />
                  <Text style={styles.upgradeBannerText}>
                    Seat limit reached — Contact your organisation Owner regarding billing or seat upgrades
                  </Text>
                </View>
              )
            ) : null}
          </View>

          {/* Assign Role Section */}
          <Text style={styles.sectionLabel}>Assign role</Text>
          <View style={styles.roleCardsRow}>
            <TouchableOpacity
              style={[styles.roleOptionCard, selectedRole === 'MANAGER' && styles.roleOptionSelected]}
              onPress={() => setSelectedRole('MANAGER')}
              activeOpacity={0.85}
            >
              <View style={styles.roleOptionTop}>
                <Text style={styles.roleOptionTitle}>Manager</Text>
                <View
                  style={[
                    styles.radioCircle,
                    selectedRole === 'MANAGER' && styles.radioCircleSelected,
                  ]}
                >
                  {selectedRole === 'MANAGER' && (
                    <Ionicons name="checkmark" size={13} color="#FFFFFF" />
                  )}
                </View>
              </View>
              <Text style={styles.roleOptionDesc}>
                Create, edit, and publish shifts, and approve team shift swaps.
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[styles.roleOptionCard, selectedRole === 'STAFF' && styles.roleOptionSelected]}
              onPress={() => setSelectedRole('STAFF')}
              activeOpacity={0.85}
            >
              <View style={styles.roleOptionTop}>
                <Text style={styles.roleOptionTitle}>Team Member</Text>
                <View
                  style={[
                    styles.radioCircle,
                    selectedRole === 'STAFF' && styles.radioCircleSelected,
                  ]}
                >
                  {selectedRole === 'STAFF' && (
                    <Ionicons name="checkmark" size={13} color="#FFFFFF" />
                  )}
                </View>
              </View>
              <Text style={styles.roleOptionDesc}>
                View published schedules, track upcoming shifts, and request swaps.
              </Text>
            </TouchableOpacity>
          </View>

          {/* Method Toggle: Targeted Personal Invite vs Universal Share Link */}
          <View style={styles.methodToggle}>
            <TouchableOpacity
              style={[styles.methodTab, inviteTab === 'EMAIL' && styles.methodTabActive]}
              onPress={() => setInviteTab('EMAIL')}
            >
              <Text style={[styles.methodTabText, inviteTab === 'EMAIL' && styles.methodTabTextActive]}>
                Personal Invite
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.methodTab, inviteTab === 'LINK' && styles.methodTabActive]}
              onPress={() => setInviteTab('LINK')}
            >
              <Text style={[styles.methodTabText, inviteTab === 'LINK' && styles.methodTabTextActive]}>
                Share Link / Code
              </Text>
            </TouchableOpacity>
          </View>

          {/* Input Card */}
          {inviteTab === 'EMAIL' ? (
            <View style={styles.inputCard}>
              <View style={styles.modeInfoPill}>
                <Ionicons name="flash" size={14} color="#059669" style={{ marginRight: 6 }} />
                <Text style={styles.modeInfoText}>
                  Targeted Invite: Pre-fills their details & auto-activates without admin wait
                </Text>
              </View>

              <FormErrorBanner message={formError} />

              <Text style={styles.inputLabel}>Colleague full name *</Text>
              <View style={[styles.inputWrap, nameError && styles.inputWrapError]}>
                <TextInput
                  style={styles.emailInput}
                  placeholder="e.g. Jordan Taylor"
                  placeholderTextColor="#94A3B8"
                  value={fullName}
                  onChangeText={(val) => {
                    setFullName(val);
                    if (nameError) setNameError(null);
                    if (formError) setFormError(null);
                  }}
                />
              </View>
              <FieldError message={nameError} />

              <Text style={[styles.inputLabel, { marginTop: 10 }]}>Colleague email address *</Text>
              <View style={[styles.inputWrap, emailError && styles.inputWrapError]}>
                <TextInput
                  style={styles.emailInput}
                  placeholder="colleague@company.com"
                  placeholderTextColor="#94A3B8"
                  keyboardType="email-address"
                  autoCapitalize="none"
                  value={email}
                  onChangeText={(val) => {
                    setEmail(val);
                    if (emailError) setEmailError(null);
                    if (formError) setFormError(null);
                  }}
                />
              </View>
              <FieldError message={emailError} />

              <Text style={[styles.inputLabel, { marginTop: 10 }]}>Job title / skill area (Optional)</Text>
              <OrgRolePicker
                value={skillArea}
                onChange={setSkillArea}
                placeholder="Select a role (Optional)"
                optional
                accessibilityLabel="Select job title or role"
              />

              <Text style={[styles.inputLabel, { marginTop: 10 }]}>Company Staff ID (Optional)</Text>
              <View style={styles.inputWrap}>
                <TextInput
                  style={styles.emailInput}
                  placeholder="e.g. EMP-001 (unique per organization)"
                  placeholderTextColor="#94A3B8"
                  autoCapitalize="characters"
                  value={companyStaffId}
                  onChangeText={(val) => {
                    setCompanyStaffId(val);
                    if (formError) setFormError(null);
                  }}
                />
              </View>

              <TouchableOpacity
                style={[styles.sendBtn, (sending || atLimit) && styles.sendBtnDisabled]}
                disabled={sending}
                onPress={handleSendInvite}
                activeOpacity={0.85}
              >
                <Text style={styles.sendBtnText}>
                  {sending ? 'Creating invite...' : 'Create personal invite link'}
                </Text>
              </TouchableOpacity>

              {lastPersonalInvite && (
                <View style={styles.createdInviteBox}>
                  <Text style={styles.createdInviteTitle}>
                    Invite Created for {lastPersonalInvite.fullName}
                  </Text>
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 6,
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 8,
                      marginBottom: 8,
                      backgroundColor: lastPersonalInvite.emailError
                        ? '#FEF2F2'
                        : lastPersonalInvite.emailDelivered
                          ? '#ECFDF5'
                          : '#FFFBEB',
                    }}
                  >
                    <Ionicons
                      name={
                        lastPersonalInvite.emailError
                          ? 'alert-circle'
                          : lastPersonalInvite.emailDelivered
                            ? 'checkmark-circle'
                            : 'mail-outline'
                      }
                      size={14}
                      color={
                        lastPersonalInvite.emailError
                          ? '#DC2626'
                          : lastPersonalInvite.emailDelivered
                            ? '#059669'
                            : '#B45309'
                      }
                    />
                    <Text
                      style={{
                        flex: 1,
                        fontSize: 11.5,
                        fontWeight: '600',
                        color: lastPersonalInvite.emailError
                          ? '#B91C1C'
                          : lastPersonalInvite.emailDelivered
                            ? '#065F46'
                            : '#92400E',
                      }}
                    >
                      {lastPersonalInvite.emailError
                        ? `Email failed (${lastPersonalInvite.emailProvider || 'MAIL'}): ${lastPersonalInvite.emailError}`
                        : lastPersonalInvite.emailDelivered
                          ? `Invite email sent via ${lastPersonalInvite.emailProvider || 'SMTP'} to ${lastPersonalInvite.email}`
                          : `Preview only (${lastPersonalInvite.emailProvider || 'DEV_PREVIEW'}): configure SMTP_HOST in server/.env to deliver emails.`}
                    </Text>
                  </View>
                  <Text style={styles.createdInviteLink} numberOfLines={3} selectable>
                    {lastPersonalInvite.webUrl || lastPersonalInvite.openUrl || lastPersonalInvite.deepLink}
                  </Text>
                  {copiedNotice && (
                    <Text style={{ fontSize: 11, fontWeight: '700', color: '#059669', marginBottom: 8 }}>
                      {copiedNotice}
                    </Text>
                  )}
                  <View style={styles.createdInviteActions}>
                    <TouchableOpacity
                      style={styles.createdActionPrimary}
                      onPress={() =>
                        copyTextToClipboard(
                          lastPersonalInvite.webUrl || lastPersonalInvite.deepLink,
                          lastPersonalInvite.webUrl ? 'Browser Invite Link' : 'Invite Link'
                        )
                      }
                    >
                      <Ionicons name="copy-outline" size={14} color="#FFFFFF" style={{ marginRight: 4 }} />
                      <Text style={styles.createdActionPrimaryText}>
                        {lastPersonalInvite.webUrl ? 'Copy Web Link' : 'Share Link'}
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.createdActionSecondary}
                      onPress={() =>
                        router.push({
                          pathname: '/invite',
                          params: {
                            token: lastPersonalInvite.token,
                            code: lastPersonalInvite.inviteCode,
                          },
                        })
                      }
                    >
                      <Text style={styles.createdActionSecondaryText}>Preview Flow</Text>
                    </TouchableOpacity>
                  </View>
                </View>
              )}
            </View>
          ) : (
            <View style={styles.inputCard}>
              <View style={[styles.modeInfoPill, { backgroundColor: '#FFFBEB', borderColor: '#FDE68A' }]}>
                <Ionicons name="shield-checkmark" size={14} color="#D97706" style={{ marginRight: 6 }} />
                <Text style={[styles.modeInfoText, { color: '#92400E' }]}>
                  Universal Link: Workers fill details & wait in Pending Approvals
                </Text>
              </View>
              <Text style={styles.inputLabel}>Company Invitation Code</Text>
              <View style={styles.codeDisplayBox}>
                <Ionicons name="key" size={18} color="#2563EB" style={{ marginRight: 10 }} />
                <Text style={styles.codeDisplayText} selectable>{inviteCode}</Text>
              </View>
              {getBrowserInviteUrl(`/invite?code=${encodeURIComponent(inviteCode)}`) && (
                <Text
                  style={{ fontSize: 11, fontWeight: '600', color: '#2563EB', marginBottom: 10 }}
                  selectable
                >
                  Web Test Link: {getBrowserInviteUrl(`/invite?code=${encodeURIComponent(inviteCode)}`)}
                </Text>
              )}
              {copiedNotice && (
                <Text style={{ fontSize: 11, fontWeight: '700', color: '#059669', marginBottom: 8 }}>
                  {copiedNotice}
                </Text>
              )}
              <Text style={styles.linkHelperText}>
                {requireJoinApproval
                  ? 'Joiners appear in Pending Approvals so you verify who takes a seat.'
                  : 'Anyone using this code or link joins your team immediately without waiting for approval.'}
              </Text>

              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  backgroundColor: '#F8FAFF',
                  borderWidth: 1,
                  borderColor: '#DBEAFE',
                  borderRadius: 12,
                  padding: 12,
                  marginBottom: 14,
                  gap: 12,
                }}
              >
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 13, fontWeight: '700', color: '#0F172A' }}>
                    Require approval to join
                  </Text>
                  <Text style={{ fontSize: 11, color: '#64748B', marginTop: 2 }}>
                    Hold new code/link joiners in Pending Approvals before activating their seat.
                  </Text>
                </View>
                <Switch
                  value={requireJoinApproval}
                  onValueChange={(val) => updateUserSettings({ requireJoinApproval: val })}
                  trackColor={{ false: '#CBD5E1', true: '#93C5FD' }}
                  thumbColor={requireJoinApproval ? '#2563EB' : '#F8FAFC'}
                  accessibilityLabel="Require approval to join"
                />
              </View>

              <TouchableOpacity
                style={styles.sendBtn}
                onPress={() => {
                  const browserUrl = getBrowserInviteUrl(`/invite?code=${encodeURIComponent(inviteCode)}`);
                  if (browserUrl) {
                    copyTextToClipboard(browserUrl, 'Universal Web Link');
                  } else {
                    handleShareLink();
                  }
                }}
                activeOpacity={0.85}
              >
                <Ionicons name="share-outline" size={18} color="#FFFFFF" style={{ marginRight: 8 }} />
                <Text style={styles.sendBtnText}>
                  {Platform.OS === 'web' ? 'Copy browser invite link' : 'Share universal link & code'}
                </Text>
              </TouchableOpacity>
            </View>
          )}
          </ResponsiveContainer>
        </ScrollView>
      </KeyboardSafeView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#F0F4FF',
  },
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
  topBarTitle: {
    fontSize: 19,
    fontWeight: '800',
    color: '#0F172A',
  },
  topBarSubtitle: {
    fontSize: 12,
    color: '#64748B',
    marginTop: 1,
  },
  container: {
    flex: 1,
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 40,
  },
  seatsCard: {
    backgroundColor: '#EFF6FF',
    borderRadius: 20,
    padding: 18,
    borderWidth: 1,
    borderColor: '#BFDBFE',
    marginBottom: 22,
  },
  seatsHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
  },
  seatsTitle: {
    fontSize: 15,
    fontWeight: '800',
    color: '#1E3A8A',
  },
  planTag: {
    backgroundColor: '#DBEAFE',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  planTagText: {
    fontSize: 10,
    fontWeight: '800',
    color: '#1D4ED8',
  },
  committedBig: {
    fontSize: 22,
    fontWeight: '900',
    color: '#0F172A',
  },
  committedSub: {
    fontSize: 12,
    fontWeight: '600',
    color: '#1E40AF',
  },
  progressTrack: {
    height: 8,
    backgroundColor: '#FFFFFF',
    borderRadius: 4,
    overflow: 'hidden',
    marginBottom: 12,
  },
  progressFill: {
    height: '100%',
    borderRadius: 4,
  },
  legendRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  legendItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  legendDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  legendText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#1E3A8A',
  },
  upgradeBannerBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#2563EB',
    borderRadius: 10,
    paddingVertical: 9,
    marginTop: 12,
  },
  upgradeBannerText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
  sectionLabel: {
    fontSize: 15,
    fontWeight: '800',
    color: '#0F172A',
    marginBottom: 10,
  },
  roleCardsRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 18,
  },
  roleOptionCard: {
    flex: 1,
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 15,
    borderWidth: 1.5,
    borderColor: '#E2E8F0',
  },
  roleOptionSelected: {
    borderColor: '#2563EB',
    backgroundColor: '#F8FAFF',
  },
  roleOptionTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  roleOptionTitle: {
    fontSize: 15,
    fontWeight: '800',
    color: '#0F172A',
  },
  radioCircle: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1.5,
    borderColor: '#CBD5E1',
    justifyContent: 'center',
    alignItems: 'center',
  },
  radioCircleSelected: {
    backgroundColor: '#2563EB',
    borderColor: '#2563EB',
  },
  roleOptionDesc: {
    fontSize: 12,
    color: '#64748B',
    lineHeight: 17,
  },
  methodToggle: {
    flexDirection: 'row',
    backgroundColor: '#DBEAFE',
    borderRadius: 24,
    padding: 4,
    marginBottom: 16,
  },
  methodTab: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 20,
    alignItems: 'center',
  },
  methodTabActive: {
    backgroundColor: '#FFFFFF',
    shadowColor: '#2563EB',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 2,
  },
  methodTabText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#1E40AF',
  },
  methodTabTextActive: {
    color: '#0F172A',
  },
  inputCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 18,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    shadowColor: '#2563EB',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.06,
    shadowRadius: 10,
    elevation: 2,
  },
  inputLabel: {
    fontSize: 13,
    fontWeight: '700',
    color: '#1E293B',
    marginBottom: 8,
  },
  inputWrap: {
    borderWidth: 1.5,
    borderColor: '#CBD5E1',
    borderRadius: 14,
    backgroundColor: '#F8FAFF',
    paddingHorizontal: 14,
    minHeight: 52,
    justifyContent: 'center',
    marginBottom: 4,
  },
  inputWrapError: {
    borderColor: '#DC2626',
    backgroundColor: '#FEF2F2',
  },
  emailInput: {
    minHeight: 44,
    paddingVertical: 8,
    fontSize: 15,
    color: '#0F172A',
  },
  codeDisplayBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    borderRadius: 14,
    paddingHorizontal: 16,
    paddingVertical: 14,
    marginBottom: 10,
  },
  codeDisplayText: {
    fontSize: 18,
    fontWeight: '900',
    letterSpacing: 1.5,
    color: '#1D4ED8',
  },
  linkHelperText: {
    fontSize: 12,
    color: '#64748B',
    lineHeight: 18,
    marginBottom: 16,
  },
  sendBtn: {
    flexDirection: 'row',
    backgroundColor: '#2563EB',
    height: 52,
    borderRadius: 26,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 12,
    shadowColor: '#2563EB',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.25,
    shadowRadius: 8,
    elevation: 4,
  },
  sendBtnDisabled: {
    opacity: 0.6,
  },
  sendBtnText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '800',
  },
  modeInfoPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ECFDF5',
    borderWidth: 1,
    borderColor: '#A7F3D0',
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 8,
    marginBottom: 14,
  },
  modeInfoText: {
    flex: 1,
    fontSize: 11,
    fontWeight: '700',
    color: '#065F46',
    lineHeight: 16,
  },
  createdInviteBox: {
    marginTop: 14,
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    borderRadius: 14,
    padding: 12,
  },
  createdInviteTitle: {
    fontSize: 13,
    fontWeight: '800',
    color: '#1E3A8A',
    marginBottom: 4,
  },
  createdInviteLink: {
    fontSize: 11,
    color: '#2563EB',
    fontWeight: '600',
    marginBottom: 10,
  },
  createdInviteActions: {
    flexDirection: 'row',
    gap: 8,
  },
  createdActionPrimary: {
    flex: 1,
    flexDirection: 'row',
    backgroundColor: '#2563EB',
    paddingVertical: 9,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  createdActionPrimaryText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '800',
  },
  createdActionSecondary: {
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 10,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    justifyContent: 'center',
  },
  createdActionSecondaryText: {
    color: '#2563EB',
    fontSize: 12,
    fontWeight: '800',
  },
});
