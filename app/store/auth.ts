import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { create } from 'zustand';
import { API_BASE_URL } from '../utils/api';

async function saveStorageItem(key: string, value: string) {
  if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.setItem(key, value);
    return;
  }
  await SecureStore.setItemAsync(key, value);
}

async function readStorageItem(key: string): Promise<string | null> {
  if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
    return window.localStorage.getItem(key);
  }
  return SecureStore.getItemAsync(key);
}

async function removeStorageItem(key: string) {
  if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.removeItem(key);
    return;
  }
  await SecureStore.deleteItemAsync(key);
}

export interface TeamMembership {
  membershipId?: string;
  teamId: string;
  teamName: string;
  role: 'OWNER' | 'MANAGER' | 'STAFF';
  membershipStatus: 'PENDING' | 'ACTIVE' | 'REJECTED' | 'UNASSIGNED';
  rotaEmployeeId?: string;
  companyStaffId?: string | null;
  assignedBranch?: string | null;
  authorizedBranches?: string[] | null;
  joinedAt?: string;
}

export interface User {
  id: string;
  teamId: string;
  teamName?: string;
  email: string;
  emailVerified?: boolean;
  name?: string;
  role: 'OWNER' | 'MANAGER' | 'STAFF';
  membershipStatus?: 'PENDING' | 'ACTIVE' | 'REJECTED' | 'UNASSIGNED';
  membershipId?: string;
  rotaEmployeeId?: string;
  companyStaffId?: string | null;
  memberships?: TeamMembership[];
  mobile?: string;
  location?: string;
  language?: string;
  gender?: string;
  skillArea?: string;
  dateOfBirth?: string;
}

export function getActiveOrgRole(
  user: User | null | undefined,
  activeTeamId?: string
): 'OWNER' | 'MANAGER' | 'STAFF' | undefined {
  if (!user) return undefined;
  const rawTarget = activeTeamId !== undefined ? activeTeamId : user.teamId;
  const targetTeamId = typeof rawTarget === 'string' ? rawTarget.trim() : '';
  if (!targetTeamId) return undefined;

  if (Array.isArray(user.memberships) && user.memberships.length > 0) {
    const matched = user.memberships.find(
      (m) => m.teamId === targetTeamId && m.membershipStatus === 'ACTIVE'
    );
    return matched ? matched.role : undefined;
  }

  // Fallback for single-org user payloads before memberships array hydration:
  // require matching teamId and explicit ACTIVE membershipStatus.
  if (
    user.teamId &&
    user.teamId === targetTeamId &&
    user.membershipStatus === 'ACTIVE'
  ) {
    return user.role;
  }

  return undefined;
}

export function isActiveOrgManager(
  user: User | null | undefined,
  activeTeamId?: string
): boolean {
  const role = getActiveOrgRole(user, activeTeamId);
  return role === 'OWNER' || role === 'MANAGER';
}

export interface OrgLifecycleHandlers {
  onOrganizationSwitch?: (nextTeamId: string, nextTeamName?: string) => void;
  onLogout?: () => void;
}

export interface QueryLifecycleHandlers {
  onSessionOrOrgChange?: () => void;
}

let orgLifecycleHandlers: OrgLifecycleHandlers = {};
const queryLifecycleListeners = new Set<() => void>();

/** Registers store-level invalidation hooks without creating circular module imports. */
export function registerOrgLifecycleHandlers(handlers: OrgLifecycleHandlers): void {
  orgLifecycleHandlers = handlers;
}

/** Registers React Query cache invalidation/cancellation hooks across auth and org transitions. */
export function registerQueryLifecycleHandlers(handlers: QueryLifecycleHandlers): () => void {
  const listener = handlers.onSessionOrOrgChange;
  if (!listener) return () => {};
  queryLifecycleListeners.add(listener);
  return () => {
    queryLifecycleListeners.delete(listener);
  };
}

function notifyQueryLifecycleInvalidation(): void {
  for (const listener of queryLifecycleListeners) {
    try {
      listener();
    } catch { }
  }
}

export type OnboardingStepStatus = 'DEPARTMENTS' | 'COMPLETE';

export interface CompanySignupDraft {
  fullName: string;
  orgName: string;
  email: string;
  industry?: string;
  customIndustry?: string;
}

