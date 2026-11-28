export interface SeedTeamPreset {
  id: string;
  name: string;
  inviteCode: string;
  departments: { id: string; orgId: string; name: string; archived: boolean; sortOrder: number }[];
}

export const SEED_TEAM_PRESETS: SeedTeamPreset[] = [
  {
    id: 'team-st-jude-101',
    name: 'St. Jude General Hospital',
    inviteCode: 'ROTA-STJUDE-ER',
    departments: [
      { id: 'dept-1', orgId: 'team-st-jude-101', name: 'Intensive Care Unit (ICU)', archived: false, sortOrder: 0 },
      { id: 'dept-2', orgId: 'team-st-jude-101', name: 'Emergency Department', archived: false, sortOrder: 1 },
    ],
  },
  {
    id: 'team-northgate-retail-202',
    name: 'Northgate Retail Co.',
    inviteCode: 'ROTA-NORTHGATE-01',
    departments: [
      { id: 'dept-ng-1', orgId: 'team-northgate-retail-202', name: 'Front of House', archived: false, sortOrder: 0 },
      { id: 'dept-ng-2', orgId: 'team-northgate-retail-202', name: 'Warehouse', archived: false, sortOrder: 1 },
    ],
  },
];

export function findSeedPresetByInviteCode(code: string): SeedTeamPreset | undefined {
  const norm = code.trim().toUpperCase();
  return SEED_TEAM_PRESETS.find((t) => t.inviteCode.toUpperCase() === norm);
}

export function getSeedPresetById(teamId: string): SeedTeamPreset | undefined {
  return SEED_TEAM_PRESETS.find((t) => t.id === teamId);
}
