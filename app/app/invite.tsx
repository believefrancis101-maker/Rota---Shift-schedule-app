import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  TextInput,
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '../store/auth';
import { useScheduleStore, ResolvedInvitePreview } from '../store/schedule';
import { FieldError, FormErrorBanner } from '../components/FieldError';
import { KeyboardSafeView } from '../components/KeyboardSafeView';
import { ResponsiveContainer } from '../components/ResponsiveLayout';
import { validatePassword, validateRequiredText } from '../utils/validation';
import { API_BASE_URL } from '../utils/api';

/**
 * Unified Deep-Link Handler for both Targeted Personal Invites (`?token=...`)
 * and Universal Share Links (`?code=...`).
 * Skips the onboarding carousel & role selector completely and pre-fills company-registered details.
 */
export default function InviteLandingScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ token?: string; code?: string; email?: string }>();
  const {
    user,
    accessToken,
    isLoading,
    loadFromSecureStore,
    setAuth,
    upsertMembership,
    setMemberships,
    switchOrganization,
  } = useAuthStore();
  const { resolveInviteLink, joinCompanyByInvite, syncFromServer } = useScheduleStore();

  const [resolving, setResolving] = useState(true);
  const [preview, setPreview] = useState<ResolvedInvitePreview | null>(null);

  // Form states for NEW user on Targeted Personal Invite (only Password required; Name/Email pre-filled)
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (isLoading) {
      loadFromSecureStore();
    }
  }, [isLoading, loadFromSecureStore]);

  useEffect(() => {
    let active = true;
    const runResolve = async () => {
      const token = typeof params.token === 'string' ? params.token.trim() : undefined;
      const code = typeof params.code === 'string' ? params.code.trim().toUpperCase() : undefined;

      const resolved = await resolveInviteLink({ token, code });
      if (!active) return;

      setPreview(resolved);
      if (resolved.fullName) {
        setFullName(resolved.fullName);
      }
      setResolving(false);
    };
    runResolve();
    return () => {
      active = false;
    };
  }, [params.token, params.code, resolveInviteLink]);

  // Existing signed-in worker accepting either Personal or Universal invite without re-registering
  const handleAcceptForLoggedInUser = async () => {
    if (!preview || !user) return;
    setSubmitting(true);
    setFormError(null);
    try {
      const hadActiveOrg = Boolean((user.teamId || '').trim());
      const res = await joinCompanyByInvite(
        preview.inviteCode,
        user.name || fullName || 'Team Member',
        preview.email || user.email,
        accessToken || undefined,
        preview.inviteToken
      );
      const connected = Boolean(preview.inviteToken) && res.membershipStatus === 'ACTIVE';
      await upsertMembership({
        teamId: res.teamId,
        teamName: res.companyName,
        role: res.role,
        membershipStatus: connected ? 'ACTIVE' : 'PENDING',
        joinedAt: new Date().toISOString(),
      });
      if (accessToken && !accessToken.startsWith('demo_')) {
        await syncFromServer(
          accessToken,
          'STAFF',
          '',
          user.name || fullName || 'Team Member',
          setMemberships
        );
        if (connected && !hadActiveOrg && res.teamId) {
          const switched = await switchOrganization(res.teamId);
          const nextToken = useAuthStore.getState().accessToken;
          if (nextToken && !nextToken.startsWith('demo_') && switched.teamId === res.teamId) {
            await syncFromServer(
              nextToken,
              switched.role,
              switched.teamId,
              user.name || fullName || 'Team Member'
            );
          }
        }
      }
      Alert.alert(
        connected ? 'Company Added!' : 'Join Request Submitted',
        connected
          ? hadActiveOrg
            ? `${res.companyName} has been added to your workspaces. Switch to it from your workspace switcher whenever you're ready.`
            : `Your account is now connected to ${res.companyName} and shifts are synced to your unified dashboard.`
          : `Request sent to ${res.companyName} for admin approval.`,
        [{ text: 'Open Dashboard', onPress: () => router.replace('/(tabs)') }]
      );
    } catch (err: any) {
      setFormError(err.message || 'Could not join organization.');
    } finally {
      setSubmitting(false);
    }
  };

  // New user activating a server-issued Targeted Personal Invite
  const handleActivatePersonalAccount = async () => {
    if (!preview || !preview.email) return;

    if (preview.mode === 'PERSONAL' && !preview.inviteToken) {
      setFormError('This personal invitation link is missing its secure token. Ask for a fresh invite.');
      return;
    }

    const nErr = validateRequiredText(fullName, 'Full name', 2);
    const pErr = validatePassword(password, true);
    if (nErr || pErr) {
      setNameError(nErr);
      setPasswordError(pErr);
      setFormError('Please fix the highlighted field(s) to activate your account.');
      return;
    }

    setNameError(null);
    setPasswordError(null);
    setFormError(null);
    setSubmitting(true);

    try {
      const res = await fetch(`${API_BASE_URL}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: preview.email,
          password,
          name: fullName.trim(),
          accountType: 'WORKER',
          inviteCode: preview.inviteCode,
          ...(preview.inviteToken ? { inviteToken: preview.inviteToken } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Could not activate invite.');
      }
      await setAuth(data.user, data.accessToken, data.refreshToken || 'demo_refresh_token');
      await syncFromServer(data.accessToken, data.user.role, data.user.teamId, data.user.name);
      router.replace('/(tabs)');
    } catch (err: any) {
      setFormError(err.message || 'Could not activate invite.');
    } finally {
      setSubmitting(false);
    }
  };

  if (isLoading || resolving) {
    return (
      <View style={styles.centerContainer}>
        <ActivityIndicator size="large" color="#2563EB" />
        <Text style={styles.loadingTitle}>Resolving organization invitation...</Text>
        <Text style={styles.loadingSub}>Fetching your pre-registered profile & shifts</Text>
      </View>
    );
  }

  if (!preview || !preview.valid) {
    return (
      <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
        <View style={styles.centerContainer}>
          <ResponsiveContainer variant="auth" padded={false} style={{ alignItems: 'center' }}>
          <View style={styles.errorIconCircle}>
            <Ionicons name="alert-circle" size={34} color="#DC2626" />
          </View>
          <Text style={styles.errorTitle}>Invite Link Expired or Invalid</Text>
          <Text style={styles.errorSub}>
            {preview?.error || 'Ask your organization manager to send a fresh invite link or share your company code.'}
          </Text>
          <TouchableOpacity
            style={styles.primaryBtn}
            onPress={() => router.replace(user ? '/join-team' : '/auth')}
          >
            <Text style={styles.primaryBtnText}>
              {user ? 'Enter Company Code Manually' : 'Go to Sign In / Sign Up'}
            </Text>
          </TouchableOpacity>
          </ResponsiveContainer>
        </View>
      </SafeAreaView>
    );
  }

  // UNIVERSAL SHARE LINK (for Signed-Out User) -> hand off to Worker Sign Up pre-filled with company code
  if (preview.mode === 'UNIVERSAL' && !user) {
    return (
      <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <ResponsiveContainer variant="form" padded={false}>
          <View style={styles.heroCard}>
            <View style={styles.badgePill}>
              <Ionicons name="people" size={13} color="#FFFFFF" style={{ marginRight: 5 }} />
              <Text style={styles.badgePillText}>UNIVERSAL TEAM INVITE</Text>
            </View>
            <Text style={styles.heroTitle}>{preview.teamName}</Text>
            <Text style={styles.heroSub}>
              Invite Code: {preview.inviteCode} • Join as Team Member
            </Text>
            {typeof preview.openShiftsCount === 'number' && preview.openShiftsCount > 0 && (
              <View style={styles.shiftsHighlight}>
                <Ionicons name="calendar-outline" size={15} color="#DBEAFE" style={{ marginRight: 6 }} />
                <Text style={styles.shiftsHighlightText}>
                  {preview.openShiftsCount} open shift(s) currently posted
                </Text>
              </View>
            )}
          </View>

          <View style={styles.card}>
            <Text style={styles.cardTitle}>Request Access to {preview.teamName}</Text>
            <Text style={styles.cardDesc}>
              Because this is a universal share link, enter your name and email on the next step so
              your manager can approve your seat.
            </Text>
            <TouchableOpacity
              style={styles.primaryBtn}
              onPress={() =>
                router.replace({
                  pathname: '/auth',
                  params: { accountType: 'WORKER', code: preview.inviteCode },
                })
              }
            >
              <Text style={styles.primaryBtnText}>Continue to Join Form</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.secondaryLinkBtn}
              onPress={() => router.replace({ pathname: '/auth', params: { mode: 'LOGIN' } })}
            >
              <Text style={styles.secondaryLinkText}>Already have a Rota account? Sign In</Text>
            </TouchableOpacity>
          </View>
          </ResponsiveContainer>
        </ScrollView>
      </SafeAreaView>
    );
  }

  // TARGETED PERSONAL INVITE (or Signed-In Universal Join Confirmation)
  const preAssignedCount = preview.preAssignedShiftsCount || 0;

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
      <KeyboardSafeView>
        <ScrollView
          contentContainerStyle={[styles.scrollContent, { paddingBottom: 160 }]}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
        >
          <ResponsiveContainer variant="form" padded={false}>
          <View style={styles.heroCard}>
            <View style={styles.badgePill}>
              <Ionicons name="checkmark-circle" size={13} color="#FFFFFF" style={{ marginRight: 5 }} />
              <Text style={styles.badgePillText}>
                {preview.mode === 'PERSONAL' && preview.inviteToken
                  ? 'VERIFIED PERSONAL INVITE'
                  : preview.mode === 'PERSONAL'
                    ? 'PERSONAL INVITE'
                    : 'JOIN COMPANY ROTA'}
              </Text>
            </View>

            <Text style={styles.heroTitle}>{preview.teamName}</Text>
            <Text style={styles.heroSub}>
              Invited as {preview.role}
              {preview.skillArea ? ` • ${preview.skillArea}` : ''}
            </Text>

            {preAssignedCount > 0 && (
              <View style={styles.shiftsHighlight}>
                <Ionicons name="calendar" size={15} color="#FFFFFF" style={{ marginRight: 6 }} />
                <Text style={styles.shiftsHighlightText}>
                  {preAssignedCount} shift{preAssignedCount > 1 ? 's' : ''} already scheduled for you
                </Text>
              </View>
            )}
          </View>

          {preview.preAssignedShifts && preview.preAssignedShifts.length > 0 && (
            <View style={styles.previewShiftsCard}>
              <Text style={styles.previewSectionTitle}>YOUR PRE-ASSIGNED SHIFTS</Text>
              {preview.preAssignedShifts.map((s) => (
                <View key={s.id} style={styles.previewShiftRow}>
                  <Ionicons name="time-outline" size={15} color="#2563EB" style={{ marginRight: 8 }} />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.previewShiftRole}>{s.roleRequired}</Text>
                    <Text style={styles.previewShiftMeta}>
                      {s.department} • {new Date(s.startTime).toLocaleDateString()}
                    </Text>
                  </View>
                </View>
              ))}
            </View>
          )}

          <View style={styles.card}>
            <FormErrorBanner message={formError} />

            {user ? (
              <>
                <Text style={styles.cardTitle}>Connect Existing Rota Account</Text>
                <Text style={styles.cardDesc}>
                  Signed in as <Text style={{ fontWeight: '800', color: '#0F172A' }}>{user.email}</Text>.
                  No new signup needed — tap below to add {preview.teamName} to your unified dashboard.
                </Text>

                <TouchableOpacity
                  style={[styles.primaryBtn, submitting && { opacity: 0.7 }]}
                  disabled={submitting}
                  onPress={handleAcceptForLoggedInUser}
                >
                  {submitting ? (
                    <ActivityIndicator color="#FFFFFF" />
                  ) : (
                    <Text style={styles.primaryBtnText}>
                      {preview.mode === 'PERSONAL' && preview.inviteToken
                        ? 'Accept & Add to My Dashboard'
                        : `Request to Join ${preview.teamName}`}
                    </Text>
                  )}
                </TouchableOpacity>
              </>
            ) : (
              <>
                <Text style={styles.cardTitle}>Confirm Details & Set Password</Text>
                <Text style={styles.cardDesc}>
                  Your employer pre-filled your profile below. Set a password to jump straight into your schedule.
                </Text>

                <Text style={styles.inputLabel}>Work Email (Verified by Invite)</Text>
                <View style={styles.lockedFieldBox}>
                  <Ionicons name="mail" size={16} color="#2563EB" style={{ marginRight: 8 }} />
                  <Text style={styles.lockedFieldText}>{preview.email}</Text>
                  <Ionicons name="lock-closed" size={14} color="#64748B" />
                </View>

                <Text style={styles.inputLabel}>Full Name (Pre-filled) *</Text>
                <View style={[styles.inputWrap, nameError && styles.inputWrapError]}>
                  <Ionicons name="person-outline" size={16} color={nameError ? '#DC2626' : '#2563EB'} style={{ marginRight: 8 }} />
                  <TextInput
                    style={styles.textInput}
                    value={fullName}
                    onChangeText={(val) => {
                      setFullName(val);
                      if (nameError) setNameError(null);
                      if (formError) setFormError(null);
                    }}
                    placeholder="Your full name"
                  />
                </View>
                <FieldError message={nameError} />

                <Text style={styles.inputLabel}>Create Password *</Text>
                <View style={[styles.inputWrap, passwordError && styles.inputWrapError]}>
                  <Ionicons name="lock-closed-outline" size={16} color={passwordError ? '#DC2626' : '#2563EB'} style={{ marginRight: 8 }} />
                  <TextInput
                    style={styles.textInput}
                    value={password}
                    onChangeText={(val) => {
                      setPassword(val);
                      if (passwordError) setPasswordError(null);
                      if (formError) setFormError(null);
                    }}
                    placeholder="Min. 8 chars (letter + number)"
                    placeholderTextColor="#94A3B8"
                    secureTextEntry={!showPassword}
                  />
                  <TouchableOpacity onPress={() => setShowPassword((p) => !p)}>
                    <Ionicons
                      name={showPassword ? 'eye-off-outline' : 'eye-outline'}
                      size={18}
                      color="#64748B"
                    />
                  </TouchableOpacity>
                </View>
                <FieldError message={passwordError} />

                <TouchableOpacity
                  style={[styles.primaryBtn, { marginTop: 18 }, submitting && { opacity: 0.7 }]}
                  disabled={submitting}
                  onPress={handleActivatePersonalAccount}
                >
                  {submitting ? (
                    <ActivityIndicator color="#FFFFFF" />
                  ) : (
                    <Text style={styles.primaryBtnText}>Activate & Open Schedule</Text>
                  )}
                </TouchableOpacity>
              </>
            )}
          </View>
          </ResponsiveContainer>
        </ScrollView>
      </KeyboardSafeView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: '#F0F4FF' },
  centerContainer: {
    flex: 1,
    backgroundColor: '#F0F4FF',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  loadingTitle: { fontSize: 16, fontWeight: '800', color: '#0F172A', marginTop: 14 },
  loadingSub: { fontSize: 13, color: '#64748B', marginTop: 4 },
  errorIconCircle: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: '#FEE2E2',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 14,
  },
  errorTitle: { fontSize: 18, fontWeight: '800', color: '#0F172A', marginBottom: 6, textAlign: 'center' },
  errorSub: { fontSize: 13, color: '#64748B', textAlign: 'center', lineHeight: 19, marginBottom: 20 },
  scrollContent: { padding: 18, paddingBottom: 40 },
  heroCard: {
    backgroundColor: '#2563EB',
    borderRadius: 22,
    padding: 20,
    marginBottom: 14,
  },
  badgePill: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 10,
    marginBottom: 10,
  },
  badgePillText: { fontSize: 10, fontWeight: '800', color: '#FFFFFF', letterSpacing: 0.6 },
  heroTitle: { fontSize: 22, fontWeight: '900', color: '#FFFFFF' },
  heroSub: { fontSize: 13, color: '#DBEAFE', fontWeight: '600', marginTop: 4 },
  shiftsHighlight: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.16)',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginTop: 12,
  },
  shiftsHighlightText: { fontSize: 12, fontWeight: '700', color: '#FFFFFF' },
  previewShiftsCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 14,
    borderWidth: 1,
    borderColor: '#BFDBFE',
    marginBottom: 14,
  },
  previewSectionTitle: { fontSize: 10, fontWeight: '800', color: '#2563EB', letterSpacing: 0.8, marginBottom: 8 },
  previewShiftRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 7,
    borderTopWidth: 1,
    borderTopColor: '#F1F5F9',
  },
  previewShiftRole: { fontSize: 13, fontWeight: '800', color: '#0F172A' },
  previewShiftMeta: { fontSize: 11, color: '#64748B', marginTop: 1 },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 18,
    borderWidth: 1,
    borderColor: '#DBEAFE',
  },
  cardTitle: { fontSize: 17, fontWeight: '800', color: '#0F172A', marginBottom: 4 },
  cardDesc: { fontSize: 13, color: '#64748B', lineHeight: 19, marginBottom: 14 },
  inputLabel: { fontSize: 12, fontWeight: '700', color: '#334155', marginTop: 10, marginBottom: 6 },
  lockedFieldBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    borderRadius: 12,
    paddingHorizontal: 12,
    height: 48,
  },
  lockedFieldText: { flex: 1, fontSize: 14, fontWeight: '700', color: '#1E40AF' },
  inputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F8FAFF',
    borderWidth: 1.5,
    borderColor: '#DBEAFE',
    borderRadius: 12,
    paddingHorizontal: 12,
    minHeight: 50,
  },
  inputWrapError: {
    borderColor: '#DC2626',
    backgroundColor: '#FEF2F2',
  },
  textInput: { flex: 1, minHeight: 44, paddingVertical: 8, fontSize: 14, color: '#0F172A' },
  primaryBtn: {
    backgroundColor: '#2563EB',
    height: 50,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 18,
  },
  primaryBtnText: { color: '#FFFFFF', fontSize: 15, fontWeight: '800' },
  secondaryLinkBtn: { alignItems: 'center', paddingVertical: 12, marginTop: 6 },
  secondaryLinkText: { fontSize: 13, fontWeight: '700', color: '#2563EB' },
});
