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
  useScheduleStore,
  resolveDepartmentLabel,
} from '../../app/store/schedule.ts';
import {
  evaluatePasswordRules,
  validatePasswordAgainstPolicy,
} from '../src/modules/auth/passwordPolicy.ts';
import { validatePassword } from '../../app/utils/validation.ts';
import { COPY } from '../../app/constants/copy.ts';

describe('Company Sign-Up (Step 1) & Departments Setup (Step 2) Acceptance Checks', () => {
  beforeEach(() => {
    useAuthStore.getState().clearCompanySignupDraft();
    useScheduleStore.getState().clearForUnassignedWorker();
  });

  it('Check 2: Shared password policy enforces identical rules on UI checklist and server validation', () => {
    const weak = 'short';
    expect(evaluatePasswordRules(weak).map((r) => r.met)).toEqual([false, true, false]);
    expect(validatePassword(weak, true)).toBe(validatePasswordAgainstPolicy(weak, true));

    const noNumber = 'alllettersonly';
    expect(evaluatePasswordRules(noNumber).map((r) => r.met)).toEqual([true, true, false]);
    expect(validatePassword(noNumber, true)).toBe(validatePasswordAgainstPolicy(noNumber, true));

    const strong = 'StrongPass1';
    expect(evaluatePasswordRules(strong).every((r) => r.met)).toBe(true);
    expect(validatePassword(strong, true)).toBeNull();
    expect(validatePasswordAgainstPolicy(strong, true)).toBeNull();
  });

  it('Check 3 & Privacy: Step 1 draft stores only non-sensitive fields and never password', () => {
    useAuthStore.getState().setCompanySignupDraft({
      fullName: 'Alex Morgan',
      orgName: 'Northside Ops',
      email: 'alex@northside.test',
    });
    const draft = useAuthStore.getState().companySignupDraft as any;
    expect(draft).toEqual({
      fullName: 'Alex Morgan',
      orgName: 'Northside Ops',
      email: 'alex@northside.test',
    });
    expect(draft.password).toBeUndefined();
  });

  it('Check 5 & 6 & 7: Department label choice updates dynamic strings and addDepartmentsBatch deduplicates/trims & persists', async () => {
    useScheduleStore.getState().hydrateCompanyWorkspace({
      id: 'org-label-1',
      name: 'Northside Ops',
    });

    useScheduleStore.getState().setOrganizationDepartmentLabel({
      singular: 'Branch',
      plural: 'Branches',
    });
    const label = resolveDepartmentLabel(
      useScheduleStore.getState().departmentLabelByOrg,
      'org-label-1'
    );
    expect(label).toEqual({ singular: 'Branch', plural: 'Branches' });
    expect(COPY.setupDepartments.title(label.singular)).toBe('Add your first branch');
    expect(COPY.setupDepartments.subtitle(label.plural)).toBe(
      'You can add more later under More → Branches.'
    );
    expect(COPY.setupDepartments.inputLabel(label.singular)).toBe('Branch name');

    const created = await useScheduleStore.getState().addDepartmentsBatch([
      '  Downtown  ',
      'downtown', // duplicate (case-insensitive)
      '   ',      // empty
      'Westside Hub',
    ]);
    expect(created.map((d) => d.name)).toEqual(['Downtown', 'Westside Hub']);
    expect(useScheduleStore.getState().departments).toEqual(['Downtown', 'Westside Hub']);
  });

  it('Check 8 & 9: Onboarding step resumes at Step 2 for orgs in DEPARTMENTS state and isolates two sequential orgs', async () => {
    // Org 1 finishes Step 1 & pauses in Step 2
    useScheduleStore.getState().hydrateCompanyWorkspace({ id: 'org-1', name: 'Org One' });
    await useAuthStore.getState().setOrgOnboardingStep('org-1', 'DEPARTMENTS');
    expect(useAuthStore.getState().onboardingStepByOrg['org-1']).toBe('DEPARTMENTS');

    await useScheduleStore.getState().addDepartmentsBatch(['Operations', 'Support']);
    await useAuthStore.getState().setOrgOnboardingStep('org-1', 'COMPLETE');
    expect(useAuthStore.getState().onboardingStepByOrg['org-1']).toBe('COMPLETE');

    // Org 2 created immediately after sees 0 departments from Org 1 and starts at Step 2
    useScheduleStore.getState().hydrateCompanyWorkspace({ id: 'org-2', name: 'Org Two' });
    await useAuthStore.getState().setOrgOnboardingStep('org-2', 'DEPARTMENTS');

    expect(useScheduleStore.getState().departments).toEqual([]);
    expect(useScheduleStore.getState().departmentItems).toEqual([]);
    expect(useAuthStore.getState().onboardingStepByOrg['org-2']).toBe('DEPARTMENTS');

    await useScheduleStore.getState().addDepartmentsBatch(['Dispatch']);
    expect(useScheduleStore.getState().departments).toEqual(['Dispatch']);
    expect(useScheduleStore.getState().departments).not.toContain('Operations');
  });

  it('Check 10: No literal trial/seat counts, duplicated password rules, or industry terms in UI/app source', () => {
    const rootDir = path.resolve(__dirname, '../..');
    const uiDirs = [
      path.join(rootDir, 'app/app'),
      path.join(rootDir, 'app/components'),
      path.join(rootDir, 'app/utils'),
    ];
    const forbiddenLiterals = /\b(14[-\s]?days?|40\s+seats|ICU|Emergency|Nurse|Doctor|St\.?\s*Jude|Restaurant|Waiter)\b/i;
    const duplicatePwRegex = /\[A-Za-z\]\.test|\\d\/\.test/;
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
        if (forbiddenLiterals.test(content) || duplicatePwRegex.test(content)) {
          violations.push(rel);
        }
      }
    }

    uiDirs.forEach(scan);
    expect(violations).toEqual([]);
  });
});
