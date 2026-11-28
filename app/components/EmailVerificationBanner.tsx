import React from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { COPY } from '../constants/copy';
import { useAppTheme } from '../constants/theme';

export type VerificationNotice =
  | string
  | {
      type: 'success' | 'error';
      text: string;
    }
  | null;

interface EmailVerificationBannerProps {
  email?: string;
  onVerifyPress: () => void;
  onResendPress: () => void;
  resending?: boolean;
  cooldownSeconds?: number;
  notice?: VerificationNotice;
}

export function EmailVerificationBanner({
  email,
  onVerifyPress,
  onResendPress,
  resending = false,
  cooldownSeconds = 0,
  notice,
}: EmailVerificationBannerProps) {
  const theme = useAppTheme();

  const resolvedNotice =
    typeof notice === 'string'
      ? { type: 'success' as const, text: notice }
      : notice;

  const isCoolingDown = cooldownSeconds > 0;
  const resendDisabled = resending || isCoolingDown;

  return (
    <View
      style={[
        styles.banner,
        {
          backgroundColor: theme.surface,
          borderColor: theme.brandBlue,
        },
      ]}
      accessibilityRole="alert"
    >
      <View style={styles.topRow}>
        <View style={[styles.iconWrap, { backgroundColor: theme.iconTileBg, borderColor: theme.iconTileBorder }]}>
          <Ionicons name="mail-unread-outline" size={18} color={theme.iconTileColor} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={[styles.title, { color: theme.textPrimary }]}>
            {COPY.emailVerification.bannerTitle}
          </Text>
          <Text style={[styles.subtitle, { color: theme.textSecondary }]}>
            {COPY.emailVerification.bannerSub(email)}
          </Text>
        </View>
      </View>

      {resolvedNotice ? (
        <View
          style={[
            styles.noticePill,
            {
              backgroundColor:
                resolvedNotice.type === 'error' ? theme.warningBg : theme.successBg,
            },
          ]}
        >
          <Ionicons
            name={resolvedNotice.type === 'error' ? 'time-outline' : 'checkmark-circle-outline'}
            size={15}
            color={resolvedNotice.type === 'error' ? theme.warningText : theme.successText}
          />
          <Text
            style={[
              styles.noticeText,
              {
                color: resolvedNotice.type === 'error' ? theme.warningText : theme.successText,
              },
            ]}
          >
            {resolvedNotice.text}
          </Text>
        </View>
      ) : null}

      <View style={styles.actionsRow}>
        <Pressable
          style={({ pressed, hovered }: any) => [
            styles.primaryBtn,
            { backgroundColor: theme.brandBlue, opacity: pressed ? 0.85 : hovered ? 0.94 : 1 },
            Platform.OS === 'web' && ({ cursor: 'pointer' } as any),
          ]}
          onPress={onVerifyPress}
          accessibilityRole="button"
          accessibilityLabel={COPY.emailVerification.verifyNowBtn}
        >
          <Text style={[styles.primaryBtnText, { color: theme.textInverse }]}>
            {COPY.emailVerification.verifyNowBtn}
          </Text>
        </Pressable>

        <Pressable
          style={({ pressed, hovered }: any) => [
            styles.secondaryBtn,
            {
              borderColor: isCoolingDown ? theme.borderStrong : theme.border,
              backgroundColor: hovered && !resendDisabled ? theme.accentBg : theme.surfaceElevated,
              opacity: resendDisabled ? 0.72 : pressed ? 0.8 : 1,
            },
            Platform.OS === 'web' && ({ cursor: resendDisabled ? 'not-allowed' : 'pointer' } as any),
          ]}
          onPress={onResendPress}
          disabled={resendDisabled}
          accessibilityRole="button"
          accessibilityLabel={
            isCoolingDown
              ? `Resend available in ${cooldownSeconds} seconds`
              : COPY.emailVerification.resendBtn
          }
          accessibilityState={{ disabled: resendDisabled, busy: resending }}
        >
          {resending ? (
            <View style={styles.btnInnerRow}>
              <ActivityIndicator size="small" color={theme.brandBlueInteractiveText} />
              <Text style={[styles.secondaryBtnText, { color: theme.brandBlueInteractiveText }]}>
                {COPY.emailVerification.resendingLabel}
              </Text>
            </View>
          ) : isCoolingDown ? (
            <View style={styles.btnInnerRow}>
              <Ionicons name="time-outline" size={14} color={theme.textSecondary} />
              <Text
                style={[
                  styles.secondaryBtnText,
                  styles.tabularText,
                  { color: theme.textSecondary },
                ]}
              >
                {`Resend in ${cooldownSeconds}s`}
              </Text>
            </View>
          ) : (
            <View style={styles.btnInnerRow}>
              <Ionicons name="refresh-outline" size={14} color={theme.brandBlueInteractiveText} />
              <Text style={[styles.secondaryBtnText, { color: theme.brandBlueInteractiveText }]}>
                {COPY.emailVerification.resendBtn}
              </Text>
            </View>
          )}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    borderWidth: 1.5,
    borderRadius: 16,
    padding: 14,
    marginBottom: 14,
    gap: 10,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  iconWrap: {
    width: 36,
    height: 36,
    borderRadius: 10,
    borderWidth: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  title: {
    fontSize: 14,
    fontWeight: '700',
  },
  subtitle: {
    fontSize: 12.5,
    lineHeight: 18,
    marginTop: 2,
  },
  noticePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  noticeText: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: '600',
    lineHeight: 17,
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  primaryBtn: {
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  primaryBtnText: {
    fontSize: 13,
    fontWeight: '700',
  },
  secondaryBtn: {
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 12,
    borderWidth: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  btnInnerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  secondaryBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  tabularText: {
    fontVariant: ['tabular-nums'],
  },
});
