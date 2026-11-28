import { Country, State, City } from 'country-state-city';

export interface CountryRecord {
  isoCode: string;
  name: string;
  flag?: string;
}

export interface AdminRegionRecord {
  code: string;
  name: string;
  countryCode: string;
}

export interface CitySuggestionRecord {
  name: string;
  regionCode: string;
  regionName?: string;
  countryCode: string;
}

interface CachedCityRow {
  name: string;
  nameLower: string;
  regionCode: string;
  regionName?: string;
  countryCode: string;
}

let cachedCountries: CountryRecord[] | null = null;
const countryByCode = new Map<string, CountryRecord>();
const regionsByCountryCache = new Map<string, AdminRegionRecord[]>();
const regionNameLookupCache = new Map<string, Map<string, string>>();
const citiesByCountryCache = new Map<string, CachedCityRow[]>();

function ensureCountriesLoaded(): CountryRecord[] {
  if (cachedCountries) return cachedCountries;

  const list = Country.getAllCountries()
    .map((c) => ({
      isoCode: String(c.isoCode || '').trim().toUpperCase(),
      name: String(c.name || '').trim(),
      flag: c.flag || undefined,
    }))
    .filter((c) => c.isoCode.length === 2 && Boolean(c.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const item of list) {
    countryByCode.set(item.isoCode, item);
  }
  cachedCountries = list;
  return cachedCountries;
}

export function normalizeCountryCode(raw?: string | null): string | null {
  if (!raw) return null;
  const clean = raw.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(clean)) return null;
  return clean;
}

export function resolveCountry(rawCode?: string | null): CountryRecord | null {
  ensureCountriesLoaded();
  const code = normalizeCountryCode(rawCode);
  if (!code) return null;
  return countryByCode.get(code) || null;
}

export function searchCountries(query?: string): { countries: CountryRecord[]; total: number } {
  const all = ensureCountriesLoaded();
  const q = (query || '').trim().toLowerCase();
  if (!q) {
    return { countries: all, total: all.length };
  }

  const starts: CountryRecord[] = [];
  const contains: CountryRecord[] = [];
  for (const item of all) {
    const nameLower = item.name.toLowerCase();
    const codeLower = item.isoCode.toLowerCase();
    if (codeLower === q || nameLower.startsWith(q)) {
      starts.push(item);
    } else if (nameLower.includes(q) || codeLower.includes(q)) {
      contains.push(item);
    }
  }
  const combined = [...starts, ...contains];
  return { countries: combined, total: combined.length };
}

