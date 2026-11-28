import React from 'react';
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  TextInput,
  StyleSheet,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { ShiftScheduleItem } from '../store/schedule';
import { COPY } from '../constants/copy';

export function getMondayIsoForDate(baseDate: Date = new Date()): string {
  const jsDay = baseDate.getDay();
  const diffToMonday = baseDate.getDate() - jsDay + (jsDay === 0 ? -6 : 1);
  const monday = new Date(baseDate.getFullYear(), baseDate.getMonth(), diffToMonday);
  const y = monday.getFullYear();
  const m = String(monday.getMonth() + 1).padStart(2, '0');
  const d = String(monday.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, (d || 1) + deltaDays);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

export function getWeekDaysForStart(weekStartIso?: string) {
  const mondayIso = weekStartIso || getMondayIsoForDate();
  const [y, m, d] = mondayIso.split('-').map(Number);
  const dayNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  return dayNames.map((dayName, idx) => {
    const dt = new Date(y, (m || 1) - 1, (d || 1) + idx);
    const iso = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    return { dayName, dateNum: dt.getDate(), date: dt, iso };
  });
}

export function formatWeekRangeLabel(weekStartIso: string): string {
  const days = getWeekDaysForStart(weekStartIso);
  const first = days[0].date;
  const last = days[6].date;
  const sameMonth = first.getMonth() === last.getMonth();
  const firstStr = first.toLocaleDateString([], {
    weekday: 'short',
    day: 'numeric',
    ...(sameMonth ? {} : { month: 'short' }),
  });
  const lastStr = last.toLocaleDateString([], {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
  return `${firstStr} – ${lastStr}`;
}

export function getCurrentWeekDays(weekStartIso?: string) {
  return getWeekDaysForStart(weekStartIso);
}

export function isSameDayDate(isoStr: string, targetDate: Date): boolean {
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return false;
  return (
    d.getFullYear() === targetDate.getFullYear() &&
    d.getMonth() === targetDate.getMonth() &&
    d.getDate() === targetDate.getDate()
  );
}

/**
 * Horizontally scrollable Department filter chips shared across Home, Schedule, and Team.
 * Returns null when the organization has zero departments configured.
 */
export function DepartmentFilterBar({
  departments,
  selectedDepartment,
  onSelect,
  horizontalPadding = 16,
  departmentLabelPlural,
}: {
  departments: string[];
  selectedDepartment: string;
  onSelect: (dept: string) => void;
  horizontalPadding?: number;
  departmentLabelPlural?: string;
}) {
  if (!departments || departments.length === 0) {
    return null;
  }

  const items = ['ALL', ...departments];

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ marginHorizontal: -horizontalPadding, marginBottom: 14 }}
      contentContainerStyle={{ paddingHorizontal: horizontalPadding, gap: 8 }}
    >
      {items.map((dept) => {
        const active = selectedDepartment === dept;
        const label = dept === 'ALL' ? COPY.departments.allLabel(departmentLabelPlural) : dept;
        return (
          <TouchableOpacity
            key={dept}
            style={[styles.unitChip, active && styles.unitChipSelected]}
            onPress={() => onSelect(dept)}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            accessibilityLabel={`Filter by ${label}`}
          >
            <Text style={[styles.unitChipText, active && styles.unitChipTextSelected]}>
              {label}
            </Text>
          </TouchableOpacity>
        );
      })}
    </ScrollView>
  );
}

export const UnitFilterBar = DepartmentFilterBar;

/**
 * Interactive 7-day strip (Mon–Sun) with >= 44px touch targets.
 */
