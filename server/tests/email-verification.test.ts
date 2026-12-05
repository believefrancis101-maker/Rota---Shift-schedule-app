import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Server } from 'http';
import crypto from 'crypto';
import app from '../src/index';
import { createEmailVerificationCode } from '../src/modules/auth/authService';
import { sendEmailVerificationMail } from '../src/modules/notifications/mailer';

describe('Post-Onboarding Email Verification Flow', () => {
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

  it('creates a 6-digit OTP code with SHA-256 hash and sends preview verification email', async () => {
    const email = `verify-unit-${Date.now()}@example.com`;
    const record = createEmailVerificationCode(`  ${email.toUpperCase()}  `);

    expect(record.email).toBe(email);
    expect(record.otpCode).toMatch(/^\d{6}$/);
    const expectedHash = crypto.createHash('sha256').update(record.otpCode).digest('hex');
    expect(record.otpHash).toBe(expectedHash);
    expect(record.expiresAt.getTime()).toBeGreaterThan(Date.now() + 25 * 60 * 1000);

    const prevResendKey = process.env.RESEND_API_KEY;
    const prevSmtpHost = process.env.SMTP_HOST;
    delete process.env.RESEND_API_KEY;
    delete process.env.SMTP_HOST;
    try {
      const mailRes = await sendEmailVerificationMail({
        to: record.email,
        otpCode: record.otpCode,
      });
      expect(mailRes.success).toBe(true);
      expect(mailRes.provider).toBe('DEV_PREVIEW');
    } finally {
      if (prevResendKey !== undefined) process.env.RESEND_API_KEY = prevResendKey;
      if (prevSmtpHost !== undefined) process.env.SMTP_HOST = prevSmtpHost;
    }
  });

  it('allows immediate onboarding after email signup, gates invites/billing until verified, then unlocks on verify', async () => {
    const email = `owner-${Date.now()}@example.com`;
    const password = 'ValidPassword1!';

    // 1. Company email signup returns token + unverified state without blocking onboarding
    const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        password,
        name: 'Jordan Taylor',
        accountType: 'COMPANY',
        teamName: 'Northstar Bakery',
      }),
    });
    expect(signupRes.status).toBe(201);
    const signupBody: any = await signupRes.json();
    expect(signupBody.accessToken).toBeTruthy();
    expect(signupBody.user?.emailVerified).toBe(false);
    expect(signupBody.devVerificationCode).toMatch(/^\d{6}$/);

    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${signupBody.accessToken}`,
    };
    const teamId = signupBody.user.teamId;

    // 2. Sending invites & activating billing are gated until email is verified
    const blockedInvite = await fetch(`${baseUrl}/api/teams/${teamId}/invites`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        email: `staff-${Date.now()}@example.com`,
        role: 'STAFF',
        fullName: 'Sam Lee',
      }),
    });
    expect(blockedInvite.status).toBe(403);
    const blockedInviteBody: any = await blockedInvite.json();
    expect(blockedInviteBody.code).toBe('EMAIL_VERIFICATION_REQUIRED');

    const blockedBilling = await fetch(`${baseUrl}/api/teams/${teamId}/billing/activate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        targetPlan: 'TEAM',
        targetSeats: 15,
      }),
    });
    expect(blockedBilling.status).toBe(403);
    const blockedBillingBody: any = await blockedBilling.json();
    expect(blockedBillingBody.code).toBe('EMAIL_VERIFICATION_REQUIRED');

    // 3. Immediate resend respects 30s cooldown
    const resendRes = await fetch(`${baseUrl}/api/auth/verification/send`, {
      method: 'POST',
      headers: authHeaders,
    });
    expect(resendRes.status).toBe(429);
    const resendBody: any = await resendRes.json();
    expect(resendBody.cooldownSeconds).toBeGreaterThan(0);

    // 4. Wrong code is rejected cleanly with 401
    const wrongCode = signupBody.devVerificationCode === '123456' ? '654321' : '123456';
    const invalidVerify = await fetch(`${baseUrl}/api/auth/verification/verify`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ code: wrongCode }),
    });
    expect(invalidVerify.status).toBe(401);

    // 5. Valid 6-digit code verifies email
    const validVerify = await fetch(`${baseUrl}/api/auth/verification/verify`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ code: signupBody.devVerificationCode }),
    });
    expect(validVerify.status).toBe(200);
    const verifyBody: any = await validVerify.json();
    expect(verifyBody.verified).toBe(true);
    expect(verifyBody.emailVerified).toBe(true);

    // 6. Subsequent login reflects emailVerified: true
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody: any = await loginRes.json();
    expect(loginBody.user?.emailVerified).toBe(true);

    // 7. Invites are now unlocked; legacy billing activation remains disabled
    const allowedInvite = await fetch(`${baseUrl}/api/teams/${teamId}/invites`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        email: `staff2-${Date.now()}@example.com`,
        role: 'STAFF',
        fullName: 'Alex Rivera',
      }),
    });
    expect(allowedInvite.status).toBe(201);
    const inviteBody: any = await allowedInvite.json();
    expect(inviteBody.openUrl).toContain('/api/invites/open?token=');
    const openParsed = new URL(inviteBody.openUrl);
    const bounceRes = await fetch(`${baseUrl}${openParsed.pathname}${openParsed.search}`);
    expect(bounceRes.status).toBe(200);
    const bounceHtml = await bounceRes.text();
    expect(bounceHtml).toContain('Open in Rota Mobile App');
    expect(bounceHtml).toContain('Sign Up in Browser');
    expect(bounceHtml).toContain('/invite?token=');

    // Legacy billing activation is disabled: verified email does not re-enable
    // an endpoint that mutates plan/seat entitlement.
    const disabledBilling = await fetch(`${baseUrl}/api/teams/${teamId}/billing/activate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        targetPlan: 'TEAM',
        targetSeats: 15,
      }),
    });
    expect(disabledBilling.status).toBe(410);
    const disabledBillingBody: any = await disabledBilling.json();
    expect(disabledBillingBody.code).toBe('BILLING_CHANGE_REQUIRES_SCHEDULED_FLOW');
  });
});
