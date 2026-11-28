import React, { useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ScrollView, Alert, Platform } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '../store/auth';
import { EmailVerificationModal } from '../components/EmailVerificationModal';
import { ResponsiveContainer } from '../components/ResponsiveLayout';
import { useResponsiveLayout } from '../utils/responsive';
import {
  useScheduleStore,
  PlanTier,
  PLAN_CONFIGS,
  getTrialStatusInfo,
} from '../store/schedule';
import { COPY } from '../constants/copy';
import { PUBLIC_PLAN_CONFIG } from '../constants/plans';

interface ProrationData {
  daysRemaining: number;
  totalCycleDays: number;
  unusedCreditCents: number;
  proratedNewCostCents: number;
  chargeTodayCents: number;
  monthlyTotalCents: number;
  explanation: string;
}

export default function BillingScreen() {
  const router = useRouter();
  const { user } = useAuthStore();
  const layout = useResponsiveLayout();
  const {
    plan,
    seatsLimit,
    subscriptionStatus,
    trialEndsAt,
    teamMembers,
    activatePlan,
  } = useScheduleStore();

  const isCompany = user?.role === 'OWNER' || user?.role === 'MANAGER';
  const [verifyModalVisible, setVerifyModalVisible] = useState(false);
  const [selectedPlan, setSelectedPlan] = useState<PlanTier>(plan || 'TEAM');
  const [targetSeats, setTargetSeats] = useState<number>(
    seatsLimit || PLAN_CONFIGS[plan || 'TEAM'].includedSeats
  );
  const [billingNotice, setBillingNotice] = useState<{ type: 'success' | 'warning'; text: string } | null>(null);

  const handleBack = () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(tabs)/more');
    }
  };

  if (!isCompany) {
    return (
      <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
        <View style={styles.topBar}>
          <TouchableOpacity
            onPress={handleBack}
            style={styles.backButton}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Go back"
          >
            <Ionicons name="arrow-back" size={20} color="#0F172A" />
          </TouchableOpacity>
          <View style={{ flex: 1, marginLeft: 12 }}>
            <Text style={styles.topBarTitle}>{COPY.more.billingTitle}</Text>
            <Text style={styles.topBarSubtitle}>Subscription & team seat capacity</Text>
          </View>
        </View>
        <View style={styles.restrictedBox}>
          <Ionicons name="lock-closed" size={42} color="#2563EB" />
          <Text style={styles.restrictedTitle}>Organization Access Only</Text>
          <Text style={styles.restrictedSub}>
            Billing and subscription plans are managed by your organization owner. Team member accounts do not have billing access.
          </Text>
        </View>
      </SafeAreaView>
    );
  }

  const trialInfo = getTrialStatusInfo(subscriptionStatus, trialEndsAt);
  const activeCount = teamMembers.filter((m) => m.membershipStatus === 'ACTIVE').length;
  const pendingCount = teamMembers.filter((m) => m.membershipStatus === 'PENDING').length;
  const usedSeats = activeCount + pendingCount;

  const handlePickPlan = (tier: PlanTier) => {
    setSelectedPlan(tier);
    setTargetSeats(PLAN_CONFIGS[tier].includedSeats);
    setBillingNotice(null);
  };

  const adjustSeats = (delta: number) => {
    const cfg = PLAN_CONFIGS[selectedPlan];
    if (!cfg.allowsExtraSeats) {
      const msg = `${cfg.name} plan is fixed at ${cfg.includedSeats} seats. Choose Team or Business to add extra seats.`;
      setBillingNotice({ type: 'warning', text: msg });
      if (Platform.OS !== 'web') {
        Alert.alert('Fixed Seat Cap', msg);
      }
      return;
    }
    setBillingNotice(null);
    const next = Math.max(cfg.includedSeats, targetSeats + delta);
    setTargetSeats(next);
  };

  const calcPlanMonthlyCents = (tier: PlanTier, seats: number) => {
    const cfg = PLAN_CONFIGS[tier];
    const extra = Math.max(0, seats - cfg.includedSeats);
    return cfg.priceMonthly * 100 + extra * cfg.extraSeatPrice * 100;
  };

  const calculateLocalProration = (target: PlanTier, seats: number): ProrationData => {
    const newMonthlyCost = calcPlanMonthlyCents(target, seats);

    if (subscriptionStatus === 'TRIALING' || trialInfo.isExpired) {
      return {
        daysRemaining: 30,
        totalCycleDays: 30,
        unusedCreditCents: 0,
        proratedNewCostCents: newMonthlyCost,
        chargeTodayCents: newMonthlyCost,
        monthlyTotalCents: newMonthlyCost,
        explanation: `Activating ${PLAN_CONFIGS[target].name} (${seats} seats) starts your 30-day cycle today at $${(newMonthlyCost / 100).toFixed(2)}/mo.`,
      };
    }

    const currentCost = calcPlanMonthlyCents(plan, seatsLimit);
    const totalCycleDays = 30;
    const daysRemaining = 20;
    const unusedCreditCents = Math.floor((currentCost * daysRemaining) / totalCycleDays);
    const proratedNewCostCents = Math.floor((newMonthlyCost * daysRemaining) / totalCycleDays);
    const chargeTodayCents = Math.max(0, proratedNewCostCents - unusedCreditCents);

    return {
      daysRemaining,
      totalCycleDays,
      unusedCreditCents,
      proratedNewCostCents,
      chargeTodayCents,
      monthlyTotalCents: newMonthlyCost,
      explanation:
        newMonthlyCost === currentCost
          ? `Active on ${PLAN_CONFIGS[target].name} (${seats} seats).`
          : newMonthlyCost < currentCost
          ? `Downgrade scheduled for end of billing cycle ($0.00 due today).`
          : `Mid-cycle upgrade (${seats} seats): Unused credit $${(unusedCreditCents / 100).toFixed(2)}, remaining 20 days $${(proratedNewCostCents / 100).toFixed(2)}. Net due today: $${(chargeTodayCents / 100).toFixed(2)}.`,
    };
  };

  const prorationPreview = calculateLocalProration(selectedPlan, targetSeats);
  const selectedCfg = PLAN_CONFIGS[selectedPlan];
  const extraSeatsCount = Math.max(0, targetSeats - selectedCfg.includedSeats);

  const handleActivatePlan = () => {
    if (user?.emailVerified === false) {
      setVerifyModalVisible(true);
      return;
    }
    activatePlan(selectedPlan, targetSeats);
    const msg = `${selectedCfg.name} plan (${targetSeats} seats) is now active at $${(prorationPreview.monthlyTotalCents / 100).toFixed(2)}/mo.`;
    setBillingNotice({ type: 'success', text: msg });
    if (Platform.OS !== 'web') {
      Alert.alert('Subscription Activated', msg);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
      <View style={styles.topBar}>
        <TouchableOpacity
          onPress={handleBack}
          style={styles.backButton}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Go back"
        >
          <Ionicons name="arrow-back" size={20} color="#0F172A" />
        </TouchableOpacity>
        <View style={{ flex: 1, marginLeft: 12 }}>
          <Text style={styles.topBarTitle}>{COPY.more.billingTitle}</Text>
          <Text style={styles.topBarSubtitle}>Subscription & team seat capacity</Text>
        </View>
      </View>
      <ScrollView
        style={styles.container}
        contentContainerStyle={[
          styles.scrollContent,
          { paddingHorizontal: layout.horizontalPadding },
        ]}
      >
        <ResponsiveContainer variant="dashboard" padded={false}>
        {billingNotice ? (
          <View
            style={[
              styles.noticeBanner,
              billingNotice.type === 'warning' ? styles.noticeBannerWarn : styles.noticeBannerSuccess,
            ]}
          >
            <Ionicons
              name={billingNotice.type === 'warning' ? 'alert-circle' : 'checkmark-circle'}
              size={17}
              color={billingNotice.type === 'warning' ? '#92400E' : '#15803D'}
            />
            <Text
              style={[
                styles.noticeBannerText,
                { color: billingNotice.type === 'warning' ? '#92400E' : '#15803D' },
              ]}
            >
              {billingNotice.text}
            </Text>
            <TouchableOpacity onPress={() => setBillingNotice(null)} accessibilityRole="button" accessibilityLabel="Dismiss">
              <Ionicons name="close" size={16} color={billingNotice.type === 'warning' ? '#92400E' : '#15803D'} />
            </TouchableOpacity>
          </View>
        ) : null}
        {/* Hero Card */}
        <View style={[styles.headerCard, trialInfo.isExpired && { backgroundColor: '#DC2626' }]}>
          <Text style={styles.headerTitle}>
            {trialInfo.isExpired
              ? 'Trial Expired • Read-Only Mode'
              : trialInfo.isTrialing
              ? COPY.trial.shortTrialPill(trialInfo.daysRemaining, PUBLIC_PLAN_CONFIG.trialDays)
              : `${PLAN_CONFIGS[plan].name} Plan Active`}
          </Text>
          <Text style={styles.headerSub}>
            {trialInfo.isExpired
              ? 'Activate Starter, Team, or Business below to unlock editing & invites.'
              : trialInfo.isTrialing
              ? COPY.trial.badgeTagline(PUBLIC_PLAN_CONFIG.trialDays, PUBLIC_PLAN_CONFIG.trialSeats)
              : `${seatsLimit} total team seats allocated on your current cycle.`}
          </Text>
          <View style={styles.banner}>
            <Ionicons name="people" size={13} color="#FFFFFF" style={{ marginRight: 6 }} />
            <Text style={styles.bannerText}>
              Seats Used: {usedSeats} of {seatsLimit} committed
            </Text>
          </View>
        </View>

        {/* 3 Plan Cards */}
        <View
          style={[
            styles.planList,
            layout.width >= 768 && { flexDirection: 'row', gap: layout.gutter },
          ]}
        >
          {(['STARTER', 'TEAM', 'BUSINESS'] as PlanTier[]).map((tier) => {
            const cfg = PLAN_CONFIGS[tier];
            const isSelected = selectedPlan === tier;
            const isCurrentActive = subscriptionStatus === 'ACTIVE' && plan === tier;
            return (
              <TouchableOpacity
                key={tier}
                style={[
                  styles.planCard,
                  isSelected && styles.selectedPlanCard,
                  layout.width >= 768 && { flex: 1 },
                ]}
                onPress={() => handlePickPlan(tier)}
                activeOpacity={0.85}
              >
                <View style={{ flex: 1 }}>
                  <View style={styles.planTopRow}>
                    <Text style={styles.planName}>{cfg.name}</Text>
                    {isCurrentActive && (
                      <View style={styles.activePill}>
                        <Text style={styles.activePillText}>Current</Text>
                      </View>
                    )}
                  </View>
                  <Text style={styles.planSeats}>{cfg.subtitle}</Text>
                </View>

                <Text style={styles.planPrice}>
                  ${cfg.priceMonthly}
                  <Text style={styles.period}>/mo</Text>
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>

        {/* Extra Seat Capacity Configurator */}
        <View style={styles.seatAdjustCard}>
          <View style={{ flex: 1 }}>
            <Text style={styles.seatAdjustTitle}>Configure Team Seats</Text>
            <Text style={styles.seatAdjustSub}>
              {selectedCfg.allowsExtraSeats
                ? `${selectedCfg.includedSeats} base + ${extraSeatsCount} extra ($${selectedCfg.extraSeatPrice}/seat)`
                : `Fixed at ${selectedCfg.includedSeats} seats (upgrade to add extra)`}
            </Text>
          </View>

          <View style={styles.stepperRow}>
            <TouchableOpacity
              style={[styles.stepBtn, !selectedCfg.allowsExtraSeats && { opacity: 0.4 }]}
              onPress={() => adjustSeats(-1)}
            >
              <Ionicons name="remove" size={18} color="#2563EB" />
            </TouchableOpacity>
            <Text style={styles.stepVal}>{targetSeats}</Text>
            <TouchableOpacity
              style={[styles.stepBtn, !selectedCfg.allowsExtraSeats && { opacity: 0.4 }]}
              onPress={() => adjustSeats(1)}
            >
              <Ionicons name="add" size={18} color="#2563EB" />
            </TouchableOpacity>
          </View>
        </View>

        {/* Proration Summary */}
        <View style={styles.prorationBox}>
          <View style={styles.boxTitleRow}>
            <Ionicons name="card-outline" size={18} color="#2563EB" style={{ marginRight: 6 }} />
            <Text style={styles.prorationTitle}>Proration & Checkout</Text>
          </View>

          <Text style={styles.explanationText}>{prorationPreview.explanation}</Text>
          <View style={styles.divider} />

          <View style={styles.row}>
            <Text style={styles.rowLabel}>Monthly Plan Rate ({targetSeats} seats):</Text>
            <Text style={styles.rowValue}>${(prorationPreview.monthlyTotalCents / 100).toFixed(2)}/mo</Text>
          </View>
          <View style={styles.row}>
            <Text style={styles.rowLabel}>Unused Cycle Credit:</Text>
            <Text style={[styles.rowValue, { color: '#059669' }]}>
              -${(prorationPreview.unusedCreditCents / 100).toFixed(2)}
            </Text>
          </View>
          <View style={styles.totalRow}>
            <Text style={styles.totalLabel}>Due Today:</Text>
            <Text style={styles.totalAmount}>
              ${(prorationPreview.chargeTodayCents / 100).toFixed(2)}
            </Text>
          </View>

          <TouchableOpacity
            style={styles.checkoutButton}
            activeOpacity={0.85}
            onPress={handleActivatePlan}
          >
            <Ionicons name="checkmark-circle" size={18} color="#FFFFFF" style={{ marginRight: 8 }} />
            <Text style={styles.checkoutText}>
              Activate {selectedCfg.name} (${(prorationPreview.chargeTodayCents / 100).toFixed(2)})
            </Text>
          </TouchableOpacity>
        </View>
        </ResponsiveContainer>
      </ScrollView>

      <EmailVerificationModal
        visible={verifyModalVisible}
        onClose={() => setVerifyModalVisible(false)}
        contextSubtitle={COPY.emailVerification.gatePromptSub}
        onVerified={() => {
          activatePlan(selectedPlan, targetSeats);
          const msg = `${selectedCfg.name} plan (${targetSeats} seats) is now active at $${(prorationPreview.monthlyTotalCents / 100).toFixed(2)}/mo.`;
          setBillingNotice({ type: 'success', text: msg });
          if (Platform.OS !== 'web') {
            Alert.alert('Subscription Activated', msg);
          }
        }}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: '#F0F4FF' },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  backButton: {
    width: 40,
    height: 40,
    borderRadius: 12,
    backgroundColor: '#F1F5F9',
    justifyContent: 'center',
    alignItems: 'center',
  },
  topBarTitle: { fontSize: 16, fontWeight: '700', color: '#0F172A' },
  topBarSubtitle: { fontSize: 12, color: '#64748B', marginTop: 1 },
  noticeBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: 1,
    marginBottom: 12,
  },
  noticeBannerSuccess: {
    backgroundColor: '#DCFCE7',
    borderColor: '#86EFAC',
  },
  noticeBannerWarn: {
    backgroundColor: '#FEF3C7',
    borderColor: '#FDE68A',
  },
  noticeBannerText: { flex: 1, fontSize: 12.5, fontWeight: '600', lineHeight: 17 },
  container: { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 36 },
  restrictedBox: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 32 },
  restrictedTitle: { fontSize: 19, fontWeight: '800', color: '#0F172A', marginTop: 14, marginBottom: 6 },
  restrictedSub: { fontSize: 13, color: '#64748B', textAlign: 'center', lineHeight: 20 },
  headerCard: { backgroundColor: '#2563EB', padding: 18, borderRadius: 20, marginBottom: 14 },
  headerTitle: { fontSize: 20, fontWeight: '800', color: '#FFFFFF' },
  headerSub: { fontSize: 12, color: '#DBEAFE', marginTop: 4, marginBottom: 12 },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.18)',
    paddingVertical: 7,
    paddingHorizontal: 11,
    borderRadius: 10,
    alignSelf: 'flex-start',
  },
  bannerText: { fontSize: 11, fontWeight: '700', color: '#FFFFFF' },
  planList: { gap: 10, marginBottom: 14 },
  planCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    padding: 15,
    borderRadius: 18,
    borderWidth: 1.5,
    borderColor: '#DBEAFE',
  },
  selectedPlanCard: { borderColor: '#2563EB', backgroundColor: '#EFF6FF' },
  planTopRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 3 },
  planName: { fontSize: 16, fontWeight: '800', color: '#0F172A' },
  activePill: { backgroundColor: '#DBEAFE', paddingHorizontal: 7, paddingVertical: 2, borderRadius: 6 },
  activePillText: { fontSize: 10, fontWeight: '800', color: '#2563EB' },
  planSeats: { fontSize: 12, color: '#475569', fontWeight: '600' },
  planPrice: { fontSize: 22, fontWeight: '900', color: '#0F172A' },
  period: { fontSize: 12, fontWeight: '500', color: '#64748B' },
  seatAdjustCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    padding: 15,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    marginBottom: 14,
  },
  seatAdjustTitle: { fontSize: 14, fontWeight: '800', color: '#0F172A' },
  seatAdjustSub: { fontSize: 11, color: '#64748B', marginTop: 2 },
  stepperRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  stepBtn: {
    width: 34,
    height: 34,
    borderRadius: 10,
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    justifyContent: 'center',
    alignItems: 'center',
  },
  stepVal: { fontSize: 16, fontWeight: '900', color: '#0F172A', minWidth: 26, textAlign: 'center' },
  prorationBox: {
    backgroundColor: '#FFFFFF',
    padding: 18,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: '#DBEAFE',
  },
  boxTitleRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 8 },
  prorationTitle: { fontSize: 16, fontWeight: '800', color: '#0F172A' },
  explanationText: { fontSize: 12, color: '#475569', lineHeight: 18 },
  divider: { height: 1, backgroundColor: '#EFF6FF', marginVertical: 12 },
  row: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 8 },
  rowLabel: { fontSize: 13, color: '#64748B' },
  rowValue: { fontSize: 13, fontWeight: '700', color: '#0F172A' },
  totalRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 4, marginBottom: 16 },
  totalLabel: { fontSize: 15, fontWeight: '800', color: '#0F172A' },
  totalAmount: { fontSize: 22, fontWeight: '900', color: '#2563EB' },
  checkoutButton: {
    flexDirection: 'row',
    backgroundColor: '#2563EB',
    paddingVertical: 14,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkoutText: { color: '#FFFFFF', fontWeight: '800', fontSize: 14 },
});
