import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('../../app/node_modules/react-native/index.js', () => ({ Platform: { OS: 'web' } }));
vi.mock('expo-secure-store', () => ({
  setItemAsync: vi.fn(async () => {}),
  getItemAsync: vi.fn(async () => null),
  deleteItemAsync: vi.fn(async () => {}),
}));
vi.mock('../../app/node_modules/expo-secure-store/build/SecureStore.js', () => ({
  setItemAsync: vi.fn(async () => {}),
  getItemAsync: vi.fn(async () => null),
  deleteItemAsync: vi.fn(async () => {}),
}));
vi.mock('zustand', async () => {
  const zustand = await import('../../app/node_modules/zustand/index.mjs');
  return zustand;
});

import { useAuthStore } from '../../app/store/auth.ts';
import {
  fetchPublicPlanConfig,
  formatTrialBadgeLabel,
} from '../../app/constants/plans.ts';
import { parseInviteDeepLink } from '../../app/utils/deepLink.ts';
import { COPY } from '../../app/constants/copy.ts';

describe('Account Type Screen Redesign Acceptance Checks', () => {
  beforeEach(() => {
    useAuthStore.getState().setDraftAccountType(null);
  });

  it('Check 1 & 3: First load has null selection; selecting persists across Back navigation via draftAccountType', () => {
    expect(useAuthStore.getState().draftAccountType).toBeNull();
    useAuthStore.getState().setDraftAccountType('COMPANY');
    expect(useAuthStore.getState().draftAccountType).toBe('COMPANY');
    useAuthStore.getState().setDraftAccountType('WORKER');
    expect(useAuthStore.getState().draftAccountType).toBe('WORKER');
  });

  it('Check 4: Invite deep links with token or code skip account type chooser directly to join flow', () => {
    const personal = parseInviteDeepLink({
      url: 'rota://invite?token=inv_123&code=ROTA-TEAM-9&email=ada@company.com',
    });
    expect(personal).toMatchObject({
      isInvite: true,
      token: 'inv_123',
      code: 'ROTA-TEAM-9',
      email: 'ada@company.com',
      targetRoute: '/invite',
    });

    const codeOnly = parseInviteDeepLink({
      params: { code: 'rota-demo-1', email: 'worker@company.com' },
    });
    expect(codeOnly).toMatchObject({
      isInvite: true,
      code: 'ROTA-DEMO-1',
      email: 'worker@company.com',
      targetRoute: '/auth',
    });

    const plainAuth = parseInviteDeepLink({ params: {} });
    expect(plainAuth.isInvite).toBe(false);
  });

  it('Check 5: Plan config response dynamically changes badge text & hides badge cleanly on config error', async () => {
    const customFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ trialDays: 30, trialSeats: 100, defaultTrialTier: 'BUSINESS' }),
    })) as any;

    const loaded = await fetchPublicPlanConfig(customFetch);
    expect(loaded.status).toBe('ready');
    if (loaded.status === 'ready') {
      expect(COPY.accountType.companyBadge(loaded.config.trialDays, loaded.config.trialSeats)).toBe(
        '30-day free trial · 100 seats'
      );
      expect(formatTrialBadgeLabel(loaded.config)).toBe('30-day free trial · 100 seats');
    }

    const failedFetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: 'boom' }),
    })) as any;

    const failed = await fetchPublicPlanConfig(failedFetch);
    expect(failed.status).toBe('error');
    expect(failed.config).toBeNull();
  });

  it('Check 6: UI source files contain no literal trial lengths (14-day / 14 days), seat limits (40 seats), or industry terms', () => {
    const rootDir = path.resolve(__dirname, '../..');
    const uiDirs = [
      path.join(rootDir, 'app/app'),
      path.join(rootDir, 'app/components'),
    ];
    const forbidden = /\b(14[-\s]?days?|40\s+seats|ICU|Emergency|Nurse|Doctor|St\.?\s*Jude|Restaurant|Waiter)\b/i;
    const violations: string[] = [];

    function scan(dir: string) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          scan(full);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(entry.name)) continue;
        const rel = path.relative(rootDir, full).replace(/\\/g, '/');
        const content = fs.readFileSync(full, 'utf8');
        if (forbidden.test(content)) {
          violations.push(rel);
        }
      }
    }

    uiDirs.forEach(scan);
    expect(violations).toEqual([]);
  });
});
