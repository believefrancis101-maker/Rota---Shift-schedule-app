import { describe, it, expect } from 'vitest';
import {
  calculateProration,
  calculateMonthlyCostCents,
  assertSeatCapacityAllowed,
  evaluateGracePeriod,
  evaluateTrialStatus,
  SubscriptionState,
} from '../src/modules/billing/proration';

describe('Rota Proration, Extra-Seat & 14-Day Trial Engine Unit Tests', () => {
  const cycleStart = new Date('2026-05-01T00:00:00.000Z');
  const cycleEnd = new Date('2026-05-31T00:00:00.000Z');

  it('Case 1: Should convert from 14-day TRIALING to Starter ($20 / 5 seats) immediately', () => {
    const current: SubscriptionState = {
      plan: 'BUSINESS',
      seats: 40,
      cycleStart,
      cycleEnd,
      status: 'TRIALING',
    };

    const result = calculateProration(current, 'STARTER', 5, new Date('2026-05-08T00:00:00.000Z'));
    expect(result.chargeTodayCents).toBe(2000);
    expect(result.effectiveImmediately).toBe(true);
    expect(result.scheduledForNextCycle).toBe(false);
  });

  it('Case 2: Should calculate Starter ($20, 5 fixed) to Team ($50, 15 seats) upgrade with 20 days remaining', () => {
    const current: SubscriptionState = {
      plan: 'STARTER',
      seats: 5,
      cycleStart,
      cycleEnd,
      status: 'ACTIVE',
    };

    const day11 = new Date('2026-05-11T00:00:00.000Z');
    const result = calculateProration(current, 'TEAM', 15, day11);

    // Starter = 2000 cents, Team = 5000 cents
    // Credit: floor(2000 * 20 / 30) = 1333; Cost: floor(5000 * 20 / 30) = 3333 -> Charge = 2000
    expect(result.breakdown.unusedCreditCents).toBe(1333);
    expect(result.breakdown.proratedNewCostCents).toBe(3333);
    expect(result.chargeTodayCents).toBe(2000);
  });

  it('Case 3: Should calculate extra seats mid-cycle for Team (+$3/extra) and Business (+$2/extra)', () => {
    // Team: 15 included + 3 extra = 18 seats -> 5000 + 900 = 5900 cents
    expect(calculateMonthlyCostCents('TEAM', 18)).toBe(5900);

    // Business: 40 included + 5 extra = 45 seats -> 12000 + 1000 = 13000 cents
    expect(calculateMonthlyCostCents('BUSINESS', 45)).toBe(13000);

    const current: SubscriptionState = {
      plan: 'TEAM',
      seats: 15,
      cycleStart,
      cycleEnd,
      status: 'ACTIVE',
    };
    const halfway = new Date('2026-05-16T00:00:00.000Z');
    const result = calculateProration(current, 'TEAM', 18, halfway);
    // Unused: floor(5000*15/30) = 2500, New: floor(5900*15/30) = 2950, Net: 450
    expect(result.chargeTodayCents).toBe(450);
  });

  it('Case 4: Should enforce fixed 5-seat hard cap on Starter and allow extra seats on Team/Business', () => {
    expect(() => assertSeatCapacityAllowed('STARTER', 5)).not.toThrow();
    expect(() => assertSeatCapacityAllowed('STARTER', 6)).toThrow('Plan Starter has a hard limit of 5 seats.');

    expect(() => assertSeatCapacityAllowed('TEAM', 22)).not.toThrow();
    expect(() => assertSeatCapacityAllowed('BUSINESS', 50)).not.toThrow();
  });

  it('Case 5: Should evaluate 14-day trial window, reminder threshold, and read-only expiry', () => {
    const trialEnd = new Date('2026-05-15T00:00:00.000Z');

    const day3 = evaluateTrialStatus('TRIALING', trialEnd, new Date('2026-05-04T00:00:00.000Z'));
    expect(day3.isTrialing).toBe(true);
    expect(day3.daysRemaining).toBe(11);
    expect(day3.showUpgradeReminder).toBe(false);

    const day12 = evaluateTrialStatus('TRIALING', trialEnd, new Date('2026-05-12T00:00:00.000Z'));
    expect(day12.daysRemaining).toBe(3);
    expect(day12.showUpgradeReminder).toBe(true);

    const day15 = evaluateTrialStatus('TRIALING', trialEnd, new Date('2026-05-16T00:00:00.000Z'));
    expect(day15.isTrialExpired).toBe(true);
    expect(day15.isReadOnlyLocked).toBe(true);
  });

  it('Case 6: Should defer mid-cycle downgrade to end of cycle without refund', () => {
    const current: SubscriptionState = {
      plan: 'BUSINESS',
      seats: 40,
      cycleStart,
      cycleEnd,
      status: 'ACTIVE',
    };

    const result = calculateProration(current, 'TEAM', 15, new Date('2026-05-16T00:00:00.000Z'));
    expect(result.chargeTodayCents).toBe(0);
    expect(result.refundTodayCents).toBe(0);
    expect(result.effectiveImmediately).toBe(false);
    expect(result.scheduledForNextCycle).toBe(true);
  });

  it('Case 7: Should charge full delta on Day 1 upgrade', () => {
    const current: SubscriptionState = {
      plan: 'STARTER',
      seats: 5,
      cycleStart,
      cycleEnd,
      status: 'ACTIVE',
    };

    const result = calculateProration(current, 'TEAM', 15, new Date('2026-05-01T00:00:00.000Z'));
    expect(result.daysRemaining).toBe(30);
    expect(result.chargeTodayCents).toBe(3000);
  });

  it('Case 8: Should evaluate 7-day failed renewal grace period', () => {
    const failedAt = new Date('2026-05-01T00:00:00.000Z');
    const graceStatus = evaluateGracePeriod(failedAt, new Date('2026-05-04T00:00:00.000Z'), 7);
    expect(graceStatus.isGracePeriodActive).toBe(true);
    expect(graceStatus.daysRemaining).toBe(4);

    const expiredStatus = evaluateGracePeriod(failedAt, new Date('2026-05-09T00:00:00.000Z'), 7);
    expect(expiredStatus.isSuspended).toBe(true);
  });
});
