import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  resolveMailProvider,
  sendTransactionalEmail,
  sendMagicLinkEmail,
  sendTeamInviteEmail,
} from '../src/modules/notifications/mailer';
import { createMagicLink } from '../src/modules/auth/authService';

const { sendMailMock, createTransportMock } = vi.hoisted(() => {
  const sendMailMock = vi.fn(async () => ({ messageId: 'smtp-msg-99' }));
  const createTransportMock = vi.fn(() => ({ sendMail: sendMailMock }));
  return { sendMailMock, createTransportMock };
});

vi.mock('nodemailer', () => ({
  default: { createTransport: createTransportMock },
  createTransport: createTransportMock,
}));

describe('Unified Mailer & Magic Link OTP Dispatch', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sendMailMock.mockClear();
    createTransportMock.mockClear();
  });

  it('Resolves provider priority: RESEND -> SMTP -> DEV_PREVIEW and honors MAIL_PROVIDER override', () => {
    expect(resolveMailProvider({} as NodeJS.ProcessEnv)).toBe('DEV_PREVIEW');
    expect(resolveMailProvider({ SMTP_HOST: 'smtp.example.com' } as NodeJS.ProcessEnv)).toBe('SMTP');
    expect(
      resolveMailProvider({
        RESEND_API_KEY: 're_test_123',
        SMTP_HOST: 'smtp.example.com',
      } as NodeJS.ProcessEnv)
    ).toBe('RESEND');
    expect(
      resolveMailProvider({
        MAIL_PROVIDER: 'smtp',
        RESEND_API_KEY: 're_test_123',
        SMTP_HOST: 'smtp.example.com',
      } as NodeJS.ProcessEnv)
    ).toBe('SMTP');
  });

  it('Falls back cleanly to DEV_PREVIEW when no provider credentials are set', async () => {
    const res = await sendTransactionalEmail(
      {
        to: 'nurse@hospital.org',
        subject: 'Hello',
        html: '<p>Test</p>',
        text: 'Test',
      },
      {} as NodeJS.ProcessEnv
    );

    expect(res.success).toBe(true);
    expect(res.provider).toBe('DEV_PREVIEW');
    expect(res.previewOnly).toBe(true);
  });

  it('Dispatches via Resend HTTPS API when RESEND_API_KEY is configured', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ id: 'resend-id-001' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await sendTransactionalEmail(
      {
        to: 'doctor@hospital.org',
        subject: 'Sign in',
        html: '<b>Code</b>',
        text: 'Code',
      },
      {
        RESEND_API_KEY: 're_live_mock',
        EMAIL_FROM: 'Rota <auth@rota.app>',
      } as NodeJS.ProcessEnv
    );

    expect(res.success).toBe(true);
    expect(res.provider).toBe('RESEND');
    expect(res.previewOnly).toBe(false);
    expect(res.messageId).toBe('resend-id-001');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.resend.com/emails',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('Dispatches via SMTP (nodemailer) when SMTP_HOST is set without Resend', async () => {
    const res = await sendTransactionalEmail(
      {
        to: 'admin@clinic.org',
        subject: 'Invite',
        html: '<p>Join</p>',
        text: 'Join',
      },
      {
        SMTP_HOST: 'smtp.mailtrap.io',
        SMTP_PORT: '587',
        SMTP_USER: 'user',
        SMTP_PASS: 'pass',
      } as NodeJS.ProcessEnv
    );

    expect(res.success).toBe(true);
    expect(res.provider).toBe('SMTP');
    expect(res.previewOnly).toBe(false);
    expect(res.messageId).toBe('smtp-msg-99');
    expect(createTransportMock).toHaveBeenCalledTimes(1);
    expect(sendMailMock).toHaveBeenCalledTimes(1);
  });

  it('Falls back from Resend to SMTP when Resend returns HTTP error and SMTP is configured', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 503,
      text: async () => 'upstream error',
    }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await sendTransactionalEmail(
      {
        to: 'lead@clinic.org',
        subject: 'Magic Link',
        html: '<p>Link</p>',
        text: 'Link',
      },
      {
        RESEND_API_KEY: 're_bad_or_down',
        SMTP_HOST: 'smtp.backup.org',
        SMTP_USER: 'u',
        SMTP_PASS: 'p',
      } as NodeJS.ProcessEnv
    );

    expect(res.provider).toBe('SMTP');
    expect(sendMailMock).toHaveBeenCalledTimes(1);
  });

  it('createMagicLink creates 6-digit OTP + SHA-256 hashes and sendMagicLinkEmail / sendTeamInviteEmail work cleanly', async () => {
    const magic = createMagicLink('ada@hospital.org');
    expect(magic.otpCode).toMatch(/^\d{6}$/);
    expect(magic.otpHash).toHaveLength(64);
    expect(magic.tokenHash).toHaveLength(64);

    const magicRes = await sendMagicLinkEmail({
      to: 'ada@hospital.org',
      openUrl: 'http://localhost:4000/api/auth/magic-link/open?token=abc',
      otpCode: magic.otpCode,
    });
    expect(magicRes.success).toBe(true);

    const inviteRes = await sendTeamInviteEmail({
      to: 'ada@hospital.org',
      inviteeName: 'Ada Obi',
      companyName: 'St. Jude Hospital',
      role: 'STAFF',
      skillArea: 'Ward Nurse',
      inviteUrl: 'https://api.rota.work/api/invites/open?token=xyz',
      inviteCode: 'ROTA-STJUDE-ER',
    });
    expect(inviteRes.success).toBe(true);
  });

  it('Uses smtpUser as SMTP from fallback instead of onboarding@resend.dev', async () => {
    await sendTransactionalEmail(
      {
        to: 'staff@company.org',
        subject: 'Join Team',
        html: '<p>Tap to join</p>',
        text: 'Tap to join',
      },
      {
        MAIL_PROVIDER: 'smtp',
        RESEND_API_KEY: 're_sandbox_only',
        EMAIL_FROM: 'Rota Scheduling <onboarding@resend.dev>',
        SMTP_HOST: 'smtp.gmail.com',
        SMTP_PORT: '465',
        SMTP_SECURE: 'true',
        SMTP_USER: 'ops@yourcompany.com',
        SMTP_PASS: 'app-password',
      } as NodeJS.ProcessEnv
    );

    expect(sendMailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        from: 'Rota Scheduling <ops@yourcompany.com>',
        to: 'staff@company.org',
      })
    );
  });
});
