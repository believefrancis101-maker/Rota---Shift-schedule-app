import React, { useEffect, useState } from 'react';
import {
  Modal,
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  Pressable,
  StyleSheet,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import {
  StaffingRequirementItem,
  TeamSchedulingRules,
} from '../store/schedule';

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const WINDOWS: Array<'MORNING' | 'EVENING' | 'NIGHT'> = ['MORNING', 'EVENING', 'NIGHT'];

interface StaffingRequirementsModalProps {
  visible: boolean;
  weekStart: string;
  initialRequirements: StaffingRequirementItem[];
  initialRules: TeamSchedulingRules;
  onClose: () => void;
  onSave: (
    requirements: StaffingRequirementItem[],
    rules: TeamSchedulingRules
  ) => Promise<void>;
}

export function StaffingRequirementsModal({
  visible,
  weekStart,
  initialRequirements,
  initialRules,
  onClose,
  onSave,
}: StaffingRequirementsModalProps) {
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [rules, setRules] = useState<TeamSchedulingRules>(initialRules);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!visible) return;
    const map: Record<string, number> = {};
    for (let d = 0; d < 7; d++) {
      for (const w of WINDOWS) {
        const found = initialRequirements.find(
          (r) => r.dayIndex === d && r.shiftWindow === w
        );
        map[`${d}:${w}`] = found ? found.requiredCount : w === 'NIGHT' ? 0 : 1;
      }
    }
    setCounts(map);
    setRules(initialRules);
  }, [visible, initialRequirements, initialRules]);

  const adjustCount = (dayIndex: number, win: 'MORNING' | 'EVENING' | 'NIGHT', delta: number) => {
    const key = `${dayIndex}:${win}`;
    setCounts((prev) => ({
      ...prev,
      [key]: Math.max(0, Math.min(50, (prev[key] ?? 0) + delta)),
    }));
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const requirements: StaffingRequirementItem[] = [];
      for (let d = 0; d < 7; d++) {
        for (const w of WINDOWS) {
          requirements.push({
            dayIndex: d,
            shiftWindow: w,
            requiredCount: counts[`${d}:${w}`] ?? 0,
            department: 'ALL',
          });
        }
      }
      await onSave(requirements, rules);
      onClose();
    } catch (err: any) {
      Alert.alert('Save Failed', err.message || 'Could not update staffing requirements.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={styles.sheet} onPress={() => {}}>
          <View style={styles.header}>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>Staffing & Weekly Targets</Text>
              <Text style={styles.sub}>Week of {weekStart} • Morning, Evening & Night targets</Text>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn} hitSlop={8}>
              <Ionicons name="close" size={20} color="#475569" />
            </TouchableOpacity>
          </View>

          <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ paddingBottom: 16 }}>
            {/* Team Rules */}
            <View style={styles.rulesCard}>
              <Text style={styles.sectionLabel}>EMPLOYEE WORKING-DAY & HOUR RULES</Text>
              <View style={styles.ruleRow}>
                <Text style={styles.ruleLabel}>Max working days / week</Text>
                <View style={styles.stepper}>
                  <TouchableOpacity
                    style={styles.stepBtn}
                    onPress={() =>
                      setRules((r) => ({
                        ...r,
                        defaultMaxWorkingDays: r.defaultMaxWorkingDays == null ? null : Math.max(1, r.defaultMaxWorkingDays - 1),
                      }))
                    }
                  >
                    <Ionicons name="remove" size={16} color="#2563EB" />
                  </TouchableOpacity>
                  <Text style={styles.stepVal}>{rules.defaultMaxWorkingDays == null ? 'Not set' : `${rules.defaultMaxWorkingDays}d`}</Text>
                  <TouchableOpacity
                    style={styles.stepBtn}
                    onPress={() =>
                      setRules((r) => ({
                        ...r,
                        defaultMaxWorkingDays: r.defaultMaxWorkingDays == null ? 5 : Math.min(7, r.defaultMaxWorkingDays + 1),
                      }))
                    }
                  >
                    <Ionicons name="add" size={16} color="#2563EB" />
                  </TouchableOpacity>
                </View>
              </View>

              <View style={styles.ruleRow}>
                <Text style={styles.ruleLabel}>Weekly hours cap</Text>
                <View style={styles.stepper}>
                  <TouchableOpacity
                    style={styles.stepBtn}
                    onPress={() =>
                      setRules((r) => ({
                        ...r,
                        defaultWeeklyHoursLimit: r.defaultWeeklyHoursLimit == null ? null : Math.max(8, r.defaultWeeklyHoursLimit - 4),
                      }))
                    }
                  >
                    <Ionicons name="remove" size={16} color="#2563EB" />
                  </TouchableOpacity>
                  <Text style={styles.stepVal}>{rules.defaultWeeklyHoursLimit == null ? 'Not set' : `${rules.defaultWeeklyHoursLimit}h`}</Text>
                  <TouchableOpacity
                    style={styles.stepBtn}
                    onPress={() =>
                      setRules((r) => ({
                        ...r,
                        defaultWeeklyHoursLimit: r.defaultWeeklyHoursLimit == null ? 40 : Math.min(80, r.defaultWeeklyHoursLimit + 4),
                      }))
                    }
                  >
                    <Ionicons name="add" size={16} color="#2563EB" />
                  </TouchableOpacity>
                </View>
              </View>
            </View>

            {/* Daily Requirements */}
            <Text style={styles.sectionLabel}>DAILY STAFF REQUIRED (MON–SUN)</Text>
            {DAYS.map((dayLabel, dayIdx) => (
              <View key={dayLabel} style={styles.dayCard}>
                <Text style={styles.dayTitle}>{dayLabel}</Text>
                <View style={styles.winGrid}>
                  {WINDOWS.map((win) => (
                    <View key={win} style={styles.winBox}>
                      <Text style={styles.winName}>
                        {win.charAt(0) + win.slice(1).toLowerCase()}
                      </Text>
                      <View style={styles.miniStepper}>
                        <TouchableOpacity
                          style={styles.miniBtn}
                          onPress={() => adjustCount(dayIdx, win, -1)}
                        >
                          <Text style={styles.miniBtnText}>-</Text>
                        </TouchableOpacity>
                        <Text style={styles.miniVal}>{counts[`${dayIdx}:${win}`] ?? 0}</Text>
                        <TouchableOpacity
                          style={styles.miniBtn}
                          onPress={() => adjustCount(dayIdx, win, 1)}
                        >
                          <Text style={styles.miniBtnText}>+</Text>
                        </TouchableOpacity>
                      </View>
                    </View>
                  ))}
                </View>
              </View>
            ))}

            <TouchableOpacity
              style={[styles.saveBtn, saving && { opacity: 0.7 }]}
              disabled={saving}
              onPress={() => void handleSave()}
            >
              {saving ? (
                <ActivityIndicator color="#FFFFFF" size="small" />
              ) : (
                <Ionicons name="checkmark-circle" size={17} color="#FFFFFF" />
              )}
              <Text style={styles.saveBtnText}>Save Staffing Requirements</Text>
            </TouchableOpacity>
          </ScrollView>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(15,23,42,0.5)', justifyContent: 'flex-end' },
  sheet: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    padding: 18,
    maxHeight: '88%',
    maxWidth: 600,
    width: '100%',
    alignSelf: 'center',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
    paddingBottom: 12,
    marginBottom: 12,
  },
  title: { fontSize: 17, fontWeight: '800', color: '#0F172A' },
  sub: { fontSize: 12, color: '#64748B', marginTop: 2 },
  closeBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#F1F5F9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  sectionLabel: { fontSize: 10, fontWeight: '800', color: '#64748B', letterSpacing: 0.4, marginBottom: 6 },
  rulesCard: {
    backgroundColor: '#F8FAFC',
    borderRadius: 14,
    padding: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 14,
  },
  ruleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 8,
  },
  ruleLabel: { fontSize: 13, fontWeight: '700', color: '#0F172A' },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  stepBtn: {
    width: 30,
    height: 30,
    borderRadius: 8,
    backgroundColor: '#EFF6FF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepVal: { fontSize: 14, fontWeight: '800', color: '#0F172A', minWidth: 34, textAlign: 'center' },
  dayCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    padding: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 8,
  },
  dayTitle: { fontSize: 13, fontWeight: '800', color: '#0F172A', marginBottom: 6 },
  winGrid: { flexDirection: 'row', gap: 8 },
  winBox: {
    flex: 1,
    backgroundColor: '#F8FAFC',
    borderRadius: 8,
    padding: 8,
    alignItems: 'center',
  },
  winName: { fontSize: 11, fontWeight: '700', color: '#475569', marginBottom: 4 },
  miniStepper: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  miniBtn: {
    width: 24,
    height: 24,
    borderRadius: 6,
    backgroundColor: '#E2E8F0',
    alignItems: 'center',
    justifyContent: 'center',
  },
  miniBtnText: { fontSize: 14, fontWeight: '800', color: '#0F172A' },
  miniVal: { fontSize: 13, fontWeight: '800', color: '#0F172A', minWidth: 18, textAlign: 'center' },
  saveBtn: {
    marginTop: 8,
    backgroundColor: '#2563EB',
    borderRadius: 14,
    paddingVertical: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  saveBtnText: { fontSize: 14, fontWeight: '800', color: '#FFFFFF' },
});
