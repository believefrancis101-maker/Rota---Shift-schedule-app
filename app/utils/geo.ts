import { useEffect, useState } from 'react';
import { API_BASE_URL } from './api';

export interface CountryOption {
  isoCode: string;
  name: string;
  flag?: string;
}

export interface AdminRegionOption {
  code: string;
  name: string;
  countryCode: string;
}

export interface CitySuggestionOption {
  name: string;
  regionCode: string;
  regionName?: string;
  countryCode: string;
}

/**
 * Lightweight curated offline fallback (~30 countries) so the Step 1 Country picker
 * works even before the backend responds. Full ISO 3166-1 list is served by `/api/public/geo/countries`.
 */
export const FALLBACK_COUNTRIES: CountryOption[] = [
  { isoCode: 'AU', name: 'Australia', flag: '🇦🇺' },
  { isoCode: 'BR', name: 'Brazil', flag: '🇧🇷' },
  { isoCode: 'CA', name: 'Canada', flag: '🇨🇦' },
  { isoCode: 'CN', name: 'China', flag: '🇨🇳' },
  { isoCode: 'EG', name: 'Egypt', flag: '🇪🇬' },
  { isoCode: 'FR', name: 'France', flag: '🇫🇷' },
  { isoCode: 'DE', name: 'Germany', flag: '🇩🇪' },
  { isoCode: 'GH', name: 'Ghana', flag: '🇬🇭' },
  { isoCode: 'IN', name: 'India', flag: '🇮🇳' },
  { isoCode: 'ID', name: 'Indonesia', flag: '🇮🇩' },
  { isoCode: 'IE', name: 'Ireland', flag: '🇮🇪' },
  { isoCode: 'IT', name: 'Italy', flag: '🇮🇹' },
  { isoCode: 'JP', name: 'Japan', flag: '🇯🇵' },
  { isoCode: 'KE', name: 'Kenya', flag: '🇰🇪' },
  { isoCode: 'MY', name: 'Malaysia', flag: '🇲🇾' },
  { isoCode: 'MX', name: 'Mexico', flag: '🇲🇽' },
  { isoCode: 'NL', name: 'Netherlands', flag: '🇳🇱' },
  { isoCode: 'NZ', name: 'New Zealand', flag: '🇳🇿' },
  { isoCode: 'NG', name: 'Nigeria', flag: '🇳🇬' },
  { isoCode: 'PK', name: 'Pakistan', flag: '🇵🇰' },
  { isoCode: 'PH', name: 'Philippines', flag: '🇵🇭' },
  { isoCode: 'RW', name: 'Rwanda', flag: '🇷🇼' },
  { isoCode: 'SA', name: 'Saudi Arabia', flag: '🇸🇦' },
  { isoCode: 'SG', name: 'Singapore', flag: '🇸🇬' },
  { isoCode: 'ZA', name: 'South Africa', flag: '🇿🇦' },
  { isoCode: 'ES', name: 'Spain', flag: '🇪🇸' },
  { isoCode: 'AE', name: 'United Arab Emirates', flag: '🇦🇪' },
  { isoCode: 'GB', name: 'United Kingdom', flag: '🇬🇧' },
  { isoCode: 'US', name: 'United States', flag: '🇺🇸' },
];

let cachedCountries: CountryOption[] | null = null;
let inflightCountries: Promise<CountryOption[]> | null = null;
const regionsCache = new Map<string, AdminRegionOption[]>();

export async function fetchCountries(fetcher: typeof fetch = fetch): Promise<CountryOption[]> {
  if (cachedCountries) return cachedCountries;
  if (inflightCountries) return inflightCountries;

  inflightCountries = (async () => {
    try {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
      const timer = controller ? setTimeout(() => controller.abort(), 3000) : undefined;
      const res = await fetcher(`${API_BASE_URL}/api/public/geo/countries`, {
        signal: controller?.signal,
      });
      if (timer) clearTimeout(timer);
      if (res.ok) {
        const json = await res.json();
        if (Array.isArray(json?.countries) && json.countries.length > 0) {
          cachedCountries = json.countries as CountryOption[];
          return cachedCountries;
        }
      }
    } catch {
      // Fallback gracefully offline
    }
    return FALLBACK_COUNTRIES;
  })();

  try {
    return await inflightCountries;
  } finally {
    inflightCountries = null;
  }
}

export function useCountries(): CountryOption[] {
  const [countries, setCountries] = useState<CountryOption[]>(
    () => cachedCountries || FALLBACK_COUNTRIES
  );

  useEffect(() => {
    let active = true;
    void fetchCountries().then((list) => {
      if (active) setCountries(list);
    });
    return () => {
      active = false;
    };
  }, []);

  return countries;
}

export function filterCountries(countries: readonly CountryOption[], query: string): CountryOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...countries];
  const starts: CountryOption[] = [];
  const contains: CountryOption[] = [];
  for (const c of countries) {
    const nameLower = c.name.toLowerCase();
    const codeLower = c.isoCode.toLowerCase();
    if (codeLower === q || nameLower.startsWith(q)) {
      starts.push(c);
    } else if (nameLower.includes(q) || codeLower.includes(q)) {
      contains.push(c);
    }
  }
  return [...starts, ...contains];
}

export async function fetchAdminRegions(
  countryCode: string,
  fetcher: typeof fetch = fetch
): Promise<AdminRegionOption[]> {
  const cleanCode = countryCode.trim().toUpperCase();
  if (!cleanCode) return [];
  if (regionsCache.has(cleanCode)) {
    return regionsCache.get(cleanCode)!;
  }

  try {
    const res = await fetcher(
      `${API_BASE_URL}/api/public/geo/regions?countryCode=${encodeURIComponent(cleanCode)}&limit=200`
    );
    if (res.ok) {
      const json = await res.json();
      if (Array.isArray(json?.regions)) {
        const list = json.regions as AdminRegionOption[];
        regionsCache.set(cleanCode, list);
        return list;
      }
    }
  } catch {
    // Geo suggestions are purely optional offline
  }
  return [];
}

export async function fetchCitySuggestions(params: {
  countryCode: string;
  regionNames?: string[];
  query?: string;
  page?: number;
  limit?: number;
  fetcher?: typeof fetch;
}): Promise<{ cities: CitySuggestionOption[]; total: number; hasMore: boolean }> {
  const cleanCode = params.countryCode.trim().toUpperCase();
  if (!cleanCode) return { cities: [], total: 0, hasMore: false };

  const fetcher = params.fetcher || fetch;
  const qs = new URLSearchParams();
  qs.set('countryCode', cleanCode);
  if (params.regionNames?.length) {
    qs.set('regionNames', params.regionNames.join(','));
  }
  if (params.query?.trim()) {
    qs.set('q', params.query.trim());
  }
  qs.set('page', String(params.page || 1));
  qs.set('limit', String(params.limit || 20));

  try {
    const res = await fetcher(`${API_BASE_URL}/api/public/geo/cities?${qs.toString()}`);
    if (res.ok) {
      const json = await res.json();
      if (Array.isArray(json?.cities)) {
        return {
          cities: json.cities as CitySuggestionOption[],
          total: Number(json.total) || json.cities.length,
          hasMore: Boolean(json.hasMore),
        };
      }
    }
  } catch {
    // Graceful empty suggestions when offline
  }
  return { cities: [], total: 0, hasMore: false };
}
