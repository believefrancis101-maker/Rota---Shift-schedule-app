import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ScrollView, Alert, Platform } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { getActiveOrgRole, useAuthStore } from '../store/auth';
import { ResponsiveContainer } from '../components/ResponsiveLayout';
import { useResponsiveLayout } from '../utils/responsive';
import { API_BASE_URL } from '../utils/api';
import {
  describeProrationTiming,
  formatUsdCents,
  parseProrationPreview,
  type ProrationPreview,
} from '../utils/billingPreview';
import {
  useScheduleStore,
  PlanTier,
  SubscriptionStatus,
  PLAN_CONFIGS,
  getTrialStatusInfo,
} from '../store/schedule';
import { COPY } from '../constants/copy';
import { PUBLIC_PLAN_CONFIG } from '../constants/plans';

interface BillingSummary {
  plan: PlanTier;
  seatsLimit: number;
  activeSeats: number;
  pendingSeats: number;
  subscriptionStatus: string;
  trialEndsAt: string | null;
}

function isValidPlanTier(value: unknown): value is PlanTier {
  return value === 'STARTER' || value === 'TEAM' || value === 'BUSINESS';
}

function parseBillingSummary(raw: unknown): BillingSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!isValidPlanTier(obj.plan)) return null;
  if (typeof obj.seatsLimit !== 'number' || !Number.isFinite(obj.seatsLimit) || obj.seatsLimit <= 0) {
    return null;
  }
  if (typeof obj.activeSeats !== 'number' || !Number.isFinite(obj.activeSeats) || obj.activeSeats < 0) {
    return null;
  }
  if (typeof obj.pendingSeats !== 'number' || !Number.isFinite(obj.pendingSeats) || obj.pendingSeats < 0) {
    return null;
  }
  if (typeof obj.subscriptionStatus !== 'string' || !obj.subscriptionStatus.trim()) {
    return null;
  }
  if (obj.trialEndsAt !== null && typeof obj.trialEndsAt !== 'string') {
    return null;
  }
  return {
    plan: obj.plan,
    seatsLimit: Math.floor(obj.seatsLimit),
    activeSeats: Math.floor(obj.activeSeats),
    pendingSeats: Math.floor(obj.pendingSeats),
    subscriptionStatus: obj.subscriptionStatus,
    trialEndsAt: obj.trialEndsAt,
  };
}

