/**
 * Rota Proration & 14-Day Trial Engine
 *
 * New Company Signups receive a 14-Day Free Trial (full features, 40 seats on BUSINESS tier).
 * After 14 days without payment, workspace becomes read-only ('EXPIRED').
 *
 * Paid Plans:
 * - STARTER:  $20/mo  (5 fixed seats, hard cap at 5)
 * - TEAM:     $50/mo  (15 seats included + $3.00 per extra seat)
 * - BUSINESS: $120/mo (40 seats included + $2.00 per extra seat)
 *
 * All amounts are calculated in integer cents (USD minor units) with Math.floor().
 */

export type PlanType = 'STARTER' | 'TEAM' | 'BUSINESS';

export type SubscriptionStatus = 'TRIALING' | 'ACTIVE' | 'EXPIRED' | 'GRACE_PERIOD' | 'SUSPENDED';

export interface PlanDetails {
  type: PlanType;
  name: string;
  baseCostCents: number;
  includedSeats: number;
  extraSeatCostCents: number;
  allowsExtraSeats: boolean;
  maxSeatsHardCap?: number;
  description: string;
}

export const TRIAL_DURATION_DAYS = 14;
export const TRIAL_SEAT_LIMIT = 40;
export const TRIAL_REMINDER_THRESHOLD_DAYS = 4;

export const PLANS: Record<PlanType, PlanDetails> = {
  STARTER: {
    type: 'STARTER',
    name: 'Starter',
    baseCostCents: 2000, // $20.00
    includedSeats: 5,
    extraSeatCostCents: 0,
    allowsExtraSeats: false,
    maxSeatsHardCap: 5,
    description: '5 fixed staff seats',
  },
  TEAM: {
    type: 'TEAM',
    name: 'Team',
    baseCostCents: 5000, // $50.00
    includedSeats: 15,
    extraSeatCostCents: 300, // $3.00 per extra seat
    allowsExtraSeats: true,
    description: '15 seats included + $3/extra seat',
  },
  BUSINESS: {
    type: 'BUSINESS',
    name: 'Business',
    baseCostCents: 12000, // $120.00
    includedSeats: 40,
    extraSeatCostCents: 200, // $2.00 per extra seat
    allowsExtraSeats: true,
    description: '40 seats included + $2/extra seat',
  },
};

export interface SubscriptionState {
  plan: PlanType;
  seats: number;
  cycleStart: Date;
  cycleEnd: Date;
  status: SubscriptionStatus;
  trialStartsAt?: Date;
  trialEndsAt?: Date;
  gracePeriodEnd?: Date;
}

export interface TrialEvaluation {
  isTrialing: boolean;
  isTrialExpired: boolean;
  isReadOnlyLocked: boolean;
  daysRemaining: number;
  showUpgradeReminder: boolean;
}

export interface ProrationResult {
  chargeTodayCents: number;
  creditRemainingCents: number;
  refundTodayCents: number;
  effectiveImmediately: boolean;
  scheduledForNextCycle: boolean;
  newPlan: PlanType;
  newSeats: number;
  daysRemaining: number;
  totalCycleDays: number;
  breakdown: {
    currentPlanCostTotal: number;
    newPlanCostTotal: number;
    unusedCreditCents: number;
    proratedNewCostCents: number;
    explanation: string;
  };
}

export function evaluateTrialStatus(
  status: SubscriptionStatus,
  trialEndsAt: Date,
  now: Date = new Date()
): TrialEvaluation {
  if (status === 'ACTIVE') {
    return {
      isTrialing: false,
      isTrialExpired: false,
      isReadOnlyLocked: false,
      daysRemaining: 0,
      showUpgradeReminder: false,
    };
  }

  if (status === 'EXPIRED' || status === 'SUSPENDED') {
    return {
      isTrialing: false,
      isTrialExpired: true,
      isReadOnlyLocked: true,
      daysRemaining: 0,
      showUpgradeReminder: true,
    };
  }

  if (status === 'GRACE_PERIOD') {
    return {
      isTrialing: false,
      isTrialExpired: false,
      isReadOnlyLocked: false,
      daysRemaining: 0,
      showUpgradeReminder: true,
    };
  }

  const msRemaining = trialEndsAt.getTime() - now.getTime();
  if (msRemaining <= 0) {
    return {
      isTrialing: false,
      isTrialExpired: true,
      isReadOnlyLocked: true,
      daysRemaining: 0,
      showUpgradeReminder: true,
    };
  }

  const MS_PER_DAY = 1000 * 60 * 60 * 24;
  const daysRemaining = Math.ceil(msRemaining / MS_PER_DAY);

  return {
    isTrialing: true,
    isTrialExpired: false,
    isReadOnlyLocked: false,
    daysRemaining,
    showUpgradeReminder: daysRemaining <= TRIAL_REMINDER_THRESHOLD_DAYS,
  };
}

export function calculateMonthlyCostCents(planType: PlanType, totalSeats: number): number {
  const plan = PLANS[planType];
  if (!plan) throw new Error(`Unknown plan type: ${planType}`);

  if (totalSeats > plan.includedSeats) {
    if (!plan.allowsExtraSeats) {
      throw new Error(`Plan ${plan.name} has a fixed cap of ${plan.includedSeats} seats.`);
    }
    const extraSeats = totalSeats - plan.includedSeats;
    return plan.baseCostCents + extraSeats * plan.extraSeatCostCents;
  }

  return plan.baseCostCents;
}

export function assertSeatCapacityAllowed(planType: PlanType, requestedSeats: number): void {
  const plan = PLANS[planType];
  if (!plan) throw new Error(`Unknown plan type: ${planType}`);

  if (plan.maxSeatsHardCap !== undefined && requestedSeats > plan.maxSeatsHardCap) {
    throw new Error(
      `Plan ${plan.name} has a hard limit of ${plan.maxSeatsHardCap} seats. Upgrade to Team or Business to add more staff.`
    );
  }
}

