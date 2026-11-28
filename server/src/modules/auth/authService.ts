import crypto from 'crypto';
import pg from 'pg';
import { assertSeatCapacityAllowed, PlanType } from '../billing/proration.js';
import { generateAccessToken, issueRefreshToken, logoutAllDevices, TokenUserPayload } from './tokens.js';

/**
 * Requirement 3: Authentication & Security Services
 * Handles Password Hashing, Magic Links, Invite Deep Linking, and Password Resets.
 */

// -------------------------------------------------------------------
// 1. SECURE PASSWORD HASHING (PBKDF2 with Salt & Timing-Safe Comparison)
// -------------------------------------------------------------------
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 10000, 64, 'sha512').toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, originalHash] = storedHash.split(':');
  if (!salt || !originalHash) return false;
  const hashToVerify = crypto.pbkdf2Sync(password, salt, 10000, 64, 'sha512').toString('hex');
  return crypto.timingSafeEqual(Buffer.from(originalHash, 'hex'), Buffer.from(hashToVerify, 'hex'));
}

// -------------------------------------------------------------------
// 2. MAGIC LINK AUTHENTICATION (Single-Use, 15m Expiration)
// -------------------------------------------------------------------
export interface MagicLinkRecord {
  id: string;
  email: string;
  tokenHash: string;
  expiresAt: Date;
  isUsed: boolean;
}

export function createMagicLink(email: string): {
  rawToken: string;
  tokenHash: string;
  otpCode: string;
  otpHash: string;
  expiresAt: Date;
  magicUrl: string;
} {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const otpCode = String(crypto.randomInt(100000, 999999));
  const otpHash = crypto.createHash('sha256').update(otpCode).digest('hex');
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 mins expiry
  const magicUrl = `rota://auth/magic-link?token=${rawToken}&email=${encodeURIComponent(email)}`;

  return { rawToken, tokenHash, otpCode, otpHash, expiresAt, magicUrl };
}

// -------------------------------------------------------------------
// 3. TEAM INVITE FLOW (Deep Link, Seat Limit Enforcement & Team Binding)
// -------------------------------------------------------------------
export interface InviteResult {
  inviteId: string;
  deepLink: string;
  rawToken: string;
  teamId: string;
  email: string;
  fullName?: string;
  skillArea?: string;
  role: 'MANAGER' | 'STAFF';
  expiresAt: Date;
}

export function createTeamInvite(
  teamId: string,
  email: string,
  role: 'MANAGER' | 'STAFF',
  currentSeatsCount: number,
  plan: PlanType,
  meta?: { fullName?: string; skillArea?: string; inviteCode?: string }
): InviteResult {
  // Enforce server seat limits: An owner on Starter (max 5) cannot invite a 6th person!
  assertSeatCapacityAllowed(plan, currentSeatsCount + 1);

  const inviteId = crypto.randomUUID();
  const rawToken = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7-day expiration
  const codeQuery = meta?.inviteCode ? `&code=${encodeURIComponent(meta.inviteCode)}` : '';
  const deepLink = `rota://invite?token=${rawToken}&teamId=${teamId}&email=${encodeURIComponent(email)}${codeQuery}`;

  return {
    inviteId,
    deepLink,
    rawToken,
    teamId,
    email,
    fullName: meta?.fullName,
    skillArea: meta?.skillArea,
    role,
    expiresAt,
  };
}

// -------------------------------------------------------------------
// 4. PASSWORD RESET (Single-Use Expiring Token + Session Invalidation)
// -------------------------------------------------------------------
export interface PasswordResetToken {
  resetId: string;
  rawToken: string;
  tokenHash: string;
  expiresAt: Date;
}

export function createPasswordResetToken(userId: string): PasswordResetToken {
  const resetId = crypto.randomUUID();
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1-hour expiration

  return {
    resetId,
    rawToken,
    tokenHash,
    expiresAt,
  };
}

// -------------------------------------------------------------------
// 5. POST-ONBOARDING EMAIL VERIFICATION (6-digit OTP, 30m Expiration)
// -------------------------------------------------------------------
export interface EmailVerificationCode {
  email: string;
  otpCode: string;
  otpHash: string;
  expiresAt: Date;
}

export function createEmailVerificationCode(email: string): EmailVerificationCode {
  const otpCode = String(crypto.randomInt(100000, 999999));
  const otpHash = crypto.createHash('sha256').update(otpCode).digest('hex');
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000); // 30 mins expiry

  return {
    email: email.trim().toLowerCase(),
    otpCode,
    otpHash,
    expiresAt,
  };
}

// -------------------------------------------------------------------
// 6. ACCOUNT SECURITY ALERT ACTION TOKEN (Single-Use 24h Revoke Link)
// -------------------------------------------------------------------
export interface SecurityActionToken {
  rawToken: string;
  tokenHash: string;
  expiresAt: Date;
}

export function createSecurityActionToken(): SecurityActionToken {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  return { rawToken, tokenHash, expiresAt };
}