export default function BillingScreen() {
  const router = useRouter();
  const { user, accessToken } = useAuthStore();
  const layout = useResponsiveLayout();
  const {
    plan,
    seatsLimit,
    subscriptionStatus,
    trialEndsAt,
    teamMembers,
    teamId,
  } = useScheduleStore();

  const activeOrgId = (user?.teamId || '').trim();
  const syncedToActiveOrg = Boolean(activeOrgId && teamId === activeOrgId);
  const activeOrgRole = getActiveOrgRole(user, activeOrgId);
  const isOwner = Boolean(activeOrgId && activeOrgRole === 'OWNER');
  const isManager = Boolean(activeOrgId && activeOrgRole === 'MANAGER');
  const [serverBilling, setServerBilling] = useState<BillingSummary | null>(null);
  const [serverPreview, setServerPreview] = useState<ProrationPreview | null>(null);
  const [billingError, setBillingError] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [selectedPlan, setSelectedPlan] = useState<PlanTier>(
    syncedToActiveOrg ? (plan || 'TEAM') : 'TEAM'
  );
  const [targetSeats, setTargetSeats] = useState<number>(
    syncedToActiveOrg
      ? (seatsLimit || PLAN_CONFIGS[plan || 'TEAM'].includedSeats)
      : PLAN_CONFIGS.TEAM.includedSeats
  );
  const [billingNotice, setBillingNotice] = useState<{ type: 'success' | 'warning'; text: string } | null>(null);

  const handleBack = () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(tabs)/more');
    }
  };

  useEffect(() => {
    let active = true;
    if (!isOwner || !activeOrgId || !accessToken) {
      setServerBilling(null);
      setServerPreview(null);
      setBillingError(null);
      setPreviewError(null);
      return () => { active = false; };
    }
    (async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/api/teams/${activeOrgId}/billing/summary`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const raw = await res.json();
        const parsed = parseBillingSummary(raw);
        if (!parsed) throw new Error('Malformed billing summary');
        if (active) {
          setServerBilling(parsed);
          setBillingError(null);
        }
      } catch {
        if (active) {
          setServerBilling(null);
          setBillingError('Billing information is temporarily unavailable.');
        }
      }
    })();
    return () => { active = false; };
  }, [isOwner, activeOrgId, accessToken]);

  useEffect(() => {
    if (!serverBilling) return;
    setSelectedPlan(serverBilling.plan);
    setTargetSeats(serverBilling.seatsLimit);
  }, [serverBilling]);

  useEffect(() => {
    let active = true;
    if (!isOwner || !activeOrgId || !accessToken || !serverBilling) {
      setServerPreview(null);
      setPreviewError(null);
      return () => { active = false; };
    }
    setServerPreview(null);
    setPreviewError(null);
    (async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/api/teams/${activeOrgId}/billing/proration-preview`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
          body: JSON.stringify({ targetPlan: selectedPlan, targetSeats }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const raw = await res.json();
        const parsed = parseProrationPreview(raw);
        if (!parsed) {
          if (active) {
            setServerPreview(null);
            setPreviewError('Proration preview from the server is incomplete or unavailable.');
          }
          return;
        }
        if (active) {
          setServerPreview(parsed);
          setPreviewError(null);
        }
      } catch {
        if (active) {
          setServerPreview(null);
          setPreviewError('Proration preview is temporarily unavailable.');
        }
      }
    })();
    return () => { active = false; };
  }, [selectedPlan, targetSeats, serverBilling, isOwner, activeOrgId, accessToken]);

  const authoritativePlan = serverBilling?.plan ?? (syncedToActiveOrg ? plan : 'STARTER');
  const authoritativeStatus =
    serverBilling?.subscriptionStatus ?? (syncedToActiveOrg ? subscriptionStatus : 'TRIALING');
  const authoritativeTrialEndsAt =
    serverBilling?.trialEndsAt ??
    (syncedToActiveOrg ? trialEndsAt : undefined) ??
    new Date(0).toISOString();
  const authoritativeSeatsLimit =
    serverBilling?.seatsLimit ?? (syncedToActiveOrg ? seatsLimit : 0);
  const trialInfo = getTrialStatusInfo(authoritativeStatus as SubscriptionStatus, authoritativeTrialEndsAt);
  const serverUsedSeats = serverBilling ? serverBilling.activeSeats + serverBilling.pendingSeats : null;
  const usedSeats =
    serverUsedSeats ??
    (syncedToActiveOrg
      ? teamMembers.filter((m) => m.membershipStatus === 'ACTIVE' || m.membershipStatus === 'PENDING').length
      : 0);

  const handlePickPlan = (tier: PlanTier) => {
    if (!isOwner) return;
    setSelectedPlan(tier);
    setTargetSeats(PLAN_CONFIGS[tier].includedSeats);
    setBillingNotice(null);
  };

  const adjustSeats = (delta: number) => {
    if (!isOwner) return;
    const cfg = PLAN_CONFIGS[selectedPlan];
    if (!cfg.allowsExtraSeats) {
      const msg = `${cfg.name} plan is fixed at ${cfg.includedSeats} seats. Choose Team or Business to add extra seats.`;
      setBillingNotice({ type: 'warning', text: msg });
      if (Platform.OS !== 'web') Alert.alert('Fixed Seat Cap', msg);
      return;
    }
    setBillingNotice(null);
    setTargetSeats(Math.max(cfg.includedSeats, targetSeats + delta));
  };

  const selectedCfg = PLAN_CONFIGS[selectedPlan];
  const extraSeatsCount = Math.max(0, targetSeats - selectedCfg.includedSeats);

  const handleManageSubscription = () => {
    setBillingNotice({
      type: 'warning',
      text: 'Subscription purchases are completed in web billing. This screen never activates a paid plan locally.',
    });
  };

  const timingDisplay = serverPreview ? describeProrationTiming(serverPreview, targetSeats) : null;

  if (!isOwner) {
    const restrictedTitle = isManager ? 'Organisation Owner Required' : 'Organization Access Only';
    const restrictedMessage = isManager
      ? 'Billing, subscription plans, and seat capacity purchases are restricted to your organisation Owner. Please contact your organisation Owner regarding billing changes.'
      : !activeOrgId || !activeOrgRole
        ? 'Active organisation Owner access could not be verified. Only an organisation Owner can access billing.'
        : 'Billing and subscription plans are managed by your organisation Owner. Team member accounts do not have billing access.';

    return (
      <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
        <View style={styles.topBar}>
          <TouchableOpacity onPress={handleBack} style={styles.backButton} hitSlop={8} accessibilityRole="button" accessibilityLabel="Go back">
            <Ionicons name="arrow-back" size={20} color="#0F172A" />
          </TouchableOpacity>
          <View style={{ flex: 1, marginLeft: 12 }}>
            <Text style={styles.topBarTitle}>{COPY.more.billingTitle}</Text>
            <Text style={styles.topBarSubtitle}>Subscription & team seat capacity</Text>
          </View>
        </View>
        <View style={styles.restrictedBox}>
          <Ionicons name="lock-closed" size={42} color="#2563EB" />
          <Text style={styles.restrictedTitle}>{restrictedTitle}</Text>
          <Text style={styles.restrictedSub}>{restrictedMessage}</Text>
        </View>
      </SafeAreaView>
    );
  }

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
        {billingError ? (
          <View style={[styles.noticeBanner, styles.noticeBannerWarn]}>
            <Ionicons name="alert-circle" size={17} color="#92400E" />
            <Text style={[styles.noticeBannerText, { color: '#92400E' }]}>{billingError}</Text>
          </View>
        ) : null}
        {/* Hero Card */}
        <View style={[styles.headerCard, trialInfo.isExpired && { backgroundColor: '#DC2626' }]}>
          <Text style={styles.headerTitle}>
            {trialInfo.isExpired
              ? 'Trial Expired • Read-Only Mode'
              : trialInfo.isTrialing
              ? COPY.trial.shortTrialPill(trialInfo.daysRemaining, PUBLIC_PLAN_CONFIG.trialDays)
              : `${PLAN_CONFIGS[authoritativePlan].name} Plan Active`}
          </Text>
          <Text style={styles.headerSub}>
            {trialInfo.isExpired
              ? 'Manage your subscription in web billing to unlock editing & invites.'
              : trialInfo.isTrialing
              ? COPY.trial.badgeTagline(PUBLIC_PLAN_CONFIG.trialDays, PUBLIC_PLAN_CONFIG.trialSeats)
              : `${authoritativeSeatsLimit} total team seats allocated on your current cycle.`}
          </Text>
          <View style={styles.banner}>
            <Ionicons name="people" size={13} color="#FFFFFF" style={{ marginRight: 6 }} />
            <Text style={styles.bannerText}>
              Seats Used: {usedSeats} of {authoritativeSeatsLimit} committed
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
            const isCurrentActive = authoritativeStatus === 'ACTIVE' && authoritativePlan === tier;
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

          {serverPreview && timingDisplay ? (
            <View
              style={[
                styles.timingPill,
                timingDisplay.isScheduled ? styles.timingPillScheduled : styles.timingPillImmediate,
              ]}
            >
              <Text
                style={[
                  styles.timingPillText,
                  timingDisplay.isScheduled ? styles.timingPillTextScheduled : styles.timingPillTextImmediate,
                ]}
              >
                {timingDisplay.badgeText}
              </Text>
            </View>
          ) : null}

          <Text style={styles.explanationText}>
            {serverPreview
              ? serverPreview.breakdown.explanation
              : previewError ?? billingError ?? 'Loading authoritative proration from the server…'}
          </Text>
          {timingDisplay ? (
            <Text style={styles.timingHintText}>{timingDisplay.timingHint}</Text>
          ) : null}
          <View style={styles.divider} />

          {serverPreview && timingDisplay ? (
            <>
              <View style={styles.row}>
                <Text style={styles.rowLabel}>{timingDisplay.rateLabel}</Text>
                <Text style={styles.rowValue}>
                  {formatUsdCents(serverPreview.breakdown.newPlanCostTotal)}/mo
                </Text>
              </View>
              <View style={styles.row}>
                <Text style={styles.rowLabel}>Unused Cycle Credit:</Text>
                <Text style={[styles.rowValue, { color: '#059669' }]}>
                  {serverPreview.scheduledForNextCycle
                    ? formatUsdCents(serverPreview.breakdown.unusedCreditCents)
                    : `-${formatUsdCents(serverPreview.breakdown.unusedCreditCents)}`}
                </Text>
              </View>
              <View style={styles.totalRow}>
                <Text style={styles.totalLabel}>
                  {serverPreview.scheduledForNextCycle ? 'Due Today (Scheduled):' : 'Due Today:'}
                </Text>
                <Text style={styles.totalAmount}>
                  {formatUsdCents(serverPreview.chargeTodayCents)}
                </Text>
              </View>
            </>
          ) : null}

          <TouchableOpacity
            style={[styles.checkoutButton, (!isOwner || !serverPreview) && { opacity: 0.5 }]}
            activeOpacity={0.85}
            disabled={!isOwner || !serverPreview}
            onPress={handleManageSubscription}
          >
            <Ionicons name="information-circle" size={18} color="#FFFFFF" style={{ marginRight: 8 }} />
            <Text style={styles.checkoutText}>
              {isOwner ? 'Manage subscription in web billing' : 'Only the organisation Owner can manage billing'}
            </Text>
          </TouchableOpacity>
        </View>
        </ResponsiveContainer>
      </ScrollView>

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
  timingPill: {
    alignSelf: 'flex-start',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
    marginBottom: 8,
  },
  timingPillScheduled: { backgroundColor: '#FEF3C7' },
  timingPillImmediate: { backgroundColor: '#DBEAFE' },
  timingPillText: { fontSize: 11, fontWeight: '800' },
  timingPillTextScheduled: { color: '#92400E' },
  timingPillTextImmediate: { color: '#1D4ED8' },
  explanationText: { fontSize: 12, color: '#475569', lineHeight: 18 },
  timingHintText: { fontSize: 11.5, color: '#64748B', marginTop: 4, lineHeight: 16 },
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