interface AuthState {
  user: User | null;
  accessToken: string | null;
  sessionGeneration: number;
  lastStorageError: string | null;
  isLoading: boolean;
  onboardingSeen: boolean;
  devVerificationCode: string | null;
  verificationCooldownUntil: number | null;
  draftAccountType: 'COMPANY' | 'WORKER' | null;
  companySignupDraft: CompanySignupDraft;
  onboardingStepByOrg: Record<string, OnboardingStepStatus>;
  setOnboardingSeen: (seen?: boolean) => Promise<void>;
  setDevVerificationCode: (code: string | null) => void;
  setVerificationCooldown: (seconds: number) => void;
  setDraftAccountType: (type: 'COMPANY' | 'WORKER' | null) => void;
  setCompanySignupDraft: (patch: Partial<CompanySignupDraft>) => void;
  clearCompanySignupDraft: () => void;
  setOrgOnboardingStep: (orgId: string, step: OnboardingStepStatus) => Promise<void>;
  setAuth: (user: User, accessToken: string, refreshToken: string) => Promise<void>;
  switchOrganization: (teamId: string) => Promise<{
    teamId: string;
    role: 'OWNER' | 'MANAGER' | 'STAFF';
    teamName?: string;
  }>;
  upsertMembership: (membership: TeamMembership) => Promise<void>;
  setMemberships: (memberships: TeamMembership[]) => Promise<void>;
  updateProfile: (updates: Partial<User>) => Promise<void>;
  changeEmail: (newEmail: string, currentPassword?: string) => Promise<void>;
  changePassword: (currentPassword: string | undefined, newPassword: string) => Promise<void>;
  sendEmailVerification: () => Promise<{ devCode?: string | null; cooldownSeconds?: number }>;
  verifyEmailCode: (code: string) => Promise<void>;
  logout: () => Promise<void>;
  loadFromSecureStore: () => Promise<void>;
}

const ACCESS_TOKEN_KEY = 'rota_access_token';
const REFRESH_TOKEN_KEY = 'rota_refresh_token';
const USER_KEY = 'rota_user_profile';
const ONBOARDING_STEPS_KEY = 'rota_onboarding_steps';
const ONBOARDING_SEEN_KEY = 'rota_onboarding_seen';

let authSessionGeneration = 0;
let switchOrgRequestSeq = 0;
let credentialStorageChain: Promise<void> = Promise.resolve();

export function getAuthSessionGeneration(): number {
  return authSessionGeneration;
}

/**
 * Serializes credential storage operations strictly in FIFO order so an older
 * async SecureStore/localStorage write or delete can never overtake or corrupt a
 * newer session operation.
 */
function enqueueCredentialStorageOp(
  expectedSessionGen: number,
  expectedSwitchSeq: number | null,
  op: (isStillCurrent: () => boolean) => Promise<void>
): Promise<boolean> {
  const isStillCurrent = () =>
    expectedSessionGen === authSessionGeneration &&
    (expectedSwitchSeq === null || expectedSwitchSeq === switchOrgRequestSeq);

  const run = credentialStorageChain.then(async () => {
    if (!isStillCurrent()) return false;
    await op(isStillCurrent);
    return isStillCurrent();
  });

  credentialStorageChain = run.then(
    () => undefined,
    () => undefined
  );

  return run;
}

async function removeStorageKeyBestEffort(key: string): Promise<boolean> {
  try {
    await removeStorageItem(key);
    return true;
  } catch {
    return false;
  }
}

