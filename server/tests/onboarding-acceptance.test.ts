import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

const storageBacking = new Map<string, string>();

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('../../app/node_modules/react-native/index.js', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-secure-store', () => ({
  setItemAsync: vi.fn(async (k: string, v: string) => {
    storageBacking.set(k, v);
  }),
  getItemAsync: vi.fn(async (k: string) => storageBacking.get(k) ?? null),
  deleteItemAsync: vi.fn(async (k: string) => {
    storageBacking.delete(k);
  }),
}));
vi.mock('../../app/node_modules/expo-secure-store/build/SecureStore.js', () => ({
  setItemAsync: vi.fn(async (k: string, v: string) => {
    storageBacking.set(k, v);
  }),
  getItemAsync: vi.fn(async (k: string) => storageBacking.get(k) ?? null),
  deleteItemAsync: vi.fn(async (k: string) => {
    storageBacking.delete(k);
  }),
}));
vi.mock('zustand', async () => {
  const zustand = await import('../../app/node_modules/zustand/index.mjs');
  return zustand;
});

import { useAuthStore } from '../../app/store/auth.ts';
import { fetchPublicPlanConfig } from '../../app/constants/plans.ts';
import { parseInviteDeepLink } from '../../app/utils/deepLink.ts';
import { COPY } from '../../app/constants/copy.ts';

describe('Onboarding 3-Screen Acceptance Checks', () => {
  beforeEach(() => {
    storageBacking.clear();
  });

  it('Check 5: Trial config supports dynamic days, seats, and teamMembersAlwaysFree policy and hides numbers on failure', async () => {
    const dynamicOk = await fetchPublicPlanConfig(
      async () =>
        new Response(
          JSON.stringify({ trialDays: 21, trialSeats: 75, teamMembersAlwaysFree: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    );
    expect(dynamicOk.status).toBe('ready');
    if (dynamicOk.status === 'ready') {
      expect(dynamicOk.config.trialDays).toBe(21);
      expect(dynamicOk.config.trialSeats).toBe(75);
      expect(dynamicOk.config.teamMembersAlwaysFree).toBe(false);
      expect(COPY.onboarding.screen3.trialSummary(dynamicOk.config.trialDays, dynamicOk.config.trialSeats)).toBe(
        '21-day free trial \u00B7 75 seats'
      );
    }

    const failed = await fetchPublicPlanConfig(
      async () => new Response(JSON.stringify({ error: 'down' }), { status: 500 })
    );
    expect(failed.status).toBe('error');
    expect(failed.config).toBeNull();
    expect(COPY.onboarding.screen3.trialFallback).toBe('Free trial');
  });

  it('Check 6: onboardingSeen persists across launches and invite deep links bypass onboarding', async () => {
    await useAuthStore.getState().loadFromSecureStore();
    expect(useAuthStore.getState().onboardingSeen).toBe(false);

    await useAuthStore.getState().setOnboardingSeen(true);
    expect(useAuthStore.getState().onboardingSeen).toBe(true);

    // Simulate cold relaunch with no active session -> onboardingSeen stays true
    useAuthStore.setState({ onboardingSeen: false, user: null, accessToken: null });
    await useAuthStore.getState().loadFromSecureStore();
    expect(useAuthStore.getState().onboardingSeen).toBe(true);
    expect(useAuthStore.getState().user).toBeNull();

    // Invite deep link routes directly to /invite or /auth worker join flow (bypassing onboarding)
    const invite = parseInviteDeepLink({
      url: 'rota://invite?token=abc123&teamId=t1&code=ROTA-7F9A21&email=alex@acme.test',
    });
    expect(invite.isInvite).toBe(true);
    expect(invite.targetRoute).toBe('/invite');

    const codeInvite = parseInviteDeepLink({
      params: { code: 'ROTA-7F9A21' },
    });
    expect(codeInvite.isInvite).toBe(true);
    expect(codeInvite.code).toBe('ROTA-7F9A21');
  });

  it('Check 9: Onboarding components contain zero literal trial lengths, seat counts, or industry-specific terms', () => {
    const filesToAudit = [
      path.resolve(__dirname, '../../app/app/onboarding.tsx'),
      path.resolve(__dirname, '../../app/components/onboarding/OnboardingSlides.tsx'),
      path.resolve(__dirname, '../../app/components/onboarding/OnboardingAnimations.tsx'),
      path.resolve(__dirname, '../../app/constants/copy.ts'),
    ];

    const forbiddenIndustry = /\b(ICU|Emergency|Nurse|Doctor|St\.?\s*Jude)\b/i;
    const forbiddenPlanLiteral = /\b(14-day|14 day|40 seats|40-seat)\b/i;

    for (const filePath of filesToAudit) {
      const content = fs.readFileSync(filePath, 'utf8');
      expect(forbiddenIndustry.test(content)).toBe(false);
      expect(forbiddenPlanLiteral.test(content)).toBe(false);
    }
  });
});
