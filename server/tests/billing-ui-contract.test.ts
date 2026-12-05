import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const mockSecureStore = vi.hoisted(() => ({
  setItemAsync: vi.fn(async () => {}),
  getItemAsync: vi.fn(async () => null),
  deleteItemAsync: vi.fn(async () => {}),
}));

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('../../app/node_modules/react-native/index.js', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-secure-store', () => mockSecureStore);
vi.mock('../../app/node_modules/expo-secure-store/build/SecureStore.js', () => mockSecureStore);
vi.mock('zustand', async () => {
  const zustand = await import('../../app/node_modules/zustand/index.mjs');
  return zustand;
});

import * as SecureStore from 'expo-secure-store';
import { PUBLIC_PLAN_CONFIG } from '../../app/constants/plans.ts';
import { getActiveOrgRole, useAuthStore, type User } from '../../app/store/auth.ts';
import { useScheduleStore } from '../../app/store/schedule.ts';
import {
  describeProrationTiming,
  formatUsdCents,
  parseProrationPreview,
} from '../../app/utils/billingPreview.ts';
import { calculateProration } from '../src/modules/billing/proration.js';

function isActiveOrgOwner(user: User | null | undefined, activeOrgId?: string): boolean {
  const cleanOrgId = (activeOrgId || user?.teamId || '').trim();
  return Boolean(cleanOrgId && getActiveOrgRole(user, cleanOrgId) === 'OWNER');
}

describe('A3 Billing UI Role Resolution & Proration Contract', () => {
  describe('active-organisation Owner authorization (fail-closed)', () => {
    it('allows OWNER of the active organisation in single-org and multi-org sessions', () => {
      const multiOrgUser: User = {
        id: 'u1',
        teamId: 'org-owner',
        email: 'owner@example.com',
        role: 'MANAGER', // stale global role must not block verified OWNER membership for active org
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-owner', teamName: 'Owner Org', role: 'OWNER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-mgr', teamName: 'Mgr Org', role: 'MANAGER', membershipStatus: 'ACTIVE' },
        ],
      };

      expect(getActiveOrgRole(multiOrgUser, 'org-owner')).toBe('OWNER');
      expect(isActiveOrgOwner(multiOrgUser, 'org-owner')).toBe(true);

      const singleOrgOwner: User = {
        id: 'u2',
        teamId: 'org-1',
        email: 'solo@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
      };
      expect(getActiveOrgRole(singleOrgOwner, 'org-1')).toBe('OWNER');
      expect(isActiveOrgOwner(singleOrgOwner, 'org-1')).toBe(true);
    });

    it('denies MANAGER even when user.role is OWNER globally in another organisation', () => {
      const multiOrgUser: User = {
        id: 'u1',
        teamId: 'org-mgr',
        email: 'user@example.com',
        role: 'OWNER', // global role from another org must not grant Billing access in org-mgr
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-owner', teamName: 'Owner Org', role: 'OWNER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-mgr', teamName: 'Mgr Org', role: 'MANAGER', membershipStatus: 'ACTIVE' },
        ],
      };

      expect(getActiveOrgRole(multiOrgUser, 'org-mgr')).toBe('MANAGER');
      expect(isActiveOrgOwner(multiOrgUser, 'org-mgr')).toBe(false);
    });

    it('denies STAFF cleanly', () => {
      const staffUser: User = {
        id: 'u3',
        teamId: 'org-1',
        email: 'staff@example.com',
        role: 'STAFF',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-1', teamName: 'Org 1', role: 'STAFF', membershipStatus: 'ACTIVE' },
        ],
      };

      expect(getActiveOrgRole(staffUser, 'org-1')).toBe('STAFF');
      expect(isActiveOrgOwner(staffUser, 'org-1')).toBe(false);
    });

    it('fails closed when active org, membership, or role is missing/unresolved/inactive', () => {
      const ownerUser: User = {
        id: 'u4',
        teamId: 'org-owner',
        email: 'owner@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-owner', teamName: 'Owner Org', role: 'OWNER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-pending', teamName: 'Pending Org', role: 'OWNER', membershipStatus: 'PENDING' },
          { teamId: 'org-rejected', teamName: 'Rejected Org', role: 'OWNER', membershipStatus: 'REJECTED' },
        ],
      };

      expect(getActiveOrgRole(null, 'org-owner')).toBeUndefined();
      expect(getActiveOrgRole(undefined, 'org-owner')).toBeUndefined();
      expect(isActiveOrgOwner(null, 'org-owner')).toBe(false);

      // Explicit empty activeTeamId fails closed even if user.teamId exists
      expect(getActiveOrgRole(ownerUser, '')).toBeUndefined();
      // Unresolved when neither org id exists
      expect(getActiveOrgRole({ ...ownerUser, teamId: '' }, undefined)).toBeUndefined();
      expect(isActiveOrgOwner({ ...ownerUser, teamId: '' }, undefined)).toBe(false);

      // Unknown org with populated memberships does not leak global user.role
      expect(getActiveOrgRole(ownerUser, 'org-unknown')).toBeUndefined();
      expect(isActiveOrgOwner(ownerUser, 'org-unknown')).toBe(false);

      // Non-active memberships fail closed
      expect(getActiveOrgRole(ownerUser, 'org-pending')).toBeUndefined();
      expect(getActiveOrgRole(ownerUser, 'org-rejected')).toBeUndefined();
      expect(isActiveOrgOwner(ownerUser, 'org-pending')).toBe(false);
      expect(isActiveOrgOwner(ownerUser, 'org-rejected')).toBe(false);

      // Single-org user without memberships also fails closed for a different orgId
      const singleOrgOwner: User = {
        id: 'u5',
        teamId: 'org-a',
        email: 'a@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
      };
      expect(getActiveOrgRole(singleOrgOwner, 'org-b')).toBeUndefined();
      expect(isActiveOrgOwner(singleOrgOwner, 'org-b')).toBe(false);
    });
  });

  describe('backend ProrationResult <-> client ProrationPreview contract', () => {
    const cycleStart = new Date('2026-05-01T00:00:00.000Z');
    const cycleEnd = new Date('2026-05-31T00:00:00.000Z');

    it('parses immediate upgrade with nested breakdown and renders exact dollar strings', () => {
      const backend = calculateProration(
        { plan: 'STARTER', seats: 5, cycleStart, cycleEnd, status: 'ACTIVE' },
        'TEAM',
        15,
        new Date('2026-05-11T00:00:00.000Z')
      );

      const parsed = parseProrationPreview(backend);
      expect(parsed).not.toBeNull();
      expect(parsed!.breakdown.newPlanCostTotal).toBe(5000);
      expect(parsed!.breakdown.unusedCreditCents).toBe(1333);
      expect(parsed!.chargeTodayCents).toBe(2000);
      expect(parsed!.scheduledForNextCycle).toBe(false);
      expect(parsed!.breakdown.explanation).toContain('Net today: $20.00');

      const timing = describeProrationTiming(parsed!, 15);
      expect(timing.isScheduled).toBe(false);
      expect(timing.badgeText).toBe('Effective Immediately');
      expect(formatUsdCents(parsed!.breakdown.newPlanCostTotal)).toBe('$50.00');
      expect(formatUsdCents(parsed!.breakdown.unusedCreditCents)).toBe('$13.33');
      expect(formatUsdCents(parsed!.chargeTodayCents)).toBe('$20.00');
    });

    it('parses scheduled downgrade and clearly distinguishes scheduled changes from immediate ones', () => {
      const backend = calculateProration(
        { plan: 'BUSINESS', seats: 40, cycleStart, cycleEnd, status: 'ACTIVE' },
        'TEAM',
        15,
        new Date('2026-05-16T00:00:00.000Z')
      );

      const parsed = parseProrationPreview(backend);
      expect(parsed).not.toBeNull();
      expect(parsed!.scheduledForNextCycle).toBe(true);
      expect(parsed!.effectiveImmediately).toBe(false);
      expect(parsed!.chargeTodayCents).toBe(0);
      expect(parsed!.breakdown.newPlanCostTotal).toBe(5000);
      expect(parsed!.breakdown.unusedCreditCents).toBe(0);
      expect(parsed!.breakdown.explanation).toContain('scheduled for next cycle');

      const timing = describeProrationTiming(parsed!, 15);
      expect(timing.isScheduled).toBe(true);
      expect(timing.badgeText).toBe('Scheduled for Next Cycle');
      expect(timing.timingHint).toMatch(/end of your current billing cycle/i);
      expect(timing.rateLabel).toBe('Next Cycle Monthly Rate:');
    });

    it('rejects missing, legacy flat, NaN, or malformed preview payloads safely', () => {
      expect(parseProrationPreview(null)).toBeNull();
      expect(parseProrationPreview(undefined)).toBeNull();
      expect(parseProrationPreview([])).toBeNull();
      // Legacy flat client shape without breakdown must be rejected
      expect(
        parseProrationPreview({
          monthlyTotalCents: 5000,
          unusedCreditCents: 1333,
          chargeTodayCents: 2000,
          explanation: 'flat',
          scheduledForNextCycle: false,
        })
      ).toBeNull();
      // Non-finite / NaN monetary fields
      expect(
        parseProrationPreview({
          chargeTodayCents: Number.NaN,
          scheduledForNextCycle: false,
          breakdown: { newPlanCostTotal: 5000, unusedCreditCents: 0, explanation: 'ok' },
        })
      ).toBeNull();
      expect(
        parseProrationPreview({
          chargeTodayCents: 2000,
          scheduledForNextCycle: false,
          breakdown: { newPlanCostTotal: Number.NaN, unusedCreditCents: 0, explanation: 'ok' },
        })
      ).toBeNull();
      // Missing or blank explanation
      expect(
        parseProrationPreview({
          chargeTodayCents: 2000,
          scheduledForNextCycle: false,
          breakdown: { newPlanCostTotal: 5000, unusedCreditCents: 0, explanation: '   ' },
        })
      ).toBeNull();
      // Contradictory timing booleans
      expect(
        parseProrationPreview({
          chargeTodayCents: 0,
          scheduledForNextCycle: true,
          effectiveImmediately: true,
          breakdown: { newPlanCostTotal: 5000, unusedCreditCents: 0, explanation: 'Downgrade' },
        })
      ).toBeNull();
      // Format guard never outputs $NaN
      expect(formatUsdCents(Number.NaN)).toBe('—');
    });
  });

  describe('UI route & entry-point gating across all screens', () => {
    const appDir = path.resolve(__dirname, '../../app');

    function collectAppFiles(dir: string): string[] {
      const files: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...collectAppFiles(full));
        } else if (/\.(ts|tsx)$/.test(entry.name)) {
          files.push(full);
        }
      }
      return files;
    }

    it('every screen referencing /billing resolves role via getActiveOrgRole and gates on isOwner', () => {
      const filesWithBillingRoute = collectAppFiles(path.join(appDir, 'app')).filter((f) =>
        fs.readFileSync(f, 'utf8').includes('/billing')
      );

      expect(filesWithBillingRoute.map((f) => path.basename(f)).sort()).toEqual([
        'billing.tsx',
        'index.tsx',
        'invite-staff.tsx',
        'more.tsx',
        'profile.tsx',
        'swap-review.tsx',
      ]);

      const navEntryPoints = collectAppFiles(path.join(appDir, 'app')).filter((f) =>
        fs.readFileSync(f, 'utf8').includes("router.push('/billing')")
      );
      expect(navEntryPoints.map((f) => path.basename(f)).sort()).toEqual([
        'index.tsx',
        'invite-staff.tsx',
        'more.tsx',
        'profile.tsx',
        'swap-review.tsx',
      ]);

      for (const file of filesWithBillingRoute) {
        const src = fs.readFileSync(file, 'utf8');
        expect(src, file).toContain('getActiveOrgRole');
        expect(src, file).toContain('isOwner');
        if (path.basename(file) !== 'profile.tsx') {
          expect(src, file).toMatch(/contact your organisation Owner/i);
        }
      }
    });

    it('billing.tsx gates API fetches on isOwner + activeOrgId, consumes nested breakdown, and removes legacy flat fields', () => {
      const billingSrc = fs.readFileSync(path.join(appDir, 'app/billing.tsx'), 'utf8');

      expect(billingSrc).toContain('getActiveOrgRole(user, activeOrgId)');
      expect(billingSrc).toContain("activeOrgRole === 'OWNER'");
      expect(billingSrc).not.toContain('if (!isCompany)');
      expect(billingSrc).toContain('if (!isOwner || !activeOrgId || !accessToken)');
      expect(billingSrc).toContain('if (!isOwner || !activeOrgId || !accessToken || !serverBilling)');
      expect(billingSrc).toContain('parseProrationPreview');
      expect(billingSrc).toContain('serverPreview.breakdown.explanation');
      expect(billingSrc).toContain('serverPreview.breakdown.newPlanCostTotal');
      expect(billingSrc).toContain('serverPreview.breakdown.unusedCreditCents');
      expect(billingSrc).toContain('serverPreview.scheduledForNextCycle');
      expect(billingSrc).not.toContain('monthlyTotalCents');
      expect(billingSrc).not.toContain('serverPreview.unusedCreditCents');
      expect(billingSrc).not.toContain('serverPreview.explanation');
      expect(billingSrc).toMatch(/contact your organisation Owner/i);
    });

    it('more.tsx hides billing row from non-Owners using isOwner and shows Owner guidance to Managers', () => {
      const moreSrc = fs.readFileSync(path.join(appDir, 'app/(tabs)/more.tsx'), 'utf8');
      expect(moreSrc).toContain("isOwner ? accountRows : accountRows.filter((r) => r.key !== 'billing')");
      expect(moreSrc).toContain('getActiveOrgRole(user, activeOrgId)');
      expect(moreSrc).toMatch(/contact your organisation Owner/i);
    });

    it('index.tsx and profile.tsx restrict billing/upgrade links to isOwner', () => {
      const indexSrc = fs.readFileSync(path.join(appDir, 'app/(tabs)/index.tsx'), 'utf8');
      expect(indexSrc).toContain('if (isOwner)');
      expect(indexSrc).toContain('{isOwner ? (');
      expect(indexSrc).toMatch(/contact your organisation Owner/i);

      const profileSrc = fs.readFileSync(path.join(appDir, 'app/profile.tsx'), 'utf8');
      expect(profileSrc).toContain('{isOwner && (');
      expect(profileSrc).not.toMatch(/\{isCompany\s*&&[\s\S]{0,200}\/billing/);
    });

    it('authenticated screens never allow stale scheduleStore.teamId to override user?.teamId', () => {
      const authenticatedOrgScreens = [
        'billing.tsx',
        '(tabs)/more.tsx',
        '(tabs)/index.tsx',
        '(tabs)/shifts.tsx',
        '(tabs)/_layout.tsx',
        '(tabs)/team.tsx',
        'profile.tsx',
        'invite-staff.tsx',
        'swap-review.tsx',
        'manager-requests.tsx',
        'schedule-builder.tsx',
        'team-availability.tsx',
        'availability-leave.tsx',
        'my-requests.tsx',
        'report-absence.tsx',
        'request-availability.tsx',
        'request-time-off.tsx',
        '(tabs)/feed.tsx',
        'org-config.tsx',
        'setup-departments.tsx',
        'create-shift.tsx',
        '../components/ShiftDetailSheet.tsx',
        '../components/ShiftFormSheet.tsx',
        '../components/OrgRolePicker.tsx',
      ];

      for (const relPath of authenticatedOrgScreens) {
        const src = fs.readFileSync(path.join(appDir, 'app', relPath), 'utf8');
        expect(src, relPath).not.toMatch(/(?<!\.)\bteamId\s*\|\|\s*user\?\.teamId\b/);
      }

      for (const relPath of ['(tabs)/feed.tsx', 'org-config.tsx', 'setup-departments.tsx', 'create-shift.tsx']) {
        const src = fs.readFileSync(path.join(appDir, 'app', relPath), 'utf8');
        expect(src, relPath).toContain('isActiveOrgManager');
        expect(src, relPath).not.toMatch(/\buser\?\.role\b/);
      }
    });
  });

  describe('A4.0 membershipStatus fail-closed & store lifecycle invalidation', () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
      globalThis.fetch = originalFetch;
      vi.clearAllMocks();
      useScheduleStore.getState().resetToDemoSchedule();
      useAuthStore.setState({ user: null, accessToken: null, isLoading: false });
    });

    it('requires explicit membershipStatus === ACTIVE and rejects undefined/missing status', () => {
      const multiOrgMissingStatus: User = {
        id: 'u-status-1',
        teamId: 'org-no-status',
        email: 'user@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships: [
          {
            teamId: 'org-no-status',
            teamName: 'Missing Status Org',
            role: 'OWNER',
            membershipStatus: undefined as unknown as 'ACTIVE',
          },
          {
            teamId: 'org-active',
            teamName: 'Active Org',
            role: 'MANAGER',
            membershipStatus: 'ACTIVE',
          },
        ],
      };

      expect(getActiveOrgRole(multiOrgMissingStatus, 'org-no-status')).toBeUndefined();
      expect(getActiveOrgRole(multiOrgMissingStatus, 'org-active')).toBe('MANAGER');

      const singleOrgMissingStatus: User = {
        id: 'u-status-2',
        teamId: 'org-single',
        email: 'solo@example.com',
        role: 'OWNER',
        membershipStatus: undefined,
      };
      expect(getActiveOrgRole(singleOrgMissingStatus, 'org-single')).toBeUndefined();
    });

    it('stale scheduleStore.teamId never overrides authenticated user.teamId role resolution', () => {
      const user: User = {
        id: 'u-org-switch',
        teamId: 'org-b',
        email: 'worker@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'OWNER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-b', teamName: 'Org B', role: 'STAFF', membershipStatus: 'ACTIVE' },
        ],
      };
      useAuthStore.setState({ user, accessToken: 'tok-1' });
      useScheduleStore.setState({ teamId: 'org-a', companyName: 'Org A', plan: 'BUSINESS', seatsLimit: 40 });

      const resolvedActiveOrgId = (useAuthStore.getState().user?.teamId || '').trim();
      expect(resolvedActiveOrgId).toBe('org-b');
      expect(getActiveOrgRole(useAuthStore.getState().user, resolvedActiveOrgId)).toBe('STAFF');
      expect(isActiveOrgOwner(useAuthStore.getState().user, resolvedActiveOrgId)).toBe(false);
    });

    it('switchOrganization invalidates stale Org A schedule/members/plan before Org B syncs', async () => {
      const user: User = {
        id: 'u-switch-1',
        teamId: 'org-a',
        teamName: 'Org A',
        email: 'switch@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'OWNER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-b', teamName: 'Org B', role: 'STAFF', membershipStatus: 'ACTIVE' },
        ],
      };
      useAuthStore.setState({ user, accessToken: 'tok-a' });
      useScheduleStore.setState({
        teamId: 'org-a',
        companyName: 'Org A',
        plan: 'STARTER',
        seatsLimit: 77,
        hasSyncedOnce: true,
        shifts: [
          {
            id: 'shift-a-1',
            teamId: 'org-a',
            teamName: 'Org A',
            roleRequired: 'Nurse',
            department: 'Ward 1',
            startTime: '2026-06-01T08:00:00.000Z',
            endTime: '2026-06-01T16:00:00.000Z',
            assignedStaffName: 'Alice',
            assignedStaffRole: 'Staff',
            rotationPattern: 'Day',
            status: 'PUBLISHED',
          },
        ],
        teamMembers: [
          {
            id: 'mem-a-1',
            name: 'Alice',
            email: 'alice@orga.test',
            role: 'STAFF',
            skillArea: 'Staff',
            membershipStatus: 'ACTIVE',
            joinedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      });

      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            accessToken: 'tok-b',
            teamId: 'org-b',
            teamName: 'Org B',
            role: 'STAFF',
            membershipStatus: 'ACTIVE',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      ) as unknown as typeof fetch;

      await useAuthStore.getState().switchOrganization('org-b');

      const authAfter = useAuthStore.getState();
      expect(authAfter.user?.teamId).toBe('org-b');
      expect(authAfter.user?.role).toBe('STAFF');
      expect(authAfter.accessToken).toBe('tok-b');

      const schedAfter = useScheduleStore.getState();
      expect(schedAfter.teamId).toBe('org-b');
      expect(schedAfter.companyName).toBe('Org B');
      expect(schedAfter.shifts).toEqual([]);
      expect(schedAfter.teamMembers).toEqual([]);
      expect(schedAfter.plan).toBe(PUBLIC_PLAN_CONFIG.defaultTrialTier);
      expect(schedAfter.seatsLimit).toBe(PUBLIC_PLAN_CONFIG.trialSeats);
      expect(schedAfter.hasSyncedOnce).toBe(false);
    });

    it('failed syncFromServer (HTTP error or network error) never exposes Org A data under Org B', async () => {
      const userOrgB: User = {
        id: 'u-fail-1',
        teamId: 'org-b',
        teamName: 'Org B',
        email: 'fail@example.com',
        role: 'STAFF',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'OWNER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-b', teamName: 'Org B', role: 'STAFF', membershipStatus: 'ACTIVE' },
        ],
      };
      useAuthStore.setState({ user: userOrgB, accessToken: 'tok-b' });

      // Simulate stale Org A data lingering in scheduleStore before sync runs for Org B
      useScheduleStore.setState({
        teamId: 'org-a',
        companyName: 'Org A',
        plan: 'STARTER',
        seatsLimit: 77,
        hasSyncedOnce: true,
        shifts: [
          {
            id: 'shift-a-leak',
            teamId: 'org-a',
            teamName: 'Org A',
            roleRequired: 'Clerk',
            department: 'Front Desk',
            startTime: '2026-06-01T09:00:00.000Z',
            endTime: '2026-06-01T17:00:00.000Z',
            assignedStaffName: 'Secret Staff',
            assignedStaffRole: 'Staff',
            rotationPattern: 'Day',
            status: 'PUBLISHED',
          },
        ],
      });

      // HTTP 500 failure on /api/me/overview
      globalThis.fetch = vi.fn(async () =>
        new Response(JSON.stringify({ error: 'Upstream unavailable' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        })
      ) as unknown as typeof fetch;

      await useScheduleStore.getState().syncFromServer('tok-b', 'STAFF', 'org-b', 'Worker');
      let sched = useScheduleStore.getState();
      expect(sched.teamId).toBe('org-b');
      expect(sched.shifts).toEqual([]);
      expect(sched.teamMembers).toEqual([]);
      expect(sched.plan).toBe(PUBLIC_PLAN_CONFIG.defaultTrialTier);
      expect(sched.seatsLimit).toBe(PUBLIC_PLAN_CONFIG.trialSeats);
      expect(sched.syncStatus).toBe('ERROR');

      // Now seed Org A again and fail with thrown network error
      useScheduleStore.setState({
        teamId: 'org-a',
        plan: 'STARTER',
        seatsLimit: 77,
        hasSyncedOnce: true,
        shifts: [
          {
            id: 'shift-a-netfail',
            teamId: 'org-a',
            teamName: 'Org A',
            roleRequired: 'Clerk',
            department: 'Front Desk',
            startTime: '2026-06-01T09:00:00.000Z',
            endTime: '2026-06-01T17:00:00.000Z',
            assignedStaffName: 'Secret Staff',
            assignedStaffRole: 'Staff',
            rotationPattern: 'Day',
            status: 'PUBLISHED',
          },
        ],
      });
      globalThis.fetch = vi.fn(async () => {
        throw new Error('Network connection lost');
      }) as unknown as typeof fetch;

      await useScheduleStore.getState().syncFromServer('tok-b', 'STAFF', 'org-b', 'Worker');
      sched = useScheduleStore.getState();
      expect(sched.teamId).toBe('org-b');
      expect(sched.shifts).toEqual([]);
      expect(sched.plan).toBe(PUBLIC_PLAN_CONFIG.defaultTrialTier);
      expect(sched.seatsLimit).toBe(PUBLIC_PLAN_CONFIG.trialSeats);
      expect(sched.syncStatus).toBe('OFFLINE');
    });

    it('in-flight Org A sync completion is discarded after switchOrganization to Org B', async () => {
      const user: User = {
        id: 'u-race-1',
        teamId: 'org-a',
        teamName: 'Org A',
        email: 'race@example.com',
        role: 'STAFF',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'STAFF', membershipStatus: 'ACTIVE' },
          { teamId: 'org-b', teamName: 'Org B', role: 'STAFF', membershipStatus: 'ACTIVE' },
        ],
      };
      useAuthStore.setState({ user, accessToken: 'tok-a' });
      useScheduleStore.setState({ teamId: 'org-a', companyName: 'Org A' });

      let resolveSlowOverview!: (value: Response) => void;
      const slowOverviewPromise = new Promise<Response>((resolve) => {
        resolveSlowOverview = resolve;
      });

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/auth/switch-organization')) {
          return new Response(
            JSON.stringify({
              accessToken: 'tok-b',
              teamId: 'org-b',
              teamName: 'Org B',
              role: 'STAFF',
              membershipStatus: 'ACTIVE',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return slowOverviewPromise;
      }) as unknown as typeof fetch;

      const syncPromise = useScheduleStore
        .getState()
        .syncFromServer('tok-a', 'STAFF', 'org-a', 'Worker');

      await useAuthStore.getState().switchOrganization('org-b');

      resolveSlowOverview(
        new Response(
          JSON.stringify({
            shifts: [
              {
                id: 'stale-shift-a',
                teamId: 'org-a',
                teamName: 'Org A',
                roleRequired: 'Clerk',
                startTime: '2026-06-01T09:00:00.000Z',
                endTime: '2026-06-01T17:00:00.000Z',
                status: 'PUBLISHED',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

      await syncPromise;
      const sched = useScheduleStore.getState();
      expect(sched.teamId).toBe('org-b');
      expect(sched.shifts).toEqual([]);
    });

    it('logout wipes scheduleStore teamId, shifts, members, plan, and tenant cache', async () => {
      useAuthStore.setState({
        user: {
          id: 'u-logout',
          teamId: 'org-a',
          teamName: 'Org A',
          email: 'logout@example.com',
          role: 'OWNER',
          membershipStatus: 'ACTIVE',
        },
        accessToken: 'tok-logout',
      });
      useScheduleStore.setState({
        teamId: 'org-a',
        companyName: 'Org A',
        plan: 'BUSINESS',
        seatsLimit: 40,
        hasSyncedOnce: true,
        shifts: [
          {
            id: 'shift-logout',
            teamId: 'org-a',
            teamName: 'Org A',
            roleRequired: 'Clerk',
            department: 'Front',
            startTime: '2026-06-01T09:00:00.000Z',
            endTime: '2026-06-01T17:00:00.000Z',
            assignedStaffName: 'Bob',
            assignedStaffRole: 'Staff',
            rotationPattern: 'Day',
            status: 'PUBLISHED',
          },
        ],
        orgTenantCache: {
          'org-a': {
            companyName: 'Org A',
            inviteCode: 'INV',
            departmentItems: [],
            orgRoles: [],
            shiftTemplates: [],
            shifts: [],
            teamMembers: [],
            localPersonalInvites: [],
          },
        },
      });

      await useAuthStore.getState().logout();

      expect(useAuthStore.getState().user).toBeNull();
      expect(useAuthStore.getState().accessToken).toBeNull();
      const sched = useScheduleStore.getState();
      expect(sched.teamId).toBe('');
      expect(sched.companyName).toBe('');
      expect(sched.shifts).toEqual([]);
      expect(sched.teamMembers).toEqual([]);
      expect(sched.orgTenantCache).toEqual({});
      expect(sched.hasSyncedOnce).toBe(false);
    });

    it('fetchRequestsBundle ignores stale responses on org switch, logout, and out-of-order completion', async () => {
      const user: User = {
        id: 'u-bundle-1',
        teamId: 'org-a',
        teamName: 'Org A',
        email: 'bundle@example.com',
        role: 'MANAGER',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'MANAGER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-b', teamName: 'Org B', role: 'MANAGER', membershipStatus: 'ACTIVE' },
        ],
      };
      useAuthStore.setState({ user, accessToken: 'tok-a' });
      useScheduleStore.setState({ teamId: 'org-a', companyName: 'Org A' });

      let resolveBundleA!: (res: Response) => void;
      const slowBundleA = new Promise<Response>((resolve) => {
        resolveBundleA = resolve;
      });

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/auth/switch-organization')) {
          return new Response(
            JSON.stringify({
              accessToken: 'tok-b',
              teamId: 'org-b',
              teamName: 'Org B',
              role: 'MANAGER',
              membershipStatus: 'ACTIVE',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('/api/teams/org-a/time-off')) {
          return slowBundleA;
        }
        if (url.includes('/api/teams/org-b/time-off')) {
          return new Response(
            JSON.stringify({
              requests: [
                {
                  id: 'leave-b-1',
                  teamId: 'org-b',
                  staffName: 'Org B Staff',
                  startDate: '2026-07-01',
                  endDate: '2026-07-02',
                  leaveType: 'ANNUAL',
                  reason: 'Org B leave',
                  status: 'PENDING',
                  createdAt: '2026-06-01T00:00:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ availability: [], requests: [], reports: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      // 1) Out-of-order + org switch: Start Org A bundle, switch to Org B, complete Org B fast, then resolve Org A late
      const bundleAPromise = useScheduleStore.getState().fetchRequestsBundle('tok-a', 'org-a');
      await useAuthStore.getState().switchOrganization('org-b');
      await useScheduleStore.getState().fetchRequestsBundle('tok-b', 'org-b');

      expect(useScheduleStore.getState().leaveRequests.map((r) => r.id)).toEqual(['leave-b-1']);

      resolveBundleA(
        new Response(
          JSON.stringify({
            requests: [
              {
                id: 'leave-a-stale',
                teamId: 'org-a',
                staffName: 'Org A Staff',
                startDate: '2026-07-05',
                endDate: '2026-07-06',
                leaveType: 'ANNUAL',
                reason: 'Leaked Org A leave',
                status: 'PENDING',
                createdAt: '2026-06-01T00:00:00.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      await bundleAPromise;
      expect(useScheduleStore.getState().leaveRequests.map((r) => r.id)).toEqual(['leave-b-1']);

      // 2) Concurrent logout discards in-flight bundle
      let resolveBundleBLogout!: (res: Response) => void;
      const slowBundleB = new Promise<Response>((resolve) => {
        resolveBundleBLogout = resolve;
      });
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/teams/org-b/time-off')) return slowBundleB;
        return new Response(JSON.stringify({ availability: [], requests: [], reports: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      const bundleBLogoutPromise = useScheduleStore.getState().fetchRequestsBundle('tok-b', 'org-b');
      await useAuthStore.getState().logout();
      resolveBundleBLogout(
        new Response(
          JSON.stringify({
            requests: [
              {
                id: 'leave-after-logout',
                teamId: 'org-b',
                staffName: 'Ghost Staff',
                startDate: '2026-07-10',
                endDate: '2026-07-11',
                leaveType: 'ANNUAL',
                reason: 'Post logout leak',
                status: 'PENDING',
                createdAt: '2026-06-01T00:00:00.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      await bundleBLogoutPromise;
      expect(useScheduleStore.getState().leaveRequests).toEqual([]);
    });

    it('switchOrganization sequences against concurrent logout, rapid switches, and late async storage writes', async () => {
      const multiUser: User = {
        id: 'u-seq-1',
        teamId: 'org-a',
        teamName: 'Org A',
        email: 'seq@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'OWNER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-b', teamName: 'Org B', role: 'MANAGER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-c', teamName: 'Org C', role: 'STAFF', membershipStatus: 'ACTIVE' },
        ],
      };

      // Case 1: Rapid switch (slow org-b, fast org-c) -> org-c wins and late org-b does not overwrite
      useAuthStore.setState({ user: multiUser, accessToken: 'tok-a' });
      useScheduleStore.setState({ teamId: 'org-a', companyName: 'Org A' });

      let resolveSwitchB!: (res: Response) => void;
      const slowSwitchB = new Promise<Response>((resolve) => {
        resolveSwitchB = resolve;
      });
      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.teamId === 'org-b') return slowSwitchB;
        return new Response(
          JSON.stringify({
            accessToken: 'tok-c',
            teamId: 'org-c',
            teamName: 'Org C',
            role: 'STAFF',
            membershipStatus: 'ACTIVE',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as unknown as typeof fetch;

      const setItemSpy = vi.mocked(SecureStore.setItemAsync);
      setItemSpy.mockClear();

      const pB = useAuthStore.getState().switchOrganization('org-b');
      const pC = useAuthStore.getState().switchOrganization('org-c');
      await pC;
      resolveSwitchB(
        new Response(
          JSON.stringify({
            accessToken: 'tok-b',
            teamId: 'org-b',
            teamName: 'Org B',
            role: 'MANAGER',
            membershipStatus: 'ACTIVE',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      await pB;

      expect(useAuthStore.getState().user?.teamId).toBe('org-c');
      expect(useAuthStore.getState().user?.role).toBe('STAFF');
      expect(useAuthStore.getState().accessToken).toBe('tok-c');
      expect(useScheduleStore.getState().teamId).toBe('org-c');
      const writtenTokens = setItemSpy.mock.calls.map((c) => c[1]);
      expect(writtenTokens).not.toContain('tok-b');

      // Case 2: Logout occurs while async storage write in switchOrganization is in flight -> scrubbed, not restored
      useAuthStore.setState({ user: multiUser, accessToken: 'tok-a' });
      let resolveStorageWrite!: () => void;
      const blockedWrite = new Promise<void>((resolve) => {
        resolveStorageWrite = resolve;
      });
      setItemSpy.mockClear();
      setItemSpy.mockImplementationOnce(async () => blockedWrite);
      const deleteSpy = vi.mocked(SecureStore.deleteItemAsync);
      deleteSpy.mockClear();

      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            accessToken: 'tok-b-late',
            teamId: 'org-b',
            teamName: 'Org B',
            role: 'MANAGER',
            membershipStatus: 'ACTIVE',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      ) as unknown as typeof fetch;

      const pSwitchDuringLogout = useAuthStore.getState().switchOrganization('org-b');
      // Wait for fetch + res.json() so saveStorageItem begins awaiting blockedWrite
      await new Promise((resolve) => setTimeout(resolve, 10));
      const pLogout = useAuthStore.getState().logout();
      expect(useAuthStore.getState().user).toBeNull();
      expect(useAuthStore.getState().accessToken).toBeNull();
      expect(useScheduleStore.getState().teamId).toBe('');
      deleteSpy.mockClear();
      resolveStorageWrite();
      await Promise.all([pSwitchDuringLogout, pLogout]);

      expect(useAuthStore.getState().user).toBeNull();
      expect(useAuthStore.getState().accessToken).toBeNull();
      expect(useScheduleStore.getState().teamId).toBe('');
      // Switch aborted after blockedWrite resolved and serialized logout deleted stale storage writes
      expect(deleteSpy).toHaveBeenCalled();
    });

    it('syncFromServer reports partial Admin HTTP failure as ERROR rather than IDLE', async () => {
      const ownerOrgB: User = {
        id: 'u-partial-1',
        teamId: 'org-b',
        teamName: 'Org B',
        email: 'owner@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'OWNER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-b', teamName: 'Org B', role: 'OWNER', membershipStatus: 'ACTIVE' },
        ],
      };
      useAuthStore.setState({ user: ownerOrgB, accessToken: 'tok-owner-b' });
      useScheduleStore.setState({
        teamId: 'org-a',
        companyName: 'Org A',
        hasSyncedOnce: true,
        shifts: [
          {
            id: 'stale-a-shift',
            teamId: 'org-a',
            teamName: 'Org A',
            roleRequired: 'Clerk',
            department: 'Front',
            startTime: '2026-06-01T09:00:00.000Z',
            endTime: '2026-06-01T17:00:00.000Z',
            assignedStaffName: 'Alice',
            assignedStaffRole: 'Staff',
            rotationPattern: 'Day',
            status: 'PUBLISHED',
          },
        ],
      });

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/teams/org-b/shifts')) {
          return new Response(JSON.stringify({ error: 'Shifts service error' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/api/teams/org-b/members')) {
          return new Response(
            JSON.stringify({
              members: [
                {
                  id: 'mem-b-1',
                  userId: 'u-partial-1',
                  email: 'owner@example.com',
                  name: 'Owner B',
                  role: 'OWNER',
                  membershipStatus: 'ACTIVE',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({}), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      await useScheduleStore.getState().syncFromServer('tok-owner-b', 'OWNER', 'org-b', 'Owner B');

      const sched = useScheduleStore.getState();
      expect(sched.teamId).toBe('org-b');
      expect(sched.shifts).toEqual([]);
      expect(sched.teamMembers.map((m) => m.id)).toEqual(['mem-b-1']);
      expect(sched.syncStatus).toBe('ERROR');
      expect(sched.syncStatus).not.toBe('IDLE');
      expect(sched.syncError).toMatch(/shifts/i);
    });
  });

  describe('A4.0/A4.1 Final Corrective Pass: Membership Enforcement & Serialized Auth Storage', () => {
    const originalFetch = globalThis.fetch;
    const backingStore = new Map<string, string>();

    const createDeferred = <T = void>() => {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const installInMemorySecureStore = () => {
      mockSecureStore.setItemAsync.mockImplementation(async (key: string, val: string) => {
        backingStore.set(key, val);
      });
      mockSecureStore.getItemAsync.mockImplementation(async (key: string) => {
        return backingStore.has(key) ? backingStore.get(key)! : null;
      });
      mockSecureStore.deleteItemAsync.mockImplementation(async (key: string) => {
        backingStore.delete(key);
      });
    };

    beforeEach(() => {
      backingStore.clear();
      installInMemorySecureStore();
      useScheduleStore.getState().resetToDemoSchedule();
      useAuthStore.setState({ user: null, accessToken: null, isLoading: false });
    });

    afterEach(async () => {
      globalThis.fetch = originalFetch;
      installInMemorySecureStore();
      await useAuthStore.getState().logout();
      useScheduleStore.getState().resetToDemoSchedule();
      backingStore.clear();
      vi.clearAllMocks();
    });

    it('demo/offline switchOrganization rejects PENDING, REJECTED, SUSPENDED, UNASSIGNED, and missing statuses and allows only ACTIVE', async () => {
      const user: User = {
        id: 'u-demo-mem',
        teamId: 'org-active-1',
        teamName: 'Active Org 1',
        email: 'demo-mem@example.com',
        role: 'STAFF',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-active-1', teamName: 'Active Org 1', role: 'STAFF', membershipStatus: 'ACTIVE' },
          { teamId: 'org-active-2', teamName: 'Active Org 2', role: 'MANAGER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-pending', teamName: 'Pending Org', role: 'OWNER', membershipStatus: 'PENDING' },
          { teamId: 'org-rejected', teamName: 'Rejected Org', role: 'OWNER', membershipStatus: 'REJECTED' },
          {
            teamId: 'org-suspended',
            teamName: 'Suspended Org',
            role: 'OWNER',
            membershipStatus: 'SUSPENDED' as unknown as 'ACTIVE',
          },
          { teamId: 'org-unassigned', teamName: 'Unassigned Org', role: 'OWNER', membershipStatus: 'UNASSIGNED' },
          {
            teamId: 'org-missing',
            teamName: 'Missing Status Org',
            role: 'OWNER',
            membershipStatus: undefined as unknown as 'ACTIVE',
          },
        ],
      };

      await useAuthStore.getState().setAuth(user, 'demo_token_1', 'demo_ref_1');

      for (const blockedOrg of [
        'org-pending',
        'org-rejected',
        'org-suspended',
        'org-unassigned',
        'org-missing',
        'org-not-a-member',
      ]) {
        await expect(useAuthStore.getState().switchOrganization(blockedOrg)).rejects.toThrow();
        expect(useAuthStore.getState().user?.teamId).toBe('org-active-1');
      }

      const switched = await useAuthStore.getState().switchOrganization('org-active-2');
      expect(switched).toEqual({
        teamId: 'org-active-2',
        role: 'MANAGER',
        teamName: 'Active Org 2',
      });
      expect(useAuthStore.getState().user?.teamId).toBe('org-active-2');
      expect(useAuthStore.getState().user?.role).toBe('MANAGER');
      expect(useAuthStore.getState().user?.membershipStatus).toBe('ACTIVE');
      const storedProfile = JSON.parse(backingStore.get('rota_user_profile') || '{}');
      expect(storedProfile.teamId).toBe('org-active-2');
    });

    it('online switchOrganization rejects missing/non-ACTIVE/mismatched server responses and server endpoint enforces ACTIVE membership', async () => {
      const serverIndexSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/index.ts'),
        'utf8'
      );
      const authzSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/modules/auth/authorization.ts'),
        'utf8'
      );
      expect(serverIndexSrc).toContain("'/api/auth/switch-organization'");
      expect(serverIndexSrc).toContain('withTenantPgClient(targetTeamId');
      expect(serverIndexSrc).toContain('authorizeActiveOrgMembership(client, targetTeamId, req.user!.id)');
      expect(authzSrc).toContain("m.membershipStatus !== 'ACTIVE'");

      const user: User = {
        id: 'u-online-mem',
        teamId: 'org-a',
        teamName: 'Org A',
        email: 'online@example.com',
        role: 'STAFF',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'STAFF', membershipStatus: 'ACTIVE', membershipId: 'mem-a' },
          { teamId: 'org-b', teamName: 'Org B', role: 'MANAGER', membershipStatus: 'ACTIVE', membershipId: 'mem-b' },
          { teamId: 'org-pending', teamName: 'Org Pending', role: 'OWNER', membershipStatus: 'PENDING' },
        ],
      };
      await useAuthStore.getState().setAuth(user, 'tok-a', 'ref-a');

      const badPayloads: Array<Record<string, unknown>> = [
        // Missing membershipStatus must NOT default to ACTIVE
        { accessToken: 'tok-b', teamId: 'org-b', teamName: 'Org B', role: 'MANAGER' },
        // Explicit non-ACTIVE statuses returned by server
        { accessToken: 'tok-b', teamId: 'org-b', teamName: 'Org B', role: 'MANAGER', membershipStatus: 'PENDING' },
        { accessToken: 'tok-b', teamId: 'org-b', teamName: 'Org B', role: 'MANAGER', membershipStatus: 'REJECTED' },
        { accessToken: 'tok-b', teamId: 'org-b', teamName: 'Org B', role: 'MANAGER', membershipStatus: 'SUSPENDED' },
        { accessToken: 'tok-b', teamId: 'org-b', teamName: 'Org B', role: 'MANAGER', membershipStatus: 'UNASSIGNED' },
        // Mismatched org id
        { accessToken: 'tok-b', teamId: 'org-other', teamName: 'Other', role: 'MANAGER', membershipStatus: 'ACTIVE' },
        // Mismatched role vs authorised membership
        { accessToken: 'tok-b', teamId: 'org-b', teamName: 'Org B', role: 'OWNER', membershipStatus: 'ACTIVE' },
        // Mismatched membershipId
        {
          accessToken: 'tok-b',
          teamId: 'org-b',
          teamName: 'Org B',
          role: 'MANAGER',
          membershipStatus: 'ACTIVE',
          membershipId: 'mem-wrong',
        },
        // Missing token
        { teamId: 'org-b', teamName: 'Org B', role: 'MANAGER', membershipStatus: 'ACTIVE' },
      ];

      for (const payload of badPayloads) {
        globalThis.fetch = vi.fn(async () =>
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        ) as unknown as typeof fetch;

        await expect(useAuthStore.getState().switchOrganization('org-b')).rejects.toThrow();
        expect(useAuthStore.getState().user?.teamId).toBe('org-a');
        expect(useAuthStore.getState().accessToken).toBe('tok-a');
      }

      // Also reject if server returns 403 or tries to accept an org whose local membership isn't ACTIVE
      globalThis.fetch = vi.fn(async () =>
        new Response(JSON.stringify({ error: 'Membership must be ACTIVE' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        })
      ) as unknown as typeof fetch;
      await expect(useAuthStore.getState().switchOrganization('org-pending')).rejects.toThrow();
      expect(useAuthStore.getState().user?.teamId).toBe('org-a');

      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            accessToken: 'tok-pending',
            teamId: 'org-pending',
            teamName: 'Org Pending',
            role: 'OWNER',
            membershipStatus: 'ACTIVE',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      ) as unknown as typeof fetch;
      await expect(useAuthStore.getState().switchOrganization('org-pending')).rejects.toThrow();
      expect(useAuthStore.getState().user?.teamId).toBe('org-a');

      // Succeeds when server payload strictly matches ACTIVE membership
      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            accessToken: 'tok-b',
            teamId: 'org-b',
            teamName: 'Org B',
            role: 'MANAGER',
            membershipStatus: 'ACTIVE',
            membershipId: 'mem-b',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      ) as unknown as typeof fetch;

      const res = await useAuthStore.getState().switchOrganization('org-b');
      expect(res).toEqual({ teamId: 'org-b', role: 'MANAGER', teamName: 'Org B' });
      expect(useAuthStore.getState().user?.teamId).toBe('org-b');
      expect(useAuthStore.getState().accessToken).toBe('tok-b');
      expect(backingStore.get('rota_access_token')).toBe('tok-b');
    });

    it('concurrency 1: setAuth() write pending followed by logout() never persists stale credentials', async () => {
      const user1: User = {
        id: 'u-c1',
        teamId: 'org-a',
        teamName: 'Org A',
        email: 'c1@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
      };

      const writeGate = createDeferred();
      const writeEntered = createDeferred();
      mockSecureStore.setItemAsync.mockImplementationOnce(async (key: string, val: string) => {
        writeEntered.resolve();
        await writeGate.promise;
        backingStore.set(key, val);
      });

      const authPromise = useAuthStore.getState().setAuth(user1, 'tok-c1', 'ref-c1');
      await writeEntered.promise;

      const logoutPromise = useAuthStore.getState().logout();
      expect(useAuthStore.getState().user).toBeNull();
      expect(useAuthStore.getState().accessToken).toBeNull();

      writeGate.resolve();
      await Promise.all([authPromise, logoutPromise]);

      expect(useAuthStore.getState().user).toBeNull();
      expect(useAuthStore.getState().accessToken).toBeNull();
      expect(backingStore.get('rota_access_token')).toBeUndefined();
      expect(backingStore.get('rota_refresh_token')).toBeUndefined();
      expect(backingStore.get('rota_user_profile')).toBeUndefined();
    });

    it('concurrency 2: logout() cleanup pending followed by new setAuth() login preserves the new session', async () => {
      const user1: User = {
        id: 'u-old',
        teamId: 'org-a',
        email: 'old@example.com',
        role: 'STAFF',
        membershipStatus: 'ACTIVE',
      };
      const user2: User = {
        id: 'u-new',
        teamId: 'org-b',
        teamName: 'Org B',
        email: 'new@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
      };

      await useAuthStore.getState().setAuth(user1, 'tok-old', 'ref-old');

      const deleteGate = createDeferred();
      const deleteEntered = createDeferred();
      mockSecureStore.deleteItemAsync.mockImplementationOnce(async (key: string) => {
        deleteEntered.resolve();
        await deleteGate.promise;
        backingStore.delete(key);
      });

      const logoutPromise = useAuthStore.getState().logout();
      await deleteEntered.promise;

      const loginPromise = useAuthStore.getState().setAuth(user2, 'tok-new', 'ref-new');
      deleteGate.resolve();
      await Promise.all([logoutPromise, loginPromise]);

      expect(useAuthStore.getState().user?.id).toBe('u-new');
      expect(useAuthStore.getState().accessToken).toBe('tok-new');
      expect(backingStore.get('rota_access_token')).toBe('tok-new');
      expect(backingStore.get('rota_refresh_token')).toBe('ref-new');
      expect(JSON.parse(backingStore.get('rota_user_profile') || '{}').id).toBe('u-new');
    });

    it('concurrency 3: switchOrganization() write pending followed by logout() never leaves org-switch credentials behind', async () => {
      const user: User = {
        id: 'u-c3',
        teamId: 'org-a',
        teamName: 'Org A',
        email: 'c3@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'OWNER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-b', teamName: 'Org B', role: 'MANAGER', membershipStatus: 'ACTIVE' },
        ],
      };
      await useAuthStore.getState().setAuth(user, 'tok-a', 'ref-a');

      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            accessToken: 'tok-b',
            teamId: 'org-b',
            teamName: 'Org B',
            role: 'MANAGER',
            membershipStatus: 'ACTIVE',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      ) as unknown as typeof fetch;

      const switchWriteGate = createDeferred();
      const switchWriteEntered = createDeferred();
      mockSecureStore.setItemAsync.mockImplementationOnce(async (key: string, val: string) => {
        switchWriteEntered.resolve();
        await switchWriteGate.promise;
        backingStore.set(key, val);
      });

      const switchPromise = useAuthStore.getState().switchOrganization('org-b');
      await switchWriteEntered.promise;

      const logoutPromise = useAuthStore.getState().logout();
      switchWriteGate.resolve();

      await Promise.all([switchPromise, logoutPromise]);

      expect(useAuthStore.getState().user).toBeNull();
      expect(useAuthStore.getState().accessToken).toBeNull();
      expect(backingStore.get('rota_access_token')).toBeUndefined();
      expect(backingStore.get('rota_refresh_token')).toBeUndefined();
      expect(backingStore.get('rota_user_profile')).toBeUndefined();
    });

    it('concurrency 4: switchOrganization() write pending followed by new setAuth() login does not overwrite the new user', async () => {
      const user1: User = {
        id: 'u-c4-first',
        teamId: 'org-a',
        teamName: 'Org A',
        email: 'first@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'OWNER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-b', teamName: 'Org B', role: 'MANAGER', membershipStatus: 'ACTIVE' },
        ],
      };
      const user2: User = {
        id: 'u-c4-second',
        teamId: 'org-z',
        teamName: 'Org Z',
        email: 'second@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
      };
      await useAuthStore.getState().setAuth(user1, 'tok-u1-a', 'ref-u1');

      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            accessToken: 'tok-u1-b',
            teamId: 'org-b',
            teamName: 'Org B',
            role: 'MANAGER',
            membershipStatus: 'ACTIVE',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      ) as unknown as typeof fetch;

      const switchWriteGate = createDeferred();
      const switchWriteEntered = createDeferred();
      mockSecureStore.setItemAsync.mockImplementationOnce(async (key: string, val: string) => {
        switchWriteEntered.resolve();
        await switchWriteGate.promise;
        backingStore.set(key, val);
      });

      const switchPromise = useAuthStore.getState().switchOrganization('org-b');
      await switchWriteEntered.promise;

      const login2Promise = useAuthStore.getState().setAuth(user2, 'tok-u2', 'ref-u2');
      switchWriteGate.resolve();

      await Promise.all([switchPromise, login2Promise]);

      expect(useAuthStore.getState().user?.id).toBe('u-c4-second');
      expect(useAuthStore.getState().accessToken).toBe('tok-u2');
      expect(backingStore.get('rota_access_token')).toBe('tok-u2');
      expect(backingStore.get('rota_refresh_token')).toBe('ref-u2');
      expect(JSON.parse(backingStore.get('rota_user_profile') || '{}').id).toBe('u-c4-second');
    });

    it('concurrency 5: Org A->B then B->C switch with out-of-order/slow storage writes ends in Org C in both Zustand and SecureStore', async () => {
      const user: User = {
        id: 'u-c5',
        teamId: 'org-a',
        teamName: 'Org A',
        email: 'c5@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'OWNER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-b', teamName: 'Org B', role: 'MANAGER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-c', teamName: 'Org C', role: 'STAFF', membershipStatus: 'ACTIVE' },
        ],
      };
      await useAuthStore.getState().setAuth(user, 'tok-a', 'ref-abc');

      const fetchBGate = createDeferred();
      const writeBGate = createDeferred();
      const writeBEntered = createDeferred();
      let switchCallIndex = 0;

      globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.teamId === 'org-b') {
          await fetchBGate.promise;
          return new Response(
            JSON.stringify({
              accessToken: 'tok-b',
              teamId: 'org-b',
              teamName: 'Org B',
              role: 'MANAGER',
              membershipStatus: 'ACTIVE',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            accessToken: 'tok-c',
            teamId: 'org-c',
            teamName: 'Org C',
            role: 'STAFF',
            membershipStatus: 'ACTIVE',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as unknown as typeof fetch;

      // Subcase A: switch B enters slow storage write, then switch C runs while B write is pending
      fetchBGate.resolve();
      mockSecureStore.setItemAsync.mockImplementation(async (key: string, val: string) => {
        if (val === 'tok-b' && switchCallIndex === 0) {
          switchCallIndex += 1;
          writeBEntered.resolve();
          await writeBGate.promise;
        }
        backingStore.set(key, val);
      });

      const switchB = useAuthStore.getState().switchOrganization('org-b');
      await writeBEntered.promise;

      const switchC = useAuthStore.getState().switchOrganization('org-c');
      writeBGate.resolve();

      const [, finalC] = await Promise.all([switchB, switchC]);
      expect(finalC).toEqual({ teamId: 'org-c', role: 'STAFF', teamName: 'Org C' });
      expect(useAuthStore.getState().user?.teamId).toBe('org-c');
      expect(useAuthStore.getState().accessToken).toBe('tok-c');
      expect(backingStore.get('rota_access_token')).toBe('tok-c');
      expect(JSON.parse(backingStore.get('rota_user_profile') || '{}').teamId).toBe('org-c');
    });

    it('concurrency 6: fetchRequestsBundle ignores stale response after accessToken/session changes for the same user and org', async () => {
      const sameUser: User = {
        id: 'u-same',
        teamId: 'org-a',
        teamName: 'Org A',
        email: 'same@example.com',
        role: 'MANAGER',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'MANAGER', membershipStatus: 'ACTIVE' },
        ],
      };
      await useAuthStore.getState().setAuth(sameUser, 'tok-1', 'ref-1');
      useScheduleStore.setState({ teamId: 'org-a', companyName: 'Org A' });

      const slowTok1TimeOff = createDeferred<Response>();

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const authHeader = String((init?.headers as Record<string, string> | undefined)?.Authorization || '');
        if (url.includes('/api/teams/org-a/time-off') && authHeader === 'Bearer tok-1') {
          return slowTok1TimeOff.promise;
        }
        if (url.includes('/api/teams/org-a/time-off') && authHeader === 'Bearer tok-2') {
          return new Response(
            JSON.stringify({
              requests: [
                {
                  id: 'leave-fresh-tok2',
                  teamId: 'org-a',
                  staffName: 'Fresh Worker',
                  startDate: '2026-08-01',
                  endDate: '2026-08-02',
                  leaveType: 'ANNUAL',
                  reason: 'Current session',
                  status: 'PENDING',
                  createdAt: '2026-07-01T00:00:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ availability: [], requests: [], reports: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      const staleBundlePromise = useScheduleStore.getState().fetchRequestsBundle('tok-1', 'org-a');

      // Rotate session/token for the same user and same organisation
      await useAuthStore.getState().setAuth(sameUser, 'tok-2', 'ref-2');
      await useScheduleStore.getState().fetchRequestsBundle('tok-2', 'org-a');
      expect(useScheduleStore.getState().leaveRequests.map((r) => r.id)).toEqual(['leave-fresh-tok2']);

      // Late tok-1 response must be discarded even though userId and teamId match
      slowTok1TimeOff.resolve(
        new Response(
          JSON.stringify({
            requests: [
              {
                id: 'leave-stale-tok1',
                teamId: 'org-a',
                staffName: 'Stale Worker',
                startDate: '2026-08-03',
                endDate: '2026-08-04',
                leaveType: 'ANNUAL',
                reason: 'Rotated token session',
                status: 'PENDING',
                createdAt: '2026-07-01T00:00:00.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      await staleBundlePromise;

      expect(useScheduleStore.getState().leaveRequests.map((r) => r.id)).toEqual(['leave-fresh-tok2']);
    });

    it('storage errors fail safely without reporting successful authentication or leaving partial state', async () => {
      const userA: User = {
        id: 'u-err',
        teamId: 'org-a',
        teamName: 'Org A',
        email: 'err@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'OWNER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-b', teamName: 'Org B', role: 'MANAGER', membershipStatus: 'ACTIVE' },
        ],
      };

      // setAuth storage failure rolls back and leaves unauthenticated state
      mockSecureStore.setItemAsync.mockRejectedValueOnce(new Error('Keychain locked'));
      await expect(useAuthStore.getState().setAuth(userA, 'tok-fail', 'ref-fail')).rejects.toThrow(/persist/i);
      expect(useAuthStore.getState().user).toBeNull();
      expect(useAuthStore.getState().accessToken).toBeNull();
      expect(backingStore.get('rota_access_token')).toBeUndefined();

      // switchOrganization storage failure restores prior Org A credentials
      installInMemorySecureStore();
      await useAuthStore.getState().setAuth(userA, 'tok-a', 'ref-a');
      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            accessToken: 'tok-b',
            teamId: 'org-b',
            teamName: 'Org B',
            role: 'MANAGER',
            membershipStatus: 'ACTIVE',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      ) as unknown as typeof fetch;

      mockSecureStore.setItemAsync.mockImplementation(async (key: string, val: string) => {
        if (key === 'rota_user_profile' && val.includes('org-b')) {
          throw new Error('Disk full');
        }
        backingStore.set(key, val);
      });

      await expect(useAuthStore.getState().switchOrganization('org-b')).rejects.toThrow(/persist/i);
      expect(useAuthStore.getState().user?.teamId).toBe('org-a');
      expect(useAuthStore.getState().accessToken).toBe('tok-a');
      expect(backingStore.get('rota_access_token')).toBe('tok-a');
      expect(JSON.parse(backingStore.get('rota_user_profile') || '{}').teamId).toBe('org-a');
    });

    it('unassigned users cannot sync an arbitrary org via syncFromServer while /api/me/overview invites lookup continues working', async () => {
      const unassignedUser: User = {
        id: 'u-unassigned',
        teamId: '',
        email: 'unassigned@example.com',
        role: 'STAFF',
        membershipStatus: 'UNASSIGNED',
        memberships: [],
      };
      useAuthStore.setState({ user: unassignedUser, accessToken: 'tok-unassigned' });
      useScheduleStore.setState({ teamId: '', companyName: '', hasSyncedOnce: false });

      const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/me/overview')) {
          return new Response(
            JSON.stringify({
              shifts: [{ id: 'should-not-leak', teamId: 'victim-org', startTime: '2026-06-01T09:00:00Z', endTime: '2026-06-01T17:00:00Z' }],
              pendingInvites: [
                {
                  id: 'inv-1',
                  teamId: 'invited-org',
                  companyName: 'Invited Co',
                  email: 'unassigned@example.com',
                  status: 'PENDING',
                  token: 'tok-inv',
                  createdAt: '2026-06-01T00:00:00.000Z',
                },
              ],
              memberships: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({}), { status: 404 });
      });
      globalThis.fetch = fetchSpy as unknown as typeof fetch;

      // Attempting to target an organisation must fail closed without touching /api/teams/victim-org
      await useScheduleStore.getState().syncFromServer('tok-unassigned', 'OWNER', 'victim-org', 'Outsider');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(useScheduleStore.getState().teamId).toBe('');

      // Unassigned empty-org overview sync preserves personal invites without exposing org shifts
      await useScheduleStore.getState().syncFromServer('tok-unassigned', 'STAFF', '', 'Outsider');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0][0])).toMatch(/\/api\/me\/overview$/);
      expect(useScheduleStore.getState().teamId).toBe('');
      expect(useScheduleStore.getState().shifts).toEqual([]);
      expect(useScheduleStore.getState().incomingPersonalInvites.map((i) => i.id)).toEqual(['inv-1']);
    });

    it('feed screen and useShifts hooks require ACTIVE org membership and exclude PENDING/REJECTED/SUSPENDED/UNASSIGNED users', () => {
      const feedSource = fs.readFileSync(
        path.resolve(__dirname, '../../app/app/(tabs)/feed.tsx'),
        'utf8'
      );
      const hooksSource = fs.readFileSync(
        path.resolve(__dirname, '../../app/hooks/useShifts.ts'),
        'utf8'
      );

      expect(feedSource).toContain('const activeOrgRole = getActiveOrgRole(user, activeOrgId);');
      expect(feedSource).toContain('const isConnectedToCompany = Boolean(activeOrgId && activeOrgRole);');
      expect(feedSource).not.toContain('user?.memberships && user.memberships.length > 0');

      expect(hooksSource).toContain('const hasActiveOrgMembership = Boolean(activeOrgId && getActiveOrgRole(user, activeOrgId));');
      expect(hooksSource).toContain("queryKey: ['upcomingShifts', capturedUserId, ctx.activeOrgId, ctx.sessionGeneration]");
      expect(hooksSource).toContain("queryKey: ['activityFeed', capturedUserId, ctx.activeOrgId, ctx.sessionGeneration]");
      expect(hooksSource).toContain('enabled: ctx.enabled');

      for (const status of ['PENDING', 'REJECTED', 'SUSPENDED', 'UNASSIGNED', undefined] as const) {
        const candidate: User = {
          id: `u-feed-${String(status)}`,
          teamId: 'org-1',
          email: 'feed@example.com',
          role: 'MANAGER',
          membershipStatus: 'ACTIVE',
          memberships: [
            {
              teamId: 'org-1',
              teamName: 'Org 1',
              role: 'MANAGER',
              membershipStatus: status as unknown as 'ACTIVE',
            },
          ],
        };
        expect(getActiveOrgRole(candidate, 'org-1')).toBeUndefined();
      }
    });
  });
});
