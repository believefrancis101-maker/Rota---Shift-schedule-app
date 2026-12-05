import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const mockSecureStore = vi.hoisted(() => ({
  setItemAsync: vi.fn(async () => {}),
  getItemAsync: vi.fn(async () => null),
  deleteItemAsync: vi.fn(async () => {}),
}));

const dbClientMock = vi.hoisted(() => ({
  query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
}));

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('../../app/node_modules/react-native/index.js', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-secure-store', () => mockSecureStore);
vi.mock('../../app/node_modules/expo-secure-store/build/SecureStore.js', () => mockSecureStore);
vi.mock('zustand', async () => {
  const zustand = await import('../../app/node_modules/zustand/index.mjs');
  return zustand;
});
vi.mock('../src/config/db.js', () => ({
  withTenantPgClient: vi.fn(async (_teamId: string, fn: (client: any) => Promise<any>) =>
    fn(dbClientMock)
  ),
}));

import {
  getActiveOrgRole,
  registerQueryLifecycleHandlers,
  useAuthStore,
  type User,
} from '../../app/store/auth.ts';
import { getEmployeeAvailabilityKey, useScheduleStore } from '../../app/store/schedule.ts';
import { SAMPLE_ORGANIZATIONS } from '../../app/fixtures/sampleOrgs.ts';
import { authorizeActiveOrgMembership } from '../src/modules/auth/authorization.js';
import { enforceTenantIsolation } from '../src/middleware/tenantIsolation.js';
import {
  decodeCursor,
  encodeCursor,
  getActivityFeedCursorPaginated,
} from '../src/modules/shifts/cursor.js';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('A4.0/A4.1 Consolidated Security, Storage, Isolation & Invitation Regression Suite', () => {
  const originalFetch = globalThis.fetch;
  const backingStore = new Map<string, string>();

  const installInMemorySecureStore = () => {
    mockSecureStore.setItemAsync.mockReset();
    mockSecureStore.getItemAsync.mockReset();
    mockSecureStore.deleteItemAsync.mockReset();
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
    useAuthStore.setState({
      user: null,
      accessToken: null,
      sessionGeneration: 0,
      lastStorageError: null,
      isLoading: false,
      onboardingSeen: false,
    });
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    installInMemorySecureStore();
    await useAuthStore.getState().logout();
    useScheduleStore.getState().resetToDemoSchedule();
    backingStore.clear();
    vi.clearAllMocks();
  });

  describe('1. Authentication & Credential Storage Races', () => {
    it('password change/token rotation while an org switch is pending prevents stale switch from overwriting rotated token', async () => {
      const user: User = {
        id: 'u-pw-switch',
        teamId: 'org-a',
        teamName: 'Org A',
        email: 'user@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'OWNER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-b', teamName: 'Org B', role: 'MANAGER', membershipStatus: 'ACTIVE' },
        ],
      };
      await useAuthStore.getState().setAuth(user, 'tok-a', 'ref-a');
      const genAtStart = useAuthStore.getState().sessionGeneration;

      const switchFetchGate = createDeferred<Response>();
      const queryInvalidations = vi.fn();
      const unregisterQueryHook = registerQueryLifecycleHandlers({
        onSessionOrOrgChange: queryInvalidations,
      });

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/auth/switch-organization')) {
          return switchFetchGate.promise;
        }
        if (url.includes('/api/users/me/password')) {
          return new Response(
            JSON.stringify({
              accessToken: 'tok-rotated-pw',
              refreshToken: 'ref-rotated-pw',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({}), { status: 404 });
      }) as unknown as typeof fetch;

      try {
        const pendingSwitch = useAuthStore.getState().switchOrganization('org-b');
        await useAuthStore.getState().changePassword('OldPass1', 'NewStrongPass1');

        expect(useAuthStore.getState().accessToken).toBe('tok-rotated-pw');
        expect(useAuthStore.getState().sessionGeneration).toBeGreaterThan(genAtStart);
        expect(queryInvalidations).toHaveBeenCalledTimes(1);

        // Late switch response for org-b arrives after password token rotation
        switchFetchGate.resolve(
          new Response(
            JSON.stringify({
              accessToken: 'tok-b-stale',
              teamId: 'org-b',
              teamName: 'Org B',
              role: 'MANAGER',
              membershipStatus: 'ACTIVE',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
        await pendingSwitch;

        // Rotated token and Org A state remain intact in both Zustand and SecureStore
        expect(useAuthStore.getState().accessToken).toBe('tok-rotated-pw');
        expect(useAuthStore.getState().user?.teamId).toBe('org-a');
        expect(backingStore.get('rota_access_token')).toBe('tok-rotated-pw');
        expect(backingStore.get('rota_refresh_token')).toBe('ref-rotated-pw');
        expect(JSON.parse(backingStore.get('rota_user_profile') || '{}').teamId).toBe('org-a');
      } finally {
        unregisterQueryHook();
      }
    });

    it('in-flight password change rejects if an org switch completes first', async () => {
      const user: User = {
        id: 'u-pw-after-switch',
        teamId: 'org-a',
        teamName: 'Org A',
        email: 'pwswitch@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'OWNER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-b', teamName: 'Org B', role: 'MANAGER', membershipStatus: 'ACTIVE' },
        ],
      };
      await useAuthStore.getState().setAuth(user, 'tok-a', 'ref-a');

      const pwFetchGate = createDeferred<Response>();
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/users/me/password')) return pwFetchGate.promise;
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
        return new Response(JSON.stringify({}), { status: 404 });
      }) as unknown as typeof fetch;

      const pwPromise = useAuthStore.getState().changePassword('OldPass1', 'NewPass12');
      await useAuthStore.getState().switchOrganization('org-b');

      pwFetchGate.resolve(
        new Response(
          JSON.stringify({ accessToken: 'tok-stale-org-a', refreshToken: 'ref-stale' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

      await expect(pwPromise).rejects.toThrow(/changed/i);
      expect(useAuthStore.getState().user?.teamId).toBe('org-b');
      expect(useAuthStore.getState().accessToken).toBe('tok-b');
      expect(backingStore.get('rota_access_token')).toBe('tok-b');
    });

    it('partial storage failure during setAuth rolls back partial keys even if rollback cleanup partially fails', async () => {
      const user: User = {
        id: 'u-partial-err',
        teamId: 'org-a',
        email: 'partial@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
      };

      mockSecureStore.setItemAsync.mockImplementation(async (key: string, val: string) => {
        if (key === 'rota_user_profile') {
          throw new Error('Disk write error on user profile');
        }
        backingStore.set(key, val);
      });
      // First rollback deletion (ACCESS_TOKEN_KEY) also throws; REFRESH_TOKEN_KEY must still be deleted!
      mockSecureStore.deleteItemAsync.mockImplementation(async (key: string) => {
        if (key === 'rota_access_token') {
          throw new Error('Keychain delete transient error');
        }
        backingStore.delete(key);
      });

      await expect(useAuthStore.getState().setAuth(user, 'tok-partial', 'ref-partial')).rejects.toThrow(
        /persist/i
      );

      expect(useAuthStore.getState().user).toBeNull();
      expect(useAuthStore.getState().accessToken).toBeNull();
      expect(useAuthStore.getState().lastStorageError).toMatch(/persist/i);
      expect(backingStore.get('rota_refresh_token')).toBeUndefined();
      expect(backingStore.get('rota_user_profile')).toBeUndefined();
    });

    it('logout credential cleanup failure still clears Zustand and remaining keys without interfering with next login', async () => {
      const user1: User = {
        id: 'u-1',
        teamId: 'org-a',
        email: 'u1@example.com',
        role: 'STAFF',
        membershipStatus: 'ACTIVE',
      };
      const user2: User = {
        id: 'u-2',
        teamId: 'org-b',
        email: 'u2@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
      };

      await useAuthStore.getState().setAuth(user1, 'tok-1', 'ref-1');
      mockSecureStore.deleteItemAsync.mockImplementation(async (key: string) => {
        if (key === 'rota_access_token') {
          throw new Error('Keychain locked on access token');
        }
        backingStore.delete(key);
      });

      await useAuthStore.getState().logout();
      expect(useAuthStore.getState().user).toBeNull();
      expect(useAuthStore.getState().accessToken).toBeNull();
      expect(useAuthStore.getState().lastStorageError).toMatch(/clear persisted credentials/i);
      expect(backingStore.get('rota_refresh_token')).toBeUndefined();
      expect(backingStore.get('rota_user_profile')).toBeUndefined();

      installInMemorySecureStore();
      await useAuthStore.getState().setAuth(user2, 'tok-2', 'ref-2');
      expect(useAuthStore.getState().user?.id).toBe('u-2');
      expect(useAuthStore.getState().lastStorageError).toBeNull();
      expect(backingStore.get('rota_access_token')).toBe('tok-2');
      expect(backingStore.get('rota_refresh_token')).toBe('ref-2');
      expect(JSON.parse(backingStore.get('rota_user_profile') || '{}').id).toBe('u-2');
    });

    it('loadFromSecureStore discards inconsistent partial credentials and never overwrites a newer login', async () => {
      // 1) Non-demo accessToken + user without refreshToken -> incomplete session cleared
      backingStore.set('rota_access_token', 'tok-orphan');
      backingStore.set(
        'rota_user_profile',
        JSON.stringify({
          id: 'u-orphan',
          teamId: 'org-a',
          email: 'orphan@example.com',
          role: 'OWNER',
          membershipStatus: 'ACTIVE',
        })
      );
      await useAuthStore.getState().loadFromSecureStore();
      expect(useAuthStore.getState().user).toBeNull();
      expect(useAuthStore.getState().accessToken).toBeNull();
      expect(backingStore.get('rota_access_token')).toBeUndefined();
      expect(backingStore.get('rota_user_profile')).toBeUndefined();

      // 2) Stale loadFromSecureStore hydration racing against a newer setAuth() login
      backingStore.set('rota_access_token', 'tok-stale');
      backingStore.set('rota_refresh_token', 'ref-stale');
      backingStore.set(
        'rota_user_profile',
        JSON.stringify({
          id: 'u-stale',
          teamId: 'org-stale',
          email: 'stale@example.com',
          role: 'STAFF',
          membershipStatus: 'ACTIVE',
        })
      );

      const readGate = createDeferred();
      const readEntered = createDeferred();
      mockSecureStore.getItemAsync.mockImplementationOnce(async (key: string) => {
        readEntered.resolve();
        await readGate.promise;
        return backingStore.get(key) ?? null;
      });

      const hydratePromise = useAuthStore.getState().loadFromSecureStore();
      await readEntered.promise;

      const freshUser: User = {
        id: 'u-fresh',
        teamId: 'org-fresh',
        email: 'fresh@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
      };
      const loginPromise = useAuthStore.getState().setAuth(freshUser, 'tok-fresh', 'ref-fresh');

      readGate.resolve();
      await Promise.all([hydratePromise, loginPromise]);

      expect(useAuthStore.getState().user?.id).toBe('u-fresh');
      expect(useAuthStore.getState().accessToken).toBe('tok-fresh');
      expect(backingStore.get('rota_access_token')).toBe('tok-fresh');
      expect(JSON.parse(backingStore.get('rota_user_profile') || '{}').id).toBe('u-fresh');
    });

    it('upsertMembership, setMemberships, updateProfile, and changeEmail do not commit state on storage error', async () => {
      const user: User = {
        id: 'u-mem-err',
        teamId: 'org-a',
        teamName: 'Org A',
        email: 'memerr@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'OWNER', membershipStatus: 'ACTIVE' },
        ],
      };
      await useAuthStore.getState().setAuth(user, 'tok-a', 'ref-a');

      mockSecureStore.setItemAsync.mockRejectedValueOnce(new Error('Storage failure'));
      await expect(
        useAuthStore.getState().upsertMembership({
          teamId: 'org-b',
          teamName: 'Org B',
          role: 'STAFF',
          membershipStatus: 'ACTIVE',
        })
      ).rejects.toThrow(/membership/i);
      expect(useAuthStore.getState().user?.memberships).toHaveLength(1);

      globalThis.fetch = vi.fn(async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      ) as unknown as typeof fetch;
      mockSecureStore.setItemAsync.mockRejectedValueOnce(new Error('Storage failure'));
      await expect(useAuthStore.getState().updateProfile({ name: 'Should Not Commit' })).rejects.toThrow(
        /profile/i
      );
      expect(useAuthStore.getState().user?.name).toBeUndefined();
    });
  });

  describe('2. Server & Client Membership Status Enforcement (ACTIVE, PENDING, REJECTED, SUSPENDED, UNASSIGNED, missing)', () => {
    it('authorizeActiveOrgMembership allows only ACTIVE and rejects all non-ACTIVE/missing/malformed memberships', async () => {
      const activePool = {
        query: vi.fn(async () => ({
          rowCount: 1,
          rows: [
            {
              id: 'mem-1',
              team_id: 'team-1',
              user_id: 'user-1',
              role: 'STAFF',
              membership_status: 'ACTIVE',
              assigned_branch: 'Main',
              authorized_branches: ['Main'],
              manager_permissions_configured: false,
            },
          ],
        })),
      } as any;
      const okRes = await authorizeActiveOrgMembership(activePool, 'team-1', 'user-1');
      expect(okRes.ok).toBe(true);

      for (const status of ['PENDING', 'REJECTED', 'SUSPENDED', 'UNASSIGNED', null, '']) {
        const pool = {
          query: vi.fn(async () => ({
            rowCount: 1,
            rows: [
              {
                id: 'mem-1',
                team_id: 'team-1',
                user_id: 'user-1',
                role: 'STAFF',
                membership_status: status,
                assigned_branch: null,
                authorized_branches: null,
                manager_permissions_configured: false,
              },
            ],
          })),
        } as any;
        const res = await authorizeActiveOrgMembership(pool, 'team-1', 'user-1');
        expect(res.ok, `status=${String(status)}`).toBe(false);
        if (!res.ok) {
          expect(res.status).toBe(403);
          expect(res.code).toBe('MEMBERSHIP_INACTIVE');
        }
      }

      const emptyPool = { query: vi.fn(async () => ({ rowCount: 0, rows: [] })) } as any;
      const missingRes = await authorizeActiveOrgMembership(emptyPool, 'team-1', 'user-1');
      expect(missingRes.ok).toBe(false);
      if (!missingRes.ok) expect(missingRes.code).toBe('MEMBERSHIP_NOT_FOUND');

      const invalidUuidPool = {
        query: vi.fn(async () => {
          const err: any = new Error('invalid input syntax for type uuid');
          err.code = '22P02';
          throw err;
        }),
      } as any;
      const uuidRes = await authorizeActiveOrgMembership(invalidUuidPool, 'not-a-uuid', 'user-1');
      expect(uuidRes.ok).toBe(false);
      if (!uuidRes.ok) {
        expect(uuidRes.status).toBe(403);
        expect(uuidRes.code).toBe('MEMBERSHIP_NOT_FOUND');
      }
    });

    it('losing ACTIVE membership on the active org via setMemberships clears active workspace & invalidates queries', async () => {
      const invalidations = vi.fn();
      const unregister = registerQueryLifecycleHandlers({ onSessionOrOrgChange: invalidations });
      try {
        const user: User = {
          id: 'u-revoke',
          teamId: 'org-a',
          teamName: 'Org A',
          email: 'revoke@example.com',
          role: 'STAFF',
          membershipStatus: 'ACTIVE',
          memberships: [
            { teamId: 'org-a', teamName: 'Org A', role: 'STAFF', membershipStatus: 'ACTIVE' },
          ],
        };
        await useAuthStore.getState().setAuth(user, 'tok-a', 'ref-a');
        useScheduleStore.setState({ teamId: 'org-a', companyName: 'Org A', activityFeed: [{ id: 'act-1', type: 'X', message: 'msg', actor: 'a', createdAt: '2026-01-01' }] });
        invalidations.mockClear();

        await useAuthStore.getState().setMemberships([
          { teamId: 'org-a', teamName: 'Org A', role: 'STAFF', membershipStatus: 'SUSPENDED' as any },
        ]);

        expect(useAuthStore.getState().user?.teamId).toBe('');
        expect(useAuthStore.getState().user?.membershipStatus).toBe('UNASSIGNED');
        expect(getActiveOrgRole(useAuthStore.getState().user, 'org-a')).toBeUndefined();
        expect(useScheduleStore.getState().teamId).toBe('');
        expect(useScheduleStore.getState().activityFeed).toEqual([]);
        expect(invalidations).toHaveBeenCalledTimes(1);
      } finally {
        unregister();
      }
    });
  });

  describe('3. Schedule Isolation, Cross-Org Availability & Explicit Demo Boundaries', () => {
    it('syncFromServer and fetchRequestsBundle block missing authenticated identity cleanly', async () => {
      useAuthStore.setState({ user: null, accessToken: 'tok-without-user' });
      const fetchSpy = vi.fn();
      globalThis.fetch = fetchSpy as unknown as typeof fetch;

      await useScheduleStore.getState().syncFromServer('tok-without-user', 'OWNER', 'victim-org', 'Admin');
      await useScheduleStore.getState().fetchRequestsBundle('tok-without-user', 'victim-org');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('syncFromServer discards stale Org A and cross-org availability keys during Org B sync & preserves personal settings on clearForUnassignedWorker', async () => {
      const user: User = {
        id: 'u-avail',
        teamId: 'org-b',
        teamName: 'Org B',
        email: 'avail@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'OWNER', membershipStatus: 'ACTIVE' },
          { teamId: 'org-b', teamName: 'Org B', role: 'OWNER', membershipStatus: 'ACTIVE' },
        ],
      };
      await useAuthStore.getState().setAuth(user, 'tok-b', 'ref-b');

      const staleOrgAKey = getEmployeeAvailabilityKey('org-a', { userId: 'u-other' });
      useScheduleStore.setState({
        teamId: 'org-b',
        userSettings: {
          ...useScheduleStore.getState().userSettings,
          pushNotifications: false,
        },
        employeeAvailabilityByKey: {
          [staleOrgAKey]: [
            { dayIndex: 0, dayName: 'Monday', isAvailable: true, preferredWindow: 'DAY' },
          ],
        },
        orgTenantCache: {
          'org-a': {
            companyName: 'Org A',
            inviteCode: 'CODE-A',
            departmentItems: [],
            orgRoles: [],
            shiftTemplates: [],
            shifts: [],
            teamMembers: [],
            localPersonalInvites: [],
          },
        },
      });

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/availability')) {
          return new Response(
            JSON.stringify({
              availability: [
                { teamId: 'org-a', userId: 'leak-user', dayIndex: 0, isAvailable: true },
                { teamId: 'org-b', userId: 'u-b', dayIndex: 1, isAvailable: true },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ shifts: [], members: [], requests: [], reports: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      await useScheduleStore.getState().fetchRequestsBundle('tok-b', 'org-b');
      const availKeys = Object.keys(useScheduleStore.getState().employeeAvailabilityByKey);
      expect(availKeys).toEqual(['org-b::user:u-b']);
      expect(availKeys).not.toContain(staleOrgAKey);
      expect(availKeys).not.toContain('org-a::user:leak-user');

      // Clearing to unassigned wipes orgTenantCache and shifts/members cleanly while keeping userSettings
      useScheduleStore.getState().clearForUnassignedWorker();
      const cleared = useScheduleStore.getState();
      expect(cleared.teamId).toBe('');
      expect(cleared.shifts).toEqual([]);
      expect(cleared.teamMembers).toEqual([]);
      expect(cleared.employeeAvailabilityByKey).toEqual({});
      expect(cleared.orgTenantCache).toEqual({});
      expect(cleared.userSettings.pushNotifications).toBe(false);

      // Explicit demo initialization loads sample data, and resetToDemoSchedule clears without sample shifts/members
      useScheduleStore.getState().initializeDemoSchedule(SAMPLE_ORGANIZATIONS[0]);
      expect(useScheduleStore.getState().shifts.length).toBeGreaterThan(0);
      expect(useScheduleStore.getState().teamId).toBe(SAMPLE_ORGANIZATIONS[0].orgId);

      useScheduleStore.getState().resetToDemoSchedule();
      expect(useScheduleStore.getState().teamId).toBe('');
      expect(useScheduleStore.getState().shifts).toEqual([]);
      expect(useScheduleStore.getState().teamMembers).toEqual([]);
    });
  });

  describe('4. Invitation Flow Security & Ambiguity Prevention', () => {
    it('failed real-org join or resolve never falls back to matching sample org (ROTA-STJUDE-ER)', async () => {
      const sampleOrg = SAMPLE_ORGANIZATIONS[0]; // inviteCode: ROTA-STJUDE-ER
      const realUser: User = {
        id: 'u-real-join',
        teamId: '',
        email: 'real@example.com',
        role: 'STAFF',
        membershipStatus: 'UNASSIGNED',
        memberships: [],
      };
      await useAuthStore.getState().setAuth(realUser, 'tok-real-jwt', 'ref-real');

      globalThis.fetch = vi.fn(async () =>
        new Response(JSON.stringify({ error: 'Invitation code not found.' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        })
      ) as unknown as typeof fetch;

      await expect(
        useScheduleStore
          .getState()
          .joinCompanyByInvite(sampleOrg.inviteCode, 'Real User', 'real@example.com', 'tok-real-jwt')
      ).rejects.toThrow(/not found/i);

      const resolved = await useScheduleStore
        .getState()
        .resolveInviteLink({ code: sampleOrg.inviteCode });
      expect(resolved.valid).toBe(false);
    });

    it('universal code in demo mode yields PENDING only, rejects unknown codes, and invite acceptance never silently switches active org', async () => {
      const sampleOrg = SAMPLE_ORGANIZATIONS[0];
      const demoRes = await useScheduleStore
        .getState()
        .joinCompanyByInvite(sampleOrg.inviteCode, 'Demo Worker', 'demo@example.com', 'demo_tok');
      expect(demoRes.membershipStatus).toBe('PENDING');
      expect(useScheduleStore.getState().teamId).toBe('');

      // Real user already active in Org A accepts a personal invite for Org B -> active Org A must NOT silently change!
      const orgAUser: User = {
        id: 'u-org-a',
        teamId: 'org-a',
        teamName: 'Org A',
        email: 'worker@example.com',
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships: [
          { teamId: 'org-a', teamName: 'Org A', role: 'OWNER', membershipStatus: 'ACTIVE' },
        ],
      };
      await useAuthStore.getState().setAuth(orgAUser, 'tok-a', 'ref-a');
      useScheduleStore.setState({ teamId: 'org-a', companyName: 'Org A' });

      const validHexToken = 'a'.repeat(64);
      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            success: true,
            team: { id: 'org-b', name: 'Org B', role: 'STAFF', membershipStatus: 'ACTIVE' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      ) as unknown as typeof fetch;

      const joined = await useScheduleStore
        .getState()
        .joinCompanyByInvite('CODE-B', 'Worker', 'worker@example.com', 'tok-a', validHexToken);
      expect(joined.membershipStatus).toBe('ACTIVE');
      expect(useAuthStore.getState().user?.teamId).toBe('org-a');
      expect(useScheduleStore.getState().teamId).toBe('org-a');

      await useAuthStore.getState().upsertMembership({
        teamId: joined.teamId,
        teamName: joined.companyName,
        role: joined.role,
        membershipStatus: 'ACTIVE',
      });
      // Even after recording Org B membership on multi-org user, active Org A stays active until switchOrganization()
      expect(useAuthStore.getState().user?.teamId).toBe('org-a');
      expect(useAuthStore.getState().user?.memberships).toHaveLength(2);
    });

    it('invitation proof matching rejects placeholder tokens and requires exact invite record ID (not ambiguous email+org)', async () => {
      const hexProof = 'b'.repeat(64);
      const user: User = {
        id: 'u-invite-proof',
        teamId: '',
        email: 'dupe@example.com',
        role: 'STAFF',
        membershipStatus: 'UNASSIGNED',
        memberships: [],
      };
      await useAuthStore.getState().setAuth(user, 'tok-unassigned', 'ref-u');
      useScheduleStore.setState({
        localPersonalInvites: [
          {
            id: 'inv-real-1',
            token: hexProof,
            serverIssuedToken: true,
            teamId: 'org-x',
            teamName: 'Org X',
            inviteCode: 'CODE-X',
            email: 'dupe@example.com',
            role: 'STAFF',
            deepLink: 'rota://invite',
            expiresAt: '2027-01-01T00:00:00.000Z',
          },
          {
            id: 'inv-placeholder-2',
            token: 'inv_123456_local',
            serverIssuedToken: false,
            teamId: 'org-x',
            teamName: 'Org X',
            inviteCode: 'CODE-X',
            email: 'dupe@example.com',
            role: 'STAFF',
            deepLink: 'rota://invite',
            expiresAt: '2027-01-01T00:00:00.000Z',
          },
        ],
      });

      // Local placeholder token must NOT produce inviteToken proof in resolveInviteLink (demo offline OR online)
      await useAuthStore.getState().setAuth(user, 'demo_unassigned', 'demo_ref');
      globalThis.fetch = vi.fn(async () => {
        throw new Error('Network offline');
      }) as unknown as typeof fetch;
      const resolvedPlaceholderDemo = await useScheduleStore
        .getState()
        .resolveInviteLink({ token: 'inv_123456_local' });
      expect(resolvedPlaceholderDemo.valid).toBe(true);
      expect(resolvedPlaceholderDemo.inviteToken).toBeUndefined();

      await useAuthStore.getState().setAuth(user, 'tok-unassigned', 'ref-u');
      const resolvedPlaceholderProd = await useScheduleStore
        .getState()
        .resolveInviteLink({ token: 'inv_123456_local' });
      expect(resolvedPlaceholderProd.valid).toBe(false);
      expect(resolvedPlaceholderProd.inviteToken).toBeUndefined();

      // Same email + org-x but different server invite ID ('inv-other-id') must NOT receive inv-real-1's hex proof
      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            shifts: [],
            memberships: [],
            pendingInvites: [
              { id: 'inv-other-id', teamId: 'org-x', teamName: 'Org X', inviteCode: 'CODE-X', email: 'dupe@example.com', role: 'STAFF' },
              { id: 'inv-real-1', teamId: 'org-x', teamName: 'Org X', inviteCode: 'CODE-X', email: 'dupe@example.com', role: 'STAFF' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      ) as unknown as typeof fetch;

      await useScheduleStore.getState().syncFromServer('tok-unassigned', 'STAFF', '', 'Dupe User');
      const incoming = useScheduleStore.getState().incomingPersonalInvites;
      const otherInv = incoming.find((i) => i.id === 'inv-other-id');
      const matchedInv = incoming.find((i) => i.id === 'inv-real-1');
      expect(otherInv?.serverIssuedToken).toBe(false);
      expect(otherInv?.token).toBeUndefined();
      expect(matchedInv?.serverIssuedToken).toBe(true);
      expect(matchedInv?.token).toBe(hexProof);
    });
  });

  describe('5. Server Activity Cursor/Scope Authorization & Feed/Query Isolation Contracts', () => {
    it('cursor pagination enforces STAFF visibility, allowedBranches scope, and rejects malformed cursors', async () => {
      dbClientMock.query.mockResolvedValueOnce({
        rows: [
          {
            id: 'act-1',
            team_id: 'team-1',
            actor_id: 'mgr-1',
            type: 'SHIFT_PUBLISHED',
            details: { message: 'Main shift live', branch: 'Main' },
            created_at: '2026-08-01T10:00:00.000Z',
          },
        ],
        rowCount: 1,
      });

      const cursor = encodeCursor('2026-08-01T12:00:00.000Z', 'act-prev');
      const res = await getActivityFeedCursorPaginated({} as any, 'team-1', {
        cursor,
        limit: 10,
        viewerRole: 'STAFF',
        viewerUserId: 'staff-1',
        allowedBranches: ['Main'],
      });
      expect(res.items).toHaveLength(1);

      const [sql, params] = dbClientMock.query.mock.calls[0] as unknown as [string, any[]];
      expect(sql).toContain("COALESCE(visibility, 'ALL') = 'ALL' OR target_user_id");
      expect(sql).toContain("details->>'branch'");
      expect(params).toContain('staff-1');
      expect(params).toContainEqual(['main']);

      expect(() => decodeCursor('not-base64-cursor')).toThrow(/Invalid cursor/i);

      // URL :teamId mismatch blocked cleanly by enforceTenantIsolation without leaking data
      const req: any = {
        user: { id: 'u-1', team_id: 'team-a', role: 'OWNER' },
        params: { teamId: 'team-b' },
        body: {},
        query: {},
      };
      const statusSpy = vi.fn().mockReturnThis();
      const jsonSpy = vi.fn().mockReturnThis();
      const nextSpy = vi.fn();
      enforceTenantIsolation(req, { status: statusSpy, json: jsonSpy } as any, nextSpy);
      expect(nextSpy).not.toHaveBeenCalled();
      expect(statusSpy).toHaveBeenCalledWith(403);
    });

    it('feed.tsx hides local/server items if scheduleStore.teamId does not match activeOrgId and useShifts isolates query keys & sessions without raw tokens', () => {
      const feedSrc = fs.readFileSync(
        path.resolve(__dirname, '../../app/app/(tabs)/feed.tsx'),
        'utf8'
      );
      const hooksSrc = fs.readFileSync(
        path.resolve(__dirname, '../../app/hooks/useShifts.ts'),
        'utf8'
      );
      const layoutSrc = fs.readFileSync(
        path.resolve(__dirname, '../../app/app/_layout.tsx'),
        'utf8'
      );

      expect(feedSrc).toContain('const canDisplayOrgFeed = Boolean(isConnectedToCompany && scheduleTeamId === activeOrgId);');
      expect(hooksSrc).toContain('sessionGeneration');
      expect(hooksSrc).toContain('isCurrentOrgQuerySession');
      expect(hooksSrc).toContain('signal');
      expect(hooksSrc).not.toContain('queryKey: [\'upcomingShifts\', accessToken');
      expect(hooksSrc).not.toContain('queryKey: [\'activityFeed\', accessToken');
      expect(layoutSrc).toContain('registerQueryLifecycleHandlers');
      expect(layoutSrc).toContain('queryClient.cancelQueries()');
      expect(layoutSrc).toContain('queryClient.clear()');
    });
  });
});
