import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { COPY } from '../constants/copy';
import { useAppTheme } from '../constants/theme';
import { useAuthStore } from '../store/auth';
import { useVerificationResend } from '../hooks/useVerificationResend';
import { FieldError } from './FieldError';
import { KeyboardSafeView } from './KeyboardSafeView';

interface EmailVerificationModalProps {
  visible: boolean;
  onClose: () => void;
  onVerified?: () => void;
  contextSubtitle?: string | null;
}

export function EmailVerificationModal({
  visible,
  onClose,
  onVerified,
  contextSubtitle,
}: EmailVerificationModalProps) {
  const theme = useAppTheme();
  const userEmail = useAuthStore((s) => s.user?.email);
  const devVerificationCode = useAuthStore((s) => s.devVerificationCode);
  const verifyEmailCode = useAuthStore((s) => s.verifyEmailCode);
  const {
    resending,
    cooldownSeconds,
    notice: resendNotice,
    handleResend: handleResendShared,
    clearNotice: clearResendNotice,
  } = useVerificationResend();

  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (visible) {
      setCode('');
      setError(null);
      clearResendNotice();
    }
  }, [visible, clearResendNotice]);

  const handleConfirm = async () => {
    const cleaned = code.replace(/\D/g, '');
    if (cleaned.length !== 6) {
      setError(COPY.emailVerification.invalidCodeError);
      return;
    }

    setError(null);
    clearResendNotice();
    setSubmitting(true);
    try {
      await verifyEmailCode(cleaned);
      onClose();
      onVerified?.();
    } catch (err: any) {
      setError(err?.message || COPY.emailVerification.invalidCodeError);
    } finally {
      setSubmitting(false);
    }
  };

  const handleResend = async () => {
    setError(null);
    await handleResendShared();
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <KeyboardSafeView style={styles.backdrop}>
        <Pressable style={styles.overlayTouch} onPress={onClose} />
        <View
          style={[
            styles.card,
            { backgroundColor: theme.surface, borderColor: theme.border },
          ]}
        >
          <View style={styles.headerRow}>
            <View style={[styles.iconTile, { backgroundColor: theme.iconTileBg, borderColor: theme.iconTileBorder }]}>
              <Ionicons name="shield-checkmark-outline" size={22} color={theme.iconTileColor} />
            </View>
            <TouchableOpacity
              style={styles.closeIconBtn}
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel={COPY.emailVerification.closeBtn}
            >
              <Ionicons name="close" size={22} color={theme.textSecondary} />
            </TouchableOpacity>
          </View>

          <Text style={[styles.title, { color: theme.textPrimary }]}>
            {COPY.emailVerification.modalTitle}
          </Text>
          <Text style={[styles.subtitle, { color: theme.textSecondary }]}>
            {contextSubtitle || COPY.emailVerification.modalSubtitle(userEmail)}
          </Text>

          {devVerificationCode ? (
            <TouchableOpacity
              style={[
                styles.devBanner,
                { backgroundColor: theme.badgeBg, borderColor: theme.badgeBorder },
              ]}
              onPress={() => {
                setCode(devVerificationCode);
                setError(null);
              }}
              accessibilityRole="button"
            >
              <Text style={[styles.devBannerText, { color: theme.badgeText }]}>
                {COPY.emailVerification.devHintLabel}: {devVerificationCode} · {COPY.emailVerification.tapToFill}
              </Text>
            </TouchableOpacity>
          ) : null}

          <Text style={[styles.fieldLabel, { color: theme.textPrimary }]}>
            {COPY.emailVerification.codeLabel}
          </Text>
          <TextInput
            style={[
              styles.codeInput,
              {
                backgroundColor: theme.surfaceElevated,
                borderColor: error ? theme.danger : theme.border,
                color: theme.textPrimary,
              },
            ]}
            value={code}
            onChangeText={(text) => {
              setCode(text.replace(/[^0-9]/g, '').slice(0, 6));
              if (error) setError(null);
            }}
            placeholder={COPY.emailVerification.codePlaceholder}
            placeholderTextColor={theme.textSecondary}
            keyboardType="number-pad"
            maxLength={6}
            textAlign="center"
            autoFocus
          />

          <FieldError message={error} />

          {resendNotice ? (
            <Text
              style={[
                styles.noticeText,
                {
                  color:
                    resendNotice.type === 'error'
                      ? theme.warningText
                      : theme.brandBlueInteractiveText,
                },
              ]}
            >
              {resendNotice.text}
            </Text>
          ) : null}

          <TouchableOpacity
            style={[
              styles.submitBtn,
              { backgroundColor: theme.brandBlue },
              submitting && { opacity: 0.7 },
            ]}
            onPress={() => void handleConfirm()}
            disabled={submitting}
            accessibilityRole="button"
          >
            {submitting ? (
              <ActivityIndicator size="small" color={theme.textInverse} />
            ) : (
              <Text style={[styles.submitBtnText, { color: theme.textInverse }]}>
                {COPY.emailVerification.submitBtn}
              </Text>
            )}
          </TouchableOpacity>

          <View style={styles.footerActions}>
            <TouchableOpacity
              style={[styles.textBtn, (resending || cooldownSeconds > 0) && { opacity: 0.65 }]}
              onPress={() => void handleResend()}
              disabled={resending || cooldownSeconds > 0}
              accessibilityRole="button"
            >
              <Text
                style={[
                  styles.linkText,
                  {
                    color:
                      cooldownSeconds > 0
                        ? theme.textSecondary
                        : theme.brandBlueInteractiveText,
                  },
                ]}
              >
                {resending
                  ? COPY.emailVerification.resendingLabel
                  : cooldownSeconds > 0
                    ? `Resend in ${cooldownSeconds}s`
                    : COPY.emailVerification.resendBtn}
              </Text>
            </TouchableOpacity>

            <TouchableOpacity style={styles.textBtn} onPress={onClose} accessibilityRole="button">
              <Text style={[styles.laterText, { color: theme.textSecondary }]}>
                {COPY.emailVerification.closeBtn}
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </KeyboardSafeView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.55)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  overlayTouch: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  card: {
    width: '100%',
    maxWidth: 420,
    borderRadius: 20,
    borderWidth: 1,
    padding: 20,
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 14,
  },
  iconTile: {
    width: 44,
    height: 44,
    borderRadius: 12,
    borderWidth: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  closeIconBtn: {
    minWidth: 44,
    minHeight: 44,
    justifyContent: 'center',
    alignItems: 'center',
  },
  title: {
    fontSize: 20,
    fontWeight: '700',
  },
  subtitle: {
    fontSize: 13.5,
    lineHeight: 20,
    marginTop: 4,
    marginBottom: 14,
  },
  devBanner: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginBottom: 14,
  },
  devBannerText: {
    fontSize: 12.5,
    fontWeight: '600',
    textAlign: 'center',
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 6,
  },
  codeInput: {
    minHeight: 52,
    borderRadius: 12,
    borderWidth: 1.5,
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: 6,
    paddingHorizontal: 14,
  },
  noticeText: {
    fontSize: 12.5,
    fontWeight: '600',
    marginTop: 8,
  },
  submitBtn: {
    minHeight: 48,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 14,
  },
  submitBtnText: {
    fontSize: 15,
    fontWeight: '700',
  },
  footerActions: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 10,
  },
  textBtn: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  linkText: {
    fontSize: 13,
    fontWeight: '700',
  },
  laterText: {
    fontSize: 13,
    fontWeight: '600',
  },
});
