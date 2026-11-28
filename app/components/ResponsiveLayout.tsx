import React from 'react';
import { View, StyleProp, ViewStyle } from 'react-native';
import { SafeAreaView as SafeContextView, Edge } from 'react-native-safe-area-context';
import { useResponsiveLayout } from '../utils/responsive';

interface SafeScreenProps {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  edges?: readonly Edge[];
}

/**
 * Cross-platform SafeAreaView powered by react-native-safe-area-context so notch,
 * Dynamic Island, Android status bars, and bottom gesture navigation bars never clip UI.
 */
export function SafeScreen({
  children,
  style,
  edges = ['top', 'left', 'right'],
}: SafeScreenProps) {
  return (
    <SafeContextView edges={edges} style={[{ flex: 1, backgroundColor: '#F0F4FF' }, style]}>
      {children}
    </SafeContextView>
  );
}

interface ResponsiveContainerProps {
  children: React.ReactNode;
  variant?: 'auth' | 'form' | 'dashboard' | 'full';
  padded?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * Centers content cleanly on tablets & desktop web within Figma max-width bounds
 * while applying 12px/16px/24px/32px responsive horizontal margins on all devices.
 */
export function ResponsiveContainer({
  children,
  variant = 'dashboard',
  padded = true,
  style,
}: ResponsiveContainerProps) {
  const layout = useResponsiveLayout();
  const maxWidth =
    variant === 'auth'
      ? 520
      : variant === 'form'
      ? layout.formMaxWidth
      : variant === 'dashboard'
      ? layout.dashboardMaxWidth
      : undefined;

  return (
    <View
      style={[
        {
          width: '100%',
          alignSelf: 'center',
          ...(maxWidth ? { maxWidth } : {}),
          ...(padded ? { paddingHorizontal: layout.horizontalPadding } : {}),
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}
