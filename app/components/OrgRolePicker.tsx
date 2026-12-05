import React, { useMemo, useState } from 'react';
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useAppTheme, LIGHT_THEME } from '../constants/theme';
import { useAuthStore } from '../store/auth';
import { useScheduleStore } from '../store/schedule';
import { validateRequiredText } from '../utils/validation';

interface OrgRolePickerProps {
  value: string;
  onChange: (roleName: string) => void;
  placeholder?: string;
  optional?: boolean;
  allowCreate?: boolean;
  error?: boolean;
  themed?: boolean;
  accessibilityLabel?: string;
}

/**
 * Dropdown selector backed by the active organization's configured `orgRoles`,
 * with an inline "+ Add new role" flow that persists new roles to the org catalog
 * and prevents case-insensitive duplicates by selecting the matching existing role.
 */
export function OrgRolePicker({
  value,
  onChange,
  placeholder = 'Select a role',
  optional = false,
  allowCreate = true,
  error = false,
  themed = false,
  accessibilityLabel = 'Select organization role',
}: OrgRolePickerProps) {
  const appTheme = useAppTheme();
  const palette = themed ? appTheme : LIGHT_THEME;

  const authUser = useAuthStore((s) => s.user);
  const teamId = useScheduleStore((s) => s.teamId);
  const orgRoles = useScheduleStore((s) => s.orgRoles);
  const addOrgRole = useScheduleStore((s) => s.addOrgRole);

  const activeOrgId = (authUser?.teamId || '').trim();
  const currentOrgId = activeOrgId || (!authUser ? teamId : '') || 'org-local';

  const activeRoles = useMemo(
    () =>
      [...orgRoles]
        .filter((r) => (!r.orgId || r.orgId === currentOrgId) && !r.archived)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [orgRoles, currentOrgId]
  );

  const [open, setOpen] = useState(false);
  const [addingNew, setAddingNew] = useState(false);
  const [newRoleInput, setNewRoleInput] = useState('');
  const [addError, setAddError] = useState<string | null>(null);

  const handleToggle = () => {
    setOpen((prev) => {
      const next = !prev;
      if (!next) {
        setAddingNew(false);
        setNewRoleInput('');
        setAddError(null);
      }
      return next;
    });
  };

  const handleSelectRole = (roleName: string) => {
    onChange(roleName);
    setOpen(false);
    setAddingNew(false);
    setNewRoleInput('');
    setAddError(null);
  };

  const handleAddNewRole = () => {
    const err = validateRequiredText(newRoleInput, 'Role name', 2);
    if (err) {
      setAddError(err);
      return;
    }

    const trimmed = newRoleInput.trim();
    const existing = activeRoles.find(
      (r) => r.name.toLowerCase() === trimmed.toLowerCase()
    );
    if (existing) {
      handleSelectRole(existing.name);
      return;
    }

    try {
      const savedName = addOrgRole(trimmed) || trimmed;
      handleSelectRole(savedName);
    } catch (e: any) {
      setAddError(e?.message || 'Could not add role right now.');
    }
  };

  return (
    <View style={styles.wrapper}>
      <View
        style={[
          styles.trigger,
          {
            backgroundColor: themed ? palette.surfaceElevated : '#F8FAFF',
            borderColor: error
              ? palette.danger
              : open
                ? palette.brandBlue
                : themed
                  ? palette.border
                  : '#DBEAFE',
          },
        ]}
      >
        <Pressable
          style={({ pressed }: any) => [
            styles.triggerMain,
            { opacity: pressed ? 0.78 : 1 },
            Platform.OS === 'web' && ({ cursor: 'pointer' } as any),
          ]}
          onPress={handleToggle}
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          accessibilityState={{ expanded: open }}
        >
          <Text
            style={[
              styles.triggerText,
              { color: value ? palette.textPrimary : palette.textMuted },
            ]}
            numberOfLines={1}
          >
            {value || placeholder}
          </Text>
        </Pressable>

        <View style={styles.triggerActions}>
          {optional && value ? (
            <Pressable
              onPress={() => onChange('')}
              hitSlop={8}
              style={[
                styles.clearBtn,
                Platform.OS === 'web' && ({ cursor: 'pointer' } as any),
              ]}
              accessibilityRole="button"
              accessibilityLabel="Clear selected role"
            >
              <Ionicons name="close-circle" size={18} color={palette.textMuted} />
            </Pressable>
          ) : null}
          <Pressable
            onPress={handleToggle}
            hitSlop={8}
            style={[
              styles.chevronBtn,
              Platform.OS === 'web' && ({ cursor: 'pointer' } as any),
            ]}
            accessibilityRole="button"
            accessibilityLabel={open ? 'Collapse roles list' : 'Expand roles list'}
          >
            <Ionicons
              name={open ? 'chevron-up' : 'chevron-down'}
              size={18}
              color={palette.textSecondary}
            />
          </Pressable>
        </View>
      </View>

      {open && (
        <View
          style={[
            styles.dropdownCard,
            {
              backgroundColor: palette.surface,
              borderColor: palette.border,
            },
          ]}
        >
          <ScrollView
            style={styles.optionsList}
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
          >
            {optional && value ? (
              <TouchableOpacity
                style={[styles.optionRow, { borderBottomColor: palette.divider }]}
                onPress={() => handleSelectRole('')}
                accessibilityRole="button"
              >
                <Text style={[styles.clearOptionText, { color: palette.textSecondary }]}>
                  None (leave unassigned)
                </Text>
              </TouchableOpacity>
            ) : null}

            {activeRoles.length === 0 ? (
              <View style={styles.emptyBox}>
                <Text style={[styles.emptyText, { color: palette.textSecondary }]}>
                  {allowCreate
                    ? 'No roles configured in your organization yet. Add your first role below.'
                    : 'No roles configured in this organization yet.'}
                </Text>
              </View>
            ) : (
              activeRoles.map((role, idx) => {
                const isSelected = value.trim().toLowerCase() === role.name.toLowerCase();
                const isLast = idx === activeRoles.length - 1 && !allowCreate;
                return (
                  <TouchableOpacity
                    key={role.id}
                    style={[
                      styles.optionRow,
                      { borderBottomColor: palette.divider },
                      isSelected && { backgroundColor: palette.accentBg },
                      isLast && { borderBottomWidth: 0 },
                    ]}
                    onPress={() => handleSelectRole(role.name)}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isSelected }}
                  >
                    <Text
                      style={[
                        styles.optionText,
                        { color: isSelected ? palette.accentText : palette.textPrimary },
                        isSelected && { fontWeight: '700' },
                      ]}
                      numberOfLines={1}
                    >
                      {role.name}
                    </Text>
                    {isSelected ? (
                      <Ionicons name="checkmark" size={17} color={palette.brandBlue} />
                    ) : null}
                  </TouchableOpacity>
                );
              })
            )}
          </ScrollView>

          {allowCreate ? (
            <View
              style={[
                styles.addSection,
                {
                  borderTopColor: palette.divider,
                  backgroundColor: themed ? palette.surfaceElevated : '#F8FAFF',
                },
              ]}
            >
              {addingNew ? (
                <View style={styles.addForm}>
                  <View style={styles.addInputRow}>
                    <TextInput
                      style={[
                        styles.addInput,
                        {
                          backgroundColor: palette.surface,
                          borderColor: addError ? palette.danger : palette.border,
                          color: palette.textPrimary,
                        },
                      ]}
                      value={newRoleInput}
                      onChangeText={(text) => {
                        setNewRoleInput(text);
                        if (addError) setAddError(null);
                      }}
                      placeholder="e.g. Shift Lead"
                      placeholderTextColor={palette.textMuted}
                      autoFocus
                      returnKeyType="done"
                      onSubmitEditing={handleAddNewRole}
                    />
                    <TouchableOpacity
                      style={[styles.addConfirmBtn, { backgroundColor: palette.brandBlue }]}
                      onPress={handleAddNewRole}
                      accessibilityRole="button"
                      accessibilityLabel="Save new role"
                    >
                      <Text style={styles.addConfirmText}>Add</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.addCancelBtn, { borderColor: palette.border }]}
                      onPress={() => {
                        setAddingNew(false);
                        setNewRoleInput('');
                        setAddError(null);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel="Cancel adding role"
                    >
                      <Ionicons name="close" size={16} color={palette.textSecondary} />
                    </TouchableOpacity>
                  </View>
                  {addError ? (
                    <Text style={[styles.addErrorText, { color: palette.danger }]}>
                      {addError}
                    </Text>
                  ) : null}
                </View>
              ) : (
                <TouchableOpacity
                  style={styles.addTriggerRow}
                  onPress={() => {
                    setAddingNew(true);
                    setAddError(null);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Add new role"
                >
                  <Ionicons name="add-circle-outline" size={18} color={palette.brandBlue} />
                  <Text style={[styles.addTriggerText, { color: palette.brandBlueInteractiveText }]}>
                    Add new role
                  </Text>
                </TouchableOpacity>
              )}
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    width: '100%',
  },
  trigger: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 46,
    borderRadius: 12,
    borderWidth: 1,
    paddingLeft: 14,
    paddingRight: 10,
  },
  triggerMain: {
    flex: 1,
    minHeight: 44,
    justifyContent: 'center',
    paddingRight: 8,
  },
  triggerText: {
    fontSize: 14,
    fontWeight: '500',
  },
  triggerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  clearBtn: {
    padding: 4,
  },
  chevronBtn: {
    padding: 4,
  },
  dropdownCard: {
    marginTop: 6,
    borderRadius: 12,
    borderWidth: 1,
    overflow: 'hidden',
  },
  optionsList: {
    maxHeight: 200,
  },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 44,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  optionText: {
    flex: 1,
    fontSize: 14,
    fontWeight: '500',
    marginRight: 8,
  },
  clearOptionText: {
    fontSize: 13,
    fontWeight: '500',
    fontStyle: 'italic',
  },
  emptyBox: {
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  emptyText: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  addSection: {
    borderTopWidth: 1,
    padding: 8,
  },
  addTriggerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 40,
    paddingHorizontal: 8,
  },
  addTriggerText: {
    fontSize: 13.5,
    fontWeight: '700',
  },
  addForm: {
    gap: 6,
  },
  addInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  addInput: {
    flex: 1,
    minHeight: 40,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    fontSize: 13.5,
  },
  addConfirmBtn: {
    minHeight: 40,
    paddingHorizontal: 14,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  addConfirmText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
  },
  addCancelBtn: {
    width: 40,
    height: 40,
    borderRadius: 10,
    borderWidth: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  addErrorText: {
    fontSize: 12,
    fontWeight: '600',
    paddingHorizontal: 4,
  },
  suggestedSection: {
    borderTopWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 6,
  },
  suggestedLabel: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  suggestedRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  suggestedChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 9,
    borderWidth: 1,
  },
  suggestedChipText: {
    fontSize: 12,
    fontWeight: '600',
  },
});
