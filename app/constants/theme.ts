import { useColorScheme } from 'react-native';

export interface AppTheme {
  isDark: boolean;
  brandBlue: string;
  brandBlueInteractiveText: string;
  bg: string;
  surface: string;
  surfaceMuted: string;
  surfaceElevated: string;
  divider: string;
  border: string;
  borderSelected: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  textInverse: string;
  borderStrong: string;
  cellEmptyBg: string;
  accentBg: string;
  accentBorder: string;
  accentText: string;
  success: string;
  successBg: string;
  successText: string;
  warning: string;
  warningBg: string;
  warningBorder: string;
  warningText: string;
  warningRing: string;
  badgeBg: string;
  badgeBorder: string;
  badgeText: string;
  iconTileBg: string;
  iconTileBorder: string;
  iconTileColor: string;
  radioBorder: string;
  focusRing: string;
  skeleton: string;
  danger: string;
  dangerBg: string;
  radius: number;
}

export const BRAND_BLUE = '#2563EB';

export const LIGHT_THEME: AppTheme = {
  isDark: false,
  brandBlue: BRAND_BLUE,
  brandBlueInteractiveText: '#1D4ED8',
  bg: '#F0F4FF',
  surface: '#FFFFFF',
  surfaceMuted: '#EFF6FF',
  surfaceElevated: '#F8FAFF',
  divider: '#E2E8F0',
  border: '#CBD5E1',
  borderStrong: '#94A3B8',
  borderSelected: BRAND_BLUE,
  textPrimary: '#0F172A',
  textSecondary: '#475569',
  textMuted: '#64748B',
  textInverse: '#FFFFFF',
  cellEmptyBg: '#F1F5F9',
  accentBg: '#EFF6FF',
  accentBorder: '#93C5FD',
  accentText: '#1D4ED8',
  success: '#16A34A',
  successBg: '#DCFCE7',
  successText: '#15803D',
  warning: '#D97706',
  warningBg: '#FEF3C7',
  warningBorder: '#F59E0B',
  warningText: '#92400E',
  warningRing: 'rgba(245, 158, 11, 0.5)',
  badgeBg: '#EFF6FF',
  badgeBorder: '#BFDBFE',
  badgeText: '#1E40AF',
  iconTileBg: '#EFF6FF',
  iconTileBorder: '#BFDBFE',
  iconTileColor: '#1D4ED8',
  radioBorder: '#94A3B8',
  focusRing: '#1D4ED8',
  skeleton: '#E2E8F0',
  danger: '#DC2626',
  dangerBg: '#FEF2F2',
  radius: 10,
};

export const DARK_THEME: AppTheme = {
  isDark: true,
  brandBlue: BRAND_BLUE,
  brandBlueInteractiveText: '#60A5FA',
  bg: '#0B1220',
  surface: '#151E2E',
  surfaceMuted: '#1E293B',
  surfaceElevated: '#1A2438',
  divider: '#334155',
  border: '#334155',
  borderStrong: '#475569',
  borderSelected: BRAND_BLUE,
  textPrimary: '#F8FAFC',
  textSecondary: '#CBD5E1',
  textMuted: '#94A3B8',
  textInverse: '#FFFFFF',
  cellEmptyBg: '#1E293B',
  accentBg: '#1E3A8A',
  accentBorder: '#3B82F6',
  accentText: '#DBEAFE',
  success: '#4ADE80',
  successBg: '#14532D',
  successText: '#BBF7D0',
  warning: '#FBBF24',
  warningBg: '#451A03',
  warningBorder: '#D97706',
  warningText: '#FDE68A',
  warningRing: 'rgba(251, 191, 36, 0.5)',
  badgeBg: '#1E3A8A',
  badgeBorder: '#3B82F6',
  badgeText: '#DBEAFE',
  iconTileBg: '#1E293B',
  iconTileBorder: '#334155',
  iconTileColor: '#93C5FD',
  radioBorder: '#64748B',
  focusRing: '#60A5FA',
  skeleton: '#334155',
  danger: '#F87171',
  dangerBg: '#3B171B',
  radius: 10,
};

export function useAppTheme(): AppTheme {
  const scheme = useColorScheme();
  return scheme === 'dark' ? DARK_THEME : LIGHT_THEME;
}
