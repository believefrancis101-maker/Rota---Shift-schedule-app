import { describe, it, expect } from 'vitest';
import {
  calculateProration,
  calculateMonthlyCostCents,
  assertSeatCapacityAllowed,
  evaluateGracePeriod,
  evaluateTrialStatus,
  evaluateScheduledDowngradeSafety,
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

  it('worked example: Starter 5 staff, 30-day period, change on 11th with 20 days left => credit 1333, cost 3333, charge 2000', () => {
    const current: SubscriptionState = { plan: 'STARTER', seats: 5, cycleStart, cycleEnd, status: 'ACTIVE' };
    const r = calculateProration(current, 'TEAM', 15, new Date('2026-05-11T00:00:00.000Z'));
    expect(r.totalCycleDays).toBe(30);
    expect(r.daysRemaining).toBe(20);
    expect(r.breakdown.unusedCreditCents).toBe(1333);
    expect(r.breakdown.proratedNewCostCents).toBe(3333);
    expect(r.chargeTodayCents).toBe(2000);
  });

  it('upgrade is immediate; downgrade is scheduled at period end with no refund', () => {
    const starter: SubscriptionState = { plan: 'STARTER', seats: 5, cycleStart, cycleEnd, status: 'ACTIVE' };
    const up = calculateProration(starter, 'TEAM', 15, new Date('2026-05-11T00:00:00.000Z'));
    expect(up.effectiveImmediately).toBe(true);
    expect(up.scheduledForNextCycle).toBe(false);
    expect(up.chargeTodayCents).toBeGreaterThan(0);

    const team: SubscriptionState = { plan: 'TEAM', seats: 15, cycleStart, cycleEnd, status: 'ACTIVE' };
    const down = calculateProration(team, 'STARTER', 5, new Date('2026-05-11T00:00:00.000Z'));
    expect(down.chargeTodayCents).toBe(0);
    expect(down.refundTodayCents).toBe(0);
    expect(down.effectiveImmediately).toBe(false);
    expect(down.scheduledForNextCycle).toBe(true);
  });

  it('adding seats charges immediately; removing seats is scheduled at period end with no refund', () => {
    const current: SubscriptionState = { plan: 'TEAM', seats: 15, cycleStart, cycleEnd, status: 'ACTIVE' };
    const add = calculateProration(current, 'TEAM', 18, new Date('2026-05-16T00:00:00.000Z'));
    expect(add.effectiveImmediately).toBe(true);
    expect(add.chargeTodayCents).toBe(450);

    const removingCurrent: SubscriptionState = { plan: 'TEAM', seats: 18, cycleStart, cycleEnd, status: 'ACTIVE' };
    const remove = calculateProration(removingCurrent, 'TEAM', 15, new Date('2026-05-16T00:00:00.000Z'));
    expect(remove.chargeTodayCents).toBe(0);
    expect(remove.refundTodayCents).toBe(0);
    expect(remove.effectiveImmediately).toBe(false);
    expect(remove.scheduledForNextCycle).toBe(true);
    expect(remove.newSeats).toBe(15);
  });

  it('day counting: change on day 1 => full period remaining; change on last day => 1 day remaining', () => {
    const current: SubscriptionState = { plan: 'STARTER', seats: 5, cycleStart, cycleEnd, status: 'ACTIVE' };
    const first = calculateProration(current, 'TEAM', 15, cycleStart);
    expect(first.daysRemaining).toBe(30);
    expect(first.totalCycleDays).toBe(30);

    const lastDay = new Date(cycleEnd.getTime() - 1);
    const last = calculateProration(current, 'TEAM', 15, lastDay);
    expect(last.daysRemaining).toBe(1);
    expect(last.totalCycleDays).toBe(30);
    expect(last.breakdown.unusedCreditCents).toBe(66); // floor(2000 * 1 / 30)
  });

  it('two changes in one period: second proration accounts for plan/seats resulting from first', () => {
    const current: SubscriptionState = { plan: 'STARTER', seats: 5, cycleStart, cycleEnd, status: 'ACTIVE' };
    const first = calculateProration(current, 'TEAM', 18, new Date('2026-05-06T00:00:00.000Z'));
    expect(first.newPlan).toBe('TEAM');
    expect(first.newSeats).toBe(18);

    const second = calculateProration(
      { ...current, plan: first.newPlan, seats: first.newSeats },
      'BUSINESS',
      40,
      new Date('2026-05-11T00:00:00.000Z')
    );

    expect(second.breakdown.currentPlanCostTotal).toBe(5900); // first resulting Team + 3 extra seats
    expect(second.breakdown.currentPlanCostTotal).not.toBe(2000); // not original Starter
    expect(second.breakdown.currentPlanCostTotal).not.toBe(5000); // not base Team
    expect(second.breakdown.unusedCreditCents).toBe(3933); // floor(5900 * 20 / 30)
    expect(second.chargeTodayCents).toBe(4067); // prorated new 8000 - credit 3933
  });

  it('Starter cannot have extra seats; Team extra=300; Business extra=200', () => {
    expect(() => calculateMonthlyCostCents('STARTER', 6)).toThrow();
    expect(() => assertSeatCapacityAllowed('STARTER', 6)).toThrow();
    expect(calculateMonthlyCostCents('STARTER', 5)).toBe(2000);

    expect(calculateMonthlyCostCents('TEAM', 18)).toBe(5900);
    expect(calculateMonthlyCostCents('TEAM', 15)).toBe(5000);
    expect(calculateMonthlyCostCents('BUSINESS', 45)).toBe(13000);
    expect(calculateMonthlyCostCents('BUSINESS', 41)).toBe(12200);
    expect(calculateMonthlyCostCents('BUSINESS', 40)).toBe(12000);
  });

  it('floor rounding cases; same-price no-op; no floating-point money', () => {
    const current: SubscriptionState = { plan: 'STARTER', seats: 5, cycleStart, cycleEnd, status: 'ACTIVE' };
    const r = calculateProration(current, 'TEAM', 15, new Date('2026-05-11T00:00:00.000Z'));
    expect(Number.isInteger(r.breakdown.unusedCreditCents)).toBe(true);
    expect(Number.isInteger(r.breakdown.proratedNewCostCents)).toBe(true);
    expect(Number.isInteger(r.chargeTodayCents)).toBe(true);
    expect(r.breakdown.unusedCreditCents).toBe(1333); // not 1333.333...
    expect(r.breakdown.proratedNewCostCents).toBe(3333); // not 3333.333...

    const same = calculateProration(current, 'STARTER', 5, new Date('2026-05-11T00:00:00.000Z'));
    expect(same.chargeTodayCents).toBe(0);
    expect(same.effectiveImmediately).toBe(true);
    expect(same.scheduledForNextCycle).toBe(false);
  });

  it('classifies mixed changes by TOTAL period price (plan + extra seats): higher immediate, lower scheduled, equal no-op', () => {
    const day = new Date('2026-05-11T00:00:00.000Z');

    // Business -> Team while ADDING seats: net higher (Business 12000 -> Team 12800), not a downgrade.
    const business: SubscriptionState = { plan: 'BUSINESS', seats: 40, cycleStart, cycleEnd, status: 'ACTIVE', activeSeats: 40, pendingSeats: 0 };
    const businessToTeamAdd = calculateProration(business, 'TEAM', 41, day);
    expect(calculateMonthlyCostCents('BUSINESS', 40)).toBe(12000);
    expect(calculateMonthlyCostCents('TEAM', 41)).toBe(12800);
    expect(businessToTeamAdd.effectiveImmediately).toBe(true);
    expect(businessToTeamAdd.scheduledForNextCycle).toBe(false);
    expect(businessToTeamAdd.chargeTodayCents).toBeGreaterThan(0);

    // Team -> Business while REMOVING seats: net lower (Team 15500 -> Business 12000), scheduled no refund.
    const teamMany: SubscriptionState = { plan: 'TEAM', seats: 50, cycleStart, cycleEnd, status: 'ACTIVE', activeSeats: 40, pendingSeats: 0 };
    const teamToBusinessRemove = calculateProration(teamMany, 'BUSINESS', 40, day);
    expect(calculateMonthlyCostCents('TEAM', 50)).toBe(15500);
    expect(calculateMonthlyCostCents('BUSINESS', 40)).toBe(12000);
    expect(teamToBusinessRemove.chargeTodayCents).toBe(0);
    expect(teamToBusinessRemove.effectiveImmediately).toBe(false);
    expect(teamToBusinessRemove.scheduledForNextCycle).toBe(true);

    // equal total => no-op
    const team15: SubscriptionState = { plan: 'TEAM', seats: 15, cycleStart, cycleEnd, status: 'ACTIVE' };
    const same = calculateProration(team15, 'TEAM', 15, day);
    expect(same.chargeTodayCents).toBe(0);
    expect(same.effectiveImmediately).toBe(true);
    expect(same.scheduledForNextCycle).toBe(false);
  });

  it('scheduled downgrade/seat reduction safety rejects target below active+pending and re-checks at period end; never removes members', () => {
    // pure function taking current usage as input
    const reqBlocked = evaluateScheduledDowngradeSafety({
      currentPlan: 'BUSINESS', currentSeats: 40, targetPlan: 'TEAM', targetSeats: 15,
      activeSeats: 13, pendingSeats: 3, phase: 'REQUEST',
    });
    expect(reqBlocked.occupiedSeats).toBe(16); // active + pending
    expect(reqBlocked.blocked).toBe(true);
    expect(reqBlocked.rejectAtRequest).toBe(true);
    expect(reqBlocked.applyAtPeriodEnd).toBe(false);
    expect(reqBlocked.neverRemoveMembers).toBe(true);

    const reqOk = evaluateScheduledDowngradeSafety({
      currentPlan: 'BUSINESS', currentSeats: 40, targetPlan: 'TEAM', targetSeats: 15,
      activeSeats: 12, pendingSeats: 3, phase: 'REQUEST',
    });
    expect(reqOk.occupiedSeats).toBe(15);
    expect(reqOk.ok).toBe(true);
    expect(reqOk.rejectAtRequest).toBe(false);

    // usage still exceeds at period end => do NOT apply; keep current; flag owner notification step 5
    const atEndBlocked = evaluateScheduledDowngradeSafety({
      currentPlan: 'BUSINESS', currentSeats: 40, targetPlan: 'TEAM', targetSeats: 15,
      activeSeats: 14, pendingSeats: 2, phase: 'PERIOD_END',
    });
    expect(atEndBlocked.blocked).toBe(true);
    expect(atEndBlocked.applyAtPeriodEnd).toBe(false);
    expect(atEndBlocked.keepCurrentPlan).toBe(true);
    expect(atEndBlocked.effectivePlan).toBe('BUSINESS');
    expect(atEndBlocked.effectiveSeats).toBe(40);
    expect(atEndBlocked.flagOwnerNotification).toBe(true);
    expect(atEndBlocked.notification).toBe('OWNER_NOTIFICATION_REQUIRED');
    expect(atEndBlocked.neverRemoveMembers).toBe(true);

    const atEndOk = evaluateScheduledDowngradeSafety({
      currentPlan: 'BUSINESS', currentSeats: 40, targetPlan: 'TEAM', targetSeats: 15,
      activeSeats: 10, pendingSeats: 5, phase: 'PERIOD_END',
    });
    expect(atEndOk.applyAtPeriodEnd).toBe(true);
    expect(atEndOk.keepCurrentPlan).toBe(false);
    expect(atEndOk.effectivePlan).toBe('TEAM');
    expect(atEndOk.effectiveSeats).toBe(15);

    // calculateProration rejects scheduled reduction at request when explicit usage exceeds target
    const current: SubscriptionState = { plan: 'BUSINESS', seats: 40, cycleStart, cycleEnd, status: 'ACTIVE', activeSeats: 14, pendingSeats: 2 };
    expect(() => calculateProration(current, 'TEAM', 15, new Date('2026-05-11T00:00:00.000Z'))).toThrow(/active\+pending/i);
  });

  it('invalid input: outside period, invalid dates, negative/noninteger seats', () => {
    const current: SubscriptionState = { plan: 'STARTER', seats: 5, cycleStart, cycleEnd, status: 'ACTIVE' };
    expect(() => calculateProration(current, 'TEAM', 15, new Date(cycleStart.getTime() - 1))).toThrow();
    expect(() => calculateProration(current, 'TEAM', 15, cycleEnd)).toThrow(); // end exclusive
    expect(() => calculateProration(current, 'TEAM', 15, new Date(cycleEnd.getTime() + 1))).toThrow();
    expect(() => calculateProration(current, 'TEAM', 15, new Date('invalid'))).toThrow();
    expect(() => calculateProration(current, 'TEAM', -1, new Date('2026-05-11T00:00:00.000Z'))).toThrow();
    expect(() => calculateProration(current, 'TEAM', 0, new Date('2026-05-11T00:00:00.000Z'))).toThrow();
    expect(() => calculateProration(current, 'TEAM', 15.5, new Date('2026-05-11T00:00:00.000Z'))).toThrow();
    expect(() => assertSeatCapacityAllowed('STARTER', -1)).toThrow();
    expect(() => assertSeatCapacityAllowed('STARTER', 1.5)).toThrow();
    expect(() => calculateMonthlyCostCents('STARTER', -5)).toThrow();
  });
});
