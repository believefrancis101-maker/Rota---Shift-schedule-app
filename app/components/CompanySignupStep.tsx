import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Linking,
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
import { Ionicons } from '@expo/vector-icons';
import { useAppTheme } from '../constants/theme';
import { COPY } from '../constants/copy';
import { PlanConfigState, PUBLIC_LEGAL_LINKS } from '../constants/plans';
import { FieldError, FormErrorBanner } from './FieldError';
import { KeyboardSafeView } from './KeyboardSafeView';
import {
  evaluatePasswordRules,
  validateEmail,
  validatePassword,
  validateRequiredText,
} from '../utils/validation';
import { useResponsiveLayout } from '../utils/responsive';
import {
  filterIndustryPresets,
  inferIndustryFromOrgName,
  useIndustryPresets,
} from '../utils/industryPresets';
import { filterCountries, useCountries } from '../utils/geo';

export interface CompanySignupFormValues {
  fullName: string;
  orgName: string;
  email: string;
  password: string;
  industry?: string;
  customIndustry?: string;
  countryCode?: string;
  countryName?: string;
}

interface CompanySignupStepProps {
  initialDraft: { fullName: string; orgName: string; email: string };
  onDraftChange: (patch: Partial<{ fullName: string; orgName: string; email: string }>) => void;
  planState: PlanConfigState;
  loading: boolean;
  googlePrefill: { name: string; email: string } | null;
  googleReady: boolean;
  serverError: string | null;
  emailExistsError: string | null;
  onClearServerErrors: () => void;
  onSubmitEmailSignup: (values: CompanySignupFormValues) => Promise<void>;
  onSubmitGoogleComplete: (
    orgName: string,
    industry?: string,
    customIndustry?: string,
    countryCode?: string,
    countryName?: string
  ) => Promise<void>;
  onGooglePress: () => void;
  onBack: () => void;
  onSignInPress: (prefillEmail?: string) => void;
}

