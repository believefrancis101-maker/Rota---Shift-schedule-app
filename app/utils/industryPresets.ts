import { useEffect, useState } from 'react';
import { API_BASE_URL } from './api';
import {
  OFFLINE_INDUSTRY_PRESETS,
  type IndustryPreset,
  type IndustryTemplateSuggestion,
} from '../fixtures/industryPresets';

export type { IndustryPreset, IndustryTemplateSuggestion };

let cachedPresets: IndustryPreset[] | null = null;
let inflightPromise: Promise<IndustryPreset[]> | null = null;

function isValidPresetList(list: unknown): list is IndustryPreset[] {
  if (!Array.isArray(list) || list.length === 0) return false;
  return list.every(
    (item) =>
      item &&
      typeof item === 'object' &&
      typeof item.key === 'string' &&
      typeof item.label === 'string' &&
      Array.isArray(item.suggestedDepartments) &&
      Array.isArray(item.suggestedRoles)
  );
}

/**
 * Fetches `/api/public/industry-presets` once and caches the result,
 * falling back seamlessly to `OFFLINE_INDUSTRY_PRESETS` when offline.
 */
export async function fetchIndustryPresets(
  fetcher: typeof fetch = fetch
): Promise<IndustryPreset[]> {
  if (cachedPresets) return cachedPresets;
  if (inflightPromise) return inflightPromise;

  inflightPromise = (async () => {
    try {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
      const timer = controller ? setTimeout(() => controller.abort(), 2500) : undefined;
      const res = await fetcher(`${API_BASE_URL}/api/public/industry-presets`, {
        signal: controller?.signal,
      });
      if (timer) clearTimeout(timer);

      if (res.ok) {
        const json = await res.json();
        if (isValidPresetList(json?.presets)) {
          const validPresets: IndustryPreset[] = json.presets;
          cachedPresets = validPresets;
          return validPresets;
        }
      }
    } catch {
      // Offline / unreachable: fall back to bundled offline presets
    }
    return OFFLINE_INDUSTRY_PRESETS;
  })();

  try {
    return await inflightPromise;
  } finally {
    inflightPromise = null;
  }
}

export function inferIndustryFromOrgName(
  orgName: string,
  presets: readonly IndustryPreset[] = cachedPresets || OFFLINE_INDUSTRY_PRESETS
): string | null {
  const normalized = orgName.trim().toLowerCase();
  if (!normalized) return null;

  for (const preset of presets) {
    if (!preset.keywords?.length) continue;
    for (const kw of preset.keywords) {
      const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(normalized)) {
        return preset.key;
      }
    }
  }
  return null;
}

export function findIndustryPreset(
  key?: string | null,
  presets: readonly IndustryPreset[] = cachedPresets || OFFLINE_INDUSTRY_PRESETS
): IndustryPreset {
  const clean = (key || '').trim().toLowerCase();
  return (
    presets.find((p) => p.key === clean) ||
    presets.find((p) => p.key === 'other') ||
    OFFLINE_INDUSTRY_PRESETS[OFFLINE_INDUSTRY_PRESETS.length - 1]
  );
}

/**
 * Filters organization type presets by search query across labels and keywords,
 * always keeping `other` reachable at the bottom as a fallback.
 */
export function filterIndustryPresets(
  presets: readonly IndustryPreset[],
  query: string
): IndustryPreset[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...presets];
  const matched = presets.filter(
    (p) =>
      p.label.toLowerCase().includes(q) ||
      p.keywords.some((kw) => kw.toLowerCase().includes(q))
  );
  const other = presets.find((p) => p.key === 'other');
  if (other && !matched.some((p) => p.key === 'other')) {
    return [...matched, other];
  }
  return matched;
}

/**
 * React hook returning the industry presets catalog immediately (offline fallback)
 * and refreshing from `GET /api/public/industry-presets` when the backend is reachable.
 */
export function useIndustryPresets(): IndustryPreset[] {
  const [presets, setPresets] = useState<IndustryPreset[]>(
    () => cachedPresets || OFFLINE_INDUSTRY_PRESETS
  );

  useEffect(() => {
    let active = true;
    void fetchIndustryPresets().then((list) => {
      if (active) setPresets(list);
    });
    return () => {
      active = false;
    };
  }, []);

  return presets;
}