export function WeekDayStrip({
  selectedDayIndex,
  onSelectDay,
  shiftCountByDay,
  weekStartIso,
}: {
  selectedDayIndex: number;
  onSelectDay: (idx: number) => void;
  shiftCountByDay?: number[];
  weekStartIso?: string;
}) {
  const weekDays = getCurrentWeekDays(weekStartIso);

  return (
    <View style={styles.weekRibbon}>
      {weekDays.map((wDay, idx) => {
        const active = selectedDayIndex === idx;
        const count = shiftCountByDay ? shiftCountByDay[idx] || 0 : 0;
        return (
          <TouchableOpacity
            key={wDay.dayName}
            style={[styles.dayTab, active && styles.dayTabSelected]}
            onPress={() => onSelectDay(idx)}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            accessibilityLabel={`${wDay.dayName} ${wDay.dateNum}${count > 0 ? `, ${count} shifts` : ''}`}
          >
            <Text style={[styles.dayTabText, active && styles.dayTabTextSelected]}>
              {wDay.dayName}
            </Text>
            <Text style={[styles.dayTabNum, active && styles.dayTabNumSelected]}>
              {wDay.dateNum}
            </Text>
            <View
              style={[
                styles.dayDot,
                count > 0
                  ? active
                    ? { backgroundColor: '#FFFFFF' }
                    : { backgroundColor: '#2563EB' }
                  : { backgroundColor: 'transparent' },
              ]}
            />
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

/**
 * Search input for Schedule & Team screens.
 */
export function SearchBarField({
  value,
  onChangeText,
  placeholder,
}: {
  value: string;
  onChangeText: (val: string) => void;
  placeholder: string;
}) {
  return (
    <View style={styles.searchWrap}>
      <Ionicons name="search" size={17} color="#475569" style={{ marginRight: 8 }} />
      <TextInput
        style={styles.searchInput}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor="#64748B"
        returnKeyType="search"
      />
      {value.length > 0 && (
        <TouchableOpacity
          onPress={() => onChangeText('')}
          style={styles.clearSearchBtn}
          accessibilityRole="button"
          accessibilityLabel="Clear search"
          hitSlop={8}
        >
          <Ionicons name="close-circle" size={18} color="#64748B" />
        </TouchableOpacity>
      )}
    </View>
  );
}

/**
 * Standardized Shift card displaying time, unit, Day/Night icon, coverage bar (filled/needed),
 * and "N open" or "Full" chip.
 */
export function ShiftCoverageCard({
  shift,
  onPress,
}: {
  shift: ShiftScheduleItem;
  onPress: () => void;
}) {
  const start = new Date(shift.startTime);
  const end = new Date(shift.endTime);
  const isNight = start.getHours() >= 19 || start.getHours() < 6;
  const isOpen =
    shift.status === 'OPEN' ||
    shift.assignedStaffName.toLowerCase().includes('unassigned') ||
    shift.assignedStaffName.toLowerCase().includes('open');
  const needed = Math.max(1, shift.slotsNeeded ?? 1);
  const filled = isOpen ? 0 : Math.min(needed, shift.slotsFilled ?? 1);
  const openCount = Math.max(0, needed - filled);
  const pct = Math.min(100, Math.round((filled / needed) * 100));

  const timeRange = `${start.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  })} – ${end.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  const dateLabel = start.toLocaleDateString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });

  return (
    <TouchableOpacity
      style={styles.shiftCard}
      onPress={onPress}
      activeOpacity={0.85}
      accessibilityRole="button"
      accessibilityLabel={`${shift.roleRequired}, ${shift.department}, ${timeRange}, ${filled} of ${needed} filled`}
    >
      <View style={styles.shiftCardTop}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1 }}>
          {shift.branch ? (
            <View style={[styles.unitTag, { backgroundColor: '#EEF2FF', borderColor: '#C7D2FE', flexDirection: 'row', alignItems: 'center', gap: 4 }]}>
              <Ionicons name="git-branch-outline" size={11} color="#4338CA" />
              <Text style={[styles.unitTagText, { color: '#4338CA' }]} numberOfLines={1}>
                {shift.branch}
              </Text>
            </View>
          ) : null}
          <View style={styles.unitTag}>
            <Text style={styles.unitTagText} numberOfLines={1}>
              {shift.department}
            </Text>
          </View>
        </View>

        <View style={styles.rightTagsRow}>
          <View style={[styles.dayNightPill, isNight ? styles.nightPill : styles.dayPill]}>
            <Ionicons
              name={isNight ? 'moon' : 'sunny'}
              size={12}
              color={isNight ? '#1E3A8A' : '#92400E'}
            />
            <Text style={[styles.dayNightText, isNight ? styles.nightText : styles.dayText]}>
              {isNight ? COPY.schedule.nightShiftLabel : COPY.schedule.dayShiftLabel}
            </Text>
          </View>

          <View style={[styles.coverageChip, openCount > 0 ? styles.openChip : styles.fullChip]}>
            <Text style={[styles.coverageChipText, openCount > 0 ? styles.openChipText : styles.fullChipText]}>
              {openCount > 0 ? COPY.schedule.coverageOpen(openCount) : COPY.schedule.coverageFull}
            </Text>
          </View>
        </View>
      </View>

      <Text style={styles.roleTitle}>{shift.roleRequired}</Text>

      <View style={styles.metaRow}>
        <Ionicons name="time-outline" size={14} color="#475569" />
        <Text style={styles.metaText}>
          {dateLabel} • {timeRange}
          {shift.location ? ` • ${shift.location}` : ''}
        </Text>
      </View>

      <View style={styles.coverageRow}>
        <View style={styles.barTrack}>
          <View
            style={[
              styles.barFill,
              {
                width: `${pct}%`,
                backgroundColor: openCount > 0 ? '#D97706' : '#059669',
              },
            ]}
          />
        </View>
        <Text style={styles.coverageRatioText}>
          {filled}/{needed}
        </Text>
      </View>

      <View style={styles.assigneeRow}>
        <View style={[styles.assigneeAvatar, isOpen && { backgroundColor: '#FEF3C7' }]}>
          <Text style={[styles.assigneeAvatarText, isOpen && { color: '#92400E' }]}>
            {isOpen ? '?' : shift.assignedStaffName.substring(0, 2).toUpperCase()}
          </Text>
        </View>
        <Text style={styles.assigneeName} numberOfLines={1}>
          {isOpen
            ? COPY.schedule.unassignedSlot
            : `${shift.assignedStaffName}${shift.rotaEmployeeId ? ` · ${shift.rotaEmployeeId}` : ''}${shift.companyStaffId ? ` · ${shift.companyStaffId}` : ''}`}
        </Text>
        <Ionicons name="chevron-forward" size={16} color="#64748B" />
      </View>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  unitChip: {
    minHeight: 40,
    paddingHorizontal: 14,
    paddingVertical: 8,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 12,
    justifyContent: 'center',
  },
  unitChipSelected: {
    borderColor: '#2563EB',
    backgroundColor: '#EFF6FF',
  },
  unitChipText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#475569',
  },
  unitChipTextSelected: {
    color: '#1D4ED8',
    fontWeight: '800',
  },
  weekRibbon: {
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    padding: 6,
    marginBottom: 12,
    gap: 4,
  },
  dayTab: {
    flex: 1,
    minHeight: 52,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 6,
    borderRadius: 11,
  },
  dayTabSelected: {
    backgroundColor: '#2563EB',
  },
  dayTabText: { fontSize: 10, fontWeight: '700', color: '#475569' },
  dayTabTextSelected: { color: '#DBEAFE' },
  dayTabNum: { fontSize: 14, fontWeight: '800', color: '#0F172A', marginTop: 2 },
  dayTabNumSelected: { color: '#FFFFFF' },
  dayDot: { width: 5, height: 5, borderRadius: 2.5, marginTop: 3 },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    borderRadius: 14,
    paddingHorizontal: 12,
    minHeight: 46,
    marginBottom: 12,
  },
  searchInput: {
    flex: 1,
    fontSize: 13,
    color: '#0F172A',
    paddingVertical: 8,
  },
  clearSearchBtn: {
    width: 36,
    height: 36,
    justifyContent: 'center',
    alignItems: 'center',
  },
  shiftCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 15,
    borderWidth: 1,
    borderColor: '#DBEAFE',
  },
  shiftCardTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
    marginBottom: 8,
  },
  unitTag: {
    flexShrink: 1,
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 8,
  },
  unitTagText: { fontSize: 11, fontWeight: '700', color: '#1D4ED8' },
  rightTagsRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  dayNightPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
  },
  dayPill: { backgroundColor: '#FEF3C7' },
  nightPill: { backgroundColor: '#E0E7FF' },
  dayNightText: { fontSize: 11, fontWeight: '700' },
  dayText: { color: '#92400E' },
  nightText: { color: '#1E3A8A' },
  coverageChip: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8 },
  openChip: { backgroundColor: '#FFFBEB', borderWidth: 1, borderColor: '#FDE68A' },
  fullChip: { backgroundColor: '#ECFDF5', borderWidth: 1, borderColor: '#A7F3D0' },
  coverageChipText: { fontSize: 11, fontWeight: '800' },
  openChipText: { color: '#92400E' },
  fullChipText: { color: '#065F46' },
  roleTitle: { fontSize: 16, fontWeight: '800', color: '#0F172A', marginBottom: 4 },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 10 },
  metaText: { fontSize: 12, color: '#475569', fontWeight: '500' },
  coverageRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 10 },
  barTrack: { flex: 1, height: 6, backgroundColor: '#E2E8F0', borderRadius: 3, overflow: 'hidden' },
  barFill: { height: 6, borderRadius: 3 },
  coverageRatioText: { fontSize: 12, fontWeight: '800', color: '#334155', minWidth: 28, textAlign: 'right' },
  assigneeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: '#F1F5F9',
    gap: 8,
  },
  assigneeAvatar: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#2563EB',
    justifyContent: 'center',
    alignItems: 'center',
  },
  assigneeAvatarText: { color: '#FFFFFF', fontSize: 10, fontWeight: '800' },
  assigneeName: { flex: 1, fontSize: 13, fontWeight: '700', color: '#0F172A' },
});
