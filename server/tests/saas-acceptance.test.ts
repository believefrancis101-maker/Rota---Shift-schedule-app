import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

// Mock React Native / Expo runtime modules so the app store executes cleanly under Node Vitest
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

import { useScheduleStore } from '../../app/store/schedule.ts';
import { useAuthStore } from '../../app/store/auth.ts';
import { SAMPLE_ORGANIZATIONS } from '../../app/fixtures/sampleOrgs.ts';

describe('Multi-Tenant SaaS Acceptance Checks', () => {
  beforeEach(() => {
    useScheduleStore.getState().clearForUnassignedWorker();
  });

  it('Check 1: New organization starts with zero departments, roles, templates, and shifts', () => {
    useScheduleStore.getState().hydrateCompanyWorkspace(
      {
        id: 'org-brand-new-1',
        name: 'Acme Logistics',
        plan: 'BUSINESS',
        seatsLimit: 40,
        subscriptionStatus: 'TRIALING',
        inviteCode: 'ROTA-ACME-01',
      },
      { id: 'usr-1', name: 'Alex Morgan', email: 'alex@acme.test' }
    );

    const state = useScheduleStore.getState();
    expect(state.departments).toEqual([]);
    expect(state.departmentItems).toEqual([]);
    expect(state.orgRoles).toEqual([]);
    expect(state.shiftTemplates).toEqual([]);
    expect(state.shifts).toEqual([]);
    expect(state.unitsConfigured).toBe(false);
    // Setup Step 1 done check: active departments length === 0 -> Step 1 is current
    expect(state.departments.length === 0).toBe(true);
  });

  it('Check 2: Adding a department updates the shared filter bar state across Home, Schedule & Team', () => {
    useScheduleStore.getState().hydrateCompanyWorkspace({
      id: 'org-acme-2',
      name: 'Acme Logistics',
    });

    useScheduleStore.getState().addDepartment('Dispatch');
    const state = useScheduleStore.getState();
    expect(state.departments).toEqual(['Dispatch']);
    expect(state.departmentItems).toHaveLength(1);
    expect(state.departmentItems[0]).toMatchObject({
      orgId: 'org-acme-2',
      name: 'Dispatch',
      archived: false,
      sortOrder: 0,
    });
  });

  it('Check 3: Two sample organizations each see strictly their own departments, roles, templates, team, and shifts', () => {
    expect(SAMPLE_ORGANIZATIONS.length).toBeGreaterThanOrEqual(2);
    const [orgA, orgB] = SAMPLE_ORGANIZATIONS;

    useScheduleStore.getState().loadSampleOrganization(orgA);
    let state = useScheduleStore.getState();
    expect(state.teamId).toBe(orgA.orgId);
    expect(state.departments).toEqual(orgA.departments.map((d) => d.name));
    expect(state.orgRoles.map((r) => r.name)).toEqual(orgA.roles.map((r) => r.name));
    expect(state.shifts.every((s) => s.teamId === orgA.orgId)).toBe(true);

    // Switch to Org B and confirm zero leakage from Org A
    useScheduleStore.getState().loadSampleOrganization(orgB);
    state = useScheduleStore.getState();
    expect(state.teamId).toBe(orgB.orgId);
    expect(state.departments).toEqual(orgB.departments.map((d) => d.name));
    expect(state.orgRoles.map((r) => r.name)).toEqual(orgB.roles.map((r) => r.name));
    expect(state.shifts.every((s) => s.teamId === orgB.orgId)).toBe(true);
    expect(state.departments).not.toContain(orgA.departments[0].name);
  });

  it('Check 4: Domain terms (ICU, Emergency, Nurse, Doctor, St. Jude) exist ONLY in seed, fixtures, and tests', () => {
    const rootDir = path.resolve(__dirname, '../..');
    const forbidden = /\b(ICU|Emergency|Nurse|Doctor|St\.?\s*Jude)\b/i;
    const violations: string[] = [];

    function walk(dir: string) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.expo') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.(ts|tsx|js|jsx)$/.test(entry.name)) continue;
        const rel = path.relative(rootDir, full).replace(/\\/g, '/');
        if (
          rel.startsWith('app/fixtures/') ||
          rel.startsWith('server/seeds/') ||
          rel.startsWith('server/tests/')
        ) {
          continue;
        }
        const content = fs.readFileSync(full, 'utf8');
        if (forbidden.test(content)) {
          violations.push(rel);
        }
      }
    }

    walk(path.join(rootDir, 'app'));
    walk(path.join(rootDir, 'server/src'));
    expect(violations).toEqual([]);
  });

  it('Check 5: Departments add, rename, reorder, and archive (blocking when future shifts exist) work cleanly', async () => {
    useScheduleStore.getState().hydrateCompanyWorkspace({
      id: 'org-ops-5',
      name: 'Ops Corp',
    });

    useScheduleStore.getState().addDepartment('Receiving');
    useScheduleStore.getState().addDepartment('Packing');
    expect(useScheduleStore.getState().departments).toEqual(['Receiving', 'Packing']);

    // Reorder: move Packing UP -> ['Packing', 'Receiving']
    const packing = useScheduleStore.getState().departmentItems.find((d) => d.name === 'Packing')!;
    useScheduleStore.getState().reorderDepartment(packing.id, 'UP');
    expect(useScheduleStore.getState().departments).toEqual(['Packing', 'Receiving']);

    // Create future shift in Packing, rename Packing -> Fulfillment, and verify future shift moves too
    const futureStart = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const futureEnd = new Date(Date.now() + 32 * 60 * 60 * 1000).toISOString();
    const createdShift = await useScheduleStore.getState().createShiftRotation({
      roleRequired: 'Shift Lead',
      department: 'Packing',
      startTime: futureStart,
      endTime: futureEnd,
      assignedStaffName: 'Unassigned (Open)',
      assignedStaffRole: 'Team member',
      rotationPattern: 'Standard',
      status: 'OPEN',
    });

    useScheduleStore.getState().renameDepartment(packing.id, 'Fulfillment');
    expect(useScheduleStore.getState().departments).toEqual(['Fulfillment', 'Receiving']);
    expect(
      useScheduleStore.getState().shifts.find((s) => s.id === createdShift.id)?.department
    ).toBe('Fulfillment');

    // Archiving Fulfillment MUST be blocked because it has a future shift
    expect(() => useScheduleStore.getState().archiveDepartment(packing.id)).toThrow(
      /future shift/i
    );

    // Archiving Receiving (zero future shifts) MUST succeed
    const receiving = useScheduleStore.getState().departmentItems.find((d) => d.name === 'Receiving')!;
    useScheduleStore.getState().archiveDepartment(receiving.id);
    expect(useScheduleStore.getState().departments).toEqual(['Fulfillment']);

    // Delete future shift -> archiving Fulfillment now succeeds
    await useScheduleStore.getState().deleteShiftRotation(createdShift.id);
    useScheduleStore.getState().archiveDepartment(packing.id);
    expect(useScheduleStore.getState().departments).toEqual([]);
  });

  it('reverts failed online branch rename cleanly and never overwrites newer server branches on syncFromServer', async () => {
    const orgId = 'org-sync-test';
    const syncedId = 'b1111111-1111-4111-8111-111111111111';
    useAuthStore.setState({
      user: {
        id: 'u-sync-test',
        teamId: orgId,
        teamName: 'Sync Org',
        email: 'admin@test.local',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships: [
          {
            teamId: orgId,
            teamName: 'Sync Org',
            role: 'OWNER',
            membershipStatus: 'ACTIVE',
          },
        ],
      },
      accessToken: 'test-token',
    } as any);
    useScheduleStore.setState({
      teamId: orgId,
      departmentItems: [
        { id: syncedId, orgId, name: 'Ikeja Branch', archived: false, sortOrder: 0, category: 'Branches' },
      ],
      shifts: [],
      syncError: null,
      syncStatus: 'IDLE',
    } as any);

    const prevFetch = globalThis.fetch;
    try {
      // Simulate offline/network failure on PATCH rename -> optimistic change rolls back cleanly
      globalThis.fetch = vi.fn(async () => {
        throw new Error('Network offline');
      }) as any;

      useScheduleStore.getState().renameDepartment(syncedId, 'Ikeja Renamed Offline');
      await new Promise((r) => setTimeout(r, 20));
      expect(useScheduleStore.getState().departmentItems[0].name).toBe('Ikeja Branch');
      expect(useScheduleStore.getState().syncError).toMatch(/Offline/i);

      // Simulate reconnect where server holds newer name 'Ikeja Server Hub' for same id
      globalThis.fetch = vi.fn(async (input: any) => {
        const url = String(input);
        if (url.includes('/departments')) {
          return {
            ok: true,
            json: async () => ({
              departments: [{ id: syncedId, name: 'Ikeja Server Hub', category: 'Branches', sortOrder: 0 }],
            }),
          } as any;
        }
        return { ok: true, json: async () => ({ shifts: [], members: [] }) } as any;
      }) as any;

      await useScheduleStore.getState().syncFromServer('test-token', 'OWNER', orgId, 'Admin');
      const items = useScheduleStore.getState().departmentItems.filter((d) => d.orgId === orgId);
      expect(items).toHaveLength(1);
      expect(items[0].name).toBe('Ikeja Server Hub');
    } finally {
      globalThis.fetch = prevFetch;
      useAuthStore.setState({ user: null, accessToken: null } as any);
    }
  });
});
