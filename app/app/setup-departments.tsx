import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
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
import { useAppTheme } from '../constants/theme';
import { COPY } from '../constants/copy';
import {
  DEPARTMENT_LABEL_PRESETS,
} from '../constants/plans';
import { isActiveOrgManager, useAuthStore } from '../store/auth';
import { resolveDepartmentLabel, useScheduleStore } from '../store/schedule';
import { findIndustryPreset, inferIndustryFromOrgName, useIndustryPresets } from '../utils/industryPresets';
import {
  fetchAdminRegions,
  fetchCitySuggestions,
  type AdminRegionOption,
  type CitySuggestionOption,
} from '../utils/geo';
import { FieldError } from '../components/FieldError';
import { KeyboardSafeView } from '../components/KeyboardSafeView';
import { useResponsiveLayout } from '../utils/responsive';

export default function SetupDepartmentsScreen() {
  const router = useRouter();
  const theme = useAppTheme();
  const layout = useResponsiveLayout();
  const { user, accessToken, setOrgOnboardingStep } = useAuthStore();
  const {
    teamId,
    companyName,
    departmentLabelByOrg,
    industryByOrg,
    countryByOrg,
    setOrganizationDepartmentLabel,
    addDepartmentsBatch,
    addOrgRolesBatch,
  } = useScheduleStore();
  const industryPresets = useIndustryPresets();

  const activeOrgId = (user?.teamId || '').trim();
  const isAuthenticatedUser = Boolean(user && accessToken && !accessToken.startsWith('demo_'));
  const hasManagerAccess = !isAuthenticatedUser || isActiveOrgManager(user, activeOrgId);
  const currentOrgId = activeOrgId || (!user ? teamId : '') || 'org-local';
  const activeLabel = resolveDepartmentLabel(departmentLabelByOrg, currentOrgId);
  const activeCategory = activeLabel.plural;
  const orgCountry = countryByOrg[currentOrgId];
  const currentIndustryKey =
    industryByOrg[currentOrgId]?.industry ||
    inferIndustryFromOrgName(companyName, industryPresets) ||
    'other';
  const activeIndustryPreset = useMemo(
    () => findIndustryPreset(currentIndustryKey, industryPresets),
    [currentIndustryKey, industryPresets]
  );

  const [inputValue, setInputValue] = useState('');
  const [addedByCategory, setAddedByCategory] = useState<Record<string, string[]>>({});
  const addedNames = addedByCategory[activeCategory] || [];
  const totalAddedItemsCount = useMemo(
    () => Object.values(addedByCategory).reduce((sum, list) => sum + list.length, 0),
    [addedByCategory]
  );
  const [inputError, setInputError] = useState<string | null>(null);
  const [roleInput, setRoleInput] = useState('');
  const [addedRoles, setAddedRoles] = useState<string[]>([]);
  const [roleError, setRoleError] = useState<string | null>(null);
  const [geoSearch, setGeoSearch] = useState('');
  const [regionOptions, setRegionOptions] = useState<AdminRegionOption[]>([]);
  const [cityOptions, setCityOptions] = useState<CitySuggestionOption[]>([]);
  const [cityPage, setCityPage] = useState(1);
  const [cityHasMore, setCityHasMore] = useState(false);
  const [geoLoading, setGeoLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  const roleInputRef = useRef<React.ComponentRef<typeof TextInput>>(null);

  const isLocationsTab = activeCategory === 'Locations';
  const isBranchesTab = activeCategory === 'Branches';
  const isGeoCategory = (isLocationsTab || isBranchesTab) && Boolean(orgCountry?.countryCode);
  const selectedRegionNames = addedByCategory.Locations || [];
  const selectedRegionNamesKey = selectedRegionNames.join('|');

  // Load administrative regions lazily once when country & Locations/Branches geo mode is needed
  useEffect(() => {
    if (!orgCountry?.countryCode || !isLocationsTab) return;
    let active = true;
    setGeoLoading(true);
    void fetchAdminRegions(orgCountry.countryCode)
      .then((list) => {
        if (active) setRegionOptions(list);
      })
      .finally(() => {
        if (active) setGeoLoading(false);
      });
    return () => {
      active = false;
    };
  }, [orgCountry?.countryCode, isLocationsTab]);

  // Reset geo search/page when switching category tabs
  useEffect(() => {
    setGeoSearch('');
    setCityPage(1);
  }, [activeCategory]);

  // Fetch paginated, server-filtered cities when on Branches tab
  useEffect(() => {
    if (!orgCountry?.countryCode || !isBranchesTab) return;
    let active = true;
    setGeoLoading(true);
    void fetchCitySuggestions({
      countryCode: orgCountry.countryCode,
      regionNames: selectedRegionNames,
      query: geoSearch,
      page: cityPage,
      limit: 18,
    })
      .then((res) => {
        if (!active) return;
        setCityOptions((prev) => (cityPage === 1 ? res.cities : [...prev, ...res.cities]));
        setCityHasMore(res.hasMore);
      })
      .finally(() => {
        if (active) setGeoLoading(false);
      });
    return () => {
      active = false;
    };
  }, [orgCountry?.countryCode, isBranchesTab, selectedRegionNamesKey, geoSearch, cityPage]);

  const remainingSuggestions = useMemo(() => {
    const addedLower = new Set(addedNames.map((n) => n.toLowerCase()));
    if (isLocationsTab && orgCountry?.countryCode) {
      const q = geoSearch.trim().toLowerCase();
      const filtered = q
        ? regionOptions.filter(
            (r) => r.name.toLowerCase().includes(q) || r.code.toLowerCase() === q
          )
        : regionOptions;
      return filtered
        .map((r) => r.name)
        .filter((name) => !addedLower.has(name.toLowerCase()))
        .slice(0, 18);
    }
    if (isBranchesTab && orgCountry?.countryCode) {
      return cityOptions
        .map((c) => c.name)
        .filter((name, idx, arr) => !addedLower.has(name.toLowerCase()) && arr.indexOf(name) === idx);
    }
    return activeIndustryPreset.suggestedDepartments.filter(
      (s) => !addedLower.has(s.toLowerCase())
    );
  }, [
    addedNames,
    activeIndustryPreset,
    isLocationsTab,
    isBranchesTab,
    orgCountry?.countryCode,
    geoSearch,
    regionOptions,
    cityOptions,
  ]);

  const remainingRoleSuggestions = useMemo(() => {
    const addedLower = new Set(addedRoles.map((r) => r.toLowerCase()));
    return activeIndustryPreset.suggestedRoles.filter(
      (s) => !addedLower.has(s.toLowerCase())
    );
  }, [addedRoles, activeIndustryPreset]);

  const handleSelectLabelPreset = (preset: { singular: string; plural: string }) => {
    setOrganizationDepartmentLabel(preset);
  };

  const handleLabelKeyDown = (currentIdx: number, e: any) => {
    const key = e?.nativeEvent?.key || e?.key;
    if (key === 'ArrowRight' || key === 'ArrowDown') {
      e?.preventDefault?.();
      const next = DEPARTMENT_LABEL_PRESETS[(currentIdx + 1) % DEPARTMENT_LABEL_PRESETS.length];
      handleSelectLabelPreset(next);
    } else if (key === 'ArrowLeft' || key === 'ArrowUp') {
      e?.preventDefault?.();
      const prev =
        DEPARTMENT_LABEL_PRESETS[
          (currentIdx - 1 + DEPARTMENT_LABEL_PRESETS.length) % DEPARTMENT_LABEL_PRESETS.length
        ];
      handleSelectLabelPreset(prev);
    }
  };

  const handleAddName = (rawName?: string) => {
    const candidate = (rawName ?? inputValue).trim();
    if (!candidate) {
      setInputError(COPY.setupDepartments.errEmpty);
      inputRef.current?.focus();
      return;
    }
    if (candidate.length > 40) {
      setInputError(COPY.setupDepartments.errMaxLength);
      inputRef.current?.focus();
      return;
    }
    if (addedNames.some((n) => n.toLowerCase() === candidate.toLowerCase())) {
      setInputError(COPY.setupDepartments.errDuplicate);
      inputRef.current?.focus();
      return;
    }

    setAddedByCategory((prev) => ({
      ...prev,
      [activeCategory]: [...(prev[activeCategory] || []), candidate],
    }));
    if (rawName === undefined) {
      setInputValue('');
    }
    setInputError(null);
  };

  const handleRemove = (target: string) => {
    setAddedByCategory((prev) => ({
      ...prev,
      [activeCategory]: (prev[activeCategory] || []).filter((item) => item !== target),
    }));
  };

  const handleAddRole = (rawRole?: string) => {
    const candidate = (rawRole ?? roleInput).trim();
    if (!candidate) {
      setRoleError(COPY.setupDepartments.errEmpty);
      roleInputRef.current?.focus();
      return;
    }
    if (candidate.length > 40) {
      setRoleError(COPY.setupDepartments.errMaxLength);
      roleInputRef.current?.focus();
      return;
    }
    if (addedRoles.some((r) => r.toLowerCase() === candidate.toLowerCase())) {
      setRoleError(COPY.setupDepartments.errDuplicate);
      roleInputRef.current?.focus();
      return;
    }
    setAddedRoles((prev) => [...prev, candidate]);
    if (rawRole === undefined) {
      setRoleInput('');
    }
    setRoleError(null);
  };

  const handleRemoveRole = (target: string) => {
    setAddedRoles((prev) => prev.filter((item) => item !== target));
  };

  const handleFinish = async () => {
    if ((totalAddedItemsCount === 0 && addedRoles.length === 0) || saving) return;
    setSaving(true);
    try {
      for (const [cat, list] of Object.entries(addedByCategory)) {
        if (list.length > 0) {
          await addDepartmentsBatch(list, accessToken || undefined, cat);
        }
      }
      if (addedRoles.length > 0) {
        addOrgRolesBatch(addedRoles);
      }
      await setOrgOnboardingStep(currentOrgId, 'COMPLETE');
      router.replace('/(tabs)');
    } finally {
      setSaving(false);
    }
  };

  const handleSkip = async () => {
    if (saving) return;
    await setOrgOnboardingStep(currentOrgId, 'COMPLETE');
    router.replace('/(tabs)');
  };

  const handleBack = () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(tabs)');
    }
  };

  const horizontalPad = layout.width <= 340 ? 14 : layout.horizontalPadding;

  if (!hasManagerAccess) {
    return (
      <SafeAreaView
        style={[styles.safeArea, { backgroundColor: theme.bg }]}
        edges={['top', 'bottom', 'left', 'right']}
      >
        <View style={{ flex: 1, justifyContent: 'center', padding: 24, gap: 12 }}>
          <Text style={{ fontSize: 18, fontWeight: '800', color: theme.textPrimary }}>
            Manager or Owner Access Required
          </Text>
          <Text style={{ fontSize: 14, color: theme.textSecondary, lineHeight: 20 }}>
            Only an active Owner or Manager of the selected organisation can configure departments or roles.
          </Text>
          <TouchableOpacity
            style={{
              alignSelf: 'flex-start',
              backgroundColor: theme.brandBlue,
              paddingHorizontal: 16,
              paddingVertical: 10,
              borderRadius: 10,
            }}
            onPress={() => router.back()}
          >
            <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>Go Back</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView
      style={[styles.safeArea, { backgroundColor: theme.bg }]}
      edges={['top', 'bottom', 'left', 'right']}
    >
      <KeyboardSafeView>
        <View style={[styles.outerWrap, { paddingHorizontal: horizontalPad }]}>
          {/* 1. Header + 2-segment progress bar (both filled) */}
          <View style={styles.column}>
            <View style={styles.headerRow}>
              <TouchableOpacity
                style={[styles.backBtn, { backgroundColor: theme.surfaceMuted }]}
                onPress={handleBack}
                accessibilityRole="button"
                accessibilityLabel={COPY.setupDepartments.backLabel}
                hitSlop={8}
              >
                <Ionicons
                  name="arrow-back"
                  size={18}
                  color={theme.brandBlueInteractiveText}
                  accessibilityElementsHidden
                />
                <Text style={[styles.backBtnText, { color: theme.brandBlueInteractiveText }]}>
                  {COPY.setupDepartments.backLabel}
                </Text>
              </TouchableOpacity>
              <Text style={[styles.stepText, { color: theme.textSecondary }]}>
                {COPY.setupDepartments.stepIndicator}
              </Text>
            </View>

            <View style={styles.progressRow} accessibilityElementsHidden>
              <View style={[styles.progressSegment, { backgroundColor: theme.brandBlue }]} />
              <View style={[styles.progressSegment, { backgroundColor: theme.brandBlue }]} />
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
              {/* 2. Brand block with sitemap icon & dynamic label title */}
              <View style={styles.brandBlock}>
                <View
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  style={[styles.brandTile, { backgroundColor: theme.brandBlue }]}
                >
                  <Ionicons name="git-network-outline" size={24} color={theme.textInverse} />
                </View>
                <Text style={[styles.headline, { color: theme.textPrimary }]}>
                  {COPY.setupDepartments.title(activeLabel.singular)}
                </Text>
                <Text style={[styles.subtext, { color: theme.textSecondary }]}>
                  {COPY.setupDepartments.subtitle(activeLabel.plural)}
                </Text>
              </View>

              {/* 3. Label picker card */}
              <View
                style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border }]}
              >
                <Text style={[styles.cardQuestion, { color: theme.textPrimary }]}>
                  {COPY.setupDepartments.labelQuestion}
                </Text>
                <View
                  accessibilityRole="radiogroup"
                  accessibilityLabel={COPY.setupDepartments.labelQuestion}
                  style={styles.labelChipWrap}
                >
                  {DEPARTMENT_LABEL_PRESETS.map((preset, idx) => {
                    const selected = activeLabel.plural === preset.plural;
                    const webKeyProp =
                      Platform.OS === 'web'
                        ? ({ onKeyDown: (e: any) => handleLabelKeyDown(idx, e) } as any)
                        : {};
                    return (
                      <Pressable
                        key={preset.plural}
                        onPress={() => handleSelectLabelPreset(preset)}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected }}
                        accessibilityLabel={preset.plural}
                        {...webKeyProp}
                        style={[
                          styles.labelChip,
                          {
                            backgroundColor: selected ? theme.brandBlue : theme.surfaceMuted,
                            borderColor: selected ? theme.brandBlue : theme.border,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.labelChipText,
                            { color: selected ? theme.textInverse : theme.textPrimary },
                          ]}
                        >
                          {preset.plural}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              {/* 4. Add input + Add button + Quick add */}
              <View
                style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border }]}
              >
                <Text nativeID="lbl-dept-name" style={[styles.cardQuestion, { color: theme.textPrimary }]}>
                  {COPY.setupDepartments.inputLabel(activeLabel.singular)}
                </Text>

                <View style={styles.addRow}>
                  <TextInput
                    ref={inputRef}
                    style={[
                      styles.nameInput,
                      {
                        backgroundColor: theme.surfaceElevated,
                        borderColor: inputError ? theme.danger : theme.border,
                        color: theme.textPrimary,
                      },
                    ]}
                    value={inputValue}
                    onChangeText={(val) => {
                      setInputValue(val);
                      if (inputError) setInputError(null);
                    }}
                    placeholder={COPY.setupDepartments.inputPlaceholder(activeLabel.singular)}
                    placeholderTextColor={theme.textSecondary}
                    maxLength={40}
                    returnKeyType="done"
                    onSubmitEditing={() => handleAddName()}
                    aria-labelledby="lbl-dept-name"
                    aria-describedby={inputError ? 'err-dept-name' : undefined}
                  />
                  <TouchableOpacity
                    style={[styles.addBtn, { backgroundColor: theme.brandBlue }]}
                    onPress={() => handleAddName()}
                    accessibilityRole="button"
                    accessibilityLabel={COPY.setupDepartments.addBtn}
                  >
                    <Text style={[styles.addBtnText, { color: theme.textInverse }]}>
                      {COPY.setupDepartments.addBtn}
                    </Text>
                  </TouchableOpacity>
                </View>
                <FieldError nativeID="err-dept-name" message={inputError} />

                {/* 5. Config-backed Quick add suggestions (industry OR country-aware regions/cities) */}
                {(remainingSuggestions.length > 0 || isGeoCategory) && (
                  <View style={styles.quickAddBlock}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                      <Text style={[styles.quickAddTitle, { color: theme.textSecondary, marginBottom: 0 }]}>
                        {COPY.setupDepartments.quickAddTitle}
                      </Text>
                      {isGeoCategory && orgCountry?.countryName ? (
                        <Text style={{ fontSize: 11, fontWeight: '600', color: theme.brandBlueInteractiveText }}>
                          {orgCountry.countryName}
                          {isBranchesTab && selectedRegionNames.length > 0
                            ? ` • ${selectedRegionNames[0]}`
                            : ''}
                        </Text>
                      ) : null}
                    </View>

                    {isGeoCategory && (
                      <View
                        style={{
                          flexDirection: 'row',
                          alignItems: 'center',
                          borderWidth: 1,
                          borderColor: theme.border,
                          backgroundColor: theme.surfaceElevated,
                          borderRadius: 10,
                          paddingHorizontal: 10,
                          marginBottom: 8,
                          minHeight: 40,
                        }}
                      >
                        <Ionicons
                          name="search-outline"
                          size={15}
                          color={theme.textSecondary}
                          style={{ marginRight: 6 }}
                        />
                        <TextInput
                          style={{ flex: 1, fontSize: 13.5, color: theme.textPrimary, paddingVertical: 6 }}
                          value={geoSearch}
                          onChangeText={(val) => {
                            setGeoSearch(val);
                            setCityPage(1);
                          }}
                          placeholder={
                            isLocationsTab
                              ? COPY.setupDepartments.geoSearchLocationsPlaceholder
                              : COPY.setupDepartments.geoSearchCitiesPlaceholder
                          }
                          placeholderTextColor={theme.textSecondary}
                          accessibilityLabel={
                            isLocationsTab
                              ? COPY.setupDepartments.geoSearchLocationsPlaceholder
                              : COPY.setupDepartments.geoSearchCitiesPlaceholder
                          }
                          autoCorrect={false}
                        />
                      </View>
                    )}

                    {geoLoading && remainingSuggestions.length === 0 ? (
                      <ActivityIndicator size="small" color={theme.brandBlue} style={{ marginVertical: 8 }} />
                    ) : remainingSuggestions.length === 0 ? (
                      <Text style={{ fontSize: 12, color: theme.textSecondary }}>
                        {COPY.setupDepartments.geoManualHint}
                      </Text>
                    ) : (
                      <View style={styles.quickAddRow}>
                        {remainingSuggestions.map((suggestion) => (
                          <TouchableOpacity
                            key={suggestion}
                            style={[
                              styles.quickChip,
                              { backgroundColor: theme.surfaceMuted, borderColor: theme.border },
                            ]}
                            onPress={() => handleAddName(suggestion)}
                            accessibilityRole="button"
                            accessibilityLabel={`Add ${suggestion}`}
                          >
                            <Ionicons
                              name="add"
                              size={14}
                              color={theme.brandBlueInteractiveText}
                              accessibilityElementsHidden
                            />
                            <Text
                              style={[styles.quickChipText, { color: theme.brandBlueInteractiveText }]}
                            >
                              {suggestion}
                            </Text>
                          </TouchableOpacity>
                        ))}
                      </View>
                    )}

                    {isBranchesTab && cityHasMore && !geoLoading && (
                      <TouchableOpacity
                        style={{ marginTop: 8, alignSelf: 'flex-start', paddingVertical: 6, paddingHorizontal: 10 }}
                        onPress={() => setCityPage((p) => p + 1)}
                        accessibilityRole="button"
                        accessibilityLabel={COPY.setupDepartments.loadMoreCities}
                      >
                        <Text style={{ fontSize: 12, fontWeight: '700', color: theme.brandBlueInteractiveText }}>
                          {COPY.setupDepartments.loadMoreCities}
                        </Text>
                      </TouchableOpacity>
                    )}
                  </View>
                )}
              </View>

              {/* 5b. Optional Roles / Job Titles card */}
              <View
                style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border }]}
              >
                <Text nativeID="lbl-role-name" style={[styles.cardQuestion, { color: theme.textPrimary }]}>
                  {COPY.setupDepartments.rolesOptionalTitle}
                </Text>

                <View style={styles.addRow}>
                  <TextInput
                    ref={roleInputRef}
                    style={[
                      styles.nameInput,
                      {
                        backgroundColor: theme.surfaceElevated,
                        borderColor: roleError ? theme.danger : theme.border,
                        color: theme.textPrimary,
                      },
                    ]}
                    value={roleInput}
                    onChangeText={(val) => {
                      setRoleInput(val);
                      if (roleError) setRoleError(null);
                    }}
                    placeholder={COPY.setupDepartments.rolesOptionalPlaceholder}
                    placeholderTextColor={theme.textSecondary}
                    maxLength={40}
                    returnKeyType="done"
                    onSubmitEditing={() => handleAddRole()}
                    aria-labelledby="lbl-role-name"
                  />
                  <TouchableOpacity
                    style={[styles.addBtn, { backgroundColor: theme.brandBlue }]}
                    onPress={() => handleAddRole()}
                    accessibilityRole="button"
                    accessibilityLabel="Add role"
                  >
                    <Text style={[styles.addBtnText, { color: theme.textInverse }]}>
                      {COPY.setupDepartments.addBtn}
                    </Text>
                  </TouchableOpacity>
                </View>
                <FieldError message={roleError} />

                {remainingRoleSuggestions.length > 0 && (
                  <View style={styles.quickAddBlock}>
                    <Text style={[styles.quickAddTitle, { color: theme.textSecondary }]}>
                      {COPY.setupDepartments.rolesQuickTitle}
                    </Text>
                    <View style={styles.quickAddRow}>
                      {remainingRoleSuggestions.map((roleSuggestion) => (
                        <TouchableOpacity
                          key={roleSuggestion}
                          style={[
                            styles.quickChip,
                            { backgroundColor: theme.surfaceMuted, borderColor: theme.border },
                          ]}
                          onPress={() => handleAddRole(roleSuggestion)}
                          accessibilityRole="button"
                          accessibilityLabel={`Add role ${roleSuggestion}`}
                        >
                          <Ionicons
                            name="add"
                            size={14}
                            color={theme.brandBlueInteractiveText}
                            accessibilityElementsHidden
                          />
                          <Text
                            style={[styles.quickChipText, { color: theme.brandBlueInteractiveText }]}
                          >
                            {roleSuggestion}
                          </Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  </View>
                )}

                {addedRoles.length > 0 && (
                  <View style={{ marginTop: 12, gap: 8 }}>
                    <Text style={[styles.quickAddTitle, { color: theme.textPrimary, marginBottom: 2 }]}>
                      Added roles ({addedRoles.length})
                    </Text>
                    {addedRoles.map((roleName) => (
                      <View
                        key={roleName}
                        style={[
                          styles.addedRow,
                          { backgroundColor: theme.surfaceElevated, borderColor: theme.border },
                        ]}
                      >
                        <View
                          accessibilityElementsHidden
                          style={[styles.itemIconTile, { backgroundColor: theme.iconTileBg }]}
                        >
                          <Ionicons name="id-card-outline" size={17} color={theme.iconTileColor} />
                        </View>
                        <Text style={[styles.itemName, { color: theme.textPrimary }]} numberOfLines={1}>
                          {roleName}
                        </Text>
                        <TouchableOpacity
                          style={[styles.removeBtn, { backgroundColor: theme.dangerBg }]}
                          onPress={() => handleRemoveRole(roleName)}
                          accessibilityRole="button"
                          accessibilityLabel={COPY.setupDepartments.removeA11y(roleName)}
                        >
                          <Ionicons name="close" size={17} color={theme.danger} accessibilityElementsHidden />
                        </TouchableOpacity>
                      </View>
                    ))}
                  </View>
                )}
              </View>

              {/* 6. Added (n) list */}
              <View style={styles.addedSection}>
                <Text style={[styles.addedHeading, { color: theme.textPrimary }]}>
                  {COPY.setupDepartments.addedTitle(addedNames.length)}
                </Text>

                {addedNames.length === 0 ? (
                  <View
                    style={[
                      styles.emptyDashed,
                      { backgroundColor: theme.surface, borderColor: theme.border },
                    ]}
                  >
                    <Text style={[styles.emptyTitle, { color: theme.textPrimary }]}>
                      {COPY.setupDepartments.emptyTitle(activeLabel.plural)}
                    </Text>
                    <Text style={[styles.emptySub, { color: theme.textSecondary }]}>
                      {COPY.setupDepartments.emptySub(activeLabel.singular)}
                    </Text>
                  </View>
                ) : (
                  <View style={{ gap: 8 }}>
                    {addedNames.map((name) => (
                      <View
                        key={name}
                        style={[
                          styles.addedRow,
                          { backgroundColor: theme.surface, borderColor: theme.border },
                        ]}
                      >
                        <View
                          accessibilityElementsHidden
                          style={[styles.itemIconTile, { backgroundColor: theme.iconTileBg }]}
                        >
                          <Ionicons
                            name="business-outline"
                            size={17}
                            color={theme.iconTileColor}
                          />
                        </View>
                        <Text style={[styles.itemName, { color: theme.textPrimary }]} numberOfLines={1}>
                          {name}
                        </Text>
                        <TouchableOpacity
                          style={[styles.removeBtn, { backgroundColor: theme.dangerBg }]}
                          onPress={() => handleRemove(name)}
                          accessibilityRole="button"
                          accessibilityLabel={COPY.setupDepartments.removeA11y(name)}
                        >
                          <Ionicons
                            name="close"
                            size={17}
                            color={theme.danger}
                            accessibilityElementsHidden
                          />
                        </TouchableOpacity>
                      </View>
                    ))}
                  </View>
                )}
              </View>
            </View>
          </ScrollView>

          {/* 7. Bottom Finish setup & Skip for now buttons */}
          <View style={styles.bottomBar}>
            <View style={styles.column}>
              <Pressable
                disabled={(totalAddedItemsCount === 0 && addedRoles.length === 0) || saving}
                onPress={() => void handleFinish()}
                accessibilityRole="button"
                accessibilityState={{ disabled: (totalAddedItemsCount === 0 && addedRoles.length === 0) || saving }}
                accessibilityLabel={COPY.setupDepartments.finishBtn}
                style={({ pressed }) => [
                  styles.finishBtn,
                  {
                    backgroundColor: theme.brandBlue,
                    opacity: totalAddedItemsCount === 0 && addedRoles.length === 0 ? 0.45 : saving ? 0.7 : pressed ? 0.9 : 1,
                  },
                ]}
              >
                {saving ? (
                  <ActivityIndicator color={theme.textInverse} />
                ) : (
                  <Text style={[styles.finishBtnText, { color: theme.textInverse }]}>
                    {COPY.setupDepartments.finishBtn}
                  </Text>
                )}
              </Pressable>

              <TouchableOpacity
                style={styles.skipBtn}
                disabled={saving}
                onPress={() => void handleSkip()}
                accessibilityRole="button"
                accessibilityLabel={COPY.setupDepartments.skipBtn}
              >
                <Text style={[styles.skipBtnText, { color: theme.brandBlueInteractiveText }]}>
                  {COPY.setupDepartments.skipBtn}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </KeyboardSafeView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1 },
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
  scrollContent: { paddingTop: 6, paddingBottom: 20 },
  brandBlock: { alignItems: 'center', marginBottom: 16 },
  brandTile: {
    width: 48,
    height: 48,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 10,
  },
  headline: { fontSize: 22, fontWeight: '600', textAlign: 'center', marginBottom: 4 },
  subtext: { fontSize: 13, textAlign: 'center', lineHeight: 18 },
  card: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 14,
    marginBottom: 12,
  },
  cardQuestion: { fontSize: 14, fontWeight: '600', marginBottom: 10 },
  labelChipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  labelChip: {
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 12,
    borderWidth: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  labelChipText: { fontSize: 13, fontWeight: '600' },
  addRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  nameInput: {
    flex: 1,
    minHeight: 46,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  addBtn: {
    minHeight: 46,
    paddingHorizontal: 18,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  addBtnText: { fontSize: 14, fontWeight: '600' },
  quickAddBlock: { marginTop: 12 },
  quickAddTitle: { fontSize: 12, fontWeight: '600', marginBottom: 8 },
  quickAddRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  quickChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: 1,
  },
  quickChipText: { fontSize: 12, fontWeight: '600' },
  addedSection: { marginTop: 4 },
  addedHeading: { fontSize: 14, fontWeight: '700', marginBottom: 8 },
  emptyDashed: {
    borderWidth: 1,
    borderStyle: 'dashed',
    borderRadius: 14,
    padding: 18,
    alignItems: 'center',
  },
  emptyTitle: { fontSize: 14, fontWeight: '600', marginBottom: 4 },
  emptySub: { fontSize: 12, textAlign: 'center', lineHeight: 17 },
  addedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: 1,
    borderRadius: 14,
    padding: 10,
    minHeight: 56,
  },
  itemIconTile: {
    width: 36,
    height: 36,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  itemName: { flex: 1, fontSize: 14, fontWeight: '600' },
  removeBtn: {
    width: 44,
    height: 44,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  bottomBar: { paddingTop: 8, paddingBottom: 10 },
  finishBtn: {
    width: '100%',
    minHeight: 50,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
  },
  finishBtnText: { fontSize: 15, fontWeight: '600' },
  skipBtn: {
    minHeight: 44,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 4,
  },
  skipBtnText: { fontSize: 14, fontWeight: '600' },
});
