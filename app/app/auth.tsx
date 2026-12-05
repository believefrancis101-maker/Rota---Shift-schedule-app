import React, { useState, useRef, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  TextInput,
  ScrollView,
  Alert,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Animated,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as WebBrowser from 'expo-web-browser';
import * as Google from 'expo-auth-session/providers/google';
import { useAuthStore } from '../store/auth';
import { useScheduleStore } from '../store/schedule';
import { FieldError, FormErrorBanner } from '../components/FieldError';
import { KeyboardSafeView } from '../components/KeyboardSafeView';
import { ResponsiveContainer } from '../components/ResponsiveLayout';
import { AccountTypeSelector, type SelectableAccountType } from '../components/AccountTypeSelector';
import { CompanySignupStep, type CompanySignupFormValues } from '../components/CompanySignupStep';
import { useResponsiveLayout } from '../utils/responsive';
import { useAppTheme } from '../constants/theme';
import { COPY } from '../constants/copy';
import { PUBLIC_PLAN_CONFIG, usePublicPlanConfig } from '../constants/plans';
import { parseInviteDeepLink } from '../utils/deepLink';
import {
  validateEmail,
  validatePassword,
  validateRequiredText,
  validateInviteCode,
} from '../utils/validation';
import { API_BASE_URL } from '../utils/api';

WebBrowser.maybeCompleteAuthSession();

const GOOGLE_WEB_CLIENT_ID =
  process.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID ||
  '789637431032-06usae3t7ru46bnkpjfv4677pol28r4b.apps.googleusercontent.com';
const GOOGLE_ANDROID_CLIENT_ID =
  process.env.EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID ||
  '789637431032-jakbp8l91fsm43mmeh6klgmoguqerr3t.apps.googleusercontent.com';

type AccountType = 'COMPANY' | 'WORKER' | null;
type AuthMode = 'LOGIN' | 'SIGNUP';

export default function AuthScreen() {
  const router = useRouter();
  const layout = useResponsiveLayout();
  const theme = useAppTheme();
  const planState = usePublicPlanConfig();
  const resolvedPlan = planState.config || PUBLIC_PLAN_CONFIG;

  const params = useLocalSearchParams<{
    mode?: string;
    step?: string;
    code?: string;
    token?: string;
    inviteCode?: string;
    email?: string;
    accountType?: string;
  }>();
  const {
    setAuth,
    setDevVerificationCode,
    draftAccountType,
    setDraftAccountType,
    companySignupDraft,
    setCompanySignupDraft,
    clearCompanySignupDraft,
    setOrgOnboardingStep,
  } = useAuthStore();
  const {
    joinCompanyByInvite,
    hydrateCompanyWorkspace,
    addDepartment,
    clearForUnassignedWorker,
    syncFromServer,
    lookupPendingInvitesByEmail,
  } = useScheduleStore();

  const parsedInvite = parseInviteDeepLink({ params });
  const personalInviteToken = parsedInvite.token;
  const launchedViaInvite = parsedInvite.isInvite || params.accountType === 'WORKER';
  const paramType: AccountType =
    params.accountType === 'COMPANY' || params.accountType === 'WORKER'
      ? params.accountType
      : null;

  const [selectedChoice, setSelectedChoice] = useState<SelectableAccountType | null>(
    draftAccountType
  );
  const [accountType, setAccountType] = useState<AccountType>(
    launchedViaInvite
      ? 'WORKER'
      : params.mode === 'LOGIN'
        ? 'COMPANY'
        : params.step === 'form'
          ? paramType || draftAccountType || 'COMPANY'
          : null
  );
  const [authMode, setAuthMode] = useState<AuthMode>(
    params.mode === 'LOGIN' ? 'LOGIN' : 'SIGNUP'
  );
  const [email, setEmail] = useState(parsedInvite.email || '');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [teamName, setTeamName] = useState('');
  const [firstDepartment, setFirstDepartment] = useState('');
  const [inviteCode, setInviteCode] = useState(parsedInvite.code || '');
  const [showPassword, setShowPassword] = useState(false);

  // If user arrives via an invite link carrying a personal invite token, skip directly to /invite
  useEffect(() => {
    if (parsedInvite.isInvite && parsedInvite.targetRoute === '/invite' && parsedInvite.token) {
      router.replace({
        pathname: '/invite',
        params: {
          token: parsedInvite.token,
          ...(parsedInvite.code ? { code: parsedInvite.code } : {}),
          ...(parsedInvite.email ? { email: parsedInvite.email } : {}),
        },
      });
    }
  }, [parsedInvite.isInvite, parsedInvite.targetRoute, parsedInvite.token]);

  // Sync URL params cleanly on Back navigation & direct step jumps
  useEffect(() => {
    if (launchedViaInvite) {
      setAccountType('WORKER');
      setAuthMode('SIGNUP');
      if (parsedInvite.code && !inviteCode) setInviteCode(parsedInvite.code);
      if (parsedInvite.email && !email) setEmail(parsedInvite.email);
      return;
    }
    if (params.mode === 'LOGIN') {
      setAccountType(paramType || draftAccountType || 'COMPANY');
      setAuthMode('LOGIN');
      return;
    }
    if (params.step === 'form') {
      const nextType = paramType || draftAccountType || 'COMPANY';
      setAccountType(nextType);
      setAuthMode('SIGNUP');
    } else {
      setAccountType(null);
      if (draftAccountType) {
        setSelectedChoice(draftAccountType);
      }
    }
  }, [params.step, params.mode, params.accountType, launchedViaInvite, draftAccountType]);
  const [loading, setLoading] = useState(false);
  const [companyServerError, setCompanyServerError] = useState<string | null>(null);
  const [emailExistsError, setEmailExistsError] = useState<string | null>(null);
  const [googlePrefill, setGooglePrefill] = useState<{
    name: string;
    email: string;
    idToken?: string;
  } | null>(null);
  const [errors, setErrors] = useState<{
    name?: string | null;
    teamName?: string | null;
    inviteCode?: string | null;
    email?: string | null;
    password?: string | null;
  }>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [matchedInviteNotice, setMatchedInviteNotice] = useState<string | null>(null);
  const [loginMethod, setLoginMethod] = useState<'PASSWORD' | 'MAGIC_LINK'>('PASSWORD');
  const [magicSent, setMagicSent] = useState(false);
  const [magicCode, setMagicCode] = useState('');
  const [magicCodeError, setMagicCodeError] = useState<string | null>(null);
  const [magicDevPreviewCode, setMagicDevPreviewCode] = useState<string | null>(null);

  const checkPendingEmailInvite = async (candidateEmail: string) => {
    if (accountType !== 'WORKER' || authMode !== 'SIGNUP') return;
    if (!candidateEmail.includes('@')) return;
    const foundList = await lookupPendingInvitesByEmail(candidateEmail);
    if (foundList.length > 0) {
      const inv = foundList[0];
      if (!inviteCode.trim()) {
        setInviteCode(inv.inviteCode);
        clearFieldError('inviteCode');
      }
      if (!name.trim() && inv.fullName) {
        setName(inv.fullName);
        clearFieldError('name');
      }
      setMatchedInviteNotice(
        `Matched personal invite from ${inv.teamName} (${inv.role}${inv.skillArea ? ` • ${inv.skillArea}` : ''})!`
      );
    } else {
      setMatchedInviteNotice(null);
    }
  };

  const clearFieldError = (field: keyof typeof errors) => {
    setFormError(null);
    if (errors[field]) {
      setErrors((prev) => ({ ...prev, [field]: null }));
    }
  };

  const formFadeAnim = useRef(
    new Animated.Value(params.mode === 'LOGIN' || launchedViaInvite ? 1 : 0)
  ).current;
  const formSlideAnim = useRef(
    new Animated.Value(params.mode === 'LOGIN' || launchedViaInvite ? 0 : 30)
  ).current;

  const [request, response, promptAsync] = Google.useIdTokenAuthRequest({
    clientId: GOOGLE_ANDROID_CLIENT_ID || GOOGLE_WEB_CLIENT_ID,
    androidClientId: GOOGLE_ANDROID_CLIENT_ID,
    webClientId: GOOGLE_WEB_CLIENT_ID,
  });

  useEffect(() => {
    if (response?.type === 'success') {
      const { id_token } = response.params;
      if (accountType === 'COMPANY' && authMode === 'SIGNUP') {
        void (async () => {
          setLoading(true);
          try {
            const res = await fetch(`${API_BASE_URL}/api/auth/google`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ idToken: id_token }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Google authentication failed');
            setGooglePrefill({
              name: data.user?.name || 'Organization Admin',
              email: data.user?.email || '',
              idToken: id_token,
            });
            setDevVerificationCode(data.devVerificationCode || null);
      await setAuth(data.user, data.accessToken, data.refreshToken);
          } catch (err: any) {
            setCompanyServerError(err.message || COPY.companySignup.networkFallbackBanner);
          } finally {
            setLoading(false);
          }
        })();
      } else {
        handleGoogleAuth(id_token);
      }
    }
  }, [response]);

  const showFormWithAnimation = () => {
    formFadeAnim.setValue(0);
    formSlideAnim.setValue(30);
    Animated.parallel([
      Animated.timing(formFadeAnim, { toValue: 1, duration: 380, useNativeDriver: true }),
      Animated.spring(formSlideAnim, {
        toValue: 0,
        friction: 8,
        tension: 65,
        useNativeDriver: true,
      }),
    ]).start();
  };

  const handleChooseSelectorType = (type: SelectableAccountType) => {
    setSelectedChoice(type);
    setDraftAccountType(type);
  };

  const handleContinueFromSelector = () => {
    if (!selectedChoice) return;
    setDraftAccountType(selectedChoice);
    setAccountType(selectedChoice);
    setAuthMode('SIGNUP');
    showFormWithAnimation();
    router.push({
      pathname: '/auth',
      params: { step: 'form', accountType: selectedChoice },
    });
  };

  const handleGoToLogin = () => {
    setAccountType('COMPANY');
    setAuthMode('LOGIN');
    showFormWithAnimation();
    router.push({
      pathname: '/auth',
      params: { step: 'form', mode: 'LOGIN' },
    });
  };

  const handleBackToRoleSelect = () => {
    setErrors({});
    setFormError(null);
    if (router.canGoBack()) {
      router.back();
    } else {
      setAccountType(null);
      router.replace('/auth');
    }
  };

  const handleGoogleAuth = async (idToken: string) => {
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/auth/google`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      });
      if (!res.ok) {
        const errorData = await res.json();
        throw new Error(errorData.error || 'Google authentication failed');
      }
      const data = await res.json();
      setDevVerificationCode(data.devVerificationCode || null);
      await setAuth(data.user, data.accessToken, data.refreshToken);
      const pendingStep = data.user?.teamId
        ? useAuthStore.getState().onboardingStepByOrg[data.user.teamId]
        : undefined;
      router.replace(pendingStep === 'DEPARTMENTS' ? '/setup-departments' : '/(tabs)');
    } catch (err: any) {
      Alert.alert('Google Sign-In Error', err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleLogin = async () => {
    const emailErr = validateEmail(email, 'Work email');
    const passwordErr = !password ? 'Password is required.' : null;
    if (emailErr || passwordErr) {
      setErrors({ email: emailErr, password: passwordErr });
      setFormError('Please fix the highlighted fields before signing in.');
      return;
    }
    setErrors({});
    setFormError(null);
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), password }),
      });
      if (!res.ok) {
        const errorData = await res.json();
        throw new Error(errorData.error || 'Invalid email or password');
      }
      const data = await res.json();
      await setAuth(data.user, data.accessToken, data.refreshToken || 'demo_refresh_token');
      await syncFromServer(data.accessToken, data.user.role, data.user.teamId, data.user.name);
      const pendingStep = data.user?.teamId
        ? useAuthStore.getState().onboardingStepByOrg[data.user.teamId]
        : undefined;
      router.replace(pendingStep === 'DEPARTMENTS' ? '/setup-departments' : '/(tabs)');
    } catch (err: any) {
      if (err.message && err.message !== 'Network request failed') {
        setFormError(err.message);
        Alert.alert('Sign-In Failed', err.message);
      } else {
        await setAuth(
          {
            id: 'usr_offline_demo',
            teamId: 'team-offline-default',
            email: email.trim(),
            role: accountType === 'WORKER' ? 'STAFF' : 'OWNER',
            membershipStatus: 'ACTIVE',
          },
          'demo_access_token_jwt',
          'demo_refresh_token'
        );
        router.replace('/(tabs)');
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSendMagicLink = async () => {
    const emailErr = validateEmail(email, 'Work email');
    if (emailErr) {
      setErrors({ email: emailErr });
      setFormError('Enter your work email to receive a magic sign-in link & code.');
      return;
    }
    setErrors({});
    setFormError(null);
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/auth/magic-link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim() }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Could not send magic link.');
      }
      setMagicSent(true);
      setMagicCode('');
      setMagicCodeError(null);
      setMagicDevPreviewCode(data.devOtpCode || null);
    } catch (err: any) {
      setFormError(err.message || 'Unable to send magic link right now.');
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyMagicCode = async () => {
    if (!/^\d{6}$/.test(magicCode.trim())) {
      setMagicCodeError('Enter the 6-digit verification code from your email.');
      setFormError('Please enter a valid 6-digit verification code.');
      return;
    }
    setMagicCodeError(null);
    setFormError(null);
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/auth/magic-link/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), code: magicCode.trim() }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Invalid or expired code.');
      }
      await setAuth(data.user, data.accessToken, data.refreshToken || 'demo_refresh_token');
      await syncFromServer(data.accessToken, data.user.role, data.user.teamId, data.user.name);
      const pendingStep = data.user?.teamId
        ? useAuthStore.getState().onboardingStepByOrg[data.user.teamId]
        : undefined;
      router.replace(pendingStep === 'DEPARTMENTS' ? '/setup-departments' : '/(tabs)');
    } catch (err: any) {
      setFormError(err.message || 'Could not verify sign-in code.');
    } finally {
      setLoading(false);
    }
  };

  const handleCompanyEmailSignup = async (values: CompanySignupFormValues) => {
    setCompanyServerError(null);
    setEmailExistsError(null);
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: values.email,
          password: values.password,
          name: values.fullName,
          accountType: 'COMPANY',
          teamName: values.orgName,
          ...(values.industry ? { industry: values.industry } : {}),
          ...(values.customIndustry ? { customIndustry: values.customIndustry } : {}),
          ...(values.countryCode ? { countryCode: values.countryCode } : {}),
          ...(values.countryName ? { countryName: values.countryName } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 || data.code === 'EMAIL_EXISTS') {
        setEmailExistsError(data.error || COPY.companySignup.emailExistsPrompt);
        return;
      }
      if (!res.ok) {
        setCompanyServerError(data.error || 'Could not create organization right now. Please try again.');
        return;
      }

      const resolvedTeamId = data.team?.id || data.user?.teamId || `team_${Date.now()}`;
      setDevVerificationCode(data.devVerificationCode || null);
      await setAuth(data.user, data.accessToken, data.refreshToken || 'demo_refresh_token');
      if (data.team) {
        hydrateCompanyWorkspace(data.team, data.user);
      } else {
        hydrateCompanyWorkspace(
          {
            id: resolvedTeamId,
            name: values.orgName,
            plan: resolvedPlan.defaultTrialTier,
            seatsLimit: resolvedPlan.trialSeats,
            subscriptionStatus: 'TRIALING',
            ...(values.industry ? { industry: values.industry } : {}),
            ...(values.customIndustry ? { customIndustry: values.customIndustry } : {}),
            ...(values.countryCode ? { countryCode: values.countryCode } : {}),
            ...(values.countryName ? { countryName: values.countryName } : {}),
          },
          { id: data.user?.id, name: values.fullName, email: values.email }
        );
      }
      clearCompanySignupDraft();
      await setOrgOnboardingStep(resolvedTeamId, 'DEPARTMENTS');
      router.replace('/setup-departments');
    } catch {
      // Non-blocking error keeps all input values so user can retry cleanly
      setCompanyServerError(COPY.companySignup.networkFallbackBanner);
    } finally {
      setLoading(false);
    }
  };

  const handleCompanyGooglePress = async () => {
    setCompanyServerError(null);
    setEmailExistsError(null);
    if (request) {
      await promptAsync();
      return;
    }
    // Stubbed provider step when OAuth client ID is not configured in local dev
    setGooglePrefill({
      name: companySignupDraft.fullName.trim() || 'Alex Morgan',
      email: companySignupDraft.email.trim() || 'alex.google@company.com',
    });
  };

  const handleCompanyGoogleComplete = async (
    orgName: string,
    industry?: string,
    customIndustry?: string,
    countryCode?: string,
    countryName?: string
  ) => {
    setCompanyServerError(null);
    setLoading(true);
    try {
      const currentUser = useAuthStore.getState().user;
      const orgId = currentUser?.teamId || `team_${Date.now()}`;
      if (!currentUser) {
        await setAuth(
          {
            id: `usr_google_${Date.now()}`,
            teamId: orgId,
            teamName: orgName,
            email: googlePrefill?.email || 'google@company.com',
            name: googlePrefill?.name || 'Organization Admin',
            role: 'OWNER',
            membershipStatus: 'ACTIVE',
          },
          'demo_access_token_jwt',
          'demo_refresh_token'
        );
      }
      hydrateCompanyWorkspace(
        {
          id: orgId,
          name: orgName,
          plan: resolvedPlan.defaultTrialTier,
          seatsLimit: resolvedPlan.trialSeats,
          subscriptionStatus: 'TRIALING',
          ...(industry ? { industry } : {}),
          ...(customIndustry ? { customIndustry } : {}),
          ...(countryCode ? { countryCode } : {}),
          ...(countryName ? { countryName } : {}),
        },
        {
          id: currentUser?.id,
          name: googlePrefill?.name || currentUser?.name || 'Organization Admin',
          email: googlePrefill?.email || currentUser?.email || 'google@company.com',
        }
      );
      setGooglePrefill(null);
      clearCompanySignupDraft();
      await setOrgOnboardingStep(orgId, 'DEPARTMENTS');
      router.replace('/setup-departments');
    } catch {
      setCompanyServerError(COPY.companySignup.networkFallbackBanner);
    } finally {
      setLoading(false);
    }
  };

  const handleSignup = async () => {
    const isCompanySelected = accountType !== 'WORKER';
    const nextErrors = {
      name: validateRequiredText(name, 'Full name', 2),
      teamName: isCompanySelected ? validateRequiredText(teamName, 'Organization name', 2) : null,
      inviteCode:
        !isCompanySelected && inviteCode.trim().length > 0 ? validateInviteCode(inviteCode) : null,
      email: validateEmail(email, 'Work email'),
      password: validatePassword(password, true),
    };
    if (
      nextErrors.name ||
      nextErrors.teamName ||
      nextErrors.inviteCode ||
      nextErrors.email ||
      nextErrors.password
    ) {
      setErrors(nextErrors);
      setFormError('Please check the fields marked in red and try again.');
      return;
    }
    setErrors({});
    setFormError(null);

    setLoading(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email.trim(),
          password,
          name: name.trim(),
          accountType: accountType === 'WORKER' ? 'WORKER' : 'COMPANY',
          teamName: teamName.trim() || `${name}'s Organization`,
          inviteCode:
            accountType === 'WORKER' && inviteCode.trim()
              ? inviteCode.trim().toUpperCase()
              : undefined,
          ...(accountType === 'WORKER' && personalInviteToken
            ? { inviteToken: personalInviteToken }
            : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Sign-up failed');
      }

      setDevVerificationCode(data.devVerificationCode || null);
      await setAuth(data.user, data.accessToken, data.refreshToken);
      if (accountType === 'COMPANY' && data.team) {
        hydrateCompanyWorkspace(data.team, data.user);
        if (firstDepartment.trim()) {
          try {
            addDepartment(firstDepartment.trim());
          } catch {}
        }
      } else if (
        accountType === 'WORKER' &&
        (!data.user.memberships || data.user.memberships.length === 0) &&
        !data.user.teamId
      ) {
        clearForUnassignedWorker();
      }
      await syncFromServer(data.accessToken, data.user.role, data.user.teamId, data.user.name);
      router.replace('/(tabs)');
    } catch (err: any) {
      if (err.message?.includes('hard limit')) {
        Alert.alert('Organization Full', err.message);
        setLoading(false);
        return;
      }

      if (accountType === 'COMPANY') {
        const offlineTeamId = `team_${Date.now()}`;
        const offlineOrgName = teamName.trim() || `${name.trim()}'s Organization`;
        const offlineCode = `ROTA-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
        hydrateCompanyWorkspace(
          {
            id: offlineTeamId,
            name: offlineOrgName,
            inviteCode: offlineCode,
            plan: resolvedPlan.defaultTrialTier,
            seatsLimit: resolvedPlan.trialSeats,
            subscriptionStatus: 'TRIALING',
          },
          { name: name.trim(), email: email.trim() }
        );
        if (firstDepartment.trim()) {
          try {
            addDepartment(firstDepartment.trim());
          } catch {}
        }
        await setAuth(
          {
            id: `usr_${Date.now()}`,
            teamId: offlineTeamId,
            teamName: offlineOrgName,
            email: email.trim(),
            name: name.trim(),
            role: 'OWNER',
            membershipStatus: 'ACTIVE',
          },
          'demo_access_token_jwt',
          'demo_refresh_token'
        );
      } else {
        let offlineWorkerTeamId = '';
        let offlineWorkerTeamName: string | undefined;
        let offlineStatus: 'PENDING' | 'ACTIVE' | 'UNASSIGNED' = 'UNASSIGNED';
        const matched = await lookupPendingInvitesByEmail(email.trim());
        const codeToJoin = inviteCode.trim() || matched[0]?.inviteCode || '';

        if (codeToJoin) {
          const joined = await joinCompanyByInvite(
            codeToJoin,
            name.trim(),
            email.trim(),
            undefined,
            personalInviteToken
          );
          offlineWorkerTeamId = joined.teamId;
          offlineWorkerTeamName = joined.companyName;
          offlineStatus = personalInviteToken ? joined.membershipStatus : 'PENDING';
        } else {
          clearForUnassignedWorker();
        }

        await setAuth(
          {
            id: `usr_${Date.now()}`,
            teamId: offlineWorkerTeamId,
            teamName: offlineWorkerTeamName,
            email: email.trim(),
            name: name.trim(),
            role: 'STAFF',
            membershipStatus: offlineStatus,
            memberships: offlineWorkerTeamId
              ? [
                  {
                    teamId: offlineWorkerTeamId,
                    teamName: offlineWorkerTeamName || 'Organization',
                    role: 'STAFF',
                    membershipStatus: offlineStatus,
                  },
                ]
              : [],
          },
          'demo_access_token_jwt',
          'demo_refresh_token'
        );
      }
      router.replace('/(tabs)');
    } finally {
      setLoading(false);
    }
  };

  // ─── ROLE SELECTION VIEW ───
  if (!accountType && !launchedViaInvite) {
    return (
      <AccountTypeSelector
        selectedType={selectedChoice}
        onSelectType={handleChooseSelectorType}
        onContinue={handleContinueFromSelector}
        onLoginPress={handleGoToLogin}
        planState={planState}
      />
    );
  }

  // ─── STEP 1 OF 2: COMPANY SIGN-UP VIEW (No tabs; Google first; live password checklist) ───
  if (accountType === 'COMPANY' && authMode === 'SIGNUP') {
    return (
      <CompanySignupStep
        initialDraft={companySignupDraft}
        onDraftChange={setCompanySignupDraft}
        planState={planState}
        loading={loading}
        googlePrefill={googlePrefill}
        googleReady={Boolean(request)}
        serverError={companyServerError}
        emailExistsError={emailExistsError}
        onClearServerErrors={() => {
          setCompanyServerError(null);
          setEmailExistsError(null);
        }}
        onSubmitEmailSignup={handleCompanyEmailSignup}
        onSubmitGoogleComplete={handleCompanyGoogleComplete}
        onGooglePress={() => void handleCompanyGooglePress()}
        onBack={() => {
          setGooglePrefill(null);
          handleBackToRoleSelect();
        }}
        onSignInPress={(prefillEmail) => {
          setGooglePrefill(null);
          if (prefillEmail) setEmail(prefillEmail);
          setAuthMode('LOGIN');
          setErrors({});
          setFormError(null);
        }}
      />
    );
  }

  // ─── SIGN IN / TEAM MEMBER AUTH FORM VIEW ───
  const isCompany = accountType === 'COMPANY';

  return (
    <SafeAreaView style={[styles.safeArea, { backgroundColor: theme.bg }]} edges={['top', 'bottom', 'left', 'right']}>
      <KeyboardSafeView>
        <ScrollView
          contentContainerStyle={[
            styles.formScrollContent,
            { paddingHorizontal: layout.horizontalPadding, paddingBottom: 160 },
          ]}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
          showsVerticalScrollIndicator={false}
        >
          <ResponsiveContainer variant="auth" padded={false}>
          <TouchableOpacity
            style={[styles.backBtn, { backgroundColor: theme.surfaceMuted }]}
            onPress={handleBackToRoleSelect}
            accessibilityRole="button"
            accessibilityLabel="Change account type"
          >
            <Ionicons name="arrow-back" size={18} color={theme.brandBlueInteractiveText} />
            <Text style={[styles.backBtnText, { color: theme.brandBlueInteractiveText }]}>
              Change Account Type
            </Text>
          </TouchableOpacity>

          <Animated.View
            style={[
              styles.formHeader,
              { opacity: formFadeAnim, transform: [{ translateY: formSlideAnim }] },
            ]}
          >
            <View style={[styles.formRoleIcon, { backgroundColor: theme.brandBlue }]}>
              <Ionicons name={isCompany ? 'business' : 'people'} size={24} color={theme.textInverse} />
            </View>
            <Text style={[styles.formHeaderTitle, { color: theme.textPrimary }]}>
              {authMode === 'LOGIN'
                ? 'Welcome Back'
                : isCompany
                ? COPY.accountType.companyTitle
                : COPY.accountType.workerTitle}
            </Text>
            <Text style={[styles.formHeaderSub, { color: theme.textSecondary }]}>
              {authMode === 'LOGIN'
                ? 'Sign in to access your team Schedule'
                : isCompany
                ? COPY.trial.signupSub(resolvedPlan.trialDays)
                : 'Enter your details — leave invite code blank if your manager has not sent one yet'}
            </Text>
          </Animated.View>

          <Animated.View style={[styles.tabContainer, { opacity: formFadeAnim, backgroundColor: theme.surfaceMuted }]}>
            <TouchableOpacity
              style={[styles.tabBtn, authMode === 'LOGIN' && { backgroundColor: theme.surface }]}
              onPress={() => {
                setAuthMode('LOGIN');
                setErrors({});
                setFormError(null);
              }}
            >
              <Text style={[styles.tabText, { color: theme.textSecondary }, authMode === 'LOGIN' && { color: theme.brandBlueInteractiveText }]}>Sign In</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.tabBtn, authMode === 'SIGNUP' && { backgroundColor: theme.surface }]}
              onPress={() => {
                setAuthMode('SIGNUP');
                setErrors({});
                setFormError(null);
              }}
            >
              <Text style={[styles.tabText, { color: theme.textSecondary }, authMode === 'SIGNUP' && { color: theme.brandBlueInteractiveText }]}>
                Create Account
              </Text>
            </TouchableOpacity>
          </Animated.View>

          <Animated.View
            style={[
              styles.formCard,
              {
                backgroundColor: theme.surface,
                borderColor: theme.border,
                opacity: formFadeAnim,
                transform: [{ translateY: formSlideAnim }],
              },
            ]}
          >
            <FormErrorBanner message={formError} />
            {authMode === 'LOGIN' && (
              <View style={styles.loginMethodToggle}>
                <TouchableOpacity
                  style={[
                    styles.loginMethodChip,
                    loginMethod === 'PASSWORD' && styles.loginMethodChipActive,
                  ]}
                  onPress={() => {
                    setLoginMethod('PASSWORD');
                    setErrors({});
                    setFormError(null);
                  }}
                >
                  <Text
                    style={[
                      styles.loginMethodText,
                      loginMethod === 'PASSWORD' && styles.loginMethodTextActive,
                    ]}
                  >
                    Password
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[
                    styles.loginMethodChip,
                    loginMethod === 'MAGIC_LINK' && styles.loginMethodChipActive,
                  ]}
                  onPress={() => {
                    setLoginMethod('MAGIC_LINK');
                    setErrors({});
                    setFormError(null);
                  }}
                >
                  <Ionicons
                    name="sparkles-outline"
                    size={13}
                    color={loginMethod === 'MAGIC_LINK' ? '#2563EB' : '#64748B'}
                    style={{ marginRight: 5 }}
                  />
                  <Text
                    style={[
                      styles.loginMethodText,
                      loginMethod === 'MAGIC_LINK' && styles.loginMethodTextActive,
                    ]}
                  >
                    Magic Link / Code
                  </Text>
                </TouchableOpacity>
              </View>
            )}
            {authMode === 'SIGNUP' && (
              <>
                <Text style={styles.label}>Full Name *</Text>
                <View style={[styles.inputWrapper, errors.name && styles.inputWrapperError]}>
                  <Ionicons name="person-outline" size={18} color={errors.name ? '#DC2626' : '#2563EB'} style={styles.inputIcon} />
                  <TextInput
                    style={styles.input}
                    placeholder="e.g. Alex Morgan"
                    placeholderTextColor="#94A3B8"
                    value={name}
                    onChangeText={(val) => {
                      setName(val);
                      clearFieldError('name');
                    }}
                  />
                </View>
                <FieldError message={errors.name} />

                {isCompany ? (
                  <>
                    <Text style={styles.label}>Organization Name *</Text>
                    <View style={[styles.inputWrapper, errors.teamName && styles.inputWrapperError]}>
                      <Ionicons name="business-outline" size={18} color={errors.teamName ? '#DC2626' : '#2563EB'} style={styles.inputIcon} />
                      <TextInput
                        style={styles.input}
                        placeholder="e.g. Northside Operations"
                        placeholderTextColor="#94A3B8"
                        value={teamName}
                        onChangeText={(val) => {
                          setTeamName(val);
                          clearFieldError('teamName');
                        }}
                      />
                    </View>
                    <FieldError message={errors.teamName} />

                    <Text style={styles.label}>First Department (Optional)</Text>
                    <View style={styles.inputWrapper}>
                      <Ionicons name="layers-outline" size={18} color="#2563EB" style={styles.inputIcon} />
                      <TextInput
                        style={styles.input}
                        placeholder="e.g. Operations (or add later)"
                        placeholderTextColor="#94A3B8"
                        value={firstDepartment}
                        onChangeText={setFirstDepartment}
                      />
                    </View>
                  </>
                ) : (
                  <>
                    <Text style={styles.label}>Team Invitation Code (Optional)</Text>
                    <View style={[styles.inputWrapper, errors.inviteCode && styles.inputWrapperError]}>
                      <Ionicons name="key-outline" size={18} color={errors.inviteCode ? '#DC2626' : '#2563EB'} style={styles.inputIcon} />
                      <TextInput
                        style={[styles.input, { fontWeight: '700', letterSpacing: 1 }]}
                        placeholder="Leave blank if waiting for invite"
                        placeholderTextColor="#94A3B8"
                        autoCapitalize="characters"
                        value={inviteCode}
                        onChangeText={(val) => {
                          setInviteCode(val);
                          clearFieldError('inviteCode');
                        }}
                      />
                    </View>
                    <FieldError message={errors.inviteCode} />
                  </>
                )}
              </>
            )}

            <Text style={styles.label}>Work Email *</Text>
            <View style={[styles.inputWrapper, errors.email && styles.inputWrapperError]}>
              <Ionicons name="mail-outline" size={18} color={errors.email ? '#DC2626' : '#2563EB'} style={styles.inputIcon} />
              <TextInput
                style={styles.input}
                placeholder="you@company.com"
                placeholderTextColor="#94A3B8"
                value={email}
                onChangeText={(val) => {
                  setEmail(val);
                  clearFieldError('email');
                  if (matchedInviteNotice) setMatchedInviteNotice(null);
                }}
                onBlur={() => checkPendingEmailInvite(email)}
                keyboardType="email-address"
                autoCapitalize="none"
              />
            </View>
            <FieldError message={errors.email} />
            {matchedInviteNotice ? (
              <View style={styles.matchedInvitePill}>
                <Ionicons name="checkmark-circle" size={14} color="#059669" style={{ marginRight: 6 }} />
                <Text style={styles.matchedInviteText}>{matchedInviteNotice}</Text>
              </View>
            ) : null}

            {authMode === 'LOGIN' && loginMethod === 'MAGIC_LINK' ? (
              magicSent ? (
                <>
                  <View style={styles.magicSentBanner}>
                    <Ionicons name="mail-open-outline" size={18} color="#1D4ED8" style={{ marginRight: 8 }} />
                    <Text style={styles.magicSentText}>
                      Check <Text style={{ fontWeight: '800' }}>{email.trim()}</Text> and tap the sign-in
                      link or enter the 6-digit code below.
                    </Text>
                  </View>

                  {magicDevPreviewCode ? (
                    <TouchableOpacity
                      style={styles.matchedInvitePill}
                      onPress={() => {
                        setMagicCode(magicDevPreviewCode);
                        setMagicCodeError(null);
                        setFormError(null);
                      }}
                    >
                      <Ionicons name="code-working" size={14} color="#059669" style={{ marginRight: 6 }} />
                      <Text style={styles.matchedInviteText}>
                        Dev Preview Code: {magicDevPreviewCode} (Tap to auto-fill)
                      </Text>
                    </TouchableOpacity>
                  ) : null}

                  <Text style={styles.label}>6-Digit Email Code *</Text>
                  <View style={[styles.inputWrapper, magicCodeError && styles.inputWrapperError]}>
                    <Ionicons
                      name="keypad-outline"
                      size={18}
                      color={magicCodeError ? '#DC2626' : '#2563EB'}
                      style={styles.inputIcon}
                    />
                    <TextInput
                      style={[styles.input, { fontWeight: '800', letterSpacing: 4 }]}
                      placeholder="123456"
                      placeholderTextColor="#94A3B8"
                      keyboardType="number-pad"
                      maxLength={6}
                      value={magicCode}
                      onChangeText={(val) => {
                        setMagicCode(val.replace(/[^0-9]/g, ''));
                        if (magicCodeError) setMagicCodeError(null);
                        if (formError) setFormError(null);
                      }}
                    />
                  </View>
                  <FieldError message={magicCodeError} />

                  <TouchableOpacity
                    style={[styles.submitBtn, loading && styles.submitBtnDisabled]}
                    disabled={loading}
                    onPress={handleVerifyMagicCode}
                    activeOpacity={0.85}
                  >
                    {loading ? (
                      <ActivityIndicator color="#FFFFFF" />
                    ) : (
                      <Text style={styles.submitBtnText}>Verify Code & Sign In</Text>
                    )}
                  </TouchableOpacity>

                  <View style={styles.magicFooterLinks}>
                    <TouchableOpacity onPress={handleSendMagicLink} disabled={loading}>
                      <Text style={styles.presetCodeLinkText}>Resend code</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      onPress={() => {
                        setMagicSent(false);
                        setMagicCode('');
                        setMagicDevPreviewCode(null);
                      }}
                    >
                      <Text style={styles.presetCodeLinkText}>Change email</Text>
                    </TouchableOpacity>
                  </View>
                </>
              ) : (
                <TouchableOpacity
                  style={[styles.submitBtn, loading && styles.submitBtnDisabled]}
                  disabled={loading}
                  onPress={handleSendMagicLink}
                  activeOpacity={0.85}
                >
                  {loading ? (
                    <ActivityIndicator color="#FFFFFF" />
                  ) : (
                    <Text style={styles.submitBtnText}>Send Magic Link & 6-Digit Code</Text>
                  )}
                </TouchableOpacity>
              )
            ) : (
              <>
                <Text style={styles.label}>Password *</Text>
                <View style={[styles.inputWrapper, errors.password && styles.inputWrapperError]}>
                  <Ionicons name="lock-closed-outline" size={18} color={errors.password ? '#DC2626' : '#2563EB'} style={styles.inputIcon} />
                  <TextInput
                    style={styles.input}
                    placeholder="Min. 8 chars (letter + number)"
                    placeholderTextColor="#94A3B8"
                    value={password}
                    onChangeText={(val) => {
                      setPassword(val);
                      clearFieldError('password');
                    }}
                    secureTextEntry={!showPassword}
                  />
                  <TouchableOpacity onPress={() => setShowPassword((p) => !p)} style={styles.eyeBtn}>
                    <Ionicons
                      name={showPassword ? 'eye-off-outline' : 'eye-outline'}
                      size={20}
                      color="#64748B"
                    />
                  </TouchableOpacity>
                </View>
                <FieldError message={errors.password} />

                <TouchableOpacity
                  style={[styles.submitBtn, loading && styles.submitBtnDisabled]}
                  disabled={loading}
                  onPress={authMode === 'LOGIN' ? handleLogin : handleSignup}
                  activeOpacity={0.85}
                >
                  {loading ? (
                    <ActivityIndicator color="#FFFFFF" />
                  ) : (
                    <Text style={styles.submitBtnText}>
                      {authMode === 'LOGIN'
                        ? 'Sign In'
                        : isCompany
                        ? COPY.trial.signupBtn(resolvedPlan.trialDays)
                        : inviteCode.trim()
                        ? 'Create Account & Join Team'
                        : 'Create Team Member Account'}
                    </Text>
                  )}
                </TouchableOpacity>
              </>
            )}
          </Animated.View>

          <View style={styles.dividerRow}>
            <View style={styles.dividerLine} />
            <Text style={styles.dividerText}>OR CONTINUE WITH</Text>
            <View style={styles.dividerLine} />
          </View>

          <TouchableOpacity
            style={styles.googleBtn}
            disabled={!request || loading}
            onPress={() => promptAsync()}
          >
            <Ionicons name="logo-google" size={18} color="#EA4335" style={{ marginRight: 10 }} />
            <Text style={styles.googleBtnText}>Continue with Google</Text>
          </TouchableOpacity>
          </ResponsiveContainer>
        </ScrollView>
      </KeyboardSafeView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: '#F0F4FF' },
  roleScrollContent: { paddingHorizontal: 24, paddingTop: 16, paddingBottom: 48 },
  brandHeader: { alignItems: 'center', marginBottom: 24, marginTop: 8 },
  brandIconCircle: {
    width: 56,
    height: 56,
    borderRadius: 18,
    backgroundColor: '#2563EB',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 10,
  },
  brandTitle: { fontSize: 24, fontWeight: '900', color: '#0F172A', letterSpacing: 2 },
  brandTagline: { fontSize: 13, color: '#64748B', marginTop: 3 },
  roleTitle: { fontSize: 23, fontWeight: '900', color: '#0F172A', textAlign: 'center', marginBottom: 4 },
  roleSubtitle: { fontSize: 14, color: '#64748B', textAlign: 'center', marginBottom: 20 },
  roleCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 20,
    marginBottom: 14,
    borderWidth: 1.5,
    borderColor: '#DBEAFE',
    shadowColor: '#2563EB',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.07,
    shadowRadius: 12,
    elevation: 3,
  },
  roleCardIconRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  roleCardIconPrimary: {
    width: 50,
    height: 50,
    borderRadius: 16,
    backgroundColor: '#2563EB',
    justifyContent: 'center',
    alignItems: 'center',
  },
  roleCardIconSecondary: {
    width: 50,
    height: 50,
    borderRadius: 16,
    backgroundColor: '#EFF6FF',
    borderWidth: 1.5,
    borderColor: '#BFDBFE',
    justifyContent: 'center',
    alignItems: 'center',
  },
  roleArrowCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  roleCardTitle: { fontSize: 18, fontWeight: '800', color: '#0F172A', marginBottom: 3 },
  roleCardSubtitle: { fontSize: 13, fontWeight: '700', color: '#2563EB', marginBottom: 6 },
  roleCardDesc: { fontSize: 13, color: '#64748B', lineHeight: 19, marginBottom: 14 },
  roleCardFooter: { flexDirection: 'row' },
  roleCardBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    gap: 5,
  },
  roleCardBadgeText: { fontSize: 11, fontWeight: '700', color: '#2563EB' },
  loginExistingLink: { alignItems: 'center', marginTop: 20 },
  loginExistingText: { fontSize: 14, color: '#64748B' },
  loginExistingBold: { fontWeight: '800', color: '#2563EB' },
  formScrollContent: { paddingHorizontal: 24, paddingTop: 12, paddingBottom: 48 },
  backBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 14,
    alignSelf: 'flex-start',
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 10,
  },
  backBtnText: { fontSize: 13, fontWeight: '700', color: '#2563EB', marginLeft: 6 },
  formHeader: { alignItems: 'center', marginBottom: 22 },
  formRoleIcon: {
    width: 52,
    height: 52,
    borderRadius: 16,
    backgroundColor: '#2563EB',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 12,
  },
  formHeaderTitle: { fontSize: 23, fontWeight: '900', color: '#0F172A', textAlign: 'center', marginBottom: 4 },
  formHeaderSub: { fontSize: 13, color: '#64748B', textAlign: 'center', lineHeight: 19 },
  tabContainer: { flexDirection: 'row', backgroundColor: '#DBEAFE', borderRadius: 14, padding: 4, marginBottom: 18 },
  tabBtn: { flex: 1, paddingVertical: 11, borderRadius: 11, alignItems: 'center' },
  tabBtnActive: { backgroundColor: '#FFFFFF' },
  tabText: { fontSize: 14, fontWeight: '700', color: '#1E40AF' },
  tabTextActive: { color: '#2563EB' },
  formCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 20,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    marginBottom: 16,
  },
  label: { fontSize: 13, fontWeight: '700', color: '#334155', marginBottom: 6, marginTop: 10 },
  inputWrapper: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 14,
    backgroundColor: '#F8FAFF',
    paddingHorizontal: 14,
    minHeight: 52,
    marginBottom: 4,
  },
  inputWrapperError: {
    borderColor: '#DC2626',
    backgroundColor: '#FEF2F2',
  },
  inputIcon: { marginRight: 10 },
  input: { flex: 1, minHeight: 44, paddingVertical: 8, fontSize: 15, color: '#0F172A' },
  presetCodeLink: { alignSelf: 'flex-end', marginTop: 4 },
  presetCodeLinkText: { fontSize: 11, fontWeight: '700', color: '#2563EB' },
  eyeBtn: { padding: 4 },
  submitBtn: {
    backgroundColor: '#2563EB',
    height: 54,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 18,
  },
  submitBtnDisabled: { opacity: 0.6 },
  submitBtnText: { color: '#FFFFFF', fontSize: 16, fontWeight: '800' },
  dividerRow: { flexDirection: 'row', alignItems: 'center', marginVertical: 18 },
  dividerLine: { flex: 1, height: 1, backgroundColor: '#CBD5E1' },
  dividerText: { fontSize: 11, fontWeight: '800', color: '#64748B', marginHorizontal: 12, letterSpacing: 1 },
  googleBtn: {
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
    borderWidth: 1.5,
    borderColor: '#DBEAFE',
    height: 52,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 10,
  },
  googleBtnText: { fontSize: 15, fontWeight: '700', color: '#1E293B' },
  matchedInvitePill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ECFDF5',
    borderWidth: 1,
    borderColor: '#A7F3D0',
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 7,
    marginTop: 4,
    marginBottom: 4,
  },
  matchedInviteText: {
    flex: 1,
    fontSize: 11,
    fontWeight: '700',
    color: '#065F46',
  },
  loginMethodToggle: {
    flexDirection: 'row',
    backgroundColor: '#F1F5F9',
    borderRadius: 10,
    padding: 3,
    marginBottom: 8,
  },
  loginMethodChip: {
    flex: 1,
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    paddingVertical: 8,
    borderRadius: 8,
  },
  loginMethodChipActive: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
  },
  loginMethodText: { fontSize: 12, fontWeight: '700', color: '#64748B' },
  loginMethodTextActive: { color: '#2563EB' },
  magicSentBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    borderRadius: 12,
    padding: 12,
    marginTop: 10,
    marginBottom: 6,
  },
  magicSentText: { flex: 1, fontSize: 12, color: '#1E3A8A', lineHeight: 17 },
  magicFooterLinks: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 12,
  },
});
