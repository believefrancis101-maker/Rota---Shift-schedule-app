import React from 'react';
import { KeyboardAvoidingView, Platform, StyleProp, ViewStyle } from 'react-native';

interface KeyboardSafeViewProps {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
}

/**
 * Shared keyboard-avoiding wrapper configured for both iOS (`padding`)
 * and Android Expo Go / Edge-to-Edge (`height`) so focused inputs never hide under the keyboard.
 */
export function KeyboardSafeView({ children, style }: KeyboardSafeViewProps) {
  return (
    <KeyboardAvoidingView
      style={[{ flex: 1 }, style]}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      keyboardVerticalOffset={Platform.OS === 'ios' ? 16 : 24}
    >
      {children}
    </KeyboardAvoidingView>
  );
}