function getOrLoadRegions(countryCode: string): AdminRegionRecord[] {
  const existing = regionsByCountryCache.get(countryCode);
  if (existing) return existing;

  const rawRegions = State.getStatesOfCountry(countryCode) || [];
  const regions: AdminRegionRecord[] = rawRegions
    .map((s) => ({
      code: String(s.isoCode || '').trim(),
      name: String(s.name || '').trim(),
      countryCode,
    }))
    .filter((r) => Boolean(r.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  const nameMap = new Map<string, string>();
  for (const r of regions) {
    if (r.code) nameMap.set(r.code.toUpperCase(), r.name);
  }
  regionsByCountryCache.set(countryCode, regions);
  regionNameLookupCache.set(countryCode, nameMap);
  return regions;
}

export function searchRegions(params: {
  countryCode: string;
  query?: string;
  page?: number;
  limit?: number;
}): {
  countryCode: string;
  regions: AdminRegionRecord[];
  total: number;
  page: number;
  limit: number;
  hasMore: boolean;
} | null {
  const country = resolveCountry(params.countryCode);
  if (!country) return null;

  const allRegions = getOrLoadRegions(country.isoCode);
  const q = (params.query || '').trim().toLowerCase();
  const filtered = q
    ? [
        ...allRegions.filter((r) => r.name.toLowerCase().startsWith(q) || r.code.toLowerCase() === q),
        ...allRegions.filter(
          (r) =>
            !r.name.toLowerCase().startsWith(q) &&
            r.code.toLowerCase() !== q &&
            (r.name.toLowerCase().includes(q) || r.code.toLowerCase().includes(q))
        ),
      ]
    : allRegions;

  const limit = Math.min(200, Math.max(1, Number(params.limit) || 100));
  const page = Math.max(1, Number(params.page) || 1);
  const offset = (page - 1) * limit;
  const sliced = filtered.slice(offset, offset + limit);

  return {
    countryCode: country.isoCode,
    regions: sliced,
    total: filtered.length,
    page,
    limit,
    hasMore: offset + sliced.length < filtered.length,
  };
}

function getOrLoadCountryCities(countryCode: string): CachedCityRow[] {
  const existing = citiesByCountryCache.get(countryCode);
  if (existing) return existing;

  // Ensure region lookup is populated for this country only (never calls getAllCities)
  getOrLoadRegions(countryCode);
  const regionMap = regionNameLookupCache.get(countryCode) || new Map<string, string>();
  const rawCities = City.getCitiesOfCountry(countryCode) || [];

  const dedup = new Set<string>();
  const rows: CachedCityRow[] = [];
  for (const c of rawCities) {
    const cleanName = String(c.name || '').trim();
    if (!cleanName) continue;
    const regionCode = String(c.stateCode || '').trim();
    const dedupKey = `${cleanName.toLowerCase()}::${regionCode.toUpperCase()}`;
    if (dedup.has(dedupKey)) continue;
    dedup.add(dedupKey);
    rows.push({
      name: cleanName,
      nameLower: cleanName.toLowerCase(),
      regionCode,
      regionName: regionCode ? regionMap.get(regionCode.toUpperCase()) : undefined,
      countryCode,
    });
  }

  rows.sort((a, b) => a.name.localeCompare(b.name));
  citiesByCountryCache.set(countryCode, rows);
  return rows;
}

export function searchCities(params: {
  countryCode: string;
  regionCodes?: string[];
  regionNames?: string[];
  query?: string;
  page?: number;
  limit?: number;
}): {
  countryCode: string;
  cities: CitySuggestionRecord[];
  total: number;
  page: number;
  limit: number;
  hasMore: boolean;
} | null {
  const country = resolveCountry(params.countryCode);
  if (!country) return null;

  const allCities = getOrLoadCountryCities(country.isoCode);
  const regions = getOrLoadRegions(country.isoCode);

  // Resolve optional regionCodes and/or regionNames into matched region codes
  const targetCodes = new Set<string>();
  for (const rawCode of params.regionCodes || []) {
    const clean = rawCode.trim().toUpperCase();
    if (clean) targetCodes.add(clean);
  }
  for (const rawName of params.regionNames || []) {
    const cleanLower = rawName.trim().toLowerCase();
    if (!cleanLower) continue;
    const matched = regions.find(
      (r) => r.name.toLowerCase() === cleanLower || r.code.toLowerCase() === cleanLower
    );
    if (matched?.code) {
      targetCodes.add(matched.code.toUpperCase());
    }
  }

  let scoped = allCities;
  if (targetCodes.size > 0) {
    const inTarget = allCities.filter((c) => c.regionCode && targetCodes.has(c.regionCode.toUpperCase()));
    if (inTarget.length > 0) {
      scoped = inTarget;
    }
  }

  const q = (params.query || '').trim().toLowerCase();
  let filtered: CachedCityRow[];
  if (q) {
    const starts: CachedCityRow[] = [];
    const contains: CachedCityRow[] = [];
    for (const row of scoped) {
      if (row.nameLower.startsWith(q)) {
        starts.push(row);
      } else if (row.nameLower.includes(q)) {
        contains.push(row);
      }
    }
    filtered = [...starts, ...contains];
  } else {
    filtered = scoped;
  }

  const limit = Math.min(100, Math.max(1, Number(params.limit) || 25));
  const page = Math.max(1, Number(params.page) || 1);
  const offset = (page - 1) * limit;
  const sliced = filtered.slice(offset, offset + limit).map((row) => ({
    name: row.name,
    regionCode: row.regionCode,
    ...(row.regionName ? { regionName: row.regionName } : {}),
    countryCode: row.countryCode,
  }));

  return {
    countryCode: country.isoCode,
    cities: sliced,
    total: filtered.length,
    page,
    limit,
    hasMore: offset + sliced.length < filtered.length,
  };
}
