import { useEffect, useState } from 'react';
import { API_BASE_URL } from '../utils/api';

export interface PublicPlanConfig {
  trialDays: number;
  trialSeats: number;
  defaultTrialTier: 'STARTER' | 'TEAM' | 'BUSINESS';
  teamMembersAlwaysFree?: boolean;
}

export type PlanConfigState =
  | { status: 'loading'; config: null }
  | { status: 'ready'; config: PublicPlanConfig }
  | { status: 'error'; config: null };

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function parseOptionalPolicyBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  if (raw.toLowerCase() === 'false' || raw === '0') return false;
  if (raw.toLowerCase() === 'true' || raw === '1') return true;
  return fallback;
}

/**
 * Single typed plan & trial config source for the app.
 * TODO(backend): Replace local fallback once `GET /api/public/plan-config` is added on the server.
 */
export const PUBLIC_PLAN_CONFIG: PublicPlanConfig = {
  trialDays: parsePositiveInt(process.env.EXPO_PUBLIC_TRIAL_DAYS, 14),
  trialSeats: parsePositiveInt(process.env.EXPO_PUBLIC_TRIAL_SEATS, 40),
  defaultTrialTier: 'BUSINESS',
  teamMembersAlwaysFree: parseOptionalPolicyBool(process.env.EXPO_PUBLIC_TEAM_MEMBERS_FREE, true),
};

export const PUBLIC_LEGAL_LINKS = {
  termsUrl: 'https://rota.app/terms',
  privacyUrl: 'https://rota.app/privacy',
} as const;

export const DEPARTMENT_LABEL_PRESETS: readonly { singular: string; plural: string }[] = [
  { singular: 'Department', plural: 'Departments' },
  { singular: 'Unit', plural: 'Units' },
  { singular: 'Location', plural: 'Locations' },
  { singular: 'Branch', plural: 'Branches' },
];

export const PUBLIC_DEPARTMENT_SUGGESTIONS: readonly string[] = (
  process.env.EXPO_PUBLIC_DEPT_SUGGESTIONS ??
  'Operations,Customer Support,Administration,Logistics,Scheduling'
)
  .split(',')
  .map((s: string) => s.trim())
  .filter(Boolean);

export function formatTrialBadgeLabel(config: PublicPlanConfig): string {
  return `${config.trialDays}-day free trial · ${config.trialSeats} seats`;
}

export function isValidPlanPayload(data: unknown): data is Partial<PublicPlanConfig> & {
  trialDays: number;
  trialSeats: number;
} {
  if (!data || typeof data !== 'object') return false;
  const obj = data as Record<string, unknown>;
  return (
    typeof obj.trialDays === 'number' &&
    Number.isFinite(obj.trialDays) &&
    obj.trialDays > 0 &&
    typeof obj.trialSeats === 'number' &&
    Number.isFinite(obj.trialSeats) &&
    obj.trialSeats > 0
  );
}

/**
 * Fetches `/api/public/plan-config` when available.
 * - While pending: returns `{ status: 'loading', config: null }` (renders badge skeleton only).
 * - On valid response: returns `{ status: 'ready', config }`.
 * - On invalid payload or 5xx failure: returns `{ status: 'error', config: null }` (hides badge).
 * - On 404 (endpoint not implemented yet) or offline network failure: falls back to `PUBLIC_PLAN_CONFIG`.
 */
export async function fetchPublicPlanConfig(
  fetcher: typeof fetch = fetch,
  baseConfig: PublicPlanConfig = PUBLIC_PLAN_CONFIG
): Promise<PlanConfigState> {
  try {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
    const timeout = controller ? setTimeout(() => controller.abort(), 2500) : undefined;
    const res = await fetcher(`${API_BASE_URL}/api/public/plan-config`, {
      signal: controller?.signal,
    });
    if (timeout) clearTimeout(timeout);

    if (res.status === 404) {
      return { status: 'ready', config: baseConfig };
    }
    if (!res.ok) {
      return { status: 'error', config: null };
    }
    const json = await res.json();
    if (!isValidPlanPayload(json)) {
      return { status: 'error', config: null };
    }
    return {
      status: 'ready',
      config: {
        trialDays: json.trialDays,
        trialSeats: json.trialSeats,
        defaultTrialTier: json.defaultTrialTier || baseConfig.defaultTrialTier,
        teamMembersAlwaysFree:
          typeof (json as Record<string, unknown>).teamMembersAlwaysFree === 'boolean'
            ? ((json as Record<string, unknown>).teamMembersAlwaysFree as boolean)
            : baseConfig.teamMembersAlwaysFree,
      },
    };
  } catch {
    // Offline or server unreachable: keep selection screen working with typed config
    return { status: 'ready', config: baseConfig };
  }
}

export function usePublicPlanConfig(): PlanConfigState {
  const [state, setState] = useState<PlanConfigState>({ status: 'loading', config: null });

  useEffect(() => {
    let active = true;
    void fetchPublicPlanConfig().then((next) => {
      if (active) setState(next);
    });
    return () => {
      active = false;
    };
  }, []);

  return state;
}
