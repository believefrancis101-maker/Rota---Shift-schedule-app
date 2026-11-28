import fs from 'fs';
import path from 'path';

export interface IndustryTemplateSuggestion {
  name: string;
  startTime: string;
  endTime: string;
}

export interface IndustryPreset {
  key: string;
  label: string;
  icon: string;
  keywords: string[];
  defaultTerminology: {
    singular: string;
    plural: string;
  };
  suggestedDepartments: string[];
  suggestedRoles: string[];
  suggestedTemplates: IndustryTemplateSuggestion[];
}

function loadPresetsFromSeeds(): IndustryPreset[] {
  const candidates = [
    path.resolve(__dirname, '../../../seeds/industryPresets.json'),
    path.resolve(process.cwd(), 'seeds/industryPresets.json'),
  ];
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed as IndustryPreset[];
      }
    }
  }
  return [];
}

export const INDUSTRY_PRESETS: IndustryPreset[] = loadPresetsFromSeeds();

export function normalizeIndustryKey(key?: string | null): string {
  const clean = (key || '').trim().toLowerCase();
  if (!clean) return 'other';
  return INDUSTRY_PRESETS.some((p) => p.key === clean) ? clean : 'other';
}

export function inferIndustryFromName(
  orgName: string,
  presets: readonly IndustryPreset[] = INDUSTRY_PRESETS
): string | null {
  const normalized = orgName.toLowerCase();
  if (!normalized.trim()) return null;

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
