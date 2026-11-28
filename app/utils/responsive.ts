import { useWindowDimensions } from 'react-native';

/**
 * Responsive breakpoints aligned with Figma Community mobile-first design systems:
 * - Compact Phone: < 360px  (4-col stretch grid, 12px margins/gutters)
 * - Standard Phone: 360–599px (4-col stretch grid, 16px margins/gutters, 8pt rhythm)
 * - Tablet: 600–1023px      (8-col stretch grid, 24px margins, centered frames / 2-col cards)
 * - Desktop / Web: >= 1024px (12-col stretch grid, 32px margins, max-width workspace)
 */
export type DeviceBreakpoint = 'compact' | 'mobile' | 'tablet' | 'desktop';

export interface ResponsiveMetrics {
  width: number;
  height: number;
  breakpoint: DeviceBreakpoint;
  isCompactPhone: boolean;
  isMobile: boolean;
  isShortScreen: boolean;
  isTablet: boolean;
  isDesktop: boolean;
  isTabletOrDesktop: boolean;
  gridColumns: 4 | 8 | 12;
  /** Figma layout grid outer margin (12 on compact, 16 on phone, 24 on tablet, 32 on desktop) */
  horizontalPadding: number;
  /** Figma layout grid gutter between cards/columns */
  gutter: number;
  /** Recommended card inner padding */
  cardPadding: number;
  /** Suggested max-width for centered forms / auth / onboarding */
  formMaxWidth: number;
  /** Suggested max-width for dashboards / lists */
  dashboardMaxWidth: number;
  /** Suggested max-width for modals / bottom sheets */
  modalMaxWidth: number;
  /** Adaptive multi-column count for card grids */
  cardColumns: 1 | 2 | 3;
  /** Minimum recommended interactive target height (Figma/Material/HIG 44-48pt) */
  touchTargetMinHeight: number;
  /** Responsive typography helper keeping readability across small and large viewports */
  scaleFont: (baseSize: number) => number;
}

export function getResponsiveMetrics(width: number, height: number): ResponsiveMetrics {
  const safeWidth = Math.max(280, width || 375);
  const safeHeight = Math.max(480, height || 812);

  let breakpoint: DeviceBreakpoint = 'mobile';
  if (safeWidth < 360) {
    breakpoint = 'compact';
  } else if (safeWidth < 600) {
    breakpoint = 'mobile';
  } else if (safeWidth < 1024) {
    breakpoint = 'tablet';
  } else {
    breakpoint = 'desktop';
  }

  const isCompactPhone = breakpoint === 'compact';
  const isMobile = breakpoint === 'compact' || breakpoint === 'mobile';
  const isShortScreen = safeHeight < 700;
  const isTablet = breakpoint === 'tablet';
  const isDesktop = breakpoint === 'desktop';
  const isTabletOrDesktop = isTablet || isDesktop;

  const gridColumns: 4 | 8 | 12 = isDesktop ? 12 : isTablet ? 8 : 4;
  const horizontalPadding = isCompactPhone ? 12 : isMobile ? 16 : isTablet ? 24 : 32;
  const gutter = isCompactPhone ? 12 : isMobile ? 16 : isTablet ? 20 : 24;
  const cardPadding = isCompactPhone ? 14 : isMobile ? 16 : 20;

  const cardColumns: 1 | 2 | 3 = safeWidth >= 1024 ? 3 : safeWidth >= 640 ? 2 : 1;

  const scaleFont = (baseSize: number) => {
    if (isCompactPhone) return Math.max(11, Math.round(baseSize * 0.92));
    if (isDesktop && baseSize >= 22) return Math.round(baseSize * 1.05);
    return baseSize;
  };

  return {
    width: safeWidth,
    height: safeHeight,
    breakpoint,
    isCompactPhone,
    isMobile,
    isShortScreen,
    isTablet,
    isDesktop,
    isTabletOrDesktop,
    gridColumns,
    horizontalPadding,
    gutter,
    cardPadding,
    formMaxWidth: isDesktop ? 560 : 620,
    dashboardMaxWidth: isDesktop ? 980 : 820,
    modalMaxWidth: isTabletOrDesktop ? 520 : safeWidth - horizontalPadding * 2,
    cardColumns,
    touchTargetMinHeight: 44,
    scaleFont,
  };
}

/**
 * Reactive hook returning current device metrics on mount, rotation, resize, or web viewport changes.
 */
export function useResponsiveLayout(): ResponsiveMetrics {
  const { width, height } = useWindowDimensions();
  return getResponsiveMetrics(width, height);
}