async function persistUserSnapshotIfCurrent(
  expectedSessionGen: number,
  expectedSwitchSeq: number | null,
  expectedUserId: string,
  updatedUser: User,
  getLiveUser: () => User | null,
  errorMessage: string
): Promise<boolean> {
  return enqueueCredentialStorageOp(expectedSessionGen, expectedSwitchSeq, async (isStillCurrent) => {
    const liveUser = getLiveUser();
    if (!isStillCurrent() || !liveUser || liveUser.id !== expectedUserId) return;
    try {
      await saveStorageItem(USER_KEY, JSON.stringify(updatedUser));
    } catch {
      if (isStillCurrent()) {
        throw new Error(errorMessage);
      }
    }
  });
}

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  accessToken: null,
  sessionGeneration: 0,
  lastStorageError: null,
  isLoading: true,
  onboardingSeen: false,
  devVerificationCode: null,
  verificationCooldownUntil: null,
  draftAccountType: null,
  companySignupDraft: { fullName: '', orgName: '', email: '' },
  onboardingStepByOrg: {},
  setOnboardingSeen: async (seen = true) => {
    await saveStorageItem(ONBOARDING_SEEN_KEY, seen ? 'true' : 'false');
    set({ onboardingSeen: seen, lastStorageError: null });
  },
  setDevVerificationCode: (code) => set({ devVerificationCode: code }),
  setVerificationCooldown: (seconds) =>
    set({
      verificationCooldownUntil:
        seconds > 0 ? Date.now() + seconds * 1000 : null,
    }),
  setDraftAccountType: (type) => set({ draftAccountType: type }),
  setCompanySignupDraft: (patch) =>
    set((s) => ({
      companySignupDraft: {
        ...s.companySignupDraft,
        // Intentionally store only non-sensitive text fields (never password)
        ...(patch.fullName !== undefined ? { fullName: patch.fullName } : {}),
        ...(patch.orgName !== undefined ? { orgName: patch.orgName } : {}),
        ...(patch.email !== undefined ? { email: patch.email } : {}),
        ...(patch.industry !== undefined ? { industry: patch.industry } : {}),
        ...(patch.customIndustry !== undefined ? { customIndustry: patch.customIndustry } : {}),
      },
    })),
  clearCompanySignupDraft: () =>
    set({ companySignupDraft: { fullName: '', orgName: '', email: '' } }),
  setOrgOnboardingStep: async (orgId, step) => {
    if (!orgId) return;
    const nextMap = { ...get().onboardingStepByOrg, [orgId]: step };
    await saveStorageItem(ONBOARDING_STEPS_KEY, JSON.stringify(nextMap));
    set({ onboardingStepByOrg: nextMap, lastStorageError: null });
  },

  setAuth: async (user, accessToken, refreshToken) => {
    if (!user?.id || !user?.email || typeof accessToken !== 'string' || !accessToken.trim()) {
      throw new Error('Complete authentication credentials are required.');
    }
    if (!accessToken.startsWith('demo_') && (typeof refreshToken !== 'string' || !refreshToken.trim())) {
      throw new Error('Refresh token is required to persist an authenticated session.');
    }

    authSessionGeneration += 1;
    switchOrgRequestSeq += 1;
    const sessionGen = authSessionGeneration;
    const fallbackMembership: TeamMembership | null = user.teamId
      ? {
        teamId: user.teamId,
        teamName: user.teamName || 'Connected Workplace',
        role: user.role,
        membershipStatus: user.membershipStatus || 'ACTIVE',
        joinedAt: new Date().toISOString(),
      }
      : null;
    const resolvedMemberships =
      user.memberships !== undefined
        ? user.memberships
        : fallbackMembership
          ? [fallbackMembership]
          : [];
    const enrichedUser: User = {
      membershipStatus: resolvedMemberships.length === 0 && !user.teamId ? 'UNASSIGNED' : 'ACTIVE',
      ...user,
      memberships: resolvedMemberships,
    };

    const prevUser = get().user;

    const committed = await enqueueCredentialStorageOp(
      sessionGen,
      null,
      async (isStillCurrent) => {
        try {
          if (!isStillCurrent()) return;
          await saveStorageItem(ACCESS_TOKEN_KEY, accessToken);
          if (!isStillCurrent()) return;
          await saveStorageItem(REFRESH_TOKEN_KEY, refreshToken);
          if (!isStillCurrent()) return;
          await saveStorageItem(USER_KEY, JSON.stringify(enrichedUser));
          if (!isStillCurrent()) return;
          await saveStorageItem(ONBOARDING_SEEN_KEY, 'true');
        } catch {
          if (isStillCurrent()) {
            await removeStorageKeyBestEffort(ACCESS_TOKEN_KEY);
            await removeStorageKeyBestEffort(REFRESH_TOKEN_KEY);
            await removeStorageKeyBestEffort(USER_KEY);
            throw new Error('Could not persist authentication session securely.');
          }
        }
      }
    ).catch((err) => {
      if (sessionGen === authSessionGeneration) {
        set({
          isLoading: false,
          lastStorageError: err?.message || 'Could not persist authentication session securely.',
        });
      }
      throw err;
    });

    if (!committed || sessionGen !== authSessionGeneration) {
      return;
    }

    notifyQueryLifecycleInvalidation();
    set({
      user: enrichedUser,
      accessToken,
      sessionGeneration: sessionGen,
      lastStorageError: null,
      onboardingSeen: true,
      isLoading: false,
    });
    if (prevUser && (prevUser.id !== enrichedUser.id || prevUser.teamId !== enrichedUser.teamId)) {
      orgLifecycleHandlers.onOrganizationSwitch?.(enrichedUser.teamId || '', enrichedUser.teamName);
    }
  },

  switchOrganization: async (targetTeamId: string) => {
    const current = get().user;
    const token = get().accessToken;
    if (!current) {
      throw new Error('Please sign in first.');
    }

    const cleanTargetId = typeof targetTeamId === 'string' ? targetTeamId.trim() : '';
    if (!cleanTargetId) {
      throw new Error('Target organization ID is required.');
    }

    const hasMembershipList = Array.isArray(current.memberships) && current.memberships.length > 0;
    const mem = hasMembershipList
      ? current.memberships!.find((m) => m.teamId === cleanTargetId)
      : undefined;

    if (!token || token.startsWith('demo_')) {
      const hasActiveOfflineMembership = mem
        ? mem.membershipStatus === 'ACTIVE'
        : Boolean(
            !hasMembershipList &&
              current.teamId === cleanTargetId &&
              current.membershipStatus === 'ACTIVE'
          );
      if (!hasActiveOfflineMembership) {
        throw new Error('Active organization membership is required.');
      }
    }

    const sessionGen = authSessionGeneration;
    const switchSeq = ++switchOrgRequestSeq;
    const isSuperseded = () => {
      if (sessionGen !== authSessionGeneration) return true;
      if (switchSeq !== switchOrgRequestSeq) return true;
      const liveUser = get().user;
      return !liveUser || liveUser.id !== current.id;
    };

    let nextRole: 'OWNER' | 'MANAGER' | 'STAFF' = mem?.role || current.role;
    let nextTeamName = mem?.teamName || '';
    let nextToken = token;
    let nextMembershipId = mem?.membershipId;
    let nextRotaEmployeeId = mem?.rotaEmployeeId;
    let nextCompanyStaffId = mem?.companyStaffId ?? null;
    let nextMembershipStatus: User['membershipStatus'] = mem?.membershipStatus;

    if (token && !token.startsWith('demo_')) {
      const res = await fetch(`${API_BASE_URL}/api/auth/switch-organization`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ teamId: cleanTargetId }),
      });
      if (isSuperseded()) {
        const liveUser = get().user;
        return {
          teamId: liveUser?.teamId || '',
          role: getActiveOrgRole(liveUser, liveUser?.teamId) || liveUser?.role || 'STAFF',
          teamName: liveUser?.teamName || '',
        };
      }
      const data = await res.json().catch(() => ({}));
      if (isSuperseded()) {
        const liveUser = get().user;
        return {
          teamId: liveUser?.teamId || '',
          role: getActiveOrgRole(liveUser, liveUser?.teamId) || liveUser?.role || 'STAFF',
          teamName: liveUser?.teamName || '',
        };
      }
      if (!res.ok) {
        throw new Error(data.error || 'Could not switch organization.');
      }
      if (typeof data.teamId !== 'string' || data.teamId.trim() !== cleanTargetId) {
        throw new Error('Organization response does not match requested organization.');
      }
      if (data.membershipStatus !== 'ACTIVE') {
        throw new Error('Active organization membership is required.');
      }
      if (data.role !== 'OWNER' && data.role !== 'MANAGER' && data.role !== 'STAFF') {
        throw new Error('Organization role could not be verified.');
      }
      if (typeof data.accessToken !== 'string' || !data.accessToken.trim()) {
        throw new Error('Updated organization access token missing from response.');
      }

      if (hasMembershipList) {
        if (!mem || mem.membershipStatus !== 'ACTIVE' || mem.role !== data.role) {
          throw new Error('Organization membership or role could not be verified.');
        }
        if (mem.membershipId && data.membershipId && mem.membershipId !== data.membershipId) {
          throw new Error('Organization membership identifier mismatch.');
        }
      } else if (
        current.teamId !== cleanTargetId ||
        current.membershipStatus !== 'ACTIVE' ||
        current.role !== data.role
      ) {
        throw new Error('Active organization membership could not be verified.');
      }

      nextToken = data.accessToken;
      nextRole = data.role;
      nextTeamName = data.teamName || nextTeamName;
      nextMembershipId = data.membershipId || nextMembershipId;
      nextRotaEmployeeId = data.rotaEmployeeId || nextRotaEmployeeId;
      nextCompanyStaffId =
        data.companyStaffId !== undefined ? data.companyStaffId : nextCompanyStaffId;
      nextMembershipStatus = data.membershipStatus;
    }

    const updatedMemberships = Array.isArray(current.memberships)
      ? current.memberships.some((m) => m.teamId === cleanTargetId)
        ? current.memberships.map((m) =>
            m.teamId === cleanTargetId
              ? {
                  ...m,
                  teamName: nextTeamName || m.teamName,
                  role: nextRole,
                  membershipStatus: 'ACTIVE' as TeamMembership['membershipStatus'],
                  ...(nextMembershipId ? { membershipId: nextMembershipId } : {}),
                  ...(nextRotaEmployeeId ? { rotaEmployeeId: nextRotaEmployeeId } : {}),
                  companyStaffId: nextCompanyStaffId,
                }
              : m
          )
        : current.memberships
      : current.memberships;

    const updatedUser: User = {
      ...current,
      teamId: cleanTargetId,
      teamName: nextTeamName,
      role: nextRole,
      membershipStatus: nextMembershipStatus,
      membershipId: nextMembershipId,
      rotaEmployeeId: nextRotaEmployeeId,
      companyStaffId: nextCompanyStaffId,
      memberships: updatedMemberships,
    };

    const liveHasActiveTargetMembership = (liveUser: User | null | undefined, expectedRole: User['role']): boolean => {
      if (!liveUser || liveUser.id !== current.id) return false;
      if (Array.isArray(liveUser.memberships) && liveUser.memberships.length > 0) {
        const liveMem = liveUser.memberships.find((m) => m.teamId === cleanTargetId);
        return Boolean(liveMem && liveMem.membershipStatus === 'ACTIVE' && liveMem.role === expectedRole);
      }
      return Boolean(
        liveUser.teamId === cleanTargetId &&
          liveUser.membershipStatus === 'ACTIVE' &&
          liveUser.role === expectedRole
      );
    };

    const persisted = await enqueueCredentialStorageOp(
      sessionGen,
      switchSeq,
      async (isStillCurrent) => {
        if (!isStillCurrent() || isSuperseded() || !liveHasActiveTargetMembership(get().user, nextRole)) {
          return;
        }
        try {
          if (nextToken) {
            await saveStorageItem(ACCESS_TOKEN_KEY, nextToken);
          }
          if (!isStillCurrent() || isSuperseded() || !liveHasActiveTargetMembership(get().user, nextRole)) {
            return;
          }
          await saveStorageItem(USER_KEY, JSON.stringify(updatedUser));
        } catch {
          if (isStillCurrent() && !isSuperseded()) {
            try {
              if (token) {
                await saveStorageItem(ACCESS_TOKEN_KEY, token);
              }
              await saveStorageItem(USER_KEY, JSON.stringify(current));
            } catch { }
            throw new Error('Could not persist organization switch securely.');
          }
        }
      }
    ).catch((err) => {
      if (!isSuperseded()) {
        set({ lastStorageError: err?.message || 'Could not persist organization switch securely.' });
      }
      throw err;
    });

    if (!persisted || isSuperseded() || !liveHasActiveTargetMembership(get().user, nextRole)) {
      const liveUser = get().user;
      return {
        teamId: liveUser?.teamId || '',
        role: getActiveOrgRole(liveUser, liveUser?.teamId) || liveUser?.role || 'STAFF',
        teamName: liveUser?.teamName || '',
      };
    }

    // Invalidate cached schedule/workspace state immediately for the target org before any sync starts.
    notifyQueryLifecycleInvalidation();
    orgLifecycleHandlers.onOrganizationSwitch?.(cleanTargetId, nextTeamName);
    set({ user: updatedUser, accessToken: nextToken || token, lastStorageError: null });
    return { teamId: cleanTargetId, role: nextRole, teamName: nextTeamName };
  },

  upsertMembership: async (membership) => {
    const current = get().user;
    if (!current) return;
    const sessionGen = authSessionGeneration;
    const switchSeq = switchOrgRequestSeq;
    const prevList = current.memberships || [];
    const nextList = [membership, ...prevList.filter((m) => m.teamId !== membership.teamId)];
    const activeTeamLost =
      Boolean(current.teamId) &&
      membership.teamId === current.teamId &&
      membership.membershipStatus !== 'ACTIVE';
    const updatedUser: User = {
      ...current,
      ...(activeTeamLost
        ? {
            teamId: '',
            teamName: undefined,
            role: 'STAFF' as const,
            membershipStatus: 'UNASSIGNED' as const,
          }
        : current.teamId && membership.teamId === current.teamId
          ? {
              teamName: membership.teamName || current.teamName,
              role: membership.role,
              membershipStatus: membership.membershipStatus,
            }
          : {}),
      memberships: nextList,
    };
    const committed = await persistUserSnapshotIfCurrent(
      sessionGen,
      switchSeq,
      current.id,
      updatedUser,
      () => get().user,
      'Could not persist membership update securely.'
    ).catch((err) => {
      if (sessionGen === authSessionGeneration) {
        set({ lastStorageError: err?.message || 'Could not persist membership update securely.' });
      }
      throw err;
    });
    if (!committed || get().user?.id !== current.id) return;
    if (activeTeamLost) {
      notifyQueryLifecycleInvalidation();
      orgLifecycleHandlers.onOrganizationSwitch?.('', '');
    }
    set({ user: updatedUser, lastStorageError: null });
  },

  setMemberships: async (memberships) => {
    const current = get().user;
    if (!current || memberships.length === 0) return;
    const sessionGen = authSessionGeneration;
    const switchSeq = switchOrgRequestSeq;
    const currentOrgMembership = current.teamId
      ? memberships.find((m) => m.teamId === current.teamId)
      : undefined;
    const activeTeamLost =
      Boolean(current.teamId) &&
      (!currentOrgMembership || currentOrgMembership.membershipStatus !== 'ACTIVE');
    const updatedUser: User = {
      ...current,
      ...(activeTeamLost
        ? {
            teamId: '',
            teamName: undefined,
            role: 'STAFF' as const,
            membershipStatus: 'UNASSIGNED' as const,
          }
        : currentOrgMembership
          ? {
              teamName: currentOrgMembership.teamName || current.teamName,
              role: currentOrgMembership.role,
              membershipStatus: currentOrgMembership.membershipStatus,
            }
          : {}),
      memberships,
    };
    const committed = await persistUserSnapshotIfCurrent(
      sessionGen,
      switchSeq,
      current.id,
      updatedUser,
      () => get().user,
      'Could not persist memberships update securely.'
    ).catch((err) => {
      if (sessionGen === authSessionGeneration) {
        set({ lastStorageError: err?.message || 'Could not persist memberships update securely.' });
      }
      throw err;
    });
    if (!committed || get().user?.id !== current.id) return;
    if (activeTeamLost) {
      notifyQueryLifecycleInvalidation();
      orgLifecycleHandlers.onOrganizationSwitch?.('', '');
    }
    set({ user: updatedUser, lastStorageError: null });
  },

  updateProfile: async (updates) => {
    const current = get().user;
    if (!current) return;
    const sessionGen = authSessionGeneration;
    const switchSeq = switchOrgRequestSeq;

    const token = get().accessToken;
    if (token && !token.startsWith('demo_')) {
      try {
        const res = await fetch(`${API_BASE_URL}/api/users/me`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(updates),
        });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || 'Could not update profile right now.');
        }
      } catch (err: any) {
        if (err?.message && !err.message.toLowerCase().includes('network') && !err.message.toLowerCase().includes('fetch')) {
          throw err;
        }
      }
    }

    if (sessionGen !== authSessionGeneration || switchSeq !== switchOrgRequestSeq) return;
    const latestCurrent = get().user;
    if (!latestCurrent || latestCurrent.id !== current.id) return;
    const updatedUser: User = { ...latestCurrent, ...updates };
    const committed = await persistUserSnapshotIfCurrent(
      sessionGen,
      switchSeq,
      current.id,
      updatedUser,
      () => get().user,
      'Could not persist profile changes securely.'
    ).catch((err) => {
      if (sessionGen === authSessionGeneration) {
        set({ lastStorageError: err?.message || 'Could not persist profile changes securely.' });
      }
      throw err;
    });
    if (!committed || get().user?.id !== current.id) return;
    set({ user: updatedUser, lastStorageError: null });
  },

  changeEmail: async (newEmail, currentPassword) => {
    const current = get().user;
    const token = get().accessToken;
    if (!current || !token) {
      throw new Error('Please sign in again before changing your email.');
    }
    const requestSessionGen = authSessionGeneration;
    const requestSwitchSeq = switchOrgRequestSeq;

    const res = await fetch(`${API_BASE_URL}/api/users/me/email`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        newEmail: newEmail.trim(),
        ...(currentPassword ? { currentPassword } : {}),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || 'Could not update email address.');
    }
    if (requestSessionGen !== authSessionGeneration || requestSwitchSeq !== switchOrgRequestSeq) {
      throw new Error('Authentication session changed while updating email.');
    }

    const latestCurrent = get().user;
    if (!latestCurrent || latestCurrent.id !== current.id) {
      throw new Error('Authentication session changed while updating email.');
    }
    const nextToken = data.accessToken || token;
    const updatedUser: User = {
      ...latestCurrent,
      ...(data.user || {}),
      email: data.user?.email || newEmail.trim().toLowerCase(),
      emailVerified: false,
    };

    const rotatedToken = nextToken !== token;
    const nextSessionGen = rotatedToken ? ++authSessionGeneration : requestSessionGen;
    const committed = await enqueueCredentialStorageOp(nextSessionGen, requestSwitchSeq, async (isStillCurrent) => {
      const liveUser = get().user;
      if (!isStillCurrent() || !liveUser || liveUser.id !== current.id) return;
      try {
        await saveStorageItem(ACCESS_TOKEN_KEY, nextToken);
        if (!isStillCurrent()) return;
        await saveStorageItem(USER_KEY, JSON.stringify(updatedUser));
      } catch {
        if (isStillCurrent()) {
          try {
            await saveStorageItem(ACCESS_TOKEN_KEY, token);
            await saveStorageItem(USER_KEY, JSON.stringify(latestCurrent));
          } catch { }
          throw new Error('Could not persist email update securely.');
        }
      }
    }).catch((err) => {
      if (nextSessionGen === authSessionGeneration) {
        set({ lastStorageError: err?.message || 'Could not persist email update securely.' });
      }
      throw err;
    });
    if (!committed || get().user?.id !== current.id) return;

    if (rotatedToken) {
      notifyQueryLifecycleInvalidation();
    }
    set({
      user: updatedUser,
      accessToken: nextToken,
      sessionGeneration: nextSessionGen,
      lastStorageError: null,
      devVerificationCode: data.devVerificationCode || null,
    });
  },

  changePassword: async (currentPassword, newPassword) => {
    const token = get().accessToken;
    const current = get().user;
    if (!token) {
      throw new Error('Please sign in again before changing your password.');
    }
    const requestSessionGen = authSessionGeneration;
    const requestSwitchSeq = switchOrgRequestSeq;

    const res = await fetch(`${API_BASE_URL}/api/users/me/password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        ...(currentPassword ? { currentPassword } : {}),
        newPassword,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || 'Could not update password.');
    }
    if (requestSessionGen !== authSessionGeneration || requestSwitchSeq !== switchOrgRequestSeq) {
      throw new Error('Authentication session changed while updating password.');
    }

    if (data.accessToken) {
      const nextSessionGen = ++authSessionGeneration;
      const committed = await enqueueCredentialStorageOp(nextSessionGen, null, async (isStillCurrent) => {
        const liveUser = get().user;
        if (!isStillCurrent() || (current && (!liveUser || liveUser.id !== current.id))) return;
        try {
          await saveStorageItem(ACCESS_TOKEN_KEY, data.accessToken);
          if (data.refreshToken && isStillCurrent()) {
            await saveStorageItem(REFRESH_TOKEN_KEY, data.refreshToken);
          }
        } catch {
          if (isStillCurrent()) {
            try {
              await saveStorageItem(ACCESS_TOKEN_KEY, token);
            } catch { }
            throw new Error('Could not persist updated session credentials securely.');
          }
        }
      }).catch((err) => {
        if (nextSessionGen === authSessionGeneration) {
          set({ lastStorageError: err?.message || 'Could not persist updated session credentials securely.' });
        }
        throw err;
      });
      if (!committed || (current && get().user?.id !== current.id)) return;
      notifyQueryLifecycleInvalidation();
      set({
        accessToken: data.accessToken,
        sessionGeneration: nextSessionGen,
        lastStorageError: null,
      });
    }
  },

  sendEmailVerification: async () => {
    const token = get().accessToken;
    const current = get().user;
    if (!token) {
      throw new Error('Please sign in again before verifying your email.');
    }
    const requestSessionGen = authSessionGeneration;

    if (token.startsWith('demo_')) {
      const demoCode = String(Math.floor(100000 + Math.random() * 900000));
      get().setVerificationCooldown(30);
      set({ devVerificationCode: demoCode });
      return { devCode: demoCode, cooldownSeconds: 30 };
    }

    const res = await fetch(`${API_BASE_URL}/api/auth/verification/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
    });
    const data = await res.json().catch(() => ({}));
    if (requestSessionGen !== authSessionGeneration) {
      throw new Error('Authentication session changed while requesting verification.');
    }
    if (!res.ok) {
      const err: any = new Error(data.error || 'Could not send verification code right now.');
      if (typeof data.cooldownSeconds === 'number' && data.cooldownSeconds > 0) {
        err.cooldownSeconds = data.cooldownSeconds;
        get().setVerificationCooldown(data.cooldownSeconds);
      }
      throw err;
    }

    if (data.verified && current) {
      const latestCurrent = get().user;
      if (latestCurrent && latestCurrent.id === current.id) {
        const switchSeq = switchOrgRequestSeq;
        const verifiedUser: User = { ...latestCurrent, emailVerified: true };
        const committed = await persistUserSnapshotIfCurrent(
          requestSessionGen,
          switchSeq,
          current.id,
          verifiedUser,
          () => get().user,
          'Could not persist email verification state securely.'
        ).catch((err) => {
          if (requestSessionGen === authSessionGeneration) {
            set({ lastStorageError: err?.message || 'Could not persist email verification state securely.' });
          }
          throw err;
        });
        if (committed && get().user?.id === current.id) {
          set({
            user: verifiedUser,
            devVerificationCode: null,
            verificationCooldownUntil: null,
            lastStorageError: null,
          });
        }
      }
    } else {
      const cd = typeof data.cooldownSeconds === 'number' && data.cooldownSeconds > 0 ? data.cooldownSeconds : 30;
      get().setVerificationCooldown(cd);
      if (data.devVerificationCode) {
        set({ devVerificationCode: data.devVerificationCode });
      }
    }
    return {
      devCode: data.devVerificationCode || null,
      cooldownSeconds: data.cooldownSeconds,
    };
  },

  verifyEmailCode: async (code: string) => {
    const token = get().accessToken;
    const current = get().user;
    if (!token || !current) {
      throw new Error('Please sign in again before verifying your email.');
    }
    const requestSessionGen = authSessionGeneration;

    const normalized = code.replace(/\s+/g, '');
    const res = await fetch(`${API_BASE_URL}/api/auth/verification/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ code: normalized }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || 'Invalid or expired verification code.');
    }
    if (requestSessionGen !== authSessionGeneration) {
      return;
    }

    const latestCurrent = get().user;
    if (!latestCurrent || latestCurrent.id !== current.id) {
      return;
    }
    const switchSeq = switchOrgRequestSeq;
    const updatedUser: User = { ...latestCurrent, emailVerified: true };
    const committed = await persistUserSnapshotIfCurrent(
      requestSessionGen,
      switchSeq,
      current.id,
      updatedUser,
      () => get().user,
      'Could not persist email verification update securely.'
    ).catch((err) => {
      if (requestSessionGen === authSessionGeneration) {
        set({ lastStorageError: err?.message || 'Could not persist email verification update securely.' });
      }
      throw err;
    });
    if (!committed || get().user?.id !== current.id) return;
    set({
      user: updatedUser,
      devVerificationCode: null,
      verificationCooldownUntil: null,
      lastStorageError: null,
    });
  },

  logout: async () => {
    authSessionGeneration += 1;
    switchOrgRequestSeq += 1;
    const logoutGen = authSessionGeneration;
    notifyQueryLifecycleInvalidation();
    orgLifecycleHandlers.onLogout?.();
    set({
      user: null,
      accessToken: null,
      sessionGeneration: logoutGen,
      lastStorageError: null,
      devVerificationCode: null,
      verificationCooldownUntil: null,
      isLoading: false,
      companySignupDraft: { fullName: '', orgName: '', email: '' },
    });
    let cleanupHadError = false;
    await enqueueCredentialStorageOp(logoutGen, null, async () => {
      // Note: any newer setAuth/login waits strictly behind this logout cleanup in
      // credentialStorageChain, so clearing old credentials here cannot delete keys
      // written by the subsequent session. Delete every key independently so one
      // failure never leaves other credential keys intact.
      const results = await Promise.all([
        removeStorageKeyBestEffort(ACCESS_TOKEN_KEY),
        removeStorageKeyBestEffort(REFRESH_TOKEN_KEY),
        removeStorageKeyBestEffort(USER_KEY),
      ]);
      cleanupHadError = results.some((ok) => !ok);
    });
    if (cleanupHadError && logoutGen === authSessionGeneration) {
      set({ lastStorageError: 'Could not completely clear persisted credentials.' });
    }
  },

  loadFromSecureStore: async () => {
    const sessionGen = authSessionGeneration;
    try {
      const loaded: {
        accessToken: string | null;
        refreshToken: string | null;
        userStr: string | null;
        stepsStr: string | null;
        seenStr: string | null;
        parsedUser: User | null;
        hadIncompleteOrCorruptSession: boolean;
      } = {
        accessToken: null,
        refreshToken: null,
        userStr: null,
        stepsStr: null,
        seenStr: null,
        parsedUser: null,
        hadIncompleteOrCorruptSession: false,
      };

      const readCompleted = await enqueueCredentialStorageOp(
        sessionGen,
        null,
        async (isStillCurrent) => {
          if (!isStillCurrent()) return;
          loaded.accessToken = await readStorageItem(ACCESS_TOKEN_KEY);
          if (!isStillCurrent()) return;
          loaded.refreshToken = await readStorageItem(REFRESH_TOKEN_KEY);
          if (!isStillCurrent()) return;
          loaded.userStr = await readStorageItem(USER_KEY);
          if (!isStillCurrent()) return;
          loaded.stepsStr = await readStorageItem(ONBOARDING_STEPS_KEY);
          if (!isStillCurrent()) return;
          loaded.seenStr = await readStorageItem(ONBOARDING_SEEN_KEY);
          if (!isStillCurrent()) return;

          if (loaded.userStr) {
            try {
              loaded.parsedUser = JSON.parse(loaded.userStr);
            } catch {
              loaded.parsedUser = null;
            }
          }

          const hasAnySessionArtifact = Boolean(
            loaded.accessToken || loaded.refreshToken || loaded.userStr
          );
          const hasValidUser = Boolean(
            loaded.parsedUser &&
              typeof loaded.parsedUser.id === 'string' &&
              loaded.parsedUser.id.trim() &&
              typeof loaded.parsedUser.email === 'string' &&
              loaded.parsedUser.email.trim() &&
              (loaded.parsedUser.role === 'OWNER' ||
                loaded.parsedUser.role === 'MANAGER' ||
                loaded.parsedUser.role === 'STAFF')
          );
          const hasRefreshOrDemo = Boolean(
            loaded.accessToken &&
              (loaded.accessToken.startsWith('demo_') ||
                (loaded.refreshToken && loaded.refreshToken.trim()))
          );

          if (
            hasAnySessionArtifact &&
            !(loaded.accessToken && hasValidUser && hasRefreshOrDemo)
          ) {
            loaded.hadIncompleteOrCorruptSession = true;
            await Promise.all([
              removeStorageKeyBestEffort(ACCESS_TOKEN_KEY),
              removeStorageKeyBestEffort(REFRESH_TOKEN_KEY),
              removeStorageKeyBestEffort(USER_KEY),
            ]);
          }
        }
      );
      if (!readCompleted || sessionGen !== authSessionGeneration) return;

      let parsedSteps: Record<string, OnboardingStepStatus> = {};
      if (loaded.stepsStr) {
        try {
          parsedSteps = JSON.parse(loaded.stepsStr) || {};
        } catch {
          parsedSteps = {};
        }
      }
      const onboardingSeen = loaded.seenStr === 'true';

      if (
        !loaded.hadIncompleteOrCorruptSession &&
        loaded.accessToken &&
        loaded.parsedUser &&
        (loaded.accessToken.startsWith('demo_') ||
          Boolean(loaded.refreshToken && loaded.refreshToken.trim()))
      ) {
        set({
          user: loaded.parsedUser,
          accessToken: loaded.accessToken,
          lastStorageError: null,
          onboardingSeen: true,
          onboardingStepByOrg: parsedSteps,
          isLoading: false,
        });
      } else {
        set({
          user: null,
          accessToken: null,
          lastStorageError: loaded.hadIncompleteOrCorruptSession
            ? 'Incomplete persisted authentication session was cleared.'
            : null,
          onboardingSeen,
          onboardingStepByOrg: parsedSteps,
          isLoading: false,
        });
      }
    } catch {
      if (sessionGen === authSessionGeneration) {
        set({
          user: null,
          accessToken: null,
          lastStorageError: 'Could not read persisted authentication storage safely.',
          onboardingSeen: false,
          isLoading: false,
        });
      }
    }
  },
}));
