import React, { useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  TextInput,
  StyleSheet,
  Alert,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { isActiveOrgManager, useAuthStore } from '../store/auth';
import { useScheduleStore, resolveDepartmentCategory } from '../store/schedule';
import { KeyboardSafeView } from '../components/KeyboardSafeView';
import { ResponsiveContainer } from '../components/ResponsiveLayout';
import { FieldError, FormErrorBanner } from '../components/FieldError';
import { COPY } from '../constants/copy';
import { validateRequiredText } from '../utils/validation';

type ConfigTab = 'branches' | 'departments' | 'locations' | 'roles' | 'templates';

const CATEGORY_TAB_CONFIG: Record<
  'branches' | 'departments' | 'locations',
  { category: string; singular: string; plural: string; placeholder: string }
> = {
  branches: {
    category: 'Branches',
    singular: 'Branch',
    plural: 'Branches',
    placeholder: 'e.g. Ikeja Branch, Lekki Branch, Westside...',
  },
  departments: {
    category: 'Departments',
    singular: 'Department',
    plural: 'Departments',
    placeholder: 'e.g. Operations, Cashiers, Customer Support...',
  },
  locations: {
    category: 'Locations',
    singular: 'Location',
    plural: 'Locations',
    placeholder: 'e.g. Main Building, Ground Floor, Loading Bay...',
  },
};

export default function OrgConfigScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ tab?: string }>();
  const { user, accessToken } = useAuthStore();
  const {
    teamId,
    companyName,
    departmentItems,
    orgRoles,
    shiftTemplates,
    addDepartment,
    renameDepartment,
    reorderDepartment,
    archiveDepartment,
    restoreDepartment,
    addOrgRole,
    renameOrgRole,
    reorderOrgRole,
    archiveOrgRole,
    restoreOrgRole,
    addShiftTemplate,
    updateShiftTemplate,
    reorderShiftTemplate,
    archiveShiftTemplate,
    restoreShiftTemplate,
  } = useScheduleStore();

  const resolveTabParam = (raw?: string): ConfigTab => {
    if (
      raw === 'branches' ||
      raw === 'departments' ||
      raw === 'locations' ||
      raw === 'roles' ||
      raw === 'templates'
    ) {
      return raw;
    }
    return 'branches';
  };

  const [activeTab, setActiveTab] = useState<ConfigTab>(() => resolveTabParam(params.tab));

  useEffect(() => {
    if (params.tab) {
      setActiveTab(resolveTabParam(params.tab));
    }
  }, [params.tab]);

  const activeOrgId = (user?.teamId || '').trim();
  const isAuthenticatedUser = Boolean(user && accessToken && !accessToken.startsWith('demo_'));
  const hasManagerAccess = !isAuthenticatedUser || isActiveOrgManager(user, activeOrgId);
  const currentOrgId = activeOrgId || (!user ? teamId : '') || 'org-local';

  const getActiveByCategory = (cat: string) =>
    [...departmentItems]
      .filter(
        (d) =>
          (!d.orgId || d.orgId === currentOrgId) &&
          !d.archived &&
          resolveDepartmentCategory(d) === cat
      )
      .sort((a, b) => a.sortOrder - b.sortOrder);

  const getArchivedByCategory = (cat: string) =>
    [...departmentItems]
      .filter(
        (d) =>
          (!d.orgId || d.orgId === currentOrgId) &&
          d.archived &&
          resolveDepartmentCategory(d) === cat
      )
      .sort((a, b) => a.sortOrder - b.sortOrder);

  const activeBranches = useMemo(() => getActiveByCategory('Branches'), [departmentItems, currentOrgId]);
  const activeDepts = useMemo(() => getActiveByCategory('Departments'), [departmentItems, currentOrgId]);
  const activeLocations = useMemo(() => getActiveByCategory('Locations'), [departmentItems, currentOrgId]);

  const activeCategoryMeta =
    activeTab === 'branches' || activeTab === 'departments' || activeTab === 'locations'
      ? CATEGORY_TAB_CONFIG[activeTab]
      : null;

  const activeCategoryItems = useMemo(
    () => (activeCategoryMeta ? getActiveByCategory(activeCategoryMeta.category) : []),
    [departmentItems, currentOrgId, activeCategoryMeta?.category]
  );
  const archivedCategoryItems = useMemo(
    () => (activeCategoryMeta ? getArchivedByCategory(activeCategoryMeta.category) : []),
    [departmentItems, currentOrgId, activeCategoryMeta?.category]
  );

  const activeRoles = useMemo(
    () =>
      [...orgRoles]
        .filter((r) => (!r.orgId || r.orgId === currentOrgId) && !r.archived)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [orgRoles, currentOrgId]
  );
  const archivedRoles = useMemo(
    () =>
      [...orgRoles]
        .filter((r) => (!r.orgId || r.orgId === currentOrgId) && r.archived)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [orgRoles, currentOrgId]
  );

  const activeTemplates = useMemo(
    () =>
      [...shiftTemplates]
        .filter((t) => (!t.orgId || t.orgId === currentOrgId) && !t.archived)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [shiftTemplates, currentOrgId]
  );
  const archivedTemplates = useMemo(
    () =>
      [...shiftTemplates]
        .filter((t) => (!t.orgId || t.orgId === currentOrgId) && t.archived)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [shiftTemplates, currentOrgId]
  );

  // Form states
  const [newName, setNewName] = useState('');
  const [newStartTime, setNewStartTime] = useState('08:00');
  const [newEndTime, setNewEndTime] = useState('16:00');
  const [fieldErr, setFieldErr] = useState<string | null>(null);
  const [bannerErr, setBannerErr] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [editingStart, setEditingStart] = useState('08:00');
  const [editingEnd, setEditingEnd] = useState('16:00');

  const clearInputs = () => {
    setNewName('');
    setFieldErr(null);
    setBannerErr(null);
    setEditingId(null);
  };

  const handleAdd = () => {
    const label = activeCategoryMeta
      ? activeCategoryMeta.singular
      : activeTab === 'roles'
        ? COPY.roles.singular
        : COPY.templates.singular;
    const err = validateRequiredText(newName, `${label} name`, 2);
    if (err) {
      setFieldErr(err);
      return;
    }
    try {
      setFieldErr(null);
      setBannerErr(null);
      if (activeCategoryMeta) {
        addDepartment(newName.trim(), activeCategoryMeta.category);
      } else if (activeTab === 'roles') {
        addOrgRole(newName.trim());
      } else {
        addShiftTemplate({
          name: newName.trim(),
          startTime: newStartTime.trim() || '08:00',
          endTime: newEndTime.trim() || '16:00',
        });
      }
      setNewName('');
    } catch (e: any) {
      setBannerErr(e.message || 'Action could not be completed.');
    }
  };

  const handleSaveEdit = () => {
    if (!editingId) return;
    const err = validateRequiredText(editingName, 'Name', 2);
    if (err) {
      setBannerErr(err);
      return;
    }
    try {
      setBannerErr(null);
      if (activeCategoryMeta) {
        renameDepartment(editingId, editingName.trim());
      } else if (activeTab === 'roles') {
        renameOrgRole(editingId, editingName.trim());
      } else {
        updateShiftTemplate(editingId, {
          name: editingName.trim(),
          startTime: editingStart.trim() || '08:00',
          endTime: editingEnd.trim() || '16:00',
        });
      }
      setEditingId(null);
    } catch (e: any) {
      setBannerErr(e.message || 'Could not rename item.');
    }
  };

  const handleArchiveDept = (id: string) => {
    try {
      setBannerErr(null);
      archiveDepartment(id);
    } catch (e: any) {
      setBannerErr(e.message);
      Alert.alert(COPY.departments.archiveBlockedTitle, e.message);
    }
  };

  if (!hasManagerAccess) {
    return (
      <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
        <View style={{ flex: 1, justifyContent: 'center', padding: 24, gap: 12 }}>
          <Text style={{ fontSize: 18, fontWeight: '800', color: '#0F172A' }}>
            Manager or Owner Access Required
          </Text>
          <Text style={{ fontSize: 14, color: '#475569', lineHeight: 20 }}>
            You need active Manager or Owner access for the selected organisation to manage workspace configuration.
          </Text>
          <TouchableOpacity
            style={{
              alignSelf: 'flex-start',
              backgroundColor: '#2563EB',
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
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
      <KeyboardSafeView>
        <View style={styles.topBar}>
          <TouchableOpacity
            onPress={() => router.back()}
            style={styles.backButton}
            accessibilityRole="button"
            accessibilityLabel="Go back"
            hitSlop={8}
          >
            <Ionicons name="arrow-back" size={20} color="#0F172A" />
          </TouchableOpacity>
          <View style={{ flex: 1, marginLeft: 12 }}>
            <Text style={styles.topBarTitle}>
              {activeCategoryMeta
                ? activeCategoryMeta.plural
                : activeTab === 'roles'
                  ? COPY.roles.label
                  : COPY.templates.label}
            </Text>
            <Text style={styles.topBarSubtitle} numberOfLines={1}>
              {companyName || COPY.brand.name}
            </Text>
          </View>
        </View>

        <ScrollView
          style={styles.container}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: 140 }]}
          keyboardShouldPersistTaps="handled"
        >
          <ResponsiveContainer variant="form" padded={false}>
            {/* Sub-section segmented switch */}
            <View style={styles.tabsRow}>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.tabsScrollContent}
              >
                {[
                  { key: 'branches' as const, label: `Branches (${activeBranches.length})` },
                  { key: 'departments' as const, label: `Departments (${activeDepts.length})` },
                  { key: 'locations' as const, label: `Locations (${activeLocations.length})` },
                  { key: 'roles' as const, label: `${COPY.roles.label} (${activeRoles.length})` },
                  { key: 'templates' as const, label: `${COPY.templates.label} (${activeTemplates.length})` },
                ].map((tab) => {
                  const active = activeTab === tab.key;
                  return (
                    <TouchableOpacity
                      key={tab.key}
                      style={[styles.tabBtn, active && styles.tabBtnActive]}
                      onPress={() => {
                        setActiveTab(tab.key);
                        clearInputs();
                      }}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                    >
                      <Text style={[styles.tabText, active && styles.tabTextActive]}>
                        {tab.label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
            </View>

            <View style={styles.card}>
              <Text style={styles.cardTitle}>
                {activeCategoryMeta
                  ? `Add ${activeCategoryMeta.singular.toLowerCase()}`
                  : activeTab === 'roles'
                    ? 'Add role'
                    : 'Add shift template'}
              </Text>

              <FormErrorBanner message={bannerErr} />

              <View style={styles.inputRow}>
                <TextInput
                  style={[styles.input, fieldErr && { borderColor: '#DC2626', backgroundColor: '#FEF2F2' }]}
                  placeholder={
                    activeCategoryMeta
                      ? activeCategoryMeta.placeholder
                      : activeTab === 'roles'
                        ? 'e.g. Shift Lead, Associate, Coordinator...'
                        : 'e.g. Morning Shift, Late Closing...'
                  }
                  placeholderTextColor="#64748B"
                  value={newName}
                  onChangeText={(val) => {
                    setNewName(val);
                    if (fieldErr) setFieldErr(null);
                    if (bannerErr) setBannerErr(null);
                  }}
                />
                {activeTab !== 'templates' && (
                  <TouchableOpacity
                    style={styles.addBtn}
                    onPress={handleAdd}
                    accessibilityRole="button"
                    accessibilityLabel="Add item"
                  >
                    <Text style={styles.addBtnText}>Add</Text>
                  </TouchableOpacity>
                )}
              </View>
              <FieldError message={fieldErr} />

              {activeTab === 'templates' && (
                <View style={styles.templateTimeRow}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.smallLabel}>Start time (24h)</Text>
                    <TextInput
                      style={styles.timeInput}
                      value={newStartTime}
                      onChangeText={setNewStartTime}
                      placeholder="08:00"
                      placeholderTextColor="#64748B"
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.smallLabel}>End time (24h)</Text>
                    <TextInput
                      style={styles.timeInput}
                      value={newEndTime}
                      onChangeText={setNewEndTime}
                      placeholder="16:00"
                      placeholderTextColor="#64748B"
                    />
                  </View>
                  <TouchableOpacity
                    style={[styles.addBtn, { alignSelf: 'flex-end' }]}
                    onPress={handleAdd}
                    accessibilityRole="button"
                    accessibilityLabel="Add shift template"
                  >
                    <Text style={styles.addBtnText}>Add</Text>
                  </TouchableOpacity>
                </View>
              )}
            </View>

            {/* Active items list */}
            <View style={styles.card}>
              <Text style={styles.cardTitle}>
                Active{' '}
                {activeCategoryMeta
                  ? `${activeCategoryMeta.plural} (${activeCategoryItems.length})`
                  : activeTab === 'roles'
                    ? `${COPY.roles.label} (${activeRoles.length})`
                    : `${COPY.templates.label} (${activeTemplates.length})`}
              </Text>

              {activeCategoryMeta &&
                (activeCategoryItems.length === 0 ? (
                  <Text style={styles.emptyText}>
                    {`No ${activeCategoryMeta.plural.toLowerCase()} added yet`}
                  </Text>
                ) : (
                  <View style={{ gap: 8 }}>
                    {activeCategoryItems.map((dept, idx) => (
                      <View key={dept.id} style={styles.itemRow}>
                        {editingId === dept.id ? (
                          <View style={styles.editBlock}>
                            <TextInput
                              style={styles.editInput}
                              value={editingName}
                              onChangeText={setEditingName}
                              autoFocus
                            />
                            <View style={styles.editActions}>
                              <TouchableOpacity style={styles.saveMiniBtn} onPress={handleSaveEdit}>
                                <Text style={styles.saveMiniText}>Save</Text>
                              </TouchableOpacity>
                              <TouchableOpacity style={styles.cancelMiniBtn} onPress={() => setEditingId(null)}>
                                <Text style={styles.cancelMiniText}>Cancel</Text>
                              </TouchableOpacity>
                            </View>
                          </View>
                        ) : (
                          <>
                            <View style={{ flex: 1 }}>
                              <Text style={styles.itemName}>{dept.name}</Text>
                              <Text style={styles.itemMeta}>Order #{idx + 1}</Text>
                            </View>
                            <TouchableOpacity
                              style={styles.iconBtn}
                              disabled={idx === 0}
                              onPress={() => reorderDepartment(dept.id, 'UP')}
                              accessibilityLabel={`Move ${dept.name} up`}
                            >
                              <Ionicons
                                name="arrow-up"
                                size={17}
                                color={idx === 0 ? '#CBD5E1' : '#2563EB'}
                              />
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={styles.iconBtn}
                              disabled={idx === activeCategoryItems.length - 1}
                              onPress={() => reorderDepartment(dept.id, 'DOWN')}
                              accessibilityLabel={`Move ${dept.name} down`}
                            >
                              <Ionicons
                                name="arrow-down"
                                size={17}
                                color={idx === activeCategoryItems.length - 1 ? '#CBD5E1' : '#2563EB'}
                              />
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={styles.iconBtn}
                              onPress={() => {
                                setEditingId(dept.id);
                                setEditingName(dept.name);
                              }}
                              accessibilityLabel={`Rename ${dept.name}`}
                            >
                              <Ionicons name="create-outline" size={17} color="#2563EB" />
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={styles.iconBtnDanger}
                              onPress={() => handleArchiveDept(dept.id)}
                              accessibilityLabel={`Archive ${dept.name}`}
                            >
                              <Ionicons name="archive-outline" size={17} color="#DC2626" />
                            </TouchableOpacity>
                          </>
                        )}
                      </View>
                    ))}
                  </View>
                ))}

              {activeTab === 'roles' &&
                (activeRoles.length === 0 ? (
                  <Text style={styles.emptyText}>{COPY.roles.empty}</Text>
                ) : (
                  <View style={{ gap: 8 }}>
                    {activeRoles.map((role, idx) => (
                      <View key={role.id} style={styles.itemRow}>
                        {editingId === role.id ? (
                          <View style={styles.editBlock}>
                            <TextInput
                              style={styles.editInput}
                              value={editingName}
                              onChangeText={setEditingName}
                              autoFocus
                            />
                            <View style={styles.editActions}>
                              <TouchableOpacity style={styles.saveMiniBtn} onPress={handleSaveEdit}>
                                <Text style={styles.saveMiniText}>Save</Text>
                              </TouchableOpacity>
                              <TouchableOpacity style={styles.cancelMiniBtn} onPress={() => setEditingId(null)}>
                                <Text style={styles.cancelMiniText}>Cancel</Text>
                              </TouchableOpacity>
                            </View>
                          </View>
                        ) : (
                          <>
                            <View style={{ flex: 1 }}>
                              <Text style={styles.itemName}>{role.name}</Text>
                              <Text style={styles.itemMeta}>Order #{idx + 1}</Text>
                            </View>
                            <TouchableOpacity
                              style={styles.iconBtn}
                              disabled={idx === 0}
                              onPress={() => reorderOrgRole(role.id, 'UP')}
                              accessibilityLabel={`Move ${role.name} up`}
                            >
                              <Ionicons
                                name="arrow-up"
                                size={17}
                                color={idx === 0 ? '#CBD5E1' : '#2563EB'}
                              />
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={styles.iconBtn}
                              disabled={idx === activeRoles.length - 1}
                              onPress={() => reorderOrgRole(role.id, 'DOWN')}
                              accessibilityLabel={`Move ${role.name} down`}
                            >
                              <Ionicons
                                name="arrow-down"
                                size={17}
                                color={idx === activeRoles.length - 1 ? '#CBD5E1' : '#2563EB'}
                              />
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={styles.iconBtn}
                              onPress={() => {
                                setEditingId(role.id);
                                setEditingName(role.name);
                              }}
                              accessibilityLabel={`Edit ${role.name}`}
                            >
                              <Ionicons name="create-outline" size={17} color="#2563EB" />
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={styles.iconBtnDanger}
                              onPress={() => archiveOrgRole(role.id)}
                              accessibilityLabel={`Archive ${role.name}`}
                            >
                              <Ionicons name="archive-outline" size={17} color="#DC2626" />
                            </TouchableOpacity>
                          </>
                        )}
                      </View>
                    ))}
                  </View>
                ))}

              {activeTab === 'templates' &&
                (activeTemplates.length === 0 ? (
                  <Text style={styles.emptyText}>{COPY.templates.empty}</Text>
                ) : (
                  <View style={{ gap: 8 }}>
                    {activeTemplates.map((tpl, idx) => {
                      const startHour = Number(tpl.startTime.split(':')[0] || 9);
                      const isNight = startHour >= 19 || startHour < 6;
                      return (
                        <View key={tpl.id} style={styles.itemRow}>
                          {editingId === tpl.id ? (
                            <View style={styles.editBlock}>
                              <TextInput
                                style={styles.editInput}
                                value={editingName}
                                onChangeText={setEditingName}
                              />
                              <View style={{ flexDirection: 'row', gap: 8 }}>
                                <TextInput
                                  style={[styles.editInput, { flex: 1 }]}
                                  value={editingStart}
                                  onChangeText={setEditingStart}
                                  placeholder="08:00"
                                />
                                <TextInput
                                  style={[styles.editInput, { flex: 1 }]}
                                  value={editingEnd}
                                  onChangeText={setEditingEnd}
                                  placeholder="16:00"
                                />
                              </View>
                              <View style={styles.editActions}>
                                <TouchableOpacity style={styles.saveMiniBtn} onPress={handleSaveEdit}>
                                  <Text style={styles.saveMiniText}>Save</Text>
                                </TouchableOpacity>
                                <TouchableOpacity style={styles.cancelMiniBtn} onPress={() => setEditingId(null)}>
                                  <Text style={styles.cancelMiniText}>Cancel</Text>
                                </TouchableOpacity>
                              </View>
                            </View>
                          ) : (
                            <>
                              <View style={styles.tplIconWrap}>
                                <Ionicons
                                  name={isNight ? 'moon' : 'sunny'}
                                  size={16}
                                  color={isNight ? '#1E3A8A' : '#B45309'}
                                />
                              </View>
                              <View style={{ flex: 1 }}>
                                <Text style={styles.itemName}>{tpl.name}</Text>
                                <Text style={styles.itemMeta}>
                                  {tpl.startTime} – {tpl.endTime}
                                </Text>
                              </View>
                              <TouchableOpacity
                                style={styles.iconBtn}
                                disabled={idx === 0}
                                onPress={() => reorderShiftTemplate(tpl.id, 'UP')}
                                accessibilityLabel={`Move ${tpl.name} up`}
                              >
                                <Ionicons
                                  name="arrow-up"
                                  size={17}
                                  color={idx === 0 ? '#CBD5E1' : '#2563EB'}
                                />
                              </TouchableOpacity>
                              <TouchableOpacity
                                style={styles.iconBtn}
                                disabled={idx === activeTemplates.length - 1}
                                onPress={() => reorderShiftTemplate(tpl.id, 'DOWN')}
                                accessibilityLabel={`Move ${tpl.name} down`}
                              >
                                <Ionicons
                                  name="arrow-down"
                                  size={17}
                                  color={idx === activeTemplates.length - 1 ? '#CBD5E1' : '#2563EB'}
                                />
                              </TouchableOpacity>
                              <TouchableOpacity
                                style={styles.iconBtn}
                                onPress={() => {
                                  setEditingId(tpl.id);
                                  setEditingName(tpl.name);
                                  setEditingStart(tpl.startTime);
                                  setEditingEnd(tpl.endTime);
                                }}
                                accessibilityLabel={`Edit ${tpl.name}`}
                              >
                                <Ionicons name="create-outline" size={17} color="#2563EB" />
                              </TouchableOpacity>
                              <TouchableOpacity
                                style={styles.iconBtnDanger}
                                onPress={() => archiveShiftTemplate(tpl.id)}
                                accessibilityLabel={`Archive ${tpl.name}`}
                              >
                                <Ionicons name="archive-outline" size={17} color="#DC2626" />
                              </TouchableOpacity>
                            </>
                          )}
                        </View>
                      );
                    })}
                  </View>
                ))}
            </View>

            {/* Archived list with restore */}
            {((activeCategoryMeta && archivedCategoryItems.length > 0) ||
              (activeTab === 'roles' && archivedRoles.length > 0) ||
              (activeTab === 'templates' && archivedTemplates.length > 0)) && (
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Archived</Text>
                  <View style={{ gap: 8 }}>
                    {activeCategoryMeta &&
                      archivedCategoryItems.map((d) => (
                        <View key={d.id} style={styles.archivedRow}>
                          <Text style={styles.archivedName}>{d.name}</Text>
                          <TouchableOpacity
                            style={styles.restoreBtn}
                            onPress={() => restoreDepartment(d.id)}
                          >
                            <Text style={styles.restoreText}>Restore</Text>
                          </TouchableOpacity>
                        </View>
                      ))}
                    {activeTab === 'roles' &&
                      archivedRoles.map((r) => (
                        <View key={r.id} style={styles.archivedRow}>
                          <Text style={styles.archivedName}>{r.name}</Text>
                          <TouchableOpacity
                            style={styles.restoreBtn}
                            onPress={() => restoreOrgRole(r.id)}
                          >
                            <Text style={styles.restoreText}>Restore</Text>
                          </TouchableOpacity>
                        </View>
                      ))}
                    {activeTab === 'templates' &&
                      archivedTemplates.map((t) => (
                        <View key={t.id} style={styles.archivedRow}>
                          <Text style={styles.archivedName}>
                            {t.name} ({t.startTime}–{t.endTime})
                          </Text>
                          <TouchableOpacity
                            style={styles.restoreBtn}
                            onPress={() => restoreShiftTemplate(t.id)}
                          >
                            <Text style={styles.restoreText}>Restore</Text>
                          </TouchableOpacity>
                        </View>
                      ))}
                  </View>
                </View>
              )}
          </ResponsiveContainer>
        </ScrollView>
      </KeyboardSafeView>
    </SafeAreaView>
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
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  topBarTitle: { fontSize: 17, fontWeight: '800', color: '#0F172A' },
  topBarSubtitle: { fontSize: 12, color: '#475569', marginTop: 1 },
  container: { flex: 1 },
  scrollContent: { padding: 16 },
  tabsRow: {
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    padding: 4,
    marginBottom: 14,
  },
  tabsScrollContent: {
    flexGrow: 1,
    flexDirection: 'row',
    gap: 4,
  },
  tabBtn: {
    flexGrow: 1,
    minHeight: 44,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 10,
  },
  tabBtnActive: { backgroundColor: '#2563EB' },
  tabText: { fontSize: 12, fontWeight: '700', color: '#475569' },
  tabTextActive: { color: '#FFFFFF' },
  labelPickerCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    marginBottom: 14,
  },
  labelPickerTitle: { fontSize: 12, fontWeight: '700', color: '#475569', marginBottom: 8 },
  labelChip: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    backgroundColor: '#F8FAFF',
    justifyContent: 'center',
  },
  labelChipSelected: { backgroundColor: '#2563EB', borderColor: '#2563EB' },
  labelChipText: { fontSize: 12, fontWeight: '700', color: '#334155' },
  labelChipTextSelected: { color: '#FFFFFF' },
  suggestionsBlock: {
    marginTop: 12,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: '#EFF6FF',
  },
  suggestionsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8,
  },
  suggestionsTitle: {
    fontSize: 12,
    fontWeight: '700',
    color: '#475569',
  },
  industryDropdownBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 9,
    borderWidth: 1,
    borderColor: '#BFDBFE',
    backgroundColor: '#F8FAFF',
  },
  industryDropdownText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#1D4ED8',
  },
  industryDropdownCard: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    backgroundColor: '#FFFFFF',
    overflow: 'hidden',
    marginBottom: 8,
  },
  industrySearchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    minHeight: 38,
    backgroundColor: '#F8FAFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  industrySearchInput: {
    flex: 1,
    fontSize: 12.5,
    color: '#0F172A',
    paddingVertical: 6,
  },
  industryDropdownScroll: {
    maxHeight: 240,
  },
  industryDropdownRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
  },
  industryDropdownRowText: {
    fontSize: 12.5,
    fontWeight: '500',
    color: '#0F172A',
  },
  suggestionChipsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  suggestionChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#BFDBFE',
    backgroundColor: '#EFF6FF',
  },
  suggestionChipText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#1D4ED8',
  },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 16,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    marginBottom: 14,
  },
  cardTitle: { fontSize: 15, fontWeight: '800', color: '#0F172A', marginBottom: 10 },
  inputRow: { flexDirection: 'row', gap: 8 },
  input: {
    flex: 1,
    minHeight: 46,
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 12,
    paddingHorizontal: 12,
    fontSize: 14,
    color: '#0F172A',
  },
  templateTimeRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 10,
  },
  smallLabel: { fontSize: 11, fontWeight: '700', color: '#475569', marginBottom: 4 },
  timeInput: {
    minHeight: 44,
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 12,
    paddingHorizontal: 12,
    fontSize: 14,
    color: '#0F172A',
  },
  addBtn: {
    minHeight: 46,
    paddingHorizontal: 18,
    backgroundColor: '#2563EB',
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  addBtnText: { color: '#FFFFFF', fontSize: 13, fontWeight: '800' },
  emptyText: { fontSize: 13, color: '#64748B', paddingVertical: 8 },
  itemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: '#F8FAFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 12,
    padding: 10,
  },
  itemName: { fontSize: 14, fontWeight: '700', color: '#0F172A' },
  itemMeta: { fontSize: 11, color: '#64748B', marginTop: 1 },
  iconBtn: {
    width: 44,
    height: 44,
    borderRadius: 10,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  iconBtnDanger: {
    width: 44,
    height: 44,
    borderRadius: 10,
    backgroundColor: '#FEF2F2',
    justifyContent: 'center',
    alignItems: 'center',
  },
  tplIconWrap: {
    width: 34,
    height: 34,
    borderRadius: 10,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 4,
  },
  editBlock: { flex: 1, gap: 8 },
  editInput: {
    minHeight: 44,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#93C5FD',
    borderRadius: 10,
    paddingHorizontal: 10,
    fontSize: 14,
    color: '#0F172A',
  },
  editActions: { flexDirection: 'row', gap: 8 },
  saveMiniBtn: {
    minHeight: 44,
    paddingHorizontal: 16,
    backgroundColor: '#2563EB',
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  saveMiniText: { color: '#FFFFFF', fontSize: 13, fontWeight: '700' },
  cancelMiniBtn: {
    minHeight: 44,
    paddingHorizontal: 14,
    backgroundColor: '#F1F5F9',
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  cancelMiniText: { color: '#334155', fontSize: 13, fontWeight: '700' },
  archivedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 10,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 12,
  },
  archivedName: { fontSize: 13, fontWeight: '600', color: '#64748B', flex: 1 },
  restoreBtn: {
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 10,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  restoreText: { fontSize: 12, fontWeight: '700', color: '#1D4ED8' },
});