export function CompanySignupStep({
  initialDraft,
  onDraftChange,
  planState,
  loading,
  googlePrefill,
  googleReady,
  serverError,
  emailExistsError,
  onClearServerErrors,
  onSubmitEmailSignup,
  onSubmitGoogleComplete,
  onGooglePress,
  onBack,
  onSignInPress,
}: CompanySignupStepProps) {
  const theme = useAppTheme();
  const layout = useResponsiveLayout();
  const industryPresets = useIndustryPresets();
  const countries = useCountries();

  const [fullName, setFullName] = useState(googlePrefill?.name || initialDraft.fullName || '');
  const [orgName, setOrgName] = useState(initialDraft.orgName || '');
  const [selectedIndustry, setSelectedIndustry] = useState<string>(
    () => inferIndustryFromOrgName(initialDraft.orgName || '', industryPresets) || ''
  );
  const [customIndustry, setCustomIndustry] = useState<string>('');
  const [industryOpen, setIndustryOpen] = useState<boolean>(false);
  const [industryQuery, setIndustryQuery] = useState<string>('');
  const [selectedCountryCode, setSelectedCountryCode] = useState<string>('');
  const [countryOpen, setCountryOpen] = useState<boolean>(false);
  const [countryQuery, setCountryQuery] = useState<string>('');
  const [manualIndustryPick, setManualIndustryPick] = useState<boolean>(false);
  const [autoMatchedKey, setAutoMatchedKey] = useState<string | null>(
    () => inferIndustryFromOrgName(initialDraft.orgName || '', industryPresets)
  );
  const [email, setEmail] = useState(googlePrefill?.email || initialDraft.email || '');
  // Security/privacy: password stays purely in local ephemeral component state, never persisted
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [legalDoc, setLegalDoc] = useState<'TERMS' | 'PRIVACY' | null>(null);

  const [errors, setErrors] = useState<{
    fullName?: string | null;
    orgName?: string | null;
    industry?: string | null;
    country?: string | null;
    email?: string | null;
    password?: string | null;
  }>({});
  const [focusedField, setFocusedField] = useState<string | null>(null);
  const [checklistAnnouncement, setChecklistAnnouncement] = useState('');

  const fullNameRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  const orgNameRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  const emailRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  const passwordRef = useRef<React.ComponentRef<typeof TextInput>>(null);

  useEffect(() => {
    if (googlePrefill?.name) {
      setFullName(googlePrefill.name);
      onDraftChange({ fullName: googlePrefill.name });
    }
    if (googlePrefill?.email) {
      setEmail(googlePrefill.email);
      onDraftChange({ email: googlePrefill.email });
    }
  }, [googlePrefill?.name, googlePrefill?.email]);

  const passwordRules = useMemo(() => evaluatePasswordRules(password), [password]);
  const prevMetKeyRef = useRef<string>('');

  // Announce password rule state transitions politely when rules toggle (not on every keystroke)
  useEffect(() => {
    if (!password) {
      prevMetKeyRef.current = '';
      setChecklistAnnouncement('');
      return;
    }
    const metList = passwordRules.filter((r) => r.met).map((r) => r.label);
    const key = metList.join('|');
    if (key !== prevMetKeyRef.current) {
      prevMetKeyRef.current = key;
      const allMet = passwordRules.every((r) => r.met);
      const msg = allMet
        ? 'All password requirements met.'
        : `${metList.length} of ${passwordRules.length} password requirements met.`;
      setChecklistAnnouncement(msg);
      AccessibilityInfo.announceForAccessibility?.(msg);
    }
  }, [passwordRules, password]);

  const focusField = (field: 'fullName' | 'orgName' | 'email' | 'password') => {
    if (field === 'fullName') fullNameRef.current?.focus();
    else if (field === 'orgName') orgNameRef.current?.focus();
    else if (field === 'email') emailRef.current?.focus();
    else passwordRef.current?.focus();
  };

  const selectedPreset = useMemo(
    () => (selectedIndustry ? industryPresets.find((p) => p.key === selectedIndustry) : undefined),
    [selectedIndustry, industryPresets]
  );

  const selectedCountry = useMemo(
    () => (selectedCountryCode ? countries.find((c) => c.isoCode === selectedCountryCode) : undefined),
    [selectedCountryCode, countries]
  );

  const handleSubmit = async () => {
    if (loading) return;
    onClearServerErrors();

    if (googlePrefill) {
      const orgErr = validateRequiredText(orgName, COPY.companySignup.orgNameLabel, 2);
      const indErr = !selectedIndustry ? COPY.companySignup.industryError : null;
      const countryErr = !selectedCountryCode ? COPY.companySignup.countryError : null;
      if (orgErr || indErr || countryErr) {
        setErrors({ orgName: orgErr, industry: indErr, country: countryErr });
        if (orgErr) orgNameRef.current?.focus();
        else if (indErr) setIndustryOpen(true);
        else if (countryErr) setCountryOpen(true);
        return;
      }
      setErrors({});
      await onSubmitGoogleComplete(
        orgName.trim(),
        selectedIndustry,
        selectedIndustry === 'other' ? customIndustry.trim() || undefined : undefined,
        selectedCountry?.isoCode || selectedCountryCode,
        selectedCountry?.name
      );
      return;
    }

    const nextErrors = {
      fullName: validateRequiredText(fullName, COPY.companySignup.fullNameLabel, 2),
      orgName: validateRequiredText(orgName, COPY.companySignup.orgNameLabel, 2),
      industry: !selectedIndustry ? COPY.companySignup.industryError : null,
      country: !selectedCountryCode ? COPY.companySignup.countryError : null,
      email: validateEmail(email, COPY.companySignup.emailLabel),
      password: validatePassword(password, true),
    };

    if (
      nextErrors.fullName ||
      nextErrors.orgName ||
      nextErrors.industry ||
      nextErrors.country ||
      nextErrors.email ||
      nextErrors.password
    ) {
      setErrors(nextErrors);
      if (nextErrors.fullName) focusField('fullName');
      else if (nextErrors.orgName) focusField('orgName');
      else if (nextErrors.industry) setIndustryOpen(true);
      else if (nextErrors.country) setCountryOpen(true);
      else if (nextErrors.email) focusField('email');
      else focusField('password');
      return;
    }

    setErrors({});
    await onSubmitEmailSignup({
      fullName: fullName.trim(),
      orgName: orgName.trim(),
      email: email.trim(),
      password,
      industry: selectedIndustry,
      customIndustry: selectedIndustry === 'other' ? customIndustry.trim() || undefined : undefined,
      countryCode: selectedCountry?.isoCode || selectedCountryCode,
      countryName: selectedCountry?.name,
    });
  };

  const renderBadge = () => {
    if (planState.status === 'loading') {
      return (
        <View
          accessibilityLabel="Loading trial plan details"
          style={[styles.badgeSkeleton, { backgroundColor: theme.skeleton }]}
        />
      );
    }
    if (planState.status === 'error' || !planState.config) {
      return null;
    }
    return (
      <View
        style={[
          styles.trialBadge,
          { backgroundColor: theme.badgeBg, borderColor: theme.badgeBorder },
        ]}
      >
        <Text style={[styles.trialBadgeText, { color: theme.badgeText }]}>
          {COPY.accountType.companyBadge(planState.config.trialDays, planState.config.trialSeats)}
        </Text>
      </View>
    );
  };

  const horizontalPad = layout.width <= 340 ? 14 : layout.horizontalPadding;
  const effectiveEmailError = errors.email || emailExistsError;

  return (
    <SafeAreaView
      style={[styles.safeArea, { backgroundColor: theme.bg }]}
      edges={['top', 'bottom', 'left', 'right']}
    >
      <Text accessibilityLiveRegion="polite" style={styles.srOnly}>
        {checklistAnnouncement}
      </Text>

      <KeyboardSafeView>
        <View style={[styles.outerWrap, { paddingHorizontal: horizontalPad }]}>
          {/* 1. Header row + 2-segment progress bar */}
          <View style={styles.column}>
            <View style={styles.headerRow}>
              <TouchableOpacity
                style={[styles.backBtn, { backgroundColor: theme.surfaceMuted }]}
                onPress={onBack}
                accessibilityRole="button"
                accessibilityLabel={COPY.companySignup.backLabel}
                hitSlop={8}
              >
                <Ionicons
                  name="arrow-back"
                  size={18}
                  color={theme.brandBlueInteractiveText}
                  accessibilityElementsHidden
                />
                <Text style={[styles.backBtnText, { color: theme.brandBlueInteractiveText }]}>
                  {COPY.companySignup.backLabel}
                </Text>
              </TouchableOpacity>
              <Text style={[styles.stepText, { color: theme.textSecondary }]}>
                {COPY.companySignup.stepIndicator}
              </Text>
            </View>

            <View style={styles.progressRow} accessibilityElementsHidden>
              <View style={[styles.progressSegment, { backgroundColor: theme.brandBlue }]} />
              <View style={[styles.progressSegment, { backgroundColor: theme.divider }]} />
            </View>
          </View>

          <ScrollView
            style={styles.scrollArea}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
            automaticallyAdjustKeyboardInsets
            showsVerticalScrollIndicator={false}
          >
            <View style={styles.column}>
              {/* 2. Brand block */}
              <View style={styles.brandBlock}>
                <View
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  style={[styles.brandTile, { backgroundColor: theme.brandBlue }]}
                >
                  <Ionicons name="business" size={24} color={theme.textInverse} />
                </View>
                <Text style={[styles.headline, { color: theme.textPrimary }]}>
                  {COPY.companySignup.headline}
                </Text>
                {renderBadge()}
              </View>

              {!googlePrefill && (
                <>
                  {/* 3. Continue with Google first */}
                  <Pressable
                    disabled={loading}
                    onPress={onGooglePress}
                    accessibilityRole="button"
                    accessibilityLabel={COPY.companySignup.googleBtn}
                    style={({ pressed }) => [
                      styles.googleBtn,
                      {
                        backgroundColor: theme.surface,
                        borderColor: theme.border,
                        opacity: loading ? 0.6 : pressed ? 0.85 : 1,
                      },
                    ]}
                  >
                    <Ionicons
                      name="logo-google"
                      size={18}
                      color={theme.textPrimary}
                      style={{ marginRight: 10 }}
                      accessibilityElementsHidden
                    />
                    <Text style={[styles.googleBtnText, { color: theme.textPrimary }]}>
                      {COPY.companySignup.googleBtn}
                    </Text>
                    {!googleReady && (
                      <View style={[styles.oauthTag, { backgroundColor: theme.surfaceMuted }]}>
                        <Text style={[styles.oauthTagText, { color: theme.brandBlueInteractiveText }]}>
                          Preview
                        </Text>
                      </View>
                    )}
                  </Pressable>

                  {/* 4. Divider */}
                  <View style={styles.dividerRow}>
                    <View style={[styles.dividerLine, { backgroundColor: theme.divider }]} />
                    <Text style={[styles.dividerText, { color: theme.textSecondary }]}>
                      {COPY.companySignup.divider}
                    </Text>
                    <View style={[styles.dividerLine, { backgroundColor: theme.divider }]} />
                  </View>
                </>
              )}

              {/* 5. Form Card */}
              <View
                style={[
                  styles.formCard,
                  { backgroundColor: theme.surface, borderColor: theme.border },
                ]}
              >
                {googlePrefill && (
                  <View
                    style={[
                      styles.googleBanner,
                      { backgroundColor: theme.badgeBg, borderColor: theme.badgeBorder },
                    ]}
                  >
                    <Ionicons
                      name="logo-google"
                      size={16}
                      color={theme.badgeText}
                      style={{ marginRight: 8 }}
                    />
                    <Text style={[styles.googleBannerText, { color: theme.badgeText }]}>
                      {COPY.companySignup.googleOrgSub(googlePrefill.name)}
                    </Text>
                  </View>
                )}

                {!googlePrefill && (
                  <>
                    {/* Full name */}
                    <Text nativeID="lbl-fullname" style={[styles.label, { color: theme.textPrimary }]}>
                      {COPY.companySignup.fullNameLabel}
                    </Text>
                    <View
                      style={[
                        styles.inputBox,
                        {
                          backgroundColor: theme.surfaceElevated,
                          borderColor: errors.fullName
                            ? theme.danger
                            : focusedField === 'fullName'
                              ? theme.focusRing
                              : theme.border,
                        },
                      ]}
                    >
                      <Ionicons
                        name="person-outline"
                        size={18}
                        color={errors.fullName ? theme.danger : theme.brandBlueInteractiveText}
                        style={styles.leftIcon}
                        accessibilityElementsHidden
                      />
                      <TextInput
                        ref={fullNameRef}
                        style={[styles.input, { color: theme.textPrimary }]}
                        value={fullName}
                        onChangeText={(val) => {
                          setFullName(val);
                          onDraftChange({ fullName: val });
                          if (errors.fullName) setErrors((p) => ({ ...p, fullName: null }));
                          onClearServerErrors();
                        }}
                        onFocus={() => setFocusedField('fullName')}
                        onBlur={() => setFocusedField(null)}
                        placeholder={COPY.companySignup.fullNamePlaceholder}
                        placeholderTextColor={theme.textSecondary}
                        autoComplete="name"
                        textContentType="name"
                        autoCapitalize="words"
                        returnKeyType="next"
                        onSubmitEditing={() => orgNameRef.current?.focus()}
                        aria-labelledby="lbl-fullname"
                        aria-describedby={errors.fullName ? 'err-fullname' : undefined}
                      />
                    </View>
                    <FieldError nativeID="err-fullname" message={errors.fullName} />
                  </>
                )}

                {/* Organization name */}
                <Text nativeID="lbl-orgname" style={[styles.label, { color: theme.textPrimary }]}>
                  {COPY.companySignup.orgNameLabel}
                </Text>
                <View
                  style={[
                    styles.inputBox,
                    {
                      backgroundColor: theme.surfaceElevated,
                      borderColor: errors.orgName
                        ? theme.danger
                        : focusedField === 'orgName'
                          ? theme.focusRing
                          : theme.border,
                    },
                  ]}
                >
                  <Ionicons
                    name="business-outline"
                    size={18}
                    color={errors.orgName ? theme.danger : theme.brandBlueInteractiveText}
                    style={styles.leftIcon}
                    accessibilityElementsHidden
                  />
                  <TextInput
                    ref={orgNameRef}
                    style={[styles.input, { color: theme.textPrimary }]}
                    value={orgName}
                    onChangeText={(val) => {
                      setOrgName(val);
                      if (!manualIndustryPick) {
                        const inferred = inferIndustryFromOrgName(val, industryPresets);
                        setAutoMatchedKey(inferred);
                        setSelectedIndustry(inferred || '');
                        if (inferred) {
                          setErrors((p) => ({ ...p, industry: null }));
                        }
                      }
                      onDraftChange({ orgName: val });
                      if (errors.orgName) setErrors((p) => ({ ...p, orgName: null }));
                      onClearServerErrors();
                    }}
                    onFocus={() => setFocusedField('orgName')}
                    onBlur={() => setFocusedField(null)}
                    placeholder={COPY.companySignup.orgNamePlaceholder}
                    placeholderTextColor={theme.textSecondary}
                    autoComplete="organization"
                    textContentType="organizationName"
                    autoCapitalize="words"
                    returnKeyType={googlePrefill ? 'done' : 'next'}
                    onSubmitEditing={() => {
                      if (googlePrefill) {
                        void handleSubmit();
                      } else {
                        emailRef.current?.focus();
                      }
                    }}
                    aria-labelledby="lbl-orgname"
                    aria-describedby={errors.orgName ? 'err-orgname' : undefined}
                  />
                </View>
                <FieldError nativeID="err-orgname" message={errors.orgName} />

                {/* Organization type dropdown (Layer 1 + Layer 2 auto-preselect) */}
                <View style={styles.industryHeaderRow}>
                  <Text nativeID="lbl-industry" style={[styles.label, { color: theme.textPrimary, marginTop: 10, marginBottom: 0 }]}>
                    {COPY.companySignup.industryLabel}
                  </Text>
                  {autoMatchedKey && selectedIndustry === autoMatchedKey && !manualIndustryPick ? (
                    <Text style={[styles.autoHintText, { color: theme.brandBlueInteractiveText }]}>
                      {COPY.companySignup.industryAutoHint}
                    </Text>
                  ) : null}
                </View>

                <Pressable
                  onPress={() =>
                    setIndustryOpen((prev) => {
                      if (prev) setIndustryQuery('');
                      return !prev;
                    })
                  }
                  accessibilityRole="button"
                  accessibilityLabel={COPY.companySignup.industryLabel}
                  accessibilityState={{ expanded: industryOpen }}
                  style={({ pressed }) => [
                    styles.inputBox,
                    {
                      backgroundColor: theme.surfaceElevated,
                      borderColor: errors.industry
                        ? theme.danger
                        : industryOpen
                          ? theme.focusRing
                          : theme.border,
                      opacity: pressed ? 0.88 : 1,
                    },
                    Platform.OS === 'web' && ({ cursor: 'pointer' } as any),
                  ]}
                >
                  <Ionicons
                    name={(selectedPreset?.icon as any) || 'layers-outline'}
                    size={18}
                    color={errors.industry ? theme.danger : theme.brandBlueInteractiveText}
                    style={styles.leftIcon}
                    accessibilityElementsHidden
                  />
                  <Text
                    style={[
                      styles.dropdownTriggerText,
                      { color: selectedPreset ? theme.textPrimary : theme.textSecondary },
                    ]}
                    numberOfLines={1}
                  >
                    {selectedPreset ? selectedPreset.label : COPY.companySignup.industryPlaceholder}
                  </Text>
                  <Ionicons
                    name={industryOpen ? 'chevron-up' : 'chevron-down'}
                    size={18}
                    color={theme.textSecondary}
                    accessibilityElementsHidden
                  />
                </Pressable>
                <FieldError nativeID="err-industry" message={errors.industry} />

                {industryOpen && (() => {
                  const filteredPresets = filterIndustryPresets(industryPresets, industryQuery);
                  return (
                    <View
                      style={[
                        styles.dropdownListCard,
                        {
                          backgroundColor: theme.surface,
                          borderColor: theme.border,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.dropdownSearchRow,
                          {
                            borderBottomColor: theme.divider,
                            backgroundColor: theme.surfaceElevated,
                          },
                        ]}
                      >
                        <Ionicons
                          name="search-outline"
                          size={16}
                          color={theme.textSecondary}
                          style={{ marginRight: 8 }}
                          accessibilityElementsHidden
                        />
                        <TextInput
                          style={[styles.dropdownSearchInput, { color: theme.textPrimary }]}
                          value={industryQuery}
                          onChangeText={setIndustryQuery}
                          placeholder={COPY.companySignup.industrySearchPlaceholder}
                          placeholderTextColor={theme.textSecondary}
                          accessibilityLabel={COPY.companySignup.industrySearchPlaceholder}
                          autoCorrect={false}
                        />
                        {industryQuery.length > 0 && (
                          <TouchableOpacity
                            onPress={() => setIndustryQuery('')}
                            accessibilityRole="button"
                            accessibilityLabel="Clear search"
                            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                          >
                            <Ionicons name="close-circle" size={16} color={theme.textSecondary} />
                          </TouchableOpacity>
                        )}
                      </View>
                      <ScrollView
                        style={styles.dropdownScroll}
                        nestedScrollEnabled
                        keyboardShouldPersistTaps="handled"
                      >
                        {filteredPresets.map((preset, idx) => {
                          const active = selectedIndustry === preset.key;
                          const isLast = idx === filteredPresets.length - 1;
                          return (
                            <TouchableOpacity
                              key={preset.key}
                              style={[
                                styles.dropdownRow,
                                { borderBottomColor: theme.divider },
                                active && { backgroundColor: theme.accentBg },
                                isLast && { borderBottomWidth: 0 },
                              ]}
                              onPress={() => {
                                setManualIndustryPick(true);
                                setAutoMatchedKey(null);
                                setSelectedIndustry(preset.key);
                                setIndustryOpen(false);
                                setIndustryQuery('');
                                if (errors.industry) setErrors((p) => ({ ...p, industry: null }));
                                onClearServerErrors();
                              }}
                              accessibilityRole="button"
                              accessibilityState={{ selected: active }}
                              accessibilityLabel={preset.label}
                            >
                              <Ionicons
                                name={preset.icon as any}
                                size={17}
                                color={active ? theme.brandBlue : theme.textSecondary}
                                style={{ marginRight: 10 }}
                              />
                              <Text
                                style={[
                                  styles.dropdownRowText,
                                  { color: active ? theme.accentText : theme.textPrimary },
                                  active && { fontWeight: '700' },
                                ]}
                                numberOfLines={1}
                              >
                                {preset.label}
                              </Text>
                              {active ? (
                                <Ionicons name="checkmark" size={17} color={theme.brandBlue} />
                              ) : null}
                            </TouchableOpacity>
                          );
                        })}
                      </ScrollView>
                    </View>
                  );
                })()}

                {selectedIndustry === 'other' && (
                  <View
                    style={[
                      styles.inputBox,
                      {
                        backgroundColor: theme.surfaceElevated,
                        borderColor: theme.border,
                        marginTop: 8,
                      },
                    ]}
                  >
                    <Ionicons
                      name="sparkles-outline"
                      size={17}
                      color={theme.brandBlueInteractiveText}
                      style={styles.leftIcon}
                    />
                    <TextInput
                      style={[styles.input, { color: theme.textPrimary }]}
                      value={customIndustry}
                      onChangeText={setCustomIndustry}
                      placeholder={COPY.companySignup.customIndustryPlaceholder}
                      placeholderTextColor={theme.textSecondary}
                      maxLength={60}
                    />
                  </View>
                )}

                {/* Country of operation dropdown (ISO 3166-1 alpha-2) */}
                <Text nativeID="lbl-country" style={[styles.label, { color: theme.textPrimary }]}>
                  {COPY.companySignup.countryLabel}
                </Text>

                <Pressable
                  onPress={() =>
                    setCountryOpen((prev) => {
                      if (prev) setCountryQuery('');
                      return !prev;
                    })
                  }
                  accessibilityRole="button"
                  accessibilityLabel={COPY.companySignup.countryLabel}
                  accessibilityState={{ expanded: countryOpen }}
                  style={({ pressed }) => [
                    styles.inputBox,
                    {
                      backgroundColor: theme.surfaceElevated,
                      borderColor: errors.country
                        ? theme.danger
                        : countryOpen
                          ? theme.focusRing
                          : theme.border,
                      opacity: pressed ? 0.88 : 1,
                    },
                    Platform.OS === 'web' && ({ cursor: 'pointer' } as any),
                  ]}
                >
                  <Ionicons
                    name="globe-outline"
                    size={18}
                    color={errors.country ? theme.danger : theme.brandBlueInteractiveText}
                    style={styles.leftIcon}
                    accessibilityElementsHidden
                  />
                  <Text
                    style={[
                      styles.dropdownTriggerText,
                      { color: selectedCountry ? theme.textPrimary : theme.textSecondary },
                    ]}
                    numberOfLines={1}
                  >
                    {selectedCountry
                      ? `${selectedCountry.flag ? `${selectedCountry.flag} ` : ''}${selectedCountry.name} (${selectedCountry.isoCode})`
                      : COPY.companySignup.countryPlaceholder}
                  </Text>
                  <Ionicons
                    name={countryOpen ? 'chevron-up' : 'chevron-down'}
                    size={18}
                    color={theme.textSecondary}
                    accessibilityElementsHidden
                  />
                </Pressable>
                <FieldError nativeID="err-country" message={errors.country} />

                {countryOpen && (() => {
                  const filteredCountries = filterCountries(countries, countryQuery);
                  return (
                    <View
                      style={[
                        styles.dropdownListCard,
                        {
                          backgroundColor: theme.surface,
                          borderColor: theme.border,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.dropdownSearchRow,
                          {
                            borderBottomColor: theme.divider,
                            backgroundColor: theme.surfaceElevated,
                          },
                        ]}
                      >
                        <Ionicons
                          name="search-outline"
                          size={16}
                          color={theme.textSecondary}
                          style={{ marginRight: 8 }}
                          accessibilityElementsHidden
                        />
                        <TextInput
                          style={[styles.dropdownSearchInput, { color: theme.textPrimary }]}
                          value={countryQuery}
                          onChangeText={setCountryQuery}
                          placeholder={COPY.companySignup.countrySearchPlaceholder}
                          placeholderTextColor={theme.textSecondary}
                          accessibilityLabel={COPY.companySignup.countrySearchPlaceholder}
                          autoCorrect={false}
                        />
                        {countryQuery.length > 0 && (
                          <TouchableOpacity
                            onPress={() => setCountryQuery('')}
                            accessibilityRole="button"
                            accessibilityLabel="Clear country search"
                            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                          >
                            <Ionicons name="close-circle" size={16} color={theme.textSecondary} />
                          </TouchableOpacity>
                        )}
                      </View>
                      <ScrollView
                        style={styles.dropdownScroll}
                        nestedScrollEnabled
                        keyboardShouldPersistTaps="handled"
                      >
                        {filteredCountries.length === 0 ? (
                          <View style={{ padding: 14, alignItems: 'center' }}>
                            <Text style={{ fontSize: 13, color: theme.textSecondary }}>
                              No matching country found
                            </Text>
                          </View>
                        ) : (
                          filteredCountries.map((country, idx) => {
                            const active = selectedCountryCode === country.isoCode;
                            const isLast = idx === filteredCountries.length - 1;
                            return (
                              <TouchableOpacity
                                key={country.isoCode}
                                style={[
                                  styles.dropdownRow,
                                  { borderBottomColor: theme.divider },
                                  active && { backgroundColor: theme.accentBg },
                                  isLast && { borderBottomWidth: 0 },
                                ]}
                                onPress={() => {
                                  setSelectedCountryCode(country.isoCode);
                                  setCountryOpen(false);
                                  setCountryQuery('');
                                  if (errors.country) setErrors((p) => ({ ...p, country: null }));
                                  onClearServerErrors();
                                }}
                                accessibilityRole="button"
                                accessibilityState={{ selected: active }}
                                accessibilityLabel={`${country.name} (${country.isoCode})`}
                              >
                                <Text
                                  style={[
                                    styles.dropdownRowText,
                                    { color: active ? theme.accentText : theme.textPrimary },
                                    active && { fontWeight: '700' },
                                  ]}
                                  numberOfLines={1}
                                >
                                  {country.flag ? `${country.flag}  ` : ''}
                                  {country.name} ({country.isoCode})
                                </Text>
                                {active ? (
                                  <Ionicons name="checkmark" size={17} color={theme.brandBlue} />
                                ) : null}
                              </TouchableOpacity>
                            );
                          })
                        )}
                      </ScrollView>
                    </View>
                  );
                })()}

                {!googlePrefill && (
                  <>
                    {/* Work email */}
                    <Text nativeID="lbl-email" style={[styles.label, { color: theme.textPrimary }]}>
                      {COPY.companySignup.emailLabel}
                    </Text>
                    <View
                      style={[
                        styles.inputBox,
                        {
                          backgroundColor: theme.surfaceElevated,
                          borderColor: effectiveEmailError
                            ? theme.danger
                            : focusedField === 'email'
                              ? theme.focusRing
                              : theme.border,
                        },
                      ]}
                    >
                      <Ionicons
                        name="mail-outline"
                        size={18}
                        color={effectiveEmailError ? theme.danger : theme.brandBlueInteractiveText}
                        style={styles.leftIcon}
                        accessibilityElementsHidden
                      />
                      <TextInput
                        ref={emailRef}
                        style={[styles.input, { color: theme.textPrimary }]}
                        value={email}
                        onChangeText={(val) => {
                          setEmail(val);
                          onDraftChange({ email: val });
                          if (errors.email) setErrors((p) => ({ ...p, email: null }));
                          onClearServerErrors();
                        }}
                        onFocus={() => setFocusedField('email')}
                        onBlur={() => {
                          setFocusedField(null);
                          const eErr = validateEmail(email, COPY.companySignup.emailLabel);
                          if (eErr) {
                            setErrors((p) => ({ ...p, email: eErr }));
                          }
                        }}
                        placeholder={COPY.companySignup.emailPlaceholder}
                        placeholderTextColor={theme.textSecondary}
                        keyboardType="email-address"
                        inputMode="email"
                        autoCapitalize="none"
                        autoCorrect={false}
                        autoComplete="email"
                        textContentType="emailAddress"
                        returnKeyType="next"
                        onSubmitEditing={() => passwordRef.current?.focus()}
                        aria-labelledby="lbl-email"
                        aria-describedby={effectiveEmailError ? 'err-email' : undefined}
                      />
                    </View>
                    <FieldError nativeID="err-email" message={effectiveEmailError} />
                    {emailExistsError ? (
                      <TouchableOpacity
                        style={styles.inlineSignInBtn}
                        onPress={() => onSignInPress(email.trim())}
                        accessibilityRole="link"
                        accessibilityLabel={COPY.companySignup.emailExistsAction}
                      >
                        <Text style={[styles.inlineSignInText, { color: theme.brandBlueInteractiveText }]}>
                          {COPY.companySignup.emailExistsAction}
                        </Text>
                      </TouchableOpacity>
                    ) : null}

                    {/* 6. Password + accessible show/hide + shared policy checklist */}
                    <Text nativeID="lbl-password" style={[styles.label, { color: theme.textPrimary }]}>
                      {COPY.companySignup.passwordLabel}
                    </Text>
                    <View
                      style={[
                        styles.inputBox,
                        {
                          backgroundColor: theme.surfaceElevated,
                          borderColor: errors.password
                            ? theme.danger
                            : focusedField === 'password'
                              ? theme.focusRing
                              : theme.border,
                        },
                      ]}
                    >
                      <Ionicons
                        name="lock-closed-outline"
                        size={18}
                        color={errors.password ? theme.danger : theme.brandBlueInteractiveText}
                        style={styles.leftIcon}
                        accessibilityElementsHidden
                      />
                      <TextInput
                        ref={passwordRef}
                        style={[styles.input, { color: theme.textPrimary }]}
                        value={password}
                        onChangeText={(val) => {
                          setPassword(val);
                          if (errors.password) setErrors((p) => ({ ...p, password: null }));
                          onClearServerErrors();
                        }}
                        onFocus={() => setFocusedField('password')}
                        onBlur={() => setFocusedField(null)}
                        placeholder={COPY.companySignup.passwordPlaceholder}
                        placeholderTextColor={theme.textSecondary}
                        secureTextEntry={!showPassword}
                        autoComplete="new-password"
                        textContentType="newPassword"
                        autoCapitalize="none"
                        returnKeyType="done"
                        onSubmitEditing={() => void handleSubmit()}
                        aria-labelledby="lbl-password"
                        aria-describedby={errors.password ? 'err-password' : undefined}
                      />
                      <Pressable
                        onPress={() => {
                          setShowPassword((s) => !s);
                          requestAnimationFrame(() => passwordRef.current?.focus());
                        }}
                        {...(Platform.OS === 'web'
                          ? ({ onMouseDown: (e: any) => e.preventDefault() } as any)
                          : {})}
                        style={styles.eyeToggleBtn}
                        accessibilityRole="button"
                        accessibilityLabel={
                          showPassword
                            ? COPY.companySignup.hidePasswordA11y
                            : COPY.companySignup.showPasswordA11y
                        }
                        hitSlop={6}
                      >
                        <Ionicons
                          name={showPassword ? 'eye-off-outline' : 'eye-outline'}
                          size={20}
                          color={theme.textSecondary}
                          accessibilityElementsHidden
                        />
                      </Pressable>
                    </View>
                    <FieldError nativeID="err-password" message={errors.password} />

                    {/* Live requirement checklist sourced from shared passwordPolicy module */}
                    <View style={styles.checklistWrap} accessibilityLabel="Password requirements">
                      {passwordRules.map((rule) => (
                        <View key={rule.id} style={styles.ruleRow}>
                          <Ionicons
                            name={rule.met ? 'checkmark-circle' : 'ellipse-outline'}
                            size={15}
                            color={rule.met ? theme.brandBlueInteractiveText : theme.textSecondary}
                            accessibilityElementsHidden
                          />
                          <Text
                            style={[
                              styles.ruleText,
                              {
                                color: rule.met ? theme.textPrimary : theme.textSecondary,
                                fontWeight: rule.met ? '600' : '400',
                              },
                            ]}
                          >
                            {rule.label}
                          </Text>
                        </View>
                      ))}
                    </View>
                  </>
                )}

                {/* Non-blocking server / network banner above primary CTA */}
                {serverError ? (
                  <View style={{ marginTop: 12 }}>
                    <FormErrorBanner message={serverError} />
                  </View>
                ) : null}

                {/* 7. Primary button (stays enabled when invalid; disabled only while submitting) */}
                <Pressable
                  disabled={loading}
                  onPress={() => void handleSubmit()}
                  accessibilityRole="button"
                  accessibilityState={{ busy: loading }}
                  accessibilityLabel={
                    googlePrefill ? COPY.companySignup.submitGoogleBtn : COPY.companySignup.submitBtn
                  }
                  style={({ pressed }) => [
                    styles.submitBtn,
                    {
                      backgroundColor: theme.brandBlue,
                      opacity: loading ? 0.7 : pressed ? 0.9 : 1,
                    },
                  ]}
                >
                  {loading ? (
                    <ActivityIndicator color={theme.textInverse} />
                  ) : (
                    <Text style={[styles.submitBtnText, { color: theme.textInverse }]}>
                      {googlePrefill ? COPY.companySignup.submitGoogleBtn : COPY.companySignup.submitBtn}
                    </Text>
                  )}
                </Pressable>

                {/* 8. Terms & Privacy Policy */}
                <View style={styles.termsRow}>
                  <Text style={[styles.termsText, { color: theme.textSecondary }]}>
                    {COPY.companySignup.termsPrefix}{' '}
                    <Text
                      style={[styles.termsLink, { color: theme.brandBlueInteractiveText }]}
                      accessibilityRole="link"
                      onPress={() => setLegalDoc('TERMS')}
                    >
                      {COPY.companySignup.termsLink}
                    </Text>{' '}
                    {COPY.companySignup.termsJoin}{' '}
                    <Text
                      style={[styles.termsLink, { color: theme.brandBlueInteractiveText }]}
                      accessibilityRole="link"
                      onPress={() => setLegalDoc('PRIVACY')}
                    >
                      {COPY.companySignup.privacyLink}
                    </Text>
                  </Text>
                </View>
              </View>

              {/* 9. Footer Sign in link */}
              <View style={styles.footerRow}>
                <Text style={[styles.footerPrompt, { color: theme.textSecondary }]}>
                  {COPY.companySignup.footerPrompt}{' '}
                </Text>
                <TouchableOpacity
                  style={styles.footerLinkBtn}
                  onPress={() => onSignInPress(email.trim())}
                  accessibilityRole="link"
                  accessibilityLabel={COPY.companySignup.footerSignIn}
                >
                  <Text style={[styles.footerLinkText, { color: theme.brandBlueInteractiveText }]}>
                    {COPY.companySignup.footerSignIn}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          </ScrollView>
        </View>
      </KeyboardSafeView>

      {/* Terms / Privacy Policy Viewer Modal */}
      <Modal
        visible={legalDoc !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setLegalDoc(null)}
      >
        <Pressable style={styles.modalBackdrop} onPress={() => setLegalDoc(null)}>
          <Pressable
            style={[styles.modalCard, { backgroundColor: theme.surface, borderColor: theme.border }]}
            onPress={() => { }}
          >
            <View style={styles.modalHeader}>
              <Text style={[styles.modalTitle, { color: theme.textPrimary }]}>
                {legalDoc === 'TERMS' ? COPY.companySignup.termsLink : COPY.companySignup.privacyLink}
              </Text>
              <TouchableOpacity
                onPress={() => setLegalDoc(null)}
                style={[styles.modalCloseBtn, { backgroundColor: theme.surfaceMuted }]}
                accessibilityRole="button"
                accessibilityLabel="Close dialog"
              >
                <Ionicons name="close" size={20} color={theme.textPrimary} />
              </TouchableOpacity>
            </View>
            <Text style={[styles.modalBody, { color: theme.textSecondary }]}>
              {legalDoc === 'TERMS'
                ? 'Rota provides multi-tenant workforce scheduling for your organization. Organization data, departments, team rosters, and shifts remain tenant-isolated to your workspace.'
                : 'We protect your credentials using cryptographic password hashing and encrypted transit. Your team roster and schedule data belong strictly to your organization.'}
            </Text>
            <TouchableOpacity
              style={[styles.modalBtn, { backgroundColor: theme.brandBlue }]}
              onPress={() => {
                const url =
                  legalDoc === 'TERMS' ? PUBLIC_LEGAL_LINKS.termsUrl : PUBLIC_LEGAL_LINKS.privacyUrl;
                void Linking.openURL(url).catch(() => { });
                setLegalDoc(null);
              }}
            >
              <Text style={[styles.modalBtnText, { color: theme.textInverse }]}>
                Open full policy
              </Text>
            </TouchableOpacity>
          </Pressable>
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1 },
  srOnly: { position: 'absolute', width: 1, height: 1, opacity: 0 },
  outerWrap: { flex: 1 },
  column: { width: '100%', maxWidth: 480, alignSelf: 'center' },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 8,
    marginBottom: 8,
  },
  backBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 12,
  },
  backBtnText: { fontSize: 14, fontWeight: '700' },
  stepText: { fontSize: 13, fontWeight: '600' },
  progressRow: { flexDirection: 'row', gap: 6, marginBottom: 12 },
  progressSegment: { flex: 1, height: 4, borderRadius: 2 },
  scrollArea: { flex: 1 },
  scrollContent: { paddingTop: 6, paddingBottom: 36 },
  brandBlock: { alignItems: 'center', marginBottom: 18 },
  brandTile: {
    width: 48,
    height: 48,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 10,
  },
  headline: {
    fontSize: 22,
    fontWeight: '600',
    textAlign: 'center',
    marginBottom: 8,
  },
  trialBadge: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  trialBadgeText: { fontSize: 12, fontWeight: '600' },
  badgeSkeleton: { width: 168, height: 26, borderRadius: 999 },
  googleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 48,
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 14,
  },
  googleBtnText: { fontSize: 15, fontWeight: '600' },
  oauthTag: {
    marginLeft: 8,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  oauthTagText: { fontSize: 10, fontWeight: '700' },
  dividerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginVertical: 14,
    gap: 10,
  },
  dividerLine: { flex: 1, height: 1 },
  dividerText: { fontSize: 12, fontWeight: '500' },
  formCard: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 16,
  },
  googleBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: 10,
  },
  googleBannerText: { flex: 1, fontSize: 12, fontWeight: '600', lineHeight: 17 },
  label: { fontSize: 13, fontWeight: '600', marginTop: 10, marginBottom: 6 },
  inputBox: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: 12,
    paddingLeft: 12,
    paddingRight: 8,
    minHeight: 48,
  },
  leftIcon: { marginRight: 10 },
  input: {
    flex: 1,
    minHeight: 44,
    fontSize: 15,
    paddingVertical: 8,
  },
  eyeToggleBtn: {
    minWidth: 44,
    minHeight: 44,
    justifyContent: 'center',
    alignItems: 'center',
  },
  inlineSignInBtn: {
    alignSelf: 'flex-start',
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 2,
  },
  inlineSignInText: { fontSize: 13, fontWeight: '700' },
  checklistWrap: { gap: 6, marginTop: 8 },
  ruleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  ruleText: { fontSize: 12 },
  submitBtn: {
    minHeight: 50,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 16,
    paddingHorizontal: 16,
  },
  submitBtnText: { fontSize: 15, fontWeight: '600' },
  termsRow: { marginTop: 12, alignItems: 'center' },
  termsText: { fontSize: 12, textAlign: 'center', lineHeight: 18 },
  termsLink: { fontWeight: '700', textDecorationLine: 'underline' },
  footerRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 12,
    minHeight: 44,
  },
  footerPrompt: { fontSize: 14 },
  footerLinkBtn: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 4 },
  footerLinkText: { fontSize: 14, fontWeight: '700' },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.5)',
    justifyContent: 'center',
    paddingHorizontal: 18,
  },
  modalCard: {
    maxWidth: 460,
    width: '100%',
    alignSelf: 'center',
    borderRadius: 18,
    borderWidth: 1,
    padding: 18,
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 10,
  },
  modalTitle: { fontSize: 17, fontWeight: '700' },
  modalCloseBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    justifyContent: 'center',
    alignItems: 'center',
  },
  modalBody: { fontSize: 14, lineHeight: 20, marginBottom: 14 },
  modalBtn: {
    minHeight: 46,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  modalBtnText: { fontSize: 14, fontWeight: '600' },
  industryHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 6,
  },
  autoHintText: {
    fontSize: 11,
    fontWeight: '600',
    marginTop: 10,
  },
  dropdownTriggerText: {
    flex: 1,
    fontSize: 15,
    paddingVertical: 10,
    marginRight: 8,
  },
  dropdownListCard: {
    marginTop: 6,
    borderRadius: 12,
    borderWidth: 1,
    overflow: 'hidden',
  },
  dropdownSearchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    minHeight: 42,
    borderBottomWidth: 1,
  },
  dropdownSearchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 8,
  },
  dropdownScroll: {
    maxHeight: 220,
  },
  dropdownRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 44,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  dropdownRowText: {
    flex: 1,
    fontSize: 14,
    fontWeight: '500',
    marginRight: 8,
  },
});
