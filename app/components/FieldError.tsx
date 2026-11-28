import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useAppTheme } from '../constants/theme';

/**
 * Inline validation error row rendered directly beneath an invalid input.
 */
export function FieldError({
  message,
  nativeID,
}: {
  message?: string | null;
  nativeID?: string;
}) {
  const theme = useAppTheme();
  if (!message) return null;
  return (
    <View
      nativeID={nativeID}
      accessibilityLiveRegion="polite"
      style={styles.fieldRow}
    >
      <Ionicons
        name="alert-circle"
        size={14}
        color={theme.danger}
        style={{ marginRight: 5 }}
        accessibilityElementsHidden
      />
      <Text style={[styles.fieldText, { color: theme.danger }]}>{message}</Text>
    </View>
  );
}

/**
 * Highlighted form-level validation or API error banner for immediate feedback across Web & Native.
 */
export function FormErrorBanner({ message }: { message?: string | null }) {
  const theme = useAppTheme();
  if (!message) return null;
  return (
    <View
      accessibilityLiveRegion="polite"
      style={[
        styles.bannerBox,
        {
          backgroundColor: theme.dangerBg,
          borderColor: theme.danger,
        },
      ]}
    >
      <Ionicons
        name="warning"
        size={16}
        color={theme.danger}
        style={{ marginRight: 8 }}
        accessibilityElementsHidden
      />
      <Text style={[styles.bannerText, { color: theme.danger }]}>{message}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  fieldRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 4,
    marginBottom: 4,
    paddingHorizontal: 2,
  },
  fieldText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 16,
  },
  bannerBox: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginBottom: 12,
  },
  bannerText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '700',
    lineHeight: 16,
  },
});
