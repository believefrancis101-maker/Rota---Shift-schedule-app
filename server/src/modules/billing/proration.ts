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
  /** Optional current usage; active + pending counts. `seats` is limit/current seats, not usage. */
  activeSeats?: number;
  pendingSeats?: number;
  occupiedSeats?: number;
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
  if (!Number.isInteger(totalSeats) || totalSeats <= 0) throw new Error('Seat count must be a positive integer');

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

  if (!Number.isInteger(requestedSeats) || requestedSeats <= 0) {
    throw new Error('Seat count must be a positive integer');
  }

  if (plan.maxSeatsHardCap !== undefined && requestedSeats > plan.maxSeatsHardCap) {
    throw new Error(
      `Plan ${plan.name} has a hard limit of ${plan.maxSeatsHardCap} seats. Upgrade to Team or Business to add more staff.`
    );
  }
}

export type ScheduledDowngradePhase = 'REQUEST' | 'PERIOD_END';

export interface ScheduledDowngradeSafetyInput {
  currentPlan: PlanType;
  currentSeats: number;
  targetPlan: PlanType;
  targetSeats: number;
  activeSeats: number;
  pendingSeats: number;
  occupiedSeats?: number; // optional explicit occupied; defaults to active + pending
  phase: ScheduledDowngradePhase;
}

export interface ScheduledDowngradeSafetyResult {
  phase: ScheduledDowngradePhase;
  ok: boolean;
  blocked: boolean;
  rejectAtRequest: boolean;
  applyAtPeriodEnd: boolean;
  keepCurrentPlan: boolean;
  flagOwnerNotification: boolean; // owner notification required in step 5
  notification?: 'OWNER_NOTIFICATION_REQUIRED';
  neverRemoveMembers: true;
  occupiedSeats: number;
  targetSeats: number;
  effectivePlan: PlanType;
  effectiveSeats: number;
  reason?: 'SEAT_LIMIT_EXCEEDS_TARGET';
}

/**
 * Pure scheduled downgrade / seat reduction safety.
 * Reject request if active+pending > target. At period end re-check; if still exceeded do NOT apply,
 * keep current plan, flag owner notification (step 5), never remove members.
 */
export function evaluateScheduledDowngradeSafety(input: ScheduledDowngradeSafetyInput): ScheduledDowngradeSafetyResult {
  const active = input.activeSeats;
  const pending = input.pendingSeats;
  if (!Number.isInteger(active) || active < 0 || !Number.isInteger(pending) || pending < 0) {
    throw new Error('activeSeats and pendingSeats must be non-negative integers');
  }
  if (!Number.isInteger(input.currentSeats) || input.currentSeats <= 0 || !Number.isInteger(input.targetSeats) || input.targetSeats <= 0) {
    throw new Error('currentSeats/targetSeats must be positive integers');
  }
  if (!PLANS[input.currentPlan] || !PLANS[input.targetPlan]) throw new Error('Unknown plan type');
  if (input.occupiedSeats !== undefined && (!Number.isInteger(input.occupiedSeats) || input.occupiedSeats < 0)) {
    throw new Error('occupiedSeats must be a non-negative integer');
  }

  const occupiedSeats = input.occupiedSeats ?? active + pending;
  const blocked = occupiedSeats > input.targetSeats;
  const effectivePlan = blocked ? input.currentPlan : input.targetPlan;
  const effectiveSeats = blocked ? input.currentSeats : input.targetSeats;

  return {
    phase: input.phase,
    ok: !blocked,
    blocked,
    rejectAtRequest: input.phase === 'REQUEST' && blocked,
    applyAtPeriodEnd: input.phase === 'PERIOD_END' && !blocked,
    keepCurrentPlan: blocked,
    flagOwnerNotification: blocked,
    ...(blocked ? { notification: 'OWNER_NOTIFICATION_REQUIRED' as const } : {}),
    neverRemoveMembers: true,
    occupiedSeats,
    targetSeats: input.targetSeats,
    effectivePlan,
    effectiveSeats,
    ...(blocked ? { reason: 'SEAT_LIMIT_EXCEEDS_TARGET' as const } : {}),
  };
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

  if (!Number.isFinite(cycleStartMs) || !Number.isFinite(cycleEndMs) || !Number.isFinite(asOfMs)) {
    throw new Error('Invalid date');
  }
  if (cycleEndMs <= cycleStartMs) throw new Error('cycleEnd must be after cycleStart');

  const MS_PER_DAY = 1000 * 60 * 60 * 24;
  const totalCycleDays = Math.max(1, Math.round((cycleEndMs - cycleStartMs) / MS_PER_DAY));

  // Period is [cycleStart, cycleEnd). Change on day 1 => totalCycleDays remaining.
  // Change on last day (any time before cycleEnd) => 1 day remaining. cycleEnd itself is outside period.
  if (asOfMs < cycleStartMs || asOfMs >= cycleEndMs) {
    throw new Error('Proration asOfDate must fall within the current billing cycle');
  }
  const daysElapsedRaw = Math.floor((asOfMs - cycleStartMs) / MS_PER_DAY);
  const daysElapsed = Math.min(totalCycleDays - 1, Math.max(0, daysElapsedRaw));
  const daysRemaining = Math.max(1, totalCycleDays - daysElapsed);

  const currentTotalMonthlyCost = calculateMonthlyCostCents(current.plan, current.seats);
  const isDowngrade = newTotalMonthlyCost < currentTotalMonthlyCost;

  if (isDowngrade) {
    const hasUsageInput =
      current.occupiedSeats !== undefined || current.activeSeats !== undefined || current.pendingSeats !== undefined;
    if (hasUsageInput) {
      const safety = evaluateScheduledDowngradeSafety({
        currentPlan: current.plan,
        currentSeats: current.seats,
        targetPlan,
        targetSeats,
        activeSeats: current.activeSeats ?? 0,
        pendingSeats: current.pendingSeats ?? 0,
        occupiedSeats: current.occupiedSeats,
        phase: 'REQUEST',
      });
      if (safety.rejectAtRequest) {
        throw new Error(
          `Scheduled downgrade/seat reduction rejected: current active+pending usage ${safety.occupiedSeats} exceeds target seat limit ${safety.targetSeats}; never remove members.`
        );
      }
    }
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
