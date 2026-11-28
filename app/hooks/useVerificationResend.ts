import { useCallback, useEffect, useMemo, useState } from 'react';
import { COPY } from '../constants/copy';
import { useAuthStore } from '../store/auth';

export type ResendBannerNotice = {
  type: 'success' | 'error';
  text: string;
} | null;

type InternalNoticeState =
  | { kind: 'success' }
  | { kind: 'cooldown' }
  | { kind: 'error'; text: string }
  | null;

/**
 * Shared hook managing interactive email verification code resends and a
 * synchronized live countdown across Home banners, Profile, and the verify modal.
 */
export function useVerificationResend() {
  const emailVerified = useAuthStore((s) => s.user?.emailVerified);
  const cooldownUntil = useAuthStore((s) => s.verificationCooldownUntil);
  const sendEmailVerification = useAuthStore((s) => s.sendEmailVerification);

  const [resending, setResending] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [noticeState, setNoticeState] = useState<InternalNoticeState>(null);

  const cooldownSeconds = useMemo(() => {
    if (!cooldownUntil) return 0;
    return Math.max(0, Math.ceil((cooldownUntil - nowMs) / 1000));
  }, [cooldownUntil, nowMs]);

  useEffect(() => {
    if (!cooldownUntil || cooldownUntil <= Date.now()) {
      return;
    }
    setNowMs(Date.now());
    const interval = setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= cooldownUntil) {
        clearInterval(interval);
      }
    }, 250);
    return () => clearInterval(interval);
  }, [cooldownUntil]);

  useEffect(() => {
    if (emailVerified !== false) {
      setNoticeState(null);
    }
  }, [emailVerified]);

  useEffect(() => {
    if (noticeState?.kind === 'cooldown' && cooldownSeconds === 0) {
      setNoticeState(null);
    }
  }, [noticeState?.kind, cooldownSeconds]);

  const handleResend = useCallback(async () => {
    if (resending || cooldownSeconds > 0) return;
    setResending(true);
    try {
      await sendEmailVerification();
      setNowMs(Date.now());
      setNoticeState({ kind: 'success' });
    } catch (err: any) {
      setNowMs(Date.now());
      if (typeof err?.cooldownSeconds === 'number' && err.cooldownSeconds > 0) {
        setNoticeState({ kind: 'cooldown' });
      } else {
        setNoticeState({
          kind: 'error',
          text: err?.message || 'Could not resend code right now.',
        });
      }
    } finally {
      setResending(false);
    }
  }, [resending, cooldownSeconds, sendEmailVerification]);

  const notice: ResendBannerNotice = useMemo(() => {
    if (!noticeState) return null;
    if (noticeState.kind === 'success') {
      return {
        type: 'success',
        text:
          cooldownSeconds > 0
            ? `${COPY.emailVerification.sentSuccess} (${cooldownSeconds}s)`
            : COPY.emailVerification.sentSuccess,
      };
    }
    if (noticeState.kind === 'cooldown') {
      if (cooldownSeconds <= 0) return null;
      return {
        type: 'error',
        text: `Please wait ${cooldownSeconds}s before requesting another verification code.`,
      };
    }
    return { type: 'error', text: noticeState.text };
  }, [noticeState, cooldownSeconds]);

  const clearNotice = useCallback(() => setNoticeState(null), []);

  return {
    resending,
    cooldownSeconds,
    notice,
    handleResend,
    clearNotice,
  };
}
