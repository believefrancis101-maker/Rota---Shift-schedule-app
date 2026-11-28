import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { Server } from 'http';
import app from '../src/index';
import * as mailer from '../src/modules/notifications/mailer';

describe('Welcome, Verified Confirmation, Profile & Security Alert Emails Flow', () => {
  let server: Server;
  let baseUrl = '';

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it('renders welcome (informative+educating+marketing), verified confirmation, and security alert emails cleanly', async () => {
    const prevResend = process.env.RESEND_API_KEY;
    const prevSmtp = process.env.SMTP_HOST;
    delete process.env.RESEND_API_KEY;
    delete process.env.SMTP_HOST;

    const logs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: any[]) => {
      logs.push(args.map(String).join(' '));
    });

    try {
      const welcome = await mailer.sendWelcomeEmail({
        to: 'owner@example.test',
        name: 'Dr. Jackson Miller',
        orgName: 'Northstar Ops',
        role: 'OWNER',
        trialDays: 14,
        trialSeats: 40,
      });
      expect(welcome.success).toBe(true);
      expect(welcome.provider).toBe('DEV_PREVIEW');

      const verifyMail = await mailer.sendEmailVerificationMail({
        to: 'owner@example.test',
        otpCode: '123456',
      });
      expect(verifyMail.success).toBe(true);

      const verified = await mailer.sendEmailVerifiedConfirmationEmail({
        to: 'owner@example.test',
        name: 'Dr. Jackson Miller',
      });
      expect(verified.success).toBe(true);

      const alert = await mailer.sendSecurityAlertEmail({
        to: 'owner@example.test',
        name: 'Dr. Jackson Miller',
        actionTitle: 'Password changed',
        details: 'Your Rota account password was updated.',
        secureAccountUrl: 'http://localhost:4000/api/auth/security-alert/open?token=sample123',
      });
      expect(alert.success).toBe(true);

      const combinedLogs = logs.join('\n');
      expect(combinedLogs).not.toMatch(/informative/i);
      expect(combinedLogs).not.toMatch(/quick guide/i);
      expect(combinedLogs).not.toMatch(/billing/i);
      expect(combinedLogs).toContain('Hi Jackson,');
      expect(combinedLogs).not.toContain('Dr.!');
    } finally {
      logSpy.mockRestore();
      if (prevResend !== undefined) process.env.RESEND_API_KEY = prevResend;
      if (prevSmtp !== undefined) process.env.SMTP_HOST = prevSmtp;
    }
  });

  it('sends lifecycle mails and enforces current-password checks + session lock on account security actions', async () => {
    const spyWelcome = vi.spyOn(mailer, 'sendWelcomeEmail').mockResolvedValue({
      success: true,
      provider: 'DEV_PREVIEW',
      previewOnly: true,
    });
    const spyVerified = vi.spyOn(mailer, 'sendEmailVerifiedConfirmationEmail').mockResolvedValue({
      success: true,
      provider: 'DEV_PREVIEW',
      previewOnly: true,
    });
    const spyAlert = vi.spyOn(mailer, 'sendSecurityAlertEmail').mockResolvedValue({
      success: true,
      provider: 'DEV_PREVIEW',
      previewOnly: true,
    });

    const initialEmail = `sec-${Date.now()}@example.com`;
    const initialPassword = 'Password1!';

    // 1. Signup -> triggers welcome email + verification code
    const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: initialEmail,
        password: initialPassword,
        name: 'Jordan Taylor',
        accountType: 'COMPANY',
        teamName: 'Northstar Ops',
      }),
    });
    expect(signupRes.status).toBe(201);
    const signupBody: any = await signupRes.json();
    expect(spyWelcome).toHaveBeenCalledWith(
      expect.objectContaining({
        to: initialEmail,
        role: 'OWNER',
      })
    );

    let activeToken: string = signupBody.accessToken;

    // 2. Verify email -> triggers confirmative mail
    const verifyRes = await fetch(`${baseUrl}/api/auth/verification/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${activeToken}`,
      },
      body: JSON.stringify({ code: signupBody.devVerificationCode }),
    });
    expect(verifyRes.status).toBe(200);
    expect(spyVerified).toHaveBeenCalledWith(
      expect.objectContaining({ to: initialEmail })
    );

    // 3. Profile update -> triggers security alert detailing fields updated
    const profileRes = await fetch(`${baseUrl}/api/users/me`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${activeToken}`,
      },
      body: JSON.stringify({ mobile: '+15550199', location: 'Chicago' }),
    });
    expect(profileRes.status).toBe(200);
    expect(spyAlert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        to: initialEmail,
        actionTitle: 'Profile information updated',
        details: expect.stringContaining('Mobile, Location'),
      })
    );

    // 4. Change email -> requires current password, alerts BOTH old and new emails, sets new email unverified
    const badEmailChange = await fetch(`${baseUrl}/api/users/me/email`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${activeToken}`,
      },
      body: JSON.stringify({
        newEmail: `next-${Date.now()}@example.com`,
        currentPassword: 'WrongPassword1!',
      }),
    });
    expect(badEmailChange.status).toBe(401);

    const updatedEmail = `next-${Date.now()}@example.com`;
    spyAlert.mockClear();
    const okEmailChange = await fetch(`${baseUrl}/api/users/me/email`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${activeToken}`,
      },
      body: JSON.stringify({
        newEmail: updatedEmail,
        currentPassword: initialPassword,
      }),
    });
    expect(okEmailChange.status).toBe(200);
    const emailChangeBody: any = await okEmailChange.json();
    expect(emailChangeBody.user.email).toBe(updatedEmail);
    expect(emailChangeBody.user.emailVerified).toBe(false);
    expect(emailChangeBody.devVerificationCode).toMatch(/^\d{6}$/);
    const notifiedEmails = spyAlert.mock.calls.map((c) => c[0].to);
    expect(notifiedEmails).toContain(initialEmail);
    expect(notifiedEmails).toContain(updatedEmail);
    activeToken = emailChangeBody.accessToken;

    // 5. Change password -> requires current password, revokes prior session token, returns valid replacement token
    const badPwChange = await fetch(`${baseUrl}/api/users/me/password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${activeToken}`,
      },
      body: JSON.stringify({
        currentPassword: 'WrongPassword1!',
        newPassword: 'UpdatedPassword2!',
      }),
    });
    expect(badPwChange.status).toBe(401);

    const oldTokenBeforePwChange = activeToken;
    const newPassword = 'UpdatedPassword2!';
    const okPwChange = await fetch(`${baseUrl}/api/users/me/password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${activeToken}`,
      },
      body: JSON.stringify({
        currentPassword: initialPassword,
        newPassword,
      }),
    });
    expect(okPwChange.status).toBe(200);
    const pwChangeBody: any = await okPwChange.json();
    expect(pwChangeBody.devSecurityToken).toBeTruthy();
    activeToken = pwChangeBody.accessToken;

    // Old token is revoked immediately while new replacement token works
    const oldTokenProbe = await fetch(`${baseUrl}/api/auth/verification/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oldTokenBeforePwChange}` },
    });
    expect(oldTokenProbe.status).toBe(401);

    // 6. Triggering "If this wasn't me" security lock revokes even the latest session token
    const lockRes = await fetch(`${baseUrl}/api/auth/security-alert/lock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: pwChangeBody.devSecurityToken }),
    });
    expect(lockRes.status).toBe(200);
    const lockBody: any = await lockRes.json();
    expect(lockBody.locked).toBe(true);
    expect(lockBody.sessionsRevoked).toBe(true);

    const lockedTokenProbe = await fetch(`${baseUrl}/api/users/me`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${activeToken}`,
      },
      body: JSON.stringify({ name: 'Hijacker' }),
    });
    expect(lockedTokenProbe.status).toBe(401);

    // Login with new email & new password works cleanly
    const loginNew = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: updatedEmail, password: newPassword }),
    });
    expect(loginNew.status).toBe(200);

    spyWelcome.mockRestore();
    spyVerified.mockRestore();
    spyAlert.mockRestore();
  });
});
