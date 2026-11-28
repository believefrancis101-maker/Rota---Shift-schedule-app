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
  const targetTeamId = activeTeamId || user.teamId;
  if (targetTeamId && Array.isArray(user.memberships) && user.memberships.length > 0) {
    const matched = user.memberships.find(
      (m) => m.teamId === targetTeamId && m.membershipStatus !== 'REJECTED'
    );
    if (matched) return matched.role;
  }
  return user.role;
}

export function isActiveOrgManager(
  user: User | null | undefined,
  activeTeamId?: string
): boolean {
  const role = getActiveOrgRole(user, activeTeamId);
  return role === 'OWNER' || role === 'MANAGER';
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

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  accessToken: null,
  isLoading: true,
  onboardingSeen: false,
  devVerificationCode: null,
  verificationCooldownUntil: null,
  draftAccountType: null,
  companySignupDraft: { fullName: '', orgName: '', email: '' },
  onboardingStepByOrg: {},
  setOnboardingSeen: async (seen = true) => {
    set({ onboardingSeen: seen });
    try {
      await saveStorageItem(ONBOARDING_SEEN_KEY, seen ? 'true' : 'false');
    } catch { }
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
    set({ onboardingStepByOrg: nextMap });
    try {
      await saveStorageItem(ONBOARDING_STEPS_KEY, JSON.stringify(nextMap));
    } catch { }
  },

  setAuth: async (user, accessToken, refreshToken) => {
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

    try {
      await saveStorageItem(ACCESS_TOKEN_KEY, accessToken);
      await saveStorageItem(REFRESH_TOKEN_KEY, refreshToken);
      await saveStorageItem(USER_KEY, JSON.stringify(enrichedUser));
      await saveStorageItem(ONBOARDING_SEEN_KEY, 'true');
    } catch { }

    set({ user: enrichedUser, accessToken, onboardingSeen: true, isLoading: false });
  },

  switchOrganization: async (targetTeamId: string) => {
    const current = get().user;
    const token = get().accessToken;
    if (!current) {
      throw new Error('Please sign in first.');
    }

    const mem = current.memberships?.find((m) => m.teamId === targetTeamId);
    let nextRole: 'OWNER' | 'MANAGER' | 'STAFF' = mem?.role || current.role;
    let nextTeamName = mem?.teamName || current.teamName;
    let nextToken = token;
    let nextMembershipId = mem?.membershipId || current.membershipId;
    let nextRotaEmployeeId = mem?.rotaEmployeeId || current.rotaEmployeeId;
    let nextCompanyStaffId =
      mem?.companyStaffId !== undefined ? mem.companyStaffId : current.companyStaffId;
    let nextMembershipStatus = mem?.membershipStatus || current.membershipStatus;

    if (token && !token.startsWith('demo_')) {
      const res = await fetch(`${API_BASE_URL}/api/auth/switch-organization`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ teamId: targetTeamId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not switch organization.');
      }
      nextToken = data.accessToken || token;
      nextRole = data.role || nextRole;
      nextTeamName = data.teamName || nextTeamName;
      nextMembershipId = data.membershipId || nextMembershipId;
      nextRotaEmployeeId = data.rotaEmployeeId || nextRotaEmployeeId;
      nextCompanyStaffId =
        data.companyStaffId !== undefined ? data.companyStaffId : nextCompanyStaffId;
      nextMembershipStatus = data.membershipStatus || nextMembershipStatus;
    }

    const updatedUser: User = {
      ...current,
      teamId: targetTeamId,
      teamName: nextTeamName,
      role: nextRole,
      membershipStatus: nextMembershipStatus,
      membershipId: nextMembershipId,
      rotaEmployeeId: nextRotaEmployeeId,
      companyStaffId: nextCompanyStaffId,
    };

    try {
      if (nextToken) {
        await saveStorageItem(ACCESS_TOKEN_KEY, nextToken);
      }
      await saveStorageItem(USER_KEY, JSON.stringify(updatedUser));
    } catch { }

    set({ user: updatedUser, accessToken: nextToken || token });
    return { teamId: targetTeamId, role: nextRole, teamName: nextTeamName };
  },

  upsertMembership: async (membership) => {
    const current = get().user;
    if (!current) return;
    const prevList = current.memberships || [];
    const nextList = [membership, ...prevList.filter((m) => m.teamId !== membership.teamId)];
    const updatedUser: User = {
      ...current,
      teamId: current.teamId || membership.teamId,
      teamName: current.teamName || membership.teamName,
      membershipStatus: current.teamId ? current.membershipStatus : membership.membershipStatus,
      memberships: nextList,
    };
    try {
      await saveStorageItem(USER_KEY, JSON.stringify(updatedUser));
    } catch { }
    set({ user: updatedUser });
  },

  setMemberships: async (memberships) => {
    const current = get().user;
    if (!current || memberships.length === 0) return;
    const primary = memberships.find((m) => m.teamId === current.teamId) || memberships[0];
    const updatedUser: User = {
      ...current,
      teamId: current.teamId || primary?.teamId || '',
      teamName: current.teamName || primary?.teamName,
      membershipStatus: primary?.membershipStatus || current.membershipStatus,
      memberships,
    };
    try {
      await saveStorageItem(USER_KEY, JSON.stringify(updatedUser));
    } catch { }
    set({ user: updatedUser });
  },

  updateProfile: async (updates) => {
    const current = get().user;
    if (!current) return;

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

    const updatedUser: User = { ...current, ...updates };
    try {
      await saveStorageItem(USER_KEY, JSON.stringify(updatedUser));
    } catch { }
    set({ user: updatedUser });
  },

  changeEmail: async (newEmail, currentPassword) => {
    const current = get().user;
    const token = get().accessToken;
    if (!current || !token) {
      throw new Error('Please sign in again before changing your email.');
    }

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

    const nextToken = data.accessToken || token;
    const updatedUser: User = {
      ...current,
      ...(data.user || {}),
      email: data.user?.email || newEmail.trim().toLowerCase(),
      emailVerified: false,
    };

    try {
      await saveStorageItem(ACCESS_TOKEN_KEY, nextToken);
      await saveStorageItem(USER_KEY, JSON.stringify(updatedUser));
    } catch { }

    set({
      user: updatedUser,
      accessToken: nextToken,
      devVerificationCode: data.devVerificationCode || null,
    });
  },

  changePassword: async (currentPassword, newPassword) => {
    const token = get().accessToken;
    if (!token) {
      throw new Error('Please sign in again before changing your password.');
    }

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

    if (data.accessToken) {
      try {
        await saveStorageItem(ACCESS_TOKEN_KEY, data.accessToken);
        if (data.refreshToken) {
          await saveStorageItem(REFRESH_TOKEN_KEY, data.refreshToken);
        }
      } catch { }
      set({ accessToken: data.accessToken });
    }
  },

  sendEmailVerification: async () => {
    const token = get().accessToken;
    const current = get().user;
    if (!token) {
      throw new Error('Please sign in again before verifying your email.');
    }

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
    if (!res.ok) {
      const err: any = new Error(data.error || 'Could not send verification code right now.');
      if (typeof data.cooldownSeconds === 'number' && data.cooldownSeconds > 0) {
        err.cooldownSeconds = data.cooldownSeconds;
        get().setVerificationCooldown(data.cooldownSeconds);
      }
      throw err;
    }

    if (data.verified && current) {
      const verifiedUser: User = { ...current, emailVerified: true };
      try {
        await saveStorageItem(USER_KEY, JSON.stringify(verifiedUser));
      } catch { }
      set({ user: verifiedUser, devVerificationCode: null, verificationCooldownUntil: null });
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

    const updatedUser: User = { ...current, emailVerified: true };
    try {
      await saveStorageItem(USER_KEY, JSON.stringify(updatedUser));
    } catch { }
    set({ user: updatedUser, devVerificationCode: null, verificationCooldownUntil: null });
  },

  logout: async () => {
    try {
      await removeStorageItem(ACCESS_TOKEN_KEY);
      await removeStorageItem(REFRESH_TOKEN_KEY);
      await removeStorageItem(USER_KEY);
    } catch { }

    set({
      user: null,
      accessToken: null,
      devVerificationCode: null,
      verificationCooldownUntil: null,
      isLoading: false,
      companySignupDraft: { fullName: '', orgName: '', email: '' },
    });
  },

  loadFromSecureStore: async () => {
    try {
      const accessToken = await readStorageItem(ACCESS_TOKEN_KEY);
      const userStr = await readStorageItem(USER_KEY);
      const stepsStr = await readStorageItem(ONBOARDING_STEPS_KEY);
      const seenStr = await readStorageItem(ONBOARDING_SEEN_KEY);
      const parsedSteps: Record<string, OnboardingStepStatus> = stepsStr
        ? JSON.parse(stepsStr)
        : {};
      const onboardingSeen = seenStr === 'true';

      if (accessToken && userStr) {
        set({
          user: JSON.parse(userStr),
          accessToken,
          onboardingSeen: true,
          onboardingStepByOrg: parsedSteps,
          isLoading: false,
        });
      } else {
        set({
          user: null,
          accessToken: null,
          onboardingSeen,
          onboardingStepByOrg: parsedSteps,
          isLoading: false,
        });
      }
    } catch {
      set({ user: null, accessToken: null, onboardingSeen: false, isLoading: false });
    }
  },
}));
