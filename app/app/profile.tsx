import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { COPY } from '../constants/copy';
import { useAppTheme } from '../constants/theme';
import { getActiveOrgRole, useAuthStore } from '../store/auth';
import { useScheduleStore } from '../store/schedule';
import { useVerificationResend } from '../hooks/useVerificationResend';
import { EmailVerificationModal } from '../components/EmailVerificationModal';
import { FieldError, FormErrorBanner } from '../components/FieldError';
import { KeyboardSafeView } from '../components/KeyboardSafeView';
import { OrgRolePicker } from '../components/OrgRolePicker';
import { ResponsiveContainer } from '../components/ResponsiveLayout';
import { useResponsiveLayout } from '../utils/responsive';
import {
  evaluatePasswordRules,
  validateEmail,
  validatePassword,
  validateRequiredText,
} from '../utils/validation';
import { API_BASE_URL } from '../utils/api';

export default function ProfileScreen() {
  const router = useRouter();
  const theme = useAppTheme();
  const layout = useResponsiveLayout();
  const {
    user,
    accessToken,
    updateProfile,
    changeEmail,
    changePassword,
    logout,
  } = useAuthStore();
  const {
    resending: resendingCode,
    cooldownSeconds: resendCooldown,
    notice: resendNotice,
    handleResend: handleResendVerification,
  } = useVerificationResend();
  const { companyName } = useScheduleStore();

  const activeOrgId = (user?.teamId || '').trim();
  const activeOrgRole = getActiveOrgRole(user, activeOrgId);
  const isOwner = Boolean(activeOrgId && activeOrgRole === 'OWNER');
  const isCompany = activeOrgRole === 'OWNER' || activeOrgRole === 'MANAGER';
  const isVerified = user?.emailVerified !== false;

  const [editModalVisible, setEditModalVisible] = useState(false);
  const [emailModalVisible, setEmailModalVisible] = useState(false);
  const [passwordModalVisible, setPasswordModalVisible] = useState(false);
  const [verifyModalVisible, setVerifyModalVisible] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  // Edit profile form state
  const [editName, setEditName] = useState(user?.name || '');
  const [editMobile, setEditMobile] = useState(user?.mobile || '');
  const [editLocation, setEditLocation] = useState(user?.location || '');
  const [editLanguage, setEditLanguage] = useState(user?.language || '');
  const [editGender, setEditGender] = useState(user?.gender || '');
  const [editRoleSpecialty, setEditRoleSpecialty] = useState(user?.skillArea || '');
  const [editDob, setEditDob] = useState(user?.dateOfBirth || '');
  const [nameError, setNameError] = useState<string | null>(null);
  const [profileFormError, setProfileFormError] = useState<string | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);

  // Change email form state
  const [newEmailInput, setNewEmailInput] = useState('');
  const [emailCurrentPassword, setEmailCurrentPassword] = useState('');
  const [showEmailPassword, setShowEmailPassword] = useState(false);
  const [emailFieldError, setEmailFieldError] = useState<string | null>(null);
  const [emailPasswordError, setEmailPasswordError] = useState<string | null>(null);
  const [emailServerError, setEmailServerError] = useState<string | null>(null);
  const [savingEmail, setSavingEmail] = useState(false);

  // Change password form state
  const [pwCurrentPassword, setPwCurrentPassword] = useState('');
  const [pwNewPassword, setPwNewPassword] = useState('');
  const [showPwCurrent, setShowPwCurrent] = useState(false);
  const [showPwNew, setShowPwNew] = useState(false);
  const [pwCurrentError, setPwCurrentError] = useState<string | null>(null);
  const [pwNewError, setPwNewError] = useState<string | null>(null);
  const [pwServerError, setPwServerError] = useState<string | null>(null);
  const [savingPassword, setSavingPassword] = useState(false);

  useEffect(() => {
    if (editModalVisible && user) {
      setEditName(user.name || '');
      setEditMobile(user.mobile || '');
      setEditLocation(user.location || '');
      setEditLanguage(user.language || '');
      setEditGender(user.gender || '');
      setEditRoleSpecialty(user.skillArea || '');
      setEditDob(user.dateOfBirth || '');
      setNameError(null);
      setProfileFormError(null);
    }
  }, [editModalVisible, user]);

  const displayName = user?.name || COPY.profile.fieldLabels.notSet;
  const initials = (user?.name?.trim().slice(0, 2) || 'RO').toUpperCase();
  const roleLabel =
    activeOrgRole === 'OWNER'
      ? COPY.brand.orgAdminRole
      : activeOrgRole === 'MANAGER'
        ? COPY.brand.managerRole
        : COPY.brand.teamMemberRole;

  const passwordRules = evaluatePasswordRules(pwNewPassword);

  const handleBack = () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(tabs)/more');
    }
  };

  const handleSaveProfile = async () => {
    const errMsg = validateRequiredText(editName, COPY.profile.fieldLabels.fullName, 2);
    if (errMsg) {
      setNameError(errMsg);
      return;
    }
    setNameError(null);
    setProfileFormError(null);
    setSavingProfile(true);
    try {
      await updateProfile({
        name: editName.trim(),
        mobile: editMobile.trim(),
        location: editLocation.trim(),
        language: editLanguage.trim(),
        gender: editGender.trim(),
        skillArea: editRoleSpecialty.trim(),
        dateOfBirth: editDob.trim(),
      });
      setEditModalVisible(false);
      setActionNotice(COPY.profile.profileUpdatedBody);
      if (Platform.OS !== 'web') {
        Alert.alert(COPY.profile.profileUpdatedTitle, COPY.profile.profileUpdatedBody);
      }
    } catch (err: any) {
      setProfileFormError(err?.message || 'Could not save profile changes right now.');
    } finally {
      setSavingProfile(false);
    }
  };

  const handleOpenEmailModal = () => {
    setNewEmailInput('');
    setEmailCurrentPassword('');
    setShowEmailPassword(false);
    setEmailFieldError(null);
    setEmailPasswordError(null);
    setEmailServerError(null);
    setEmailModalVisible(true);
  };

  const handleSaveEmail = async () => {
    const nextErr = validateEmail(newEmailInput, COPY.profile.newEmailLabel);
    const pwErr = !emailCurrentPassword ? 'Current password is required to change your email.' : null;
    if (nextErr || pwErr) {
      setEmailFieldError(nextErr);
      setEmailPasswordError(pwErr);
      return;
    }
    setEmailFieldError(null);
    setEmailPasswordError(null);
    setEmailServerError(null);
    setSavingEmail(true);
    try {
      await changeEmail(newEmailInput.trim(), emailCurrentPassword);
      setEmailModalVisible(false);
      setVerifyModalVisible(true);
      setActionNotice(COPY.profile.emailUpdatedBody);
      if (Platform.OS !== 'web') {
        Alert.alert(COPY.profile.emailUpdatedTitle, COPY.profile.emailUpdatedBody);
      }
    } catch (err: any) {
      setEmailServerError(err?.message || 'Could not update email address.');
    } finally {
      setSavingEmail(false);
    }
  };

  const handleOpenPasswordModal = () => {
    setPwCurrentPassword('');
    setPwNewPassword('');
    setShowPwCurrent(false);
    setShowPwNew(false);
    setPwCurrentError(null);
    setPwNewError(null);
    setPwServerError(null);
    setPasswordModalVisible(true);
  };

  const handleSavePassword = async () => {
    const curErr = !pwCurrentPassword ? 'Enter your current password to continue.' : null;
    const newErr = validatePassword(pwNewPassword, true);
    if (curErr || newErr) {
      setPwCurrentError(curErr);
      setPwNewError(newErr);
      return;
    }
    setPwCurrentError(null);
    setPwNewError(null);
    setPwServerError(null);
    setSavingPassword(true);
    try {
      await changePassword(pwCurrentPassword, pwNewPassword);
      setPasswordModalVisible(false);
      setActionNotice(COPY.profile.passwordUpdatedBody);
      if (Platform.OS !== 'web') {
        Alert.alert(COPY.profile.passwordUpdatedTitle, COPY.profile.passwordUpdatedBody);
      }
    } catch (err: any) {
      setPwServerError(err?.message || 'Could not update password.');
    } finally {
      setSavingPassword(false);
    }
  };

  const handleSignOutAll = async () => {
    if (accessToken && !accessToken.startsWith('demo_')) {
      try {
        await fetch(`${API_BASE_URL}/api/auth/logout-all`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}` },
        });
      } catch { }
    }
    await logout();
    router.replace('/auth');
  };

  const handleLogout = async () => {
    await logout();
    router.replace('/auth');
  };

  const personalInfoRows: {
    icon: keyof typeof Ionicons.glyphMap;
    label: string;
    value: string;
  }[] = [
    { icon: 'person-outline', label: COPY.profile.fieldLabels.fullName, value: user?.name || COPY.profile.fieldLabels.notSet },
    { icon: 'call-outline', label: COPY.profile.fieldLabels.mobile, value: user?.mobile || COPY.profile.fieldLabels.notSet },
    { icon: 'location-outline', label: COPY.profile.fieldLabels.location, value: user?.location || COPY.profile.fieldLabels.notSet },
    { icon: 'globe-outline', label: COPY.profile.fieldLabels.language, value: user?.language || COPY.profile.fieldLabels.notSet },
    { icon: 'briefcase-outline', label: COPY.profile.fieldLabels.roleSpecialty, value: user?.skillArea || COPY.profile.fieldLabels.notSet },
    { icon: 'male-female-outline', label: COPY.profile.fieldLabels.gender, value: user?.gender || COPY.profile.fieldLabels.notSet },
    { icon: 'calendar-outline', label: COPY.profile.fieldLabels.dateOfBirth, value: user?.dateOfBirth || COPY.profile.fieldLabels.notSet },
  ];

  return (
    <SafeAreaView style={[styles.safeArea, { backgroundColor: theme.bg }]} edges={['top', 'left', 'right']}>
      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* Top Blue Header Banner with Back & Edit Actions */}
        <View style={[styles.topBanner, { backgroundColor: theme.brandBlue }]}>
          <View style={styles.bannerDecorCircle} />
          <View style={styles.bannerTopActions}>
            <TouchableOpacity
              style={styles.headerActionBtn}
              onPress={handleBack}
              accessibilityRole="button"
              accessibilityLabel={COPY.profile.backA11y}
            >
              <Ionicons name="arrow-back" size={20} color="#FFFFFF" />
            </TouchableOpacity>
            <Text style={styles.bannerHeaderTitle}>{COPY.profile.title}</Text>
            <TouchableOpacity
              style={styles.headerActionBtn}
              onPress={() => setEditModalVisible(true)}
              accessibilityRole="button"
              accessibilityLabel={COPY.profile.editBtnA11y}
            >
              <Ionicons name="create-outline" size={20} color="#FFFFFF" />
            </TouchableOpacity>
          </View>
        </View>

        <ResponsiveContainer variant="form" padded={false}>
          {/* Avatar + Identity Summary */}
          <View style={styles.avatarContainer}>
            <View
              style={[
                styles.avatarOuterRing,
                { backgroundColor: theme.surface, borderColor: theme.brandBlue },
              ]}
            >
              <View style={[styles.avatarInnerCircle, { backgroundColor: theme.brandBlue }]}>
                <Text style={styles.avatarInitials}>{initials}</Text>
              </View>
            </View>
            <Text style={[styles.profileName, { color: theme.textPrimary }]}>{displayName}</Text>
            <View style={[styles.roleBadge, { backgroundColor: theme.accentBg }]}>
              <Text style={[styles.roleBadgeText, { color: theme.accentText }]}>
                {roleLabel} •{' '}
                {user?.memberships && user.memberships.length === 0
                  ? 'Waiting for Invite'
                  : user?.teamName || companyName}
              </Text>
            </View>
          </View>

          {actionNotice ? (
            <View style={[styles.sectionWrap, { paddingHorizontal: layout.horizontalPadding }]}>
              <View style={[styles.resendNoticePill, { backgroundColor: theme.successBg }]}>
                <Ionicons name="checkmark-circle" size={16} color={theme.successText} />
                <Text style={[styles.resendNoticeText, { color: theme.successText }]}>{actionNotice}</Text>
                <TouchableOpacity onPress={() => setActionNotice(null)} accessibilityRole="button" accessibilityLabel="Dismiss notice">
                  <Ionicons name="close" size={16} color={theme.successText} />
                </TouchableOpacity>
              </View>
            </View>
          ) : null}

          {/* 1. Account Email & Verification Status */}
          <View style={[styles.sectionWrap, { paddingHorizontal: layout.horizontalPadding }]}>
            <Text style={[styles.sectionHeading, { color: theme.textPrimary }]}>
              {COPY.profile.accountEmailHeading}
            </Text>
            <View
              style={[
                styles.card,
                { backgroundColor: theme.surface, borderColor: theme.border },
              ]}
            >
              <View style={styles.emailRow}>
                <View style={[styles.iconTile, { backgroundColor: theme.accentBg }]}>
                  <Ionicons name="mail-outline" size={18} color={theme.accentText} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.emailValue, { color: theme.textPrimary }]} numberOfLines={1}>
                    {user?.email || COPY.profile.fieldLabels.notSet}
                  </Text>
                  <View style={styles.statusRow}>
                    <View
                      style={[
                        styles.statusBadge,
                        {
                          backgroundColor: isVerified ? theme.successBg : theme.warningBg,
                        },
                      ]}
                    >
                      <Ionicons
                        name={isVerified ? 'checkmark-circle' : 'alert-circle'}
                        size={14}
                        color={isVerified ? theme.successText : theme.warningText}
                      />
                      <Text
                        style={[
                          styles.statusBadgeText,
                          { color: isVerified ? theme.successText : theme.warningText },
                        ]}
                      >
                        {isVerified ? COPY.profile.verifiedBadge : COPY.profile.unverifiedBadge}
                      </Text>
                    </View>
                  </View>
                </View>
                <TouchableOpacity
                  style={styles.inlineLinkBtn}
                  onPress={handleOpenEmailModal}
                  accessibilityRole="button"
                >
                  <Text style={[styles.inlineLinkText, { color: theme.brandBlueInteractiveText }]}>
                    {COPY.profile.changeEmailAction}
                  </Text>
                </TouchableOpacity>
              </View>

              {!isVerified && (
                <View style={[styles.verifyCardFooter, { borderTopColor: theme.divider }]}>
                  {resendNotice ? (
                    <View
                      style={[
                        styles.resendNoticePill,
                        {
                          backgroundColor:
                            resendNotice.type === 'error' ? theme.warningBg : theme.successBg,
                        },
                      ]}
                    >
                      <Ionicons
                        name={resendNotice.type === 'error' ? 'time-outline' : 'checkmark-circle-outline'}
                        size={14}
                        color={resendNotice.type === 'error' ? theme.warningText : theme.successText}
                      />
                      <Text
                        style={[
                          styles.resendNoticeText,
                          {
                            color: resendNotice.type === 'error' ? theme.warningText : theme.successText,
                          },
                        ]}
                      >
                        {resendNotice.text}
                      </Text>
                    </View>
                  ) : null}
                  <View style={styles.verifyActionStrip}>
                    <TouchableOpacity
                      style={[styles.verifyPrimaryBtn, { backgroundColor: theme.brandBlue }]}
                      onPress={() => setVerifyModalVisible(true)}
                      accessibilityRole="button"
                    >
                      <Text style={styles.verifyPrimaryBtnText}>{COPY.profile.verifyNowBtn}</Text>
                    </TouchableOpacity>
                    <Pressable
                      style={({ pressed, hovered }: any) => [
                        styles.verifySecondaryBtn,
                        {
                          borderColor: resendCooldown > 0 ? theme.borderStrong : theme.border,
                          backgroundColor:
                            hovered && !(resendingCode || resendCooldown > 0)
                              ? theme.accentBg
                              : theme.surfaceElevated,
                          opacity: resendingCode || resendCooldown > 0 ? 0.72 : pressed ? 0.8 : 1,
                        },
                        Platform.OS === 'web' &&
                          ({ cursor: resendingCode || resendCooldown > 0 ? 'not-allowed' : 'pointer' } as any),
                      ]}
                      onPress={() => void handleResendVerification()}
                      disabled={resendingCode || resendCooldown > 0}
                      accessibilityRole="button"
                      accessibilityLabel={
                        resendCooldown > 0
                          ? `Resend available in ${resendCooldown} seconds`
                          : COPY.profile.resendCodeBtn
                      }
                      accessibilityState={{ disabled: resendingCode || resendCooldown > 0, busy: resendingCode }}
                    >
                      {resendingCode ? (
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                          <ActivityIndicator size="small" color={theme.brandBlueInteractiveText} />
                          <Text style={[styles.verifySecondaryBtnText, { color: theme.brandBlueInteractiveText }]}>
                            {COPY.emailVerification.resendingLabel}
                          </Text>
                        </View>
                      ) : resendCooldown > 0 ? (
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                          <Ionicons name="time-outline" size={14} color={theme.textSecondary} />
                          <Text
                            style={[
                              styles.verifySecondaryBtnText,
                              { color: theme.textSecondary, fontVariant: ['tabular-nums'] },
                            ]}
                          >
                            {`Resend in ${resendCooldown}s`}
                          </Text>
                        </View>
                      ) : (
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                          <Ionicons name="refresh-outline" size={14} color={theme.brandBlueInteractiveText} />
                          <Text style={[styles.verifySecondaryBtnText, { color: theme.brandBlueInteractiveText }]}>
                            {COPY.profile.resendCodeBtn}
                          </Text>
                        </View>
                      )}
                    </Pressable>
                  </View>
                </View>
              )}
            </View>
          </View>

          {/* 2. Personal Information */}
          <View style={[styles.sectionWrap, { paddingHorizontal: layout.horizontalPadding }]}>
            <View style={styles.sectionHeaderRow}>
              <Text style={[styles.sectionHeading, { color: theme.textPrimary, marginBottom: 0 }]}>
                {COPY.profile.personalHeading}
              </Text>
              <TouchableOpacity
                style={styles.inlineLinkBtn}
                onPress={() => setEditModalVisible(true)}
                accessibilityRole="button"
              >
                <Text style={[styles.inlineLinkText, { color: theme.brandBlueInteractiveText }]}>
                  Edit
                </Text>
              </TouchableOpacity>
            </View>

            <View
              style={[
                styles.card,
                { backgroundColor: theme.surface, borderColor: theme.border, paddingHorizontal: 14 },
              ]}
            >
              {personalInfoRows.map((row, idx) => (
                <View
                  key={row.label}
                  style={[
                    styles.infoRow,
                    { borderBottomColor: theme.divider },
                    idx === personalInfoRows.length - 1 && { borderBottomWidth: 0 },
                  ]}
                >
                  <View style={[styles.iconTile, { backgroundColor: theme.surfaceElevated }]}>
                    <Ionicons name={row.icon} size={17} color={theme.textSecondary} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.infoLabel, { color: theme.textSecondary }]}>{row.label}</Text>
                    <Text style={[styles.infoValue, { color: theme.textPrimary }]}>{row.value}</Text>
                  </View>
                </View>
              ))}
            </View>
          </View>

          {/* 3. Organization & Access */}
          <View style={[styles.sectionWrap, { paddingHorizontal: layout.horizontalPadding }]}>
            <Text style={[styles.sectionHeading, { color: theme.textPrimary }]}>
              {COPY.profile.organizationHeading}
            </Text>
            <View
              style={[
                styles.card,
                { backgroundColor: theme.surface, borderColor: theme.border, padding: 14 },
              ]}
            >
              {isCompany ? (
                <>
                  <View style={styles.orgDetailRow}>
                    <Text style={[styles.infoLabel, { color: theme.textSecondary }]}>
                      {COPY.profile.organizationNameLabel}
                    </Text>
                    <Text style={[styles.infoValue, { color: theme.textPrimary }]}>
                      {companyName || user?.teamName || COPY.profile.fieldLabels.notSet}
                    </Text>
                  </View>
                  <View style={[styles.orgDetailRow, { marginTop: 10, paddingTop: 10, borderTopWidth: 1, borderTopColor: theme.divider }]}>
                    <Text style={[styles.infoLabel, { color: theme.textSecondary }]}>
                      {COPY.profile.accountRoleLabel}
                    </Text>
                    <Text style={[styles.infoValue, { color: theme.textPrimary }]}>{roleLabel}</Text>
                  </View>
                </>
              ) : (
                <>
                  <View style={styles.orgsHeader}>
                    <Text style={[styles.orgsTitle, { color: theme.textPrimary }]}>Connected Organizations</Text>
                    <TouchableOpacity onPress={() => router.push('/join-team')}>
                      <Text style={[styles.inlineLinkText, { color: theme.brandBlueInteractiveText }]}>
                        {user?.memberships && user.memberships.length === 0
                          ? '+ Join Organization'
                          : '+ Join Another'}
                      </Text>
                    </TouchableOpacity>
                  </View>
                  {(() => {
                    const memList =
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
                    if (memList.length === 0) {
                      return (
                        <Text style={{ fontSize: 12.5, color: theme.textSecondary, paddingVertical: 6 }}>
                          No organization connected yet. Tap + Join Organization when your manager shares a code.
                        </Text>
                      );
                    }
                    return memList.map((mem) => (
                      <View key={mem.teamId} style={[styles.orgRow, { borderTopColor: theme.divider }]}>
                        <Ionicons name="business-outline" size={16} color={theme.brandBlue} style={{ marginRight: 8 }} />
                        <Text style={[styles.orgRowName, { color: theme.textPrimary }]} numberOfLines={1}>
                          {mem.teamName}
                        </Text>
                        <View
                          style={[
                            styles.orgStatusPill,
                            {
                              backgroundColor:
                                mem.membershipStatus === 'ACTIVE' ? theme.successBg : theme.warningBg,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.orgStatusText,
                              {
                                color:
                                  mem.membershipStatus === 'ACTIVE' ? theme.successText : theme.warningText,
                              },
                            ]}
                          >
                            {mem.membershipStatus}
                          </Text>
                        </View>
                      </View>
                    ));
                  })()}
                </>
              )}
            </View>
          </View>

          {/* 4. Security & Account Actions */}
          <View style={[styles.sectionWrap, { paddingHorizontal: layout.horizontalPadding }]}>
            <Text style={[styles.sectionHeading, { color: theme.textPrimary }]}>
              {COPY.profile.securityHeading}
            </Text>

            <View
              style={[
                styles.card,
                { backgroundColor: theme.surface, borderColor: theme.border, paddingHorizontal: 14 },
              ]}
            >
              <TouchableOpacity
                style={[styles.menuRow, { borderBottomColor: theme.divider }]}
                onPress={handleOpenEmailModal}
                accessibilityRole="button"
              >
                <View style={[styles.menuIconBox, { backgroundColor: theme.accentBg }]}>
                  <Ionicons name="mail-outline" size={18} color={theme.accentText} />
                </View>
                <Text style={[styles.menuItemTitle, { color: theme.textPrimary }]}>
                  {COPY.profile.changeEmailBtn}
                </Text>
                <Ionicons name="chevron-forward" size={18} color={theme.textMuted} />
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.menuRow, { borderBottomColor: theme.divider }]}
                onPress={handleOpenPasswordModal}
                accessibilityRole="button"
              >
                <View style={[styles.menuIconBox, { backgroundColor: theme.accentBg }]}>
                  <Ionicons name="key-outline" size={18} color={theme.accentText} />
                </View>
                <Text style={[styles.menuItemTitle, { color: theme.textPrimary }]}>
                  {COPY.profile.changePasswordBtn}
                </Text>
                <Ionicons name="chevron-forward" size={18} color={theme.textMuted} />
              </TouchableOpacity>

              {isOwner && (
                <TouchableOpacity
                  style={[styles.menuRow, { borderBottomColor: theme.divider }]}
                  onPress={() => router.push('/billing')}
                  accessibilityRole="button"
                >
                  <View style={[styles.menuIconBox, { backgroundColor: theme.accentBg }]}>
                    <Ionicons name="card-outline" size={18} color={theme.accentText} />
                  </View>
                  <Text style={[styles.menuItemTitle, { color: theme.textPrimary }]}>
                    {COPY.more.billingTitle}
                  </Text>
                  <Ionicons name="chevron-forward" size={18} color={theme.textMuted} />
                </TouchableOpacity>
              )}

              <TouchableOpacity
                style={[styles.menuRow, { borderBottomColor: theme.divider }]}
                onPress={() => router.push('/settings')}
                accessibilityRole="button"
              >
                <View style={[styles.menuIconBox, { backgroundColor: theme.accentBg }]}>
                  <Ionicons name="notifications-outline" size={18} color={theme.accentText} />
                </View>
                <Text style={[styles.menuItemTitle, { color: theme.textPrimary }]}>
                  {COPY.more.settingsTitle}
                </Text>
                <Ionicons name="chevron-forward" size={18} color={theme.textMuted} />
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.menuRow, { borderBottomWidth: 0 }]}
                onPress={() => void handleSignOutAll()}
                accessibilityRole="button"
              >
                <View style={[styles.menuIconBox, { backgroundColor: theme.dangerBg }]}>
                  <Ionicons name="shield-outline" size={18} color={theme.danger} />
                </View>
                <Text style={[styles.menuItemTitle, { color: theme.danger }]}>
                  {COPY.profile.signOutAllBtn}
                </Text>
                <Ionicons name="chevron-forward" size={18} color={theme.textMuted} />
              </TouchableOpacity>
            </View>

            <TouchableOpacity
              style={[styles.logoutBtn, { backgroundColor: theme.brandBlue }]}
              onPress={() => void handleLogout()}
              activeOpacity={0.85}
              accessibilityRole="button"
            >
              <Text style={styles.logoutBtnText}>{COPY.profile.signOutBtn}</Text>
            </TouchableOpacity>
          </View>
        </ResponsiveContainer>
      </ScrollView>

      {/* Edit Personal Information Modal */}
      <Modal visible={editModalVisible} animationType="slide" transparent onRequestClose={() => setEditModalVisible(false)}>
        <KeyboardSafeView>
          <View style={[styles.modalBackdrop, { padding: layout.horizontalPadding }]}>
            <View
              style={[
                styles.modalCard,
                { backgroundColor: theme.surface, borderColor: theme.border, width: '100%', maxWidth: 500, alignSelf: 'center' },
              ]}
            >
              <View style={styles.modalTop}>
                <Text style={[styles.modalTitle, { color: theme.textPrimary }]}>
                  {COPY.profile.editModalTitle}
                </Text>
                <TouchableOpacity onPress={() => setEditModalVisible(false)} style={styles.modalCloseBtn}>
                  <Ionicons name="close" size={22} color={theme.textSecondary} />
                </TouchableOpacity>
              </View>

              <ScrollView
                style={{ maxHeight: Math.round(layout.height * 0.58) }}
                showsVerticalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                automaticallyAdjustKeyboardInsets
              >
                <Text style={[styles.modalLabel, { color: theme.textPrimary }]}>
                  {COPY.profile.fieldLabels.fullName}
                </Text>
                <TextInput
                  style={[
                    styles.modalInput,
                    {
                      backgroundColor: theme.surfaceElevated,
                      borderColor: nameError ? theme.danger : theme.border,
                      color: theme.textPrimary,
                    },
                  ]}
                  value={editName}
                  placeholder="Alex Morgan"
                  placeholderTextColor={theme.textMuted}
                  onChangeText={(val) => {
                    setEditName(val);
                    if (nameError) setNameError(null);
                  }}
                />
                <FieldError message={nameError} />

                <Text style={[styles.modalLabel, { color: theme.textPrimary }]}>
                  {COPY.profile.fieldLabels.mobile}
                </Text>
                <TextInput
                  style={[styles.modalInput, { backgroundColor: theme.surfaceElevated, borderColor: theme.border, color: theme.textPrimary }]}
                  value={editMobile}
                  onChangeText={setEditMobile}
                  placeholder={COPY.profile.fieldLabels.notSet}
                  placeholderTextColor={theme.textMuted}
                  keyboardType="phone-pad"
                />

                <Text style={[styles.modalLabel, { color: theme.textPrimary }]}>
                  {COPY.profile.fieldLabels.location}
                </Text>
                <TextInput
                  style={[styles.modalInput, { backgroundColor: theme.surfaceElevated, borderColor: theme.border, color: theme.textPrimary }]}
                  value={editLocation}
                  onChangeText={setEditLocation}
                  placeholder={COPY.profile.fieldLabels.notSet}
                  placeholderTextColor={theme.textMuted}
                />

                <Text style={[styles.modalLabel, { color: theme.textPrimary }]}>
                  {COPY.profile.fieldLabels.language}
                </Text>
                <TextInput
                  style={[styles.modalInput, { backgroundColor: theme.surfaceElevated, borderColor: theme.border, color: theme.textPrimary }]}
                  value={editLanguage}
                  onChangeText={setEditLanguage}
                  placeholder={COPY.profile.fieldLabels.notSet}
                  placeholderTextColor={theme.textMuted}
                />

                <Text style={[styles.modalLabel, { color: theme.textPrimary }]}>
                  {COPY.profile.fieldLabels.roleSpecialty}
                </Text>
                {user?.teamId || isCompany ? (
                  <OrgRolePicker
                    value={editRoleSpecialty}
                    onChange={setEditRoleSpecialty}
                    placeholder="Select a role (Optional)"
                    optional
                    allowCreate={isCompany}
                    themed
                    accessibilityLabel={COPY.profile.fieldLabels.roleSpecialty}
                  />
                ) : (
                  <TextInput
                    style={[styles.modalInput, { backgroundColor: theme.surfaceElevated, borderColor: theme.border, color: theme.textPrimary }]}
                    value={editRoleSpecialty}
                    onChangeText={setEditRoleSpecialty}
                    placeholder="e.g. Operations Lead"
                    placeholderTextColor={theme.textMuted}
                  />
                )}

                <Text style={[styles.modalLabel, { color: theme.textPrimary }]}>
                  {COPY.profile.fieldLabels.gender}
                </Text>
                <TextInput
                  style={[styles.modalInput, { backgroundColor: theme.surfaceElevated, borderColor: theme.border, color: theme.textPrimary }]}
                  value={editGender}
                  onChangeText={setEditGender}
                  placeholder={COPY.profile.fieldLabels.notSet}
                  placeholderTextColor={theme.textMuted}
                />

                <Text style={[styles.modalLabel, { color: theme.textPrimary }]}>
                  {COPY.profile.fieldLabels.dateOfBirth}
                </Text>
                <TextInput
                  style={[styles.modalInput, { backgroundColor: theme.surfaceElevated, borderColor: theme.border, color: theme.textPrimary }]}
                  value={editDob}
                  onChangeText={setEditDob}
                  placeholder="YYYY-MM-DD"
                  placeholderTextColor={theme.textMuted}
                />
              </ScrollView>

              {profileFormError ? (
                <View style={{ marginTop: 10 }}>
                  <FormErrorBanner message={profileFormError} />
                </View>
              ) : null}

              <TouchableOpacity
                style={[styles.modalSaveBtn, { backgroundColor: theme.brandBlue }, savingProfile && { opacity: 0.7 }]}
                onPress={() => void handleSaveProfile()}
                disabled={savingProfile}
              >
                <Text style={styles.modalSaveBtnText}>
                  {savingProfile ? COPY.profile.savingBtn : COPY.profile.saveChangesBtn}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardSafeView>
      </Modal>

      {/* Change Email Modal */}
      <Modal visible={emailModalVisible} animationType="fade" transparent onRequestClose={() => setEmailModalVisible(false)}>
        <KeyboardSafeView>
          <View style={[styles.modalBackdrop, { padding: layout.horizontalPadding }]}>
            <View
              style={[
                styles.modalCard,
                { backgroundColor: theme.surface, borderColor: theme.border, width: '100%', maxWidth: 440, alignSelf: 'center' },
              ]}
            >
              <View style={styles.modalTop}>
                <Text style={[styles.modalTitle, { color: theme.textPrimary }]}>
                  {COPY.profile.changeEmailModalTitle}
                </Text>
                <TouchableOpacity onPress={() => setEmailModalVisible(false)} style={styles.modalCloseBtn}>
                  <Ionicons name="close" size={22} color={theme.textSecondary} />
                </TouchableOpacity>
              </View>
              <Text style={[styles.modalSubtext, { color: theme.textSecondary }]}>
                {COPY.profile.changeEmailModalSub}
              </Text>

              <Text style={[styles.modalLabel, { color: theme.textPrimary }]}>
                {COPY.profile.newEmailLabel}
              </Text>
              <TextInput
                style={[
                  styles.modalInput,
                  {
                    backgroundColor: theme.surfaceElevated,
                    borderColor: emailFieldError ? theme.danger : theme.border,
                    color: theme.textPrimary,
                  },
                ]}
                value={newEmailInput}
                onChangeText={(v) => {
                  setNewEmailInput(v);
                  if (emailFieldError) setEmailFieldError(null);
                  if (emailServerError) setEmailServerError(null);
                }}
                placeholder={COPY.profile.newEmailPlaceholder}
                placeholderTextColor={theme.textMuted}
                keyboardType="email-address"
                autoCapitalize="none"
              />
              <FieldError message={emailFieldError} />

              <Text style={[styles.modalLabel, { color: theme.textPrimary }]}>
                {COPY.profile.currentPasswordLabel}
              </Text>
              <View style={styles.pwInputWrap}>
                <TextInput
                  style={[
                    styles.modalInput,
                    styles.pwInputField,
                    {
                      backgroundColor: theme.surfaceElevated,
                      borderColor: emailPasswordError ? theme.danger : theme.border,
                      color: theme.textPrimary,
                    },
                  ]}
                  value={emailCurrentPassword}
                  onChangeText={(v) => {
                    setEmailCurrentPassword(v);
                    if (emailPasswordError) setEmailPasswordError(null);
                    if (emailServerError) setEmailServerError(null);
                  }}
                  placeholder={COPY.profile.currentPasswordPlaceholder}
                  placeholderTextColor={theme.textMuted}
                  secureTextEntry={!showEmailPassword}
                />
                <Pressable
                  style={styles.eyeBtn}
                  onPress={() => setShowEmailPassword((s) => !s)}
                  {...(Platform.OS === 'web' ? ({ onMouseDown: (e: any) => e.preventDefault() } as any) : {})}
                >
                  <Ionicons
                    name={showEmailPassword ? 'eye-off-outline' : 'eye-outline'}
                    size={19}
                    color={theme.textSecondary}
                  />
                </Pressable>
              </View>
              <FieldError message={emailPasswordError} />

              {emailServerError ? (
                <View style={{ marginTop: 10 }}>
                  <FormErrorBanner message={emailServerError} />
                </View>
              ) : null}

              <TouchableOpacity
                style={[styles.modalSaveBtn, { backgroundColor: theme.brandBlue }, savingEmail && { opacity: 0.7 }]}
                onPress={() => void handleSaveEmail()}
                disabled={savingEmail}
              >
                <Text style={styles.modalSaveBtnText}>{COPY.profile.updateEmailBtn}</Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardSafeView>
      </Modal>

      {/* Change Password Modal */}
      <Modal visible={passwordModalVisible} animationType="fade" transparent onRequestClose={() => setPasswordModalVisible(false)}>
        <KeyboardSafeView>
          <View style={[styles.modalBackdrop, { padding: layout.horizontalPadding }]}>
            <View
              style={[
                styles.modalCard,
                { backgroundColor: theme.surface, borderColor: theme.border, width: '100%', maxWidth: 440, alignSelf: 'center' },
              ]}
            >
              <View style={styles.modalTop}>
                <Text style={[styles.modalTitle, { color: theme.textPrimary }]}>
                  {COPY.profile.changePasswordModalTitle}
                </Text>
                <TouchableOpacity onPress={() => setPasswordModalVisible(false)} style={styles.modalCloseBtn}>
                  <Ionicons name="close" size={22} color={theme.textSecondary} />
                </TouchableOpacity>
              </View>
              <Text style={[styles.modalSubtext, { color: theme.textSecondary }]}>
                {COPY.profile.changePasswordModalSub}
              </Text>

              <Text style={[styles.modalLabel, { color: theme.textPrimary }]}>
                {COPY.profile.currentPasswordLabel}
              </Text>
              <View style={styles.pwInputWrap}>
                <TextInput
                  style={[
                    styles.modalInput,
                    styles.pwInputField,
                    {
                      backgroundColor: theme.surfaceElevated,
                      borderColor: pwCurrentError ? theme.danger : theme.border,
                      color: theme.textPrimary,
                    },
                  ]}
                  value={pwCurrentPassword}
                  onChangeText={(v) => {
                    setPwCurrentPassword(v);
                    if (pwCurrentError) setPwCurrentError(null);
                    if (pwServerError) setPwServerError(null);
                  }}
                  placeholder={COPY.profile.currentPasswordPlaceholder}
                  placeholderTextColor={theme.textMuted}
                  secureTextEntry={!showPwCurrent}
                />
                <Pressable
                  style={styles.eyeBtn}
                  onPress={() => setShowPwCurrent((s) => !s)}
                  {...(Platform.OS === 'web' ? ({ onMouseDown: (e: any) => e.preventDefault() } as any) : {})}
                >
                  <Ionicons
                    name={showPwCurrent ? 'eye-off-outline' : 'eye-outline'}
                    size={19}
                    color={theme.textSecondary}
                  />
                </Pressable>
              </View>
              <FieldError message={pwCurrentError} />

              <Text style={[styles.modalLabel, { color: theme.textPrimary }]}>
                {COPY.profile.newPasswordLabel}
              </Text>
              <View style={styles.pwInputWrap}>
                <TextInput
                  style={[
                    styles.modalInput,
                    styles.pwInputField,
                    {
                      backgroundColor: theme.surfaceElevated,
                      borderColor: pwNewError ? theme.danger : theme.border,
                      color: theme.textPrimary,
                    },
                  ]}
                  value={pwNewPassword}
                  onChangeText={(v) => {
                    setPwNewPassword(v);
                    if (pwNewError) setPwNewError(null);
                    if (pwServerError) setPwServerError(null);
                  }}
                  placeholder={COPY.profile.newPasswordPlaceholder}
                  placeholderTextColor={theme.textMuted}
                  secureTextEntry={!showPwNew}
                />
                <Pressable
                  style={styles.eyeBtn}
                  onPress={() => setShowPwNew((s) => !s)}
                  {...(Platform.OS === 'web' ? ({ onMouseDown: (e: any) => e.preventDefault() } as any) : {})}
                >
                  <Ionicons
                    name={showPwNew ? 'eye-off-outline' : 'eye-outline'}
                    size={19}
                    color={theme.textSecondary}
                  />
                </Pressable>
              </View>
              <FieldError message={pwNewError} />

              <View style={styles.rulesWrap}>
                {passwordRules.map((rule) => (
                  <View key={rule.id} style={styles.ruleRow}>
                    <Ionicons
                      name={rule.met ? 'checkmark-circle' : 'ellipse-outline'}
                      size={15}
                      color={rule.met ? theme.brandBlueInteractiveText : theme.textSecondary}
                    />
                    <Text
                      style={[
                        styles.ruleText,
                        { color: rule.met ? theme.textPrimary : theme.textSecondary },
                      ]}
                    >
                      {rule.label}
                    </Text>
                  </View>
                ))}
              </View>

              {pwServerError ? (
                <View style={{ marginTop: 10 }}>
                  <FormErrorBanner message={pwServerError} />
                </View>
              ) : null}

              <TouchableOpacity
                style={[styles.modalSaveBtn, { backgroundColor: theme.brandBlue }, savingPassword && { opacity: 0.7 }]}
                onPress={() => void handleSavePassword()}
                disabled={savingPassword}
              >
                <Text style={styles.modalSaveBtnText}>{COPY.profile.updatePasswordBtn}</Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardSafeView>
      </Modal>

      <EmailVerificationModal
        visible={verifyModalVisible}
        onClose={() => setVerifyModalVisible(false)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1 },
  container: { flex: 1 },
  scrollContent: { paddingBottom: 40 },
  topBanner: {
    height: 118,
    borderBottomLeftRadius: 28,
    borderBottomRightRadius: 28,
    paddingHorizontal: 16,
    paddingTop: 12,
    overflow: 'hidden',
  },
  bannerDecorCircle: {
    position: 'absolute',
    width: 180,
    height: 180,
    borderRadius: 90,
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
    top: -60,
    left: -40,
  },
  bannerTopActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  bannerHeaderTitle: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700',
  },
  headerActionBtn: {
    minWidth: 44,
    minHeight: 44,
    borderRadius: 12,
    backgroundColor: 'rgba(255, 255, 255, 0.18)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  avatarContainer: {
    alignItems: 'center',
    marginTop: -46,
    marginBottom: 20,
    paddingHorizontal: 16,
  },
  avatarOuterRing: {
    width: 92,
    height: 92,
    borderRadius: 46,
    padding: 4,
    borderWidth: 2,
  },
  avatarInnerCircle: {
    flex: 1,
    borderRadius: 42,
    justifyContent: 'center',
    alignItems: 'center',
  },
  avatarInitials: { fontSize: 26, fontWeight: '800', color: '#FFFFFF' },
  profileName: { fontSize: 22, fontWeight: '800', marginTop: 10 },
  roleBadge: {
    marginTop: 6,
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 999,
  },
  roleBadgeText: { fontSize: 12, fontWeight: '600' },
  sectionWrap: { marginBottom: 18 },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  sectionHeading: { fontSize: 15, fontWeight: '700', marginBottom: 10 },
  card: {
    borderRadius: 18,
    borderWidth: 1,
    overflow: 'hidden',
  },
  emailRow: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 14,
    gap: 12,
  },
  iconTile: {
    width: 36,
    height: 36,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  emailValue: { fontSize: 14, fontWeight: '700' },
  statusRow: { flexDirection: 'row', marginTop: 5 },
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
  },
  statusBadgeText: { fontSize: 11.5, fontWeight: '600' },
  inlineLinkBtn: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  inlineLinkText: { fontSize: 13, fontWeight: '700' },
  verifyCardFooter: {
    borderTopWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 10,
  },
  resendNoticePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  resendNoticeText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 16,
  },
  verifyActionStrip: {
    flexDirection: 'row',
    gap: 10,
  },
  verifyPrimaryBtn: {
    flex: 1,
    minHeight: 44,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  verifyPrimaryBtnText: { color: '#FFFFFF', fontSize: 13, fontWeight: '700' },
  verifySecondaryBtn: {
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 12,
    borderWidth: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  verifySecondaryBtnText: { fontSize: 13, fontWeight: '600' },
  infoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    borderBottomWidth: 1,
    gap: 12,
  },
  infoLabel: { fontSize: 11.5, fontWeight: '600' },
  infoValue: { fontSize: 14, fontWeight: '600', marginTop: 2 },
  orgDetailRow: { gap: 2 },
  orgsHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  orgsTitle: { fontSize: 14, fontWeight: '700' },
  orgRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 8,
    borderTopWidth: 1,
  },
  orgRowName: { flex: 1, fontSize: 13.5, fontWeight: '600', marginRight: 8 },
  orgStatusPill: { borderRadius: 8, paddingHorizontal: 8, paddingVertical: 3 },
  orgStatusText: { fontSize: 11, fontWeight: '700' },
  menuRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 54,
    paddingVertical: 10,
    borderBottomWidth: 1,
    gap: 12,
  },
  menuIconBox: {
    width: 34,
    height: 34,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  menuItemTitle: { flex: 1, fontSize: 14, fontWeight: '600' },
  logoutBtn: {
    minHeight: 48,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 14,
  },
  logoutBtnText: { color: '#FFFFFF', fontSize: 15, fontWeight: '700' },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.55)',
    justifyContent: 'center',
  },
  modalCard: {
    borderRadius: 20,
    borderWidth: 1,
    padding: 20,
  },
  modalTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  modalTitle: { fontSize: 18, fontWeight: '700' },
  modalCloseBtn: {
    minWidth: 44,
    minHeight: 44,
    justifyContent: 'center',
    alignItems: 'center',
  },
  modalSubtext: { fontSize: 13, lineHeight: 19, marginBottom: 10 },
  modalLabel: { fontSize: 12.5, fontWeight: '600', marginTop: 10, marginBottom: 5 },
  modalInput: {
    minHeight: 46,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    fontSize: 14,
  },
  pwInputWrap: { position: 'relative', justifyContent: 'center' },
  pwInputField: { paddingRight: 46 },
  eyeBtn: {
    position: 'absolute',
    right: 2,
    minWidth: 44,
    minHeight: 44,
    justifyContent: 'center',
    alignItems: 'center',
  },
  rulesWrap: { marginTop: 10, gap: 5 },
  ruleRow: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  ruleText: { fontSize: 12.5 },
  modalSaveBtn: {
    minHeight: 48,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 16,
  },
  modalSaveBtnText: { color: '#FFFFFF', fontSize: 15, fontWeight: '700' },
});
