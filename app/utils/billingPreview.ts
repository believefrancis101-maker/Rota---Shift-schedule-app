export interface ProrationBreakdown {
  currentPlanCostTotal?: number;
  newPlanCostTotal: number;
  unusedCreditCents: number;
  proratedNewCostCents?: number;
  explanation: string;
}

export interface ProrationPreview {
  chargeTodayCents: number;
  creditRemainingCents?: number;
  refundTodayCents?: number;
  effectiveImmediately: boolean;
  scheduledForNextCycle: boolean;
  newPlan?: string;
  newSeats?: number;
  daysRemaining?: number;
  totalCycleDays?: number;
  breakdown: ProrationBreakdown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeFiniteInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

/**
 * Validates and normalizes the backend `ProrationResult` payload strictly.
 * Returns `null` for missing or malformed responses so the UI never displays
 * `$NaN`, `undefined` explanations, or fabricated monetary amounts.
 */
export function parseProrationPreview(raw: unknown): ProrationPreview | null {
  if (!isPlainObject(raw)) return null;
  if (!isNonNegativeFiniteInt(raw.chargeTodayCents)) return null;
  if (typeof raw.scheduledForNextCycle !== 'boolean') return null;

  const effectiveImmediately =
    typeof raw.effectiveImmediately === 'boolean'
      ? raw.effectiveImmediately
      : !raw.scheduledForNextCycle;

  // Reject contradictory flags where a preview claims to be both scheduled and immediate.
  if (raw.scheduledForNextCycle && effectiveImmediately) return null;

  const breakdown = raw.breakdown;
  if (!isPlainObject(breakdown)) return null;
  if (!isNonNegativeFiniteInt(breakdown.newPlanCostTotal)) return null;
  if (!isNonNegativeFiniteInt(breakdown.unusedCreditCents)) return null;
  if (typeof breakdown.explanation !== 'string' || breakdown.explanation.trim().length === 0) {
    return null;
  }

  if (
    breakdown.currentPlanCostTotal !== undefined &&
    !isNonNegativeFiniteInt(breakdown.currentPlanCostTotal)
  ) {
    return null;
  }
  if (
    breakdown.proratedNewCostCents !== undefined &&
    !isNonNegativeFiniteInt(breakdown.proratedNewCostCents)
  ) {
    return null;
  }
  if (
    raw.daysRemaining !== undefined &&
    (!isNonNegativeFiniteInt(raw.daysRemaining))
  ) {
    return null;
  }
  if (
    raw.totalCycleDays !== undefined &&
    (!isNonNegativeFiniteInt(raw.totalCycleDays) || raw.totalCycleDays <= 0)
  ) {
    return null;
  }

  return {
    chargeTodayCents: raw.chargeTodayCents,
    ...(isNonNegativeFiniteInt(raw.creditRemainingCents)
      ? { creditRemainingCents: raw.creditRemainingCents }
      : {}),
    ...(isNonNegativeFiniteInt(raw.refundTodayCents)
      ? { refundTodayCents: raw.refundTodayCents }
      : {}),
    effectiveImmediately,
    scheduledForNextCycle: raw.scheduledForNextCycle,
    ...(typeof raw.newPlan === 'string' && raw.newPlan.trim() ? { newPlan: raw.newPlan.trim() } : {}),
    ...(isNonNegativeFiniteInt(raw.newSeats) && raw.newSeats > 0 ? { newSeats: raw.newSeats } : {}),
    ...(raw.daysRemaining !== undefined ? { daysRemaining: raw.daysRemaining } : {}),
    ...(raw.totalCycleDays !== undefined ? { totalCycleDays: raw.totalCycleDays } : {}),
    breakdown: {
      ...(breakdown.currentPlanCostTotal !== undefined
        ? { currentPlanCostTotal: breakdown.currentPlanCostTotal }
        : {}),
      newPlanCostTotal: breakdown.newPlanCostTotal,
      unusedCreditCents: breakdown.unusedCreditCents,
      ...(breakdown.proratedNewCostCents !== undefined
        ? { proratedNewCostCents: breakdown.proratedNewCostCents }
        : {}),
      explanation: breakdown.explanation.trim(),
    },
  };
}

export function formatUsdCents(cents: number): string {
  if (!Number.isFinite(cents)) return '—';
  return `$${(cents / 100).toFixed(2)}`;
}

export interface ProrationTimingDisplay {
  isScheduled: boolean;
  badgeText: string;
  timingHint: string;
  rateLabel: string;
}

export function describeProrationTiming(
  preview: ProrationPreview,
  targetSeats?: number
): ProrationTimingDisplay {
  if (preview.scheduledForNextCycle) {
    return {
      isScheduled: true,
      badgeText: 'Scheduled for Next Cycle',
      timingHint: 'Takes effect at the end of your current billing cycle with no refund or charge today.',
      rateLabel: 'Next Cycle Monthly Rate:',
    };
  }

  const isNoCostChange =
    preview.chargeTodayCents === 0 &&
    preview.breakdown.currentPlanCostTotal !== undefined &&
    preview.breakdown.newPlanCostTotal === preview.breakdown.currentPlanCostTotal;

  return {
    isScheduled: false,
    badgeText: isNoCostChange ? 'No Billing Cost Change' : 'Effective Immediately',
    timingHint: isNoCostChange
      ? 'Monthly plan rate matches your current cycle cost.'
      : 'Prorated difference applies immediately upon web checkout.',
    rateLabel:
      typeof targetSeats === 'number' && Number.isFinite(targetSeats) && targetSeats > 0
        ? `Monthly Plan Rate (${targetSeats} seats):`
        : 'Monthly Plan Rate:',
  };
}