export function calculateProration(
  current: SubscriptionState,
  targetPlan: PlanType,
  targetSeats: number,
  asOfDate: Date = new Date()
): ProrationResult {
  assertSeatCapacityAllowed(targetPlan, targetSeats);

  const newTotalMonthlyCost = calculateMonthlyCostCents(targetPlan, targetSeats);

  // Converting from 14-day Trial or Expired Workspace starts a fresh paid cycle today
  if (current.status === 'TRIALING' || current.status === 'EXPIRED') {
    return {
      chargeTodayCents: newTotalMonthlyCost,
      creditRemainingCents: 0,
      refundTodayCents: 0,
      effectiveImmediately: true,
      scheduledForNextCycle: false,
      newPlan: targetPlan,
      newSeats: targetSeats,
      daysRemaining: 30,
      totalCycleDays: 30,
      breakdown: {
        currentPlanCostTotal: 0,
        newPlanCostTotal: newTotalMonthlyCost,
        unusedCreditCents: 0,
        proratedNewCostCents: newTotalMonthlyCost,
        explanation: `Activating ${PLANS[targetPlan].name} (${targetSeats} seats) for $${(newTotalMonthlyCost / 100).toFixed(2)}/mo. Full 30-day cycle starts today.`,
      },
    };
  }

  const cycleStartMs = current.cycleStart.getTime();
  const cycleEndMs = current.cycleEnd.getTime();
  const asOfMs = asOfDate.getTime();

  if (asOfMs < cycleStartMs || asOfMs > cycleEndMs) {
    throw new Error('Proration asOfDate must fall within the current billing cycle');
  }

  const MS_PER_DAY = 1000 * 60 * 60 * 24;
  const totalCycleDays = Math.round((cycleEndMs - cycleStartMs) / MS_PER_DAY);
  const daysElapsed = Math.floor((asOfMs - cycleStartMs) / MS_PER_DAY);
  const daysRemaining = Math.max(0, totalCycleDays - daysElapsed);

  const currentTotalMonthlyCost = calculateMonthlyCostCents(current.plan, current.seats);
  const isDowngrade = newTotalMonthlyCost < currentTotalMonthlyCost;

  if (isDowngrade) {
    return {
      chargeTodayCents: 0,
      creditRemainingCents: 0,
      refundTodayCents: 0,
      effectiveImmediately: false,
      scheduledForNextCycle: true,
      newPlan: targetPlan,
      newSeats: targetSeats,
      daysRemaining,
      totalCycleDays,
      breakdown: {
        currentPlanCostTotal: currentTotalMonthlyCost,
        newPlanCostTotal: newTotalMonthlyCost,
        unusedCreditCents: 0,
        proratedNewCostCents: 0,
        explanation: `Downgrade from ${current.plan} ($${(currentTotalMonthlyCost / 100).toFixed(2)}) to ${targetPlan} ($${(newTotalMonthlyCost / 100).toFixed(2)}) scheduled for next cycle on ${current.cycleEnd.toISOString().split('T')[0]}.`,
      },
    };
  }

  if (newTotalMonthlyCost === currentTotalMonthlyCost) {
    return {
      chargeTodayCents: 0,
      creditRemainingCents: 0,
      refundTodayCents: 0,
      effectiveImmediately: true,
      scheduledForNextCycle: false,
      newPlan: targetPlan,
      newSeats: targetSeats,
      daysRemaining,
      totalCycleDays,
      breakdown: {
        currentPlanCostTotal: currentTotalMonthlyCost,
        newPlanCostTotal: newTotalMonthlyCost,
        unusedCreditCents: 0,
        proratedNewCostCents: 0,
        explanation: 'No change in monthly billing cost.',
      },
    };
  }

  const unusedCreditCents = Math.floor((currentTotalMonthlyCost * daysRemaining) / totalCycleDays);
  const proratedNewCostCents = Math.floor((newTotalMonthlyCost * daysRemaining) / totalCycleDays);
  const chargeTodayCents = Math.max(0, proratedNewCostCents - unusedCreditCents);

  return {
    chargeTodayCents,
    creditRemainingCents: 0,
    refundTodayCents: 0,
    effectiveImmediately: true,
    scheduledForNextCycle: false,
    newPlan: targetPlan,
    newSeats: targetSeats,
    daysRemaining,
    totalCycleDays,
    breakdown: {
      currentPlanCostTotal: currentTotalMonthlyCost,
      newPlanCostTotal: newTotalMonthlyCost,
      unusedCreditCents,
      proratedNewCostCents,
      explanation: `Upgrade charged: Unused credit ${unusedCreditCents} cents, remaining cost ${proratedNewCostCents} cents. Net today: $${(chargeTodayCents / 100).toFixed(2)}.`,
    },
  };
}

export function evaluateGracePeriod(
  paymentFailedAt: Date,
  now: Date = new Date(),
  gracePeriodDays: number = 7
): { isGracePeriodActive: boolean; isSuspended: boolean; daysRemaining: number } {
  const MS_PER_DAY = 1000 * 60 * 60 * 24;
  const elapsedDays = (now.getTime() - paymentFailedAt.getTime()) / MS_PER_DAY;
  const daysRemaining = Math.max(0, Math.ceil(gracePeriodDays - elapsedDays));

  if (elapsedDays <= gracePeriodDays) {
    return {
      isGracePeriodActive: true,
      isSuspended: false,
      daysRemaining,
    };
  }

  return {
    isGracePeriodActive: false,
    isSuspended: true,
    daysRemaining: 0,
  };
}
