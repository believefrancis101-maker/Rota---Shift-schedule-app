import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { z } from 'zod';
import crypto from 'crypto';
import {
  primaryPool,
  replicaPool,
  primaryDb,
  getDbClientForRead,
  getKyselyForRead,
  withTenantTransaction,
  withTenantPgClient,
  checkDatabaseHealth,
  assertDatabaseReady,
  isInMemoryFallbackAllowed,
  markUserWrite,
} from './config/db.js';
import { getMigrationStatus, runMigrationsForPool } from './db/migrator.js';
import { getShardPoolForTeam } from './sharding/router.js';
import { getActivityFeedCursorPaginated } from './modules/shifts/cursor.js';
import { detectShiftConflicts } from './modules/shifts/conflicts.js';
import {
  registerAvailabilityAndTimeOffRoutes,
  checkShiftAssignmentRestrictions,
} from './modules/requests/requestRoutes.js';
import { registerScheduleBuilderRoutes } from './modules/schedules/scheduleBuilderRoutes.js';
import {
  calculateProration,
  PLANS,
  PlanType,
  SubscriptionStatus,
  assertSeatCapacityAllowed,
  evaluateTrialStatus,
  TRIAL_DURATION_DAYS,
  TRIAL_SEAT_LIMIT,
} from './modules/billing/proration.js';
import { verifyPaystackSignature, processPaystackWebhook } from './modules/billing/paystack.js';
import { requireRole } from './middleware/rbac.js';
import { enforceTenantIsolation } from './middleware/tenantIsolation.js';
import { generateAccessToken, verifyAccessToken, rotateRefreshToken, logoutAllDevices, issueRefreshToken } from './modules/auth/tokens.js';
import {
  hashPassword,
  verifyPassword,
  createMagicLink,
  createTeamInvite,
  createPasswordResetToken,
  createEmailVerificationCode,
  createSecurityActionToken,
} from './modules/auth/authService.js';
import { validatePasswordAgainstPolicy } from './modules/auth/passwordPolicy.js';
import { verifyGoogleIdToken, handleGoogleSignIn } from './modules/auth/google.js';
import { notificationQueue } from './modules/notifications/queue.js';
import {
  sendMagicLinkEmail,
  sendTeamInviteEmail,
  sendEmailVerificationMail,
  sendWelcomeEmail,
  sendEmailVerifiedConfirmationEmail,
  sendSecurityAlertEmail,
  getMailDiagnostics,
  verifySmtpConnection,
} from './modules/notifications/mailer.js';
import {
  INDUSTRY_PRESETS,
  inferIndustryFromName,
  normalizeIndustryKey,
} from './modules/onboarding/industryPresets.js';
import {
  resolveCountry,
  searchCountries,
  searchRegions,
  searchCities,
} from './modules/geo/geoService.js';

dotenv.config();

process.on('unhandledRejection', () => { });
process.on('uncaughtException', () => { });

const app = express();
const PORT = process.env.PORT || 4000;

app.use((req: Request, res: Response, next: NextFunction) => {
  const requestId = (req.headers['x-request-id'] as string) || crypto.randomUUID();
  res.setHeader('X-Request-Id', requestId);
  const startTime = Date.now();

  res.on('finish', () => {
    const durationMs = Date.now() - startTime;
    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        requestId,
        method: req.method,
        path: req.originalUrl,
        status: res.statusCode,
        durationMs,
        userId: req.user?.id || 'anonymous',
        ip: req.ip,
      })
    );
  });

  next();
});

app.use(
  express.json({
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(cors());

const healthHandler = async (_req: Request, res: Response): Promise<void> => {
  const health = await checkDatabaseHealth();
  const fallbackAllowed = isInMemoryFallbackAllowed();
  const ok = health.primaryConnected || fallbackAllowed;
  res.status(ok ? 200 : 503).json({
    ok,
    mode: health.primaryConnected ? 'postgres' : fallbackAllowed ? 'in_memory_fallback' : 'degraded',
    inMemoryFallbackAllowed: fallbackAllowed,
    database: health,
  });
};

app.get('/health', healthHandler);
app.get('/api/health', healthHandler);

const securityEpochByUserId = new Map<string, number>();

function getUserSecurityEpoch(userId: string): number {
  return securityEpochByUserId.get(userId) ?? 0;
}

function bumpUserSecurityEpoch(userId: string): number {
  const next = getUserSecurityEpoch(userId) + 1;
  securityEpochByUserId.set(userId, next);
  return next;
}

const authenticate = (req: Request, res: Response, next: NextFunction): void => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing or malformed Authorization header' });
    return;
  }

  const token = authHeader.substring(7);
  try {
    const payload = verifyAccessToken(token);
    if ((payload.secEpoch ?? 0) < getUserSecurityEpoch(payload.userId)) {
      res.status(401).json({ error: 'Session revoked for security. Please sign in again.', code: 'SESSION_REVOKED' });
      return;
    }
    req.user = {
      id: payload.userId,
      team_id: payload.teamId,
      email: payload.email,
      role: payload.role,
    };
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired access token' });
  }
};

// -------------------------------------------------------------------
// IN-MEMORY OFFLINE STORE (Guarantees smooth execution without Docker)
// -------------------------------------------------------------------
const inMemoryShiftsByTeam = new Map<string, any[]>();
const inMemoryMembersByTeam = new Map<string, any[]>();
const inMemoryDisputesByTeam = new Map<string, any[]>();
const inMemoryTimeEntriesByTeam = new Map<string, any[]>();
const inMemoryTimeOffByTeam = new Map<string, any[]>();
const inMemoryDeptsByTeam = new Map<string, any[]>();
const inMemorySettingsByUser = new Map<string, any>();
const inMemoryAvailabilityByTeamUser = new Map<string, { teamId: string; userId: string; days: any[] }>();
const inMemoryAvailabilityHistoryByTeam = new Map<string, any[]>();
const inMemoryAvailabilityRequestsByTeam = new Map<string, any[]>();
const inMemoryAbsenceReportsByTeam = new Map<string, any[]>();
const inMemoryStaffingReqByTeamWeek = new Map<string, any[]>();
const inMemoryActivityFeedByTeam = new Map<string, any[]>();
const inMemoryMagicLinks = new Map<
  string,
  {
    id: string;
    email: string;
    tokenHash: string;
    otpHash: string;
    attempts: number;
    isUsed: boolean;
    expiresAt: Date;
  }
>();
const inMemoryInvitationsByTeam = new Map<
  string,
  {
    id: string;
    tokenHash: string;
    teamId: string;
    teamName: string;
    inviteCode: string;
    email: string;
    fullName?: string;
    skillArea?: string;
    mobile?: string;
    role: 'MANAGER' | 'STAFF';
    assignedBranch?: string;
    authorizedBranches?: string[];
    companyStaffId?: string | null;
    status: 'PENDING' | 'ACCEPTED' | 'CANCELLED' | 'EXPIRED';
    expiresAt: Date;
  }[]
>();
const inMemoryMembershipsByUser = new Map<
  string,
  {
    membershipId?: string;
    teamId: string;
    teamName: string;
    role: 'OWNER' | 'MANAGER' | 'STAFF';
    membershipStatus: 'PENDING' | 'ACTIVE' | 'REJECTED';
    rotaEmployeeId?: string;
    companyStaffId?: string | null;
    assignedBranch?: string | null;
    authorizedBranches?: string[] | null;
    joinedAt: string;
  }[]
>();
const inMemoryEmployeeSeqByTeam = new Map<string, number>();
const inMemoryUsersByEmail = new Map<
  string,
  { id: string; teamId: string; email: string; name: string; passwordHash: string; role: 'OWNER' | 'MANAGER' | 'STAFF'; membershipStatus: string; emailVerified?: boolean }
>();
const emailVerificationStatusByEmail = new Map<string, boolean>();
const inMemoryEmailVerifications = new Map<
  string,
  { email: string; userId: string; otpHash: string; expiresAt: Date; sentAt: Date; attempts: number }
>();

const EMAIL_VERIFICATION_COOLDOWN_MS = 30 * 1000;

function isUserEmailVerified(email: string): boolean {
  const key = email.trim().toLowerCase();
  if (emailVerificationStatusByEmail.has(key)) {
    return emailVerificationStatusByEmail.get(key)!;
  }
  const memUser = inMemoryUsersByEmail.get(key);
  if (memUser && memUser.emailVerified !== undefined) {
    return memUser.emailVerified;
  }
  return true;
}

function setUserEmailVerifiedState(email: string, verified: boolean) {
  const key = email.trim().toLowerCase();
  emailVerificationStatusByEmail.set(key, verified);
  const memUser = inMemoryUsersByEmail.get(key);
  if (memUser) {
    memUser.emailVerified = verified;
  }
}

function issueVerificationCodeForUser(email: string, userId: string): string | undefined {
  const normalized = email.trim().toLowerCase();
  const { otpCode, otpHash, expiresAt } = createEmailVerificationCode(normalized);
  inMemoryEmailVerifications.set(normalized, {
    email: normalized,
    userId,
    otpHash,
    expiresAt,
    sentAt: new Date(),
    attempts: 0,
  });
  void sendEmailVerificationMail({ to: normalized, otpCode }).catch(() => { });
  return process.env.NODE_ENV !== 'production' ? otpCode : undefined;
}

function requireVerifiedEmailForAction(req: Request, res: Response): boolean {
  const email = req.user?.email;
  if (!email) return true;
  if (!isUserEmailVerified(email)) {
    res.status(403).json({
      error: 'Please verify your work email before continuing.',
      code: 'EMAIL_VERIFICATION_REQUIRED',
    });
    return false;
  }
  return true;
}

const inMemorySecurityActionTokens = new Map<
  string,
  {
    userId: string;
    email: string;
    actionTitle: string;
    expiresAt: Date;
    used: boolean;
  }
>();

function getPublicBaseUrl(req?: Request): string {
  if (process.env.APP_PUBLIC_URL) {
    return process.env.APP_PUBLIC_URL.replace(/\/$/, '');
  }
  if (req) {
    const host = req.get('host');
    if (host) {
      return `${req.protocol}://${host}`;
    }
  }
  return `http://localhost:${PORT}`;
}

function issueSessionAccessToken(params: {
  userId: string;
  teamId: string;
  email: string;
  role: 'OWNER' | 'MANAGER' | 'STAFF';
}): string {
  return generateAccessToken({
    ...params,
    secEpoch: getUserSecurityEpoch(params.userId),
  });
}

function sendWelcomeAndVerificationForSignup(params: {
  email: string;
  userId: string;
  name: string;
  orgName?: string;
  role: 'OWNER' | 'MANAGER' | 'STAFF';
}): string | undefined {
  const emailLower = params.email.trim().toLowerCase();
  setUserEmailVerifiedState(emailLower, false);
  const devVerificationCode = issueVerificationCodeForUser(emailLower, params.userId);
  void sendWelcomeEmail({
    to: emailLower,
    name: params.name,
    orgName: params.orgName,
    role: params.role,
    trialDays: TRIAL_DURATION_DAYS,
    trialSeats: TRIAL_SEAT_LIMIT,
  }).catch(() => { });
  return devVerificationCode;
}

function triggerSecurityAlert(params: {
  userId: string;
  email: string;
  name?: string;
  actionTitle: string;
  details: string;
  req?: Request;
  extraRecipients?: string[];
}): string | undefined {
  const sec = createSecurityActionToken();
  const primaryEmail = params.email.trim().toLowerCase();
  inMemorySecurityActionTokens.set(sec.tokenHash, {
    userId: params.userId,
    email: primaryEmail,
    actionTitle: params.actionTitle,
    expiresAt: sec.expiresAt,
    used: false,
  });

  const baseUrl = getPublicBaseUrl(params.req);
  const secureAccountUrl = `${baseUrl}/api/auth/security-alert/open?token=${encodeURIComponent(sec.rawToken)}`;
  const occurredAtIso = new Date().toUTCString();

  const recipients = Array.from(
    new Set([primaryEmail, ...(params.extraRecipients || []).map((r) => r.trim().toLowerCase())].filter(Boolean))
  );
  for (const recipient of recipients) {
    void sendSecurityAlertEmail({
      to: recipient,
      name: params.name,
      actionTitle: params.actionTitle,
      details: params.details,
      secureAccountUrl,
      occurredAtIso,
    }).catch(() => { });
  }

  return process.env.NODE_ENV !== 'production' ? sec.rawToken : undefined;
}

async function redeemSecurityAlertToken(rawToken: string): Promise<
  | { ok: true; userId: string; email: string; actionTitle: string; resetToken: string; expiresAt: Date }
  | { ok: false; status: number; error: string }
> {
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const rec = inMemorySecurityActionTokens.get(tokenHash);
  if (!rec) {
    return { ok: false, status: 404, error: 'Security link is invalid or already used.' };
  }
  if (rec.used) {
    return { ok: false, status: 400, error: 'This security action link has already been used.' };
  }
  if (rec.expiresAt.getTime() < Date.now()) {
    return { ok: false, status: 400, error: 'This security link has expired.' };
  }

  rec.used = true;
  bumpUserSecurityEpoch(rec.userId);
  try {
    await logoutAllDevices(primaryPool, rec.userId);
  } catch { }

  const reset = createPasswordResetToken(rec.userId);
  return {
    ok: true,
    userId: rec.userId,
    email: rec.email,
    actionTitle: rec.actionTitle,
    resetToken: reset.rawToken,
    expiresAt: reset.expiresAt,
  };
}
const inMemoryTeams = new Map<
  string,
  {
    id: string;
    name: string;
    plan: PlanType;
    seatsLimit: number;
    extraSeats: number;
    inviteCode: string;
    subscriptionStatus: SubscriptionStatus;
    trialStartsAt: Date;
    trialEndsAt: Date;
    industry?: string;
    customIndustry?: string;
    countryCode?: string;
    countryName?: string;
  }
>();

function getOrCreateOfflineTeam(teamId: string) {
  if (!inMemoryTeams.has(teamId)) {
    const now = new Date();
    const trialEnds = new Date(now.getTime() + TRIAL_DURATION_DAYS * 24 * 60 * 60 * 1000);
    inMemoryTeams.set(teamId, {
      id: teamId,
      name: 'Workspace Organization',
      plan: 'BUSINESS',
      seatsLimit: TRIAL_SEAT_LIMIT,
      extraSeats: 0,
      inviteCode: `ROTA-${teamId.slice(-4).toUpperCase()}`,
      subscriptionStatus: 'TRIALING',
      trialStartsAt: now,
      trialEndsAt: trialEnds,
    });
  }
  return inMemoryTeams.get(teamId)!;
}

function extractInviteCode(rawInput: string): string {
  const trimmed = rawInput.trim();
  const codeMatch = trimmed.match(/[?&]code=([^&\s]+)/i);
  if (codeMatch?.[1]) {
    return decodeURIComponent(codeMatch[1]).toUpperCase().trim();
  }
  return trimmed.toUpperCase();
}

function resolveOfflineTeamByInviteCode(rawCode: string): { id: string; name: string } {
  const normalizedCode = extractInviteCode(rawCode);
  for (const team of inMemoryTeams.values()) {
    if (team.inviteCode.toUpperCase() === normalizedCode) {
      return { id: team.id, name: team.name };
    }
  }
  return { id: 'team-offline-default', name: 'Workspace Organization' };
}

function normalizeCompanyStaffId(val?: string | null): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 64) : null;
}

function companyStaffIdKey(val?: string | null): string | null {
  const norm = normalizeCompanyStaffId(val);
  return norm ? norm.toUpperCase() : null;
}

function formatRotaEmployeeId(num: number): string {
  return `ROT-${String(Math.max(1, num)).padStart(4, '0')}`;
}

function allocateOfflineRotaEmployeeId(teamId: string): string {
  const current = inMemoryEmployeeSeqByTeam.get(teamId) || 1;
  inMemoryEmployeeSeqByTeam.set(teamId, current + 1);
  return formatRotaEmployeeId(current);
}

async function isCompanyStaffIdTaken(
  teamId: string,
  rawStaffId?: string | null,
  options?: { excludeUserId?: string; excludeInviteId?: string }
): Promise<{ taken: boolean; conflictMessage?: string }> {
  const clean = normalizeCompanyStaffId(rawStaffId);
  const key = companyStaffIdKey(clean);
  if (!clean || !key) return { taken: false };

  try {
    await withTenantPgClient(teamId, (client) =>
      client.query(
        `UPDATE team_invitations SET status = 'EXPIRED'
         WHERE team_id = $1 AND status = 'PENDING' AND expires_at <= NOW()`,
        [teamId]
      )
    );

    const memConflict = await primaryPool.query<{ id: string; user_id: string }>(
      `SELECT id, user_id
       FROM team_memberships
       WHERE team_id = $1
         AND membership_status <> 'REJECTED'
         AND company_staff_id IS NOT NULL
         AND UPPER(btrim(company_staff_id)) = $2
         ${options?.excludeUserId ? 'AND user_id <> $3' : ''}
       LIMIT 1`,
      options?.excludeUserId ? [teamId, key, options.excludeUserId] : [teamId, key]
    );
    if (memConflict.rowCount && memConflict.rowCount > 0) {
      return {
        taken: true,
        conflictMessage: `Company Staff ID "${clean}" is already assigned to another employee in this organization.`,
      };
    }

    const invConflict = await withTenantPgClient(teamId, (client) =>
      client.query<{ id: string }>(
        `SELECT id
         FROM team_invitations
         WHERE team_id = $1
           AND status = 'PENDING'
           AND expires_at > NOW()
           AND company_staff_id IS NOT NULL
           AND UPPER(btrim(company_staff_id)) = $2
           ${options?.excludeInviteId ? 'AND id <> $3' : ''}
         LIMIT 1`,
        options?.excludeInviteId ? [teamId, key, options.excludeInviteId] : [teamId, key]
      )
    );
    if (invConflict.rowCount && invConflict.rowCount > 0) {
      return {
        taken: true,
        conflictMessage: `Company Staff ID "${clean}" is already reserved by a pending invitation in this organization.`,
      };
    }
  } catch { }

  const offlineMembers = inMemoryMembersByTeam.get(teamId) || [];
  if (
    offlineMembers.some(
      (m) =>
        m.membershipStatus !== 'REJECTED' &&
        (!options?.excludeUserId || m.id !== options.excludeUserId) &&
        companyStaffIdKey(m.companyStaffId) === key
    )
  ) {
    return {
      taken: true,
      conflictMessage: `Company Staff ID "${clean}" is already assigned to another employee in this organization.`,
    };
  }

  const now = Date.now();
  const offlineInvites = inMemoryInvitationsByTeam.get(teamId) || [];
  if (
    offlineInvites.some(
      (inv) =>
        inv.status === 'PENDING' &&
        inv.expiresAt.getTime() > now &&
        (!options?.excludeInviteId || inv.id !== options.excludeInviteId) &&
        companyStaffIdKey(inv.companyStaffId) === key
    )
  ) {
    return {
      taken: true,
      conflictMessage: `Company Staff ID "${clean}" is already reserved by a pending invitation in this organization.`,
    };
  }

  return { taken: false };
}

function upsertUserMembershipOffline(
  userId: string,
  membership: {
    membershipId?: string;
    teamId: string;
    teamName: string;
    role: 'OWNER' | 'MANAGER' | 'STAFF';
    membershipStatus: 'PENDING' | 'ACTIVE' | 'REJECTED';
    rotaEmployeeId?: string;
    companyStaffId?: string | null;
    assignedBranch?: string | null;
    authorizedBranches?: string[] | null;
    joinedAt?: string;
  }
) {
  const existing = inMemoryMembershipsByUser.get(userId) || [];
  const prev = existing.find((m) => m.teamId === membership.teamId);
  const resolvedRotaId = prev?.rotaEmployeeId || membership.rotaEmployeeId || allocateOfflineRotaEmployeeId(membership.teamId);
  const resolvedMembershipId = prev?.membershipId || membership.membershipId || crypto.randomUUID();
  const nextItem = {
    ...prev,
    ...membership,
    membershipId: resolvedMembershipId,
    rotaEmployeeId: resolvedRotaId,
    companyStaffId:
      membership.companyStaffId !== undefined ? normalizeCompanyStaffId(membership.companyStaffId) : (prev?.companyStaffId ?? null),
    joinedAt: prev?.joinedAt || membership.joinedAt || new Date().toISOString(),
  };
  const filtered = existing.filter((m) => m.teamId !== membership.teamId);
  const updated = [nextItem, ...filtered];
  inMemoryMembershipsByUser.set(userId, updated);
  return updated;
}

function upsertOfflineTeamMember(
  teamId: string,
  member: {
    id: string;
    userId?: string;
    membershipId?: string;
    rotaEmployeeId?: string;
    companyStaffId?: string | null;
    teamId?: string;
    email: string;
    name: string;
    role: 'OWNER' | 'MANAGER' | 'STAFF';
    skillArea?: string;
    membershipStatus: 'PENDING' | 'ACTIVE' | 'REJECTED';
    assignedBranch?: string | null;
    authorizedBranches?: string[] | null;
    createdAt?: string;
  }
) {
  const list = inMemoryMembersByTeam.get(teamId) || [];
  const existing = list.find((m) => m.id === member.id);
  const rotaEmployeeId = existing?.rotaEmployeeId || member.rotaEmployeeId || allocateOfflineRotaEmployeeId(teamId);
  const membershipId = existing?.membershipId || member.membershipId || crypto.randomUUID();
  const nextRecord = {
    ...existing,
    ...member,
    id: member.id,
    userId: member.userId || member.id,
    membershipId,
    rotaEmployeeId,
    companyStaffId:
      member.companyStaffId !== undefined ? normalizeCompanyStaffId(member.companyStaffId) : (existing?.companyStaffId ?? null),
    teamId,
    skillArea: member.skillArea || existing?.skillArea || (member.role === 'STAFF' ? 'Staff Member' : 'Operations Lead'),
    createdAt: existing?.createdAt || member.createdAt || new Date().toISOString(),
  };
  const without = list.filter((m) => m.id !== member.id);
  inMemoryMembersByTeam.set(teamId, [nextRecord, ...without]);
  return nextRecord;
}

function bindPreAssignedShiftsOffline(teamId: string, userId: string, email?: string) {
  if (!email) return;
  const emailLower = email.toLowerCase().trim();
  if (!emailLower) return;
  const list = inMemoryShiftsByTeam.get(teamId) || [];
  let changed = false;
  const next = list.map((shift) => {
    const matchesEmail = !shift.assignedUserId && shift.invitedEmail?.toLowerCase().trim() === emailLower;
    if (matchesEmail) {
      changed = true;
      return {
        ...shift,
        assignedUserId: userId,
        userId,
      };
    }
    return shift;
  });
  if (changed) {
    inMemoryShiftsByTeam.set(teamId, next);
  }
}

async function resolveTeamAssignee(
  teamId: string,
  input: { assignedUserId?: string; invitedEmail?: string; assignedStaffName?: string; status?: string }
): Promise<{
  assignedUserId?: string;
  assignedMembershipId?: string;
  rotaEmployeeId?: string;
  companyStaffId?: string | null;
  invitedEmail?: string;
  assignedStaffName?: string;
  externalEmailConflict?: boolean;
  invalidAssignee?: boolean;
  ambiguousNameConflict?: boolean;
  errorMessage?: string;
}> {
  let resolvedUserId = input.assignedUserId?.trim() || undefined;
  let resolvedMembershipId: string | undefined;
  let resolvedRotaId: string | undefined;
  let resolvedCompanyStaffId: string | null | undefined;
  let resolvedEmail = input.invitedEmail?.trim() || undefined;
  let resolvedName = input.assignedStaffName?.trim() || undefined;

  const isOpen =
    input.status === 'OPEN' ||
    (!resolvedUserId &&
      !resolvedEmail &&
      (!resolvedName ||
        resolvedName.toLowerCase().includes('unassigned') ||
        resolvedName.toLowerCase().includes('open')));

  if (isOpen && !resolvedEmail && !resolvedUserId) {
    return {
      assignedUserId: undefined,
      invitedEmail: undefined,
      assignedStaffName: resolvedName || 'Unassigned (Open)',
    };
  }

  const members = inMemoryMembersByTeam.get(teamId) || [];
  const emailLower = resolvedEmail?.toLowerCase();
  const nameLower = !isOpen ? resolvedName?.toLowerCase() : undefined;

  // 1. Explicit internal userId takes strict precedence (never falls back to name)
  if (resolvedUserId) {
    let foundInDb = false;
    try {
      const pool = await getDbClientForRead();
      const resById = await pool.query<{
        id: string;
        email: string;
        name: string;
        membershipId: string;
        rotaEmployeeId: string;
        companyStaffId: string | null;
      }>(
        `SELECT u.id, u.email, u.name,
                tm.id as "membershipId", tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId"
         FROM users u
         INNER JOIN team_memberships tm ON tm.user_id = u.id AND tm.team_id = $1 AND tm.membership_status <> 'REJECTED'
         WHERE u.id = $2
         LIMIT 1`,
        [teamId, resolvedUserId]
      );
      if (resById.rowCount && resById.rowCount > 0) {
        const row = resById.rows[0];
        foundInDb = true;
        resolvedUserId = row.id;
        resolvedMembershipId = row.membershipId;
        resolvedRotaId = row.rotaEmployeeId;
        resolvedCompanyStaffId = row.companyStaffId;
        resolvedEmail = row.email;
        resolvedName = row.name;
      }
    } catch { }

    if (!foundInDb) {
      const memById = members.find((m) => m.id === resolvedUserId && m.membershipStatus !== 'REJECTED');
      if (memById) {
        resolvedMembershipId = memById.membershipId;
        resolvedRotaId = memById.rotaEmployeeId;
        resolvedCompanyStaffId = memById.companyStaffId ?? null;
        resolvedEmail = memById.email;
        resolvedName = memById.name;
      } else {
        return {
          invalidAssignee: true,
          errorMessage: 'Cannot assign shift to an employee outside this organization.',
        };
      }
    }

    return {
      assignedUserId: resolvedUserId,
      assignedMembershipId: resolvedMembershipId,
      rotaEmployeeId: resolvedRotaId,
      companyStaffId: resolvedCompanyStaffId,
      invitedEmail: resolvedEmail,
      assignedStaffName: resolvedName,
    };
  }

  // 2. Explicit invitation/member email (unjoined invitee or existing member)
  if (emailLower) {
    let matchedInOrg = false;
    try {
      const pool = await getDbClientForRead();
      const resByEmail = await pool.query<{
        id: string;
        email: string;
        name: string;
        membershipId: string;
        rotaEmployeeId: string;
        companyStaffId: string | null;
      }>(
        `SELECT u.id, u.email, u.name,
                tm.id as "membershipId", tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId"
         FROM users u
         INNER JOIN team_memberships tm ON tm.user_id = u.id AND tm.team_id = $1 AND tm.membership_status <> 'REJECTED'
         WHERE LOWER(u.email) = $2
         LIMIT 1`,
        [teamId, emailLower]
      );
      if (resByEmail.rowCount && resByEmail.rowCount > 0) {
        const row = resByEmail.rows[0];
        matchedInOrg = true;
        resolvedUserId = row.id;
        resolvedMembershipId = row.membershipId;
        resolvedRotaId = row.rotaEmployeeId;
        resolvedCompanyStaffId = row.companyStaffId;
        resolvedEmail = row.email;
        resolvedName = row.name;
      } else {
        const invRow = await withTenantTransaction(teamId, (trx) =>
          trx
            .selectFrom('team_invitations')
            .select(['email', 'full_name', 'company_staff_id'])
            .where('team_id', '=', teamId)
            .where('status', '=', 'PENDING')
            .where('expires_at', '>', new Date())
            .where(({ eb, fn }) => eb(fn('LOWER', ['email']), '=', emailLower))
            .limit(1)
            .executeTakeFirst()
        );
        if (invRow) {
          matchedInOrg = true;
          resolvedEmail = invRow.email || resolvedEmail;
          resolvedName = invRow.full_name || resolvedName;
          resolvedCompanyStaffId = invRow.company_staff_id ?? null;
        }
      }
    } catch { }

    if (!matchedInOrg) {
      const memByEmail = members.find(
        (m) => m.email?.toLowerCase().trim() === emailLower && m.membershipStatus !== 'REJECTED'
      );
      if (memByEmail) {
        matchedInOrg = true;
        resolvedUserId = memByEmail.id;
        resolvedMembershipId = memByEmail.membershipId;
        resolvedRotaId = memByEmail.rotaEmployeeId;
        resolvedCompanyStaffId = memByEmail.companyStaffId ?? null;
        resolvedEmail = memByEmail.email;
        resolvedName = memByEmail.name;
      } else {
        const teamInvites = inMemoryInvitationsByTeam.get(teamId) || [];
        const matchedInvite = teamInvites.find(
          (inv) => inv.status === 'PENDING' && inv.expiresAt.getTime() > Date.now() && inv.email.toLowerCase().trim() === emailLower
        );
        if (matchedInvite) {
          matchedInOrg = true;
          resolvedEmail = matchedInvite.email;
          resolvedName = matchedInvite.fullName || resolvedName;
          resolvedCompanyStaffId = matchedInvite.companyStaffId ?? null;
        }
      }
    }

    if (!matchedInOrg) {
      return {
        externalEmailConflict: true,
        errorMessage: 'Employee email is not a valid member or pending invitee of this organization.',
      };
    }

    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (resolvedUserId && !uuidRegex.test(resolvedUserId) && !inMemoryUsersByEmail.has((resolvedEmail || '').toLowerCase())) {
      if (resolvedUserId.startsWith('mem-')) {
        resolvedUserId = undefined;
      }
    }

    return {
      assignedUserId: resolvedUserId,
      assignedMembershipId: resolvedMembershipId,
      rotaEmployeeId: resolvedRotaId,
      companyStaffId: resolvedCompanyStaffId,
      invitedEmail: resolvedEmail,
      assignedStaffName: resolvedName,
    };
  }

  // 3. Reject name-only ambiguity: NEVER silently pick LIMIT 1 when multiple employees match the name
  if (nameLower) {
    let nameMatches: { userId?: string; membershipId?: string; rotaEmployeeId?: string; companyStaffId?: string | null; email: string; name: string }[] = [];
    try {
      const pool = await getDbClientForRead();
      const dbMatches = await pool.query<{
        id: string;
        email: string;
        name: string;
        membershipId: string;
        rotaEmployeeId: string;
        companyStaffId: string | null;
      }>(
        `SELECT u.id, u.email, u.name,
                tm.id as "membershipId", tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId"
         FROM users u
         INNER JOIN team_memberships tm ON tm.user_id = u.id AND tm.team_id = $1 AND tm.membership_status <> 'REJECTED'
         WHERE LOWER(btrim(u.name)) = $2
         LIMIT 5`,
        [teamId, nameLower]
      );
      nameMatches = dbMatches.rows.map((r) => ({
        userId: r.id,
        membershipId: r.membershipId,
        rotaEmployeeId: r.rotaEmployeeId,
        companyStaffId: r.companyStaffId,
        email: r.email,
        name: r.name,
      }));
    } catch { }

    if (nameMatches.length === 0) {
      nameMatches = members
        .filter((m) => m.membershipStatus !== 'REJECTED' && m.name?.toLowerCase().trim() === nameLower)
        .map((m) => ({
          userId: m.id,
          membershipId: m.membershipId,
          rotaEmployeeId: m.rotaEmployeeId,
          companyStaffId: m.companyStaffId ?? null,
          email: m.email,
          name: m.name,
        }));
    }

    if (nameMatches.length > 1) {
      return {
        ambiguousNameConflict: true,
        errorMessage: `Multiple employees named "${resolvedName}" belong to this organization. Select the specific employee using their Rota Employee ID or user ID.`,
      };
    }

    if (nameMatches.length === 1) {
      const exact = nameMatches[0];
      return {
        assignedUserId: exact.userId,
        assignedMembershipId: exact.membershipId,
        rotaEmployeeId: exact.rotaEmployeeId,
        companyStaffId: exact.companyStaffId,
        invitedEmail: exact.email,
        assignedStaffName: exact.name,
      };
    }

    return {
      invalidAssignee: true,
      errorMessage: `No member matching "${resolvedName}" belongs to this organization. Provide assignedUserId or invitedEmail.`,
    };
  }

  return {
    assignedUserId: undefined,
    invitedEmail: undefined,
    assignedStaffName: resolvedName || 'Unassigned (Open)',
  };
}

interface MemberWorkplaceScope {
  exists: boolean;
  membershipStatus?: string;
  role?: string;
  assignedBranch?: string | null;
  authorizedBranches?: string[] | null;
}

function normalizeAuthorizedBranches(assignedBranch?: string | null, authorizedBranches?: string[] | null): string[] {
  const list = Array.isArray(authorizedBranches)
    ? authorizedBranches.map((b) => String(b || '').trim()).filter(Boolean)
    : [];
  const single = typeof assignedBranch === 'string' ? assignedBranch.trim() : '';
  if (single && !list.some((b) => b.toLowerCase() === single.toLowerCase())) {
    list.unshift(single);
  }
  return list;
}

function isBranchAllowedForScope(shiftBranch: string | null | undefined, scope: MemberWorkplaceScope): boolean {
  const cleanShiftBranch = typeof shiftBranch === 'string' ? shiftBranch.trim() : '';
  if (!cleanShiftBranch) return true;
  if (scope.role && scope.role !== 'STAFF') return true;
  const allowed = normalizeAuthorizedBranches(scope.assignedBranch, scope.authorizedBranches);
  if (allowed.length === 0) return true;
  return allowed.some((b) => b.toLowerCase() === cleanShiftBranch.toLowerCase());
}

async function getMemberWorkplaceScope(teamId: string, userId: string): Promise<MemberWorkplaceScope> {
  try {
    const dbRes = await primaryPool.query<{
      role: string;
      membership_status: string;
      assigned_branch: string | null;
      authorized_branches: string[] | null;
    }>(
      `SELECT role, membership_status, assigned_branch, authorized_branches
       FROM team_memberships
       WHERE team_id = $1 AND user_id = $2
       LIMIT 1`,
      [teamId, userId]
    );
    if (dbRes.rowCount && dbRes.rowCount > 0) {
      const row = dbRes.rows[0];
      return {
        exists: row.membership_status !== 'REJECTED',
        membershipStatus: row.membership_status,
        role: row.role,
        assignedBranch: row.assigned_branch,
        authorizedBranches: row.authorized_branches,
      };
    }
  } catch { }

  const mems = inMemoryMembersByTeam.get(teamId) || [];
  const mem = mems.find((m) => m.id === userId);
  if (mem) {
    return {
      exists: mem.membershipStatus !== 'REJECTED',
      membershipStatus: mem.membershipStatus,
      role: mem.role,
      assignedBranch: mem.assignedBranch || null,
      authorizedBranches: mem.authorizedBranches || null,
    };
  }

  const userMems = inMemoryMembershipsByUser.get(userId) || [];
  const userMem = userMems.find((m: any) => m.teamId === teamId) as any;
  if (userMem) {
    return {
      exists: userMem.membershipStatus !== 'REJECTED',
      membershipStatus: userMem.membershipStatus,
      role: userMem.role,
      assignedBranch: userMem.assignedBranch || null,
      authorizedBranches: userMem.authorizedBranches || null,
    };
  }

  return { exists: false };
}

async function findPendingInvitesByEmail(email: string, markAcceptedFirst = false) {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail) return [];

  const results: {
    id: string;
    teamId: string;
    teamName: string;
    inviteCode: string;
    email: string;
    fullName?: string;
    skillArea?: string;
    mobile?: string;
    role: 'MANAGER' | 'STAFF';
    assignedBranch?: string;
    authorizedBranches?: string[];
    companyStaffId?: string | null;
  }[] = [];

  try {
    const pool = await getDbClientForRead();
    const dbRes = await pool.query(
      `SELECT id, team_id as "teamId", team_name as "teamName", invite_code as "inviteCode",
              email, full_name as "fullName", skill_area as "skillArea", mobile, role,
              assigned_branch as "assignedBranch", authorized_branches as "authorizedBranches",
              company_staff_id as "companyStaffId"
       FROM find_pending_invites_by_email($1)
       LIMIT 5`,
      [cleanEmail]
    );
    for (const row of dbRes.rows) {
      results.push({
        id: row.id,
        teamId: row.teamId,
        teamName: row.teamName,
        inviteCode: row.inviteCode,
        email: row.email,
        fullName: row.fullName,
        skillArea: row.skillArea,
        mobile: row.mobile,
        role: row.role === 'MANAGER' ? 'MANAGER' : 'STAFF',
        ...(row.assignedBranch ? { assignedBranch: row.assignedBranch } : {}),
        ...(Array.isArray(row.authorizedBranches) ? { authorizedBranches: row.authorizedBranches } : {}),
        ...(row.companyStaffId ? { companyStaffId: row.companyStaffId } : {}),
      });
    }
    if (markAcceptedFirst && results.length > 0) {
      await withTenantTransaction(results[0].teamId, (trx) =>
        trx
          .updateTable('team_invitations')
          .set({ status: 'ACCEPTED' })
          .where('id', '=', results[0].id)
          .execute()
      );
    }
  } catch { }

  if (results.length === 0) {
    for (const invites of inMemoryInvitationsByTeam.values()) {
      for (const inv of invites) {
        if (
          inv.email.toLowerCase() === cleanEmail &&
          inv.status === 'PENDING' &&
          inv.expiresAt.getTime() > Date.now()
        ) {
          results.push({
            id: inv.id,
            teamId: inv.teamId,
            teamName: inv.teamName,
            inviteCode: inv.inviteCode,
            email: inv.email,
            fullName: inv.fullName,
            skillArea: inv.skillArea,
            mobile: inv.mobile,
            role: inv.role,
            ...(inv.assignedBranch ? { assignedBranch: inv.assignedBranch } : {}),
            ...(Array.isArray(inv.authorizedBranches) ? { authorizedBranches: inv.authorizedBranches } : {}),
            ...(inv.companyStaffId ? { companyStaffId: inv.companyStaffId } : {}),
          });
          if (markAcceptedFirst) {
            inv.status = 'ACCEPTED';
            break;
          }
        }
      }
    }
  }

  return results;
}

/**
 * Enforces that expired trial workspaces operate in read-only mode
 * until an organization owner selects Starter, Team, or Business.
 */
async function requireActiveWorkspace(req: Request, res: Response, next: NextFunction): Promise<void> {
  const teamId = req.params.teamId || req.user?.team_id;
  if (!teamId) {
    next();
    return;
  }

  let status: SubscriptionStatus = 'TRIALING';
  let trialEndsAt = new Date(Date.now() + TRIAL_DURATION_DAYS * 24 * 60 * 60 * 1000);

  try {
    const teamRes = await primaryPool.query(
      'SELECT subscription_status, trial_ends_at FROM teams WHERE id = $1',
      [teamId]
    );
    if (teamRes.rowCount && teamRes.rowCount > 0) {
      status = teamRes.rows[0].subscription_status as SubscriptionStatus;
      if (teamRes.rows[0].trial_ends_at) {
        trialEndsAt = new Date(teamRes.rows[0].trial_ends_at);
      }
    }
  } catch {
    const offline = getOrCreateOfflineTeam(teamId);
    status = offline.subscriptionStatus;
    trialEndsAt = offline.trialEndsAt;
  }

  const evalResult = evaluateTrialStatus(status, trialEndsAt);
  if (evalResult.isReadOnlyLocked) {
    res.status(402).json({
      error: 'Your 14-day free trial has ended. Workspace is read-only until a plan is activated.',
      code: 'TRIAL_EXPIRED',
      isReadOnlyLocked: true,
    });
    return;
  }

  next();
}

// -------------------------------------------------------------------
// AUTHENTICATION MODULE
// -------------------------------------------------------------------
const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
});

app.post('/api/auth/login', async (req: Request, res: Response): Promise<void> => {
  const parse = LoginSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Validation failed', details: parse.error.issues });
    return;
  }

  try {
    const userRes = await primaryPool.query(
      `SELECT id, team_id, email, name, password_hash, role, membership_status,
              COALESCE(email_verified, false) AS email_verified
       FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
      [parse.data.email.trim()]
    );

    if (userRes.rowCount === 0) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }

    const user = userRes.rows[0];
    if (!verifyPassword(parse.data.password, user.password_hash)) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }

    const accessToken = issueSessionAccessToken({
      userId: user.id,
      teamId: user.team_id,
      email: user.email,
      role: user.role,
    });

    let memberships: any[] = [];
    try {
      const mRes = await primaryPool.query(
        `SELECT tm.id as "membershipId", tm.team_id as "teamId", t.name as "teamName",
                tm.role, tm.membership_status as "membershipStatus",
                tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId",
                tm.assigned_branch as "assignedBranch", tm.authorized_branches as "authorizedBranches",
                tm.joined_at as "joinedAt"
         FROM team_memberships tm
         JOIN teams t ON t.id = tm.team_id
         WHERE tm.user_id = $1
         ORDER BY tm.joined_at DESC`,
        [user.id]
      );
      memberships = mRes.rows;
    } catch { }

    if (memberships.length === 0) {
      memberships = inMemoryMembershipsByUser.get(user.id) || [
        {
          teamId: user.team_id,
          teamName: getOrCreateOfflineTeam(user.team_id).name,
          role: user.role,
          membershipStatus: user.membership_status,
          joinedAt: new Date().toISOString(),
        },
      ];
    }

    const emailLower = user.email.trim().toLowerCase();
    res.json({
      accessToken,
      user: {
        id: user.id,
        teamId: user.team_id,
        teamName: memberships[0]?.teamName,
        email: user.email,
        emailVerified: Boolean(user.email_verified) || isUserEmailVerified(emailLower),
        name: user.name,
        role: user.role,
        membershipStatus: user.membership_status,
        memberships,
      },
    });
  } catch {
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable. Unable to authenticate.' });
      return;
    }
    const emailLower = parse.data.email.trim().toLowerCase();
    const offlineUser = inMemoryUsersByEmail.get(emailLower);
    if (offlineUser) {
      if (!verifyPassword(parse.data.password, offlineUser.passwordHash)) {
        res.status(401).json({ error: 'Invalid email or password' });
        return;
      }
      const memberships = inMemoryMembershipsByUser.get(offlineUser.id) || [];
      const activeTeamId = memberships[0]?.teamId || offlineUser.teamId || '';
      const activeRole = (memberships[0]?.role || offlineUser.role) as 'OWNER' | 'MANAGER' | 'STAFF';
      const activeStatus = memberships[0]?.membershipStatus || offlineUser.membershipStatus;
      const accessToken = issueSessionAccessToken({
        userId: offlineUser.id,
        teamId: activeTeamId,
        email: offlineUser.email,
        role: activeRole,
      });
      res.json({
        accessToken,
        refreshToken: 'dev_refresh_' + offlineUser.id,
        user: {
          id: offlineUser.id,
          teamId: activeTeamId,
          teamName: memberships[0]?.teamName,
          email: offlineUser.email,
          emailVerified: isUserEmailVerified(emailLower),
          name: offlineUser.name,
          role: activeRole,
          membershipStatus: activeStatus,
          memberships,
        },
      });
      return;
    }

    const devUserId = 'usr_' + crypto.createHash('md5').update(parse.data.email).digest('hex').substring(0, 10);
    const offlineTeam = getOrCreateOfflineTeam('team-offline-default');
    const accessToken = generateAccessToken({
      userId: devUserId,
      teamId: offlineTeam.id,
      email: parse.data.email,
      role: 'OWNER',
    });
    const memberships = upsertUserMembershipOffline(devUserId, {
      teamId: offlineTeam.id,
      teamName: offlineTeam.name,
      role: 'OWNER',
      membershipStatus: 'ACTIVE',
    });
    res.json({
      accessToken,
      refreshToken: 'dev_refresh_' + devUserId,
      user: {
        id: devUserId,
        teamId: offlineTeam.id,
        email: parse.data.email,
        name: parse.data.email.split('@')[0],
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships,
      },
    });
  }
});

app.post('/api/auth/refresh', async (req: Request, res: Response): Promise<void> => {
  const { refreshToken } = req.body;
  if (!refreshToken) {
    res.status(400).json({ error: 'Refresh token is required' });
    return;
  }

  try {
    const result = await rotateRefreshToken(primaryPool, refreshToken);
    res.json(result);
  } catch (err: any) {
    res.status(401).json({ error: err.message });
  }
});

app.post('/api/auth/logout-all', authenticate, async (req: Request, res: Response): Promise<void> => {
  bumpUserSecurityEpoch(req.user!.id);
  try {
    await logoutAllDevices(primaryPool, req.user!.id);
  } catch { }
  const memUser = req.user?.email ? inMemoryUsersByEmail.get(req.user.email.toLowerCase()) : undefined;
  const devSecurityToken = req.user?.email
    ? triggerSecurityAlert({
      userId: req.user.id,
      email: req.user.email,
      name: memUser?.name,
      actionTitle: 'All active sessions signed out',
      details: 'All devices and active sessions on your Rota account were signed out.',
      req,
    })
    : undefined;
  res.json({
    success: true,
    message: 'Logged out of all devices successfully',
    ...(devSecurityToken ? { devSecurityToken } : {}),
  });
});

// Switch active organization context for multi-organization users (mints org-scoped JWT + role)
app.post('/api/auth/switch-organization', authenticate, async (req: Request, res: Response): Promise<void> => {
  const targetTeamId = typeof req.body?.teamId === 'string' ? req.body.teamId.trim() : '';
  if (!targetTeamId) {
    res.status(400).json({ error: 'teamId is required.' });
    return;
  }

  let role: 'OWNER' | 'MANAGER' | 'STAFF' | undefined;
  let membershipStatus: 'PENDING' | 'ACTIVE' | 'REJECTED' | undefined;
  let membershipId: string | undefined;
  let rotaEmployeeId: string | undefined;
  let companyStaffId: string | null = null;
  let teamName: string | undefined;

  try {
    const dbRes = await primaryPool.query<{
      membershipId: string;
      role: 'OWNER' | 'MANAGER' | 'STAFF';
      membershipStatus: 'PENDING' | 'ACTIVE' | 'REJECTED';
      rotaEmployeeId: string;
      companyStaffId: string | null;
      teamName: string;
    }>(
      `SELECT tm.id as "membershipId", tm.role, tm.membership_status as "membershipStatus",
              tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId",
              t.name as "teamName"
       FROM team_memberships tm
       JOIN teams t ON t.id = tm.team_id
       WHERE tm.user_id = $1 AND tm.team_id = $2
       LIMIT 1`,
      [req.user!.id, targetTeamId]
    );
    if (dbRes.rows[0]) {
      role = dbRes.rows[0].role;
      membershipStatus = dbRes.rows[0].membershipStatus;
      membershipId = dbRes.rows[0].membershipId;
      rotaEmployeeId = dbRes.rows[0].rotaEmployeeId;
      companyStaffId = dbRes.rows[0].companyStaffId;
      teamName = dbRes.rows[0].teamName;
    }
  } catch { }

  if (!role) {
    const userMems = inMemoryMembershipsByUser.get(req.user!.id) || [];
    const matched = userMems.find((m) => m.teamId === targetTeamId);
    if (matched) {
      role = matched.role;
      membershipStatus = matched.membershipStatus;
      membershipId = matched.membershipId;
      rotaEmployeeId = matched.rotaEmployeeId;
      companyStaffId = matched.companyStaffId ?? null;
      teamName = matched.teamName;
    }
  }

  if (!role || membershipStatus === 'REJECTED') {
    res.status(403).json({ error: 'You do not have an active membership in this organization.' });
    return;
  }

  const accessToken = generateAccessToken({
    userId: req.user!.id,
    teamId: targetTeamId,
    email: req.user!.email,
    role,
  });

  res.json({
    accessToken,
    teamId: targetTeamId,
    teamName: teamName || getOrCreateOfflineTeam(targetTeamId).name,
    role,
    membershipStatus: membershipStatus || 'ACTIVE',
    membershipId,
    rotaEmployeeId,
    companyStaffId,
  });
});

// Sign Up Flow:
// - COMPANY / OWNER: Creates org on FREE plan (1-5 seats), ACTIVE status
// - STAFF: Must join via inviteCode, starts PENDING for organization approval, NO billing info returned
const SignupSchema = z.object({
  email: z.string().email(),
  password: z.string().superRefine((val, ctx) => {
    const err = validatePasswordAgainstPolicy(val, true);
    if (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: err });
    }
  }),
  name: z.string().min(2),
  accountType: z.enum(['COMPANY', 'WORKER']).optional().default('COMPANY'),
  teamName: z.string().min(2).optional(),
  inviteCode: z.string().optional(),
  industry: z.string().max(40).optional(),
  customIndustry: z.string().max(80).optional(),
  countryCode: z.string().trim().max(4).optional(),
  countryName: z.string().trim().max(120).optional(),
});

app.get('/api/public/industry-presets', (req: Request, res: Response): void => {
  const orgName = typeof req.query.orgName === 'string' ? req.query.orgName : '';
  const recommendedKey = orgName ? inferIndustryFromName(orgName) : null;
  res.json({
    presets: INDUSTRY_PRESETS,
    ...(recommendedKey ? { recommendedKey } : {}),
  });
});

// Cached Public Geo Endpoints (powered by country-state-city on server only)
app.get('/api/public/geo/countries', (req: Request, res: Response): void => {
  const q = typeof req.query.q === 'string' ? req.query.q : undefined;
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.json(searchCountries(q));
});

app.get('/api/public/geo/regions', (req: Request, res: Response): void => {
  const countryCode = typeof req.query.countryCode === 'string' ? req.query.countryCode : '';
  const q = typeof req.query.q === 'string' ? req.query.q : undefined;
  const page = typeof req.query.page === 'string' ? parseInt(req.query.page, 10) : 1;
  const limit = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : 100;
  const result = searchRegions({ countryCode, query: q, page, limit });
  if (!result) {
    res.status(400).json({ error: 'Provide a valid ISO 3166-1 alpha-2 countryCode.' });
    return;
  }
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.json(result);
});

app.get('/api/public/geo/cities', (req: Request, res: Response): void => {
  const countryCode = typeof req.query.countryCode === 'string' ? req.query.countryCode : '';
  const regionCodeParam =
    (typeof req.query.regionCodes === 'string' ? req.query.regionCodes : '') ||
    (typeof req.query.regionCode === 'string' ? req.query.regionCode : '') ||
    (typeof req.query.stateCodes === 'string' ? req.query.stateCodes : '') ||
    (typeof req.query.stateCode === 'string' ? req.query.stateCode : '');
  const regionNamesParam =
    typeof req.query.regionNames === 'string' ? req.query.regionNames : '';
  const regionCodes = regionCodeParam
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const regionNames = regionNamesParam
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const q = typeof req.query.q === 'string' ? req.query.q : undefined;
  const page = typeof req.query.page === 'string' ? parseInt(req.query.page, 10) : 1;
  const limit = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : 25;

  const result = searchCities({ countryCode, regionCodes, regionNames, query: q, page, limit });
  if (!result) {
    res.status(400).json({ error: 'Provide a valid ISO 3166-1 alpha-2 countryCode.' });
    return;
  }
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.json(result);
});

app.post('/api/auth/signup', async (req: Request, res: Response): Promise<void> => {
  const parse = SignupSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: parse.error.issues[0]?.message || 'Validation failed', details: parse.error.issues });
    return;
  }

  const {
    email,
    password,
    name,
    accountType,
    teamName,
    inviteCode,
    industry,
    customIndustry,
    countryCode,
    countryName,
  } = parse.data;
  const normalizedEmail = email.trim().toLowerCase();
  if (inMemoryUsersByEmail.has(normalizedEmail)) {
    res.status(409).json({ error: 'An account with this email already exists.', code: 'EMAIL_EXISTS' });
    return;
  }
  const userId = crypto.randomUUID();
  const passwordHash = hashPassword(password);

  // STAFF SIGNUP: Auto-matches existing email invites; if no invite yet, enters UNASSIGNED waitlist cleanly
  if (accountType === 'WORKER') {
    const normalizedCode = extractInviteCode(inviteCode || '');

    // Check by email first if worker didn't supply a code
    const matchedByEmail = !normalizedCode ? await findPendingInvitesByEmail(email, true) : [];
    const firstMatched = matchedByEmail[0];

    if (!normalizedCode && !firstMatched) {
      // Uninvited Worker -> create account in UNASSIGNED state ("Waiting for Workplace")
      try {
        await primaryPool.query(
          `INSERT INTO users (id, team_id, email, password_hash, name, role, membership_status)
           VALUES ($1, NULL, $2, $3, $4, 'STAFF', 'UNASSIGNED')`,
          [userId, email, passwordHash, name]
        );
        await primaryPool.query(`INSERT INTO user_settings (user_id) VALUES ($1)`, [userId]);
      } catch { }

      const emailLower = email.trim().toLowerCase();
      inMemoryMembershipsByUser.set(userId, []);
      inMemoryUsersByEmail.set(emailLower, {
        id: userId,
        teamId: '',
        email,
        name,
        passwordHash,
        role: 'STAFF',
        membershipStatus: 'UNASSIGNED',
        emailVerified: false,
      });
      const devVerificationCode = sendWelcomeAndVerificationForSignup({
        email: emailLower,
        userId,
        name,
        role: 'STAFF',
      });

      const accessToken = issueSessionAccessToken({ userId, teamId: '', email, role: 'STAFF' });
      let refreshToken = 'dev_refresh_' + crypto.randomUUID();
      try {
        const issued = await issueRefreshToken(primaryPool, userId);
        refreshToken = issued.rawRefreshToken;
      } catch { }

      res.status(201).json({
        accessToken,
        refreshToken,
        ...(devVerificationCode ? { devVerificationCode } : {}),
        user: {
          id: userId,
          teamId: '',
          email,
          emailVerified: false,
          name,
          role: 'STAFF',
          membershipStatus: 'UNASSIGNED',
          memberships: [],
        },
      });
      return;
    }

    const effectiveCode = normalizedCode || firstMatched!.inviteCode;
    const offlineResolved = resolveOfflineTeamByInviteCode(effectiveCode);
    let targetTeamId = firstMatched?.teamId || offlineResolved.id;
    let targetTeamName = firstMatched?.teamName || offlineResolved.name;
    let initialRole: 'MANAGER' | 'STAFF' = firstMatched?.role || 'STAFF';
    let initialStatus: 'ACTIVE' | 'PENDING' = firstMatched ? 'ACTIVE' : 'PENDING';
    let prefilledSkillArea: string | undefined = firstMatched?.skillArea;
    let prefilledMobile: string | undefined = firstMatched?.mobile;
    let prefilledAssignedBranch: string | null = firstMatched?.assignedBranch || null;
    let prefilledAuthorizedBranches: string[] | null = firstMatched?.authorizedBranches || null;
    let prefilledCompanyStaffId: string | null = normalizeCompanyStaffId(firstMatched?.companyStaffId);

    if (normalizedCode) {
      const offlineInvites = inMemoryInvitationsByTeam.get(targetTeamId) || [];
      const matchedOfflineInvite = offlineInvites.find(
        (inv) =>
          inv.status === 'PENDING' &&
          inv.email.toLowerCase() === email.toLowerCase().trim() &&
          inv.expiresAt.getTime() > Date.now()
      );
      if (matchedOfflineInvite) {
        matchedOfflineInvite.status = 'ACCEPTED';
        initialRole = matchedOfflineInvite.role;
        initialStatus = 'ACTIVE';
        prefilledSkillArea = matchedOfflineInvite.skillArea;
        prefilledMobile = matchedOfflineInvite.mobile;
        prefilledAssignedBranch = matchedOfflineInvite.assignedBranch || prefilledAssignedBranch;
        prefilledAuthorizedBranches = matchedOfflineInvite.authorizedBranches || prefilledAuthorizedBranches;
        prefilledCompanyStaffId = normalizeCompanyStaffId(matchedOfflineInvite.companyStaffId) ?? prefilledCompanyStaffId;
      }
    }

    try {
      let assignedBranch: string | null = prefilledAssignedBranch;
      let authorizedBranches: string[] | null = prefilledAuthorizedBranches;
      let companyStaffId: string | null = prefilledCompanyStaffId;

      const teamLookup = await primaryPool.query(
        'SELECT id, name, plan, seats_limit FROM teams WHERE invite_code = $1',
        [effectiveCode]
      );
      if (teamLookup.rowCount && teamLookup.rowCount > 0) {
        const team = teamLookup.rows[0];
        targetTeamId = team.id;
        targetTeamName = team.name;

        const countRes = await primaryPool.query(
          `SELECT COUNT(*)::int as count FROM team_memberships WHERE team_id = $1 AND membership_status IN ('ACTIVE', 'PENDING')`,
          [targetTeamId]
        );
        assertSeatCapacityAllowed(team.plan, countRes.rows[0].count + 1);

        const invRes = await withTenantTransaction(targetTeamId, (trx) =>
          trx
            .selectFrom('team_invitations')
            .select(['id', 'role', 'skill_area', 'mobile', 'assigned_branch', 'authorized_branches', 'company_staff_id'])
            .where('team_id', '=', targetTeamId)
            .where(({ eb, fn }) => eb(fn('LOWER', ['email']), '=', email.trim().toLowerCase()))
            .where('status', '=', 'PENDING')
            .where('expires_at', '>', new Date())
            .limit(1)
            .executeTakeFirst()
        );
        if (invRes) {
          initialRole = invRes.role === 'MANAGER' ? 'MANAGER' : 'STAFF';
          initialStatus = 'ACTIVE';
          prefilledSkillArea = invRes.skill_area || prefilledSkillArea;
          prefilledMobile = invRes.mobile || prefilledMobile;
          assignedBranch = invRes.assigned_branch || assignedBranch;
          authorizedBranches = invRes.authorized_branches || authorizedBranches;
          companyStaffId = normalizeCompanyStaffId(invRes.company_staff_id) ?? companyStaffId;
          prefilledAssignedBranch = assignedBranch;
          prefilledAuthorizedBranches = authorizedBranches;
          prefilledCompanyStaffId = companyStaffId;
          await withTenantTransaction(targetTeamId, (trx) =>
            trx
              .updateTable('team_invitations')
              .set({ status: 'ACCEPTED' })
              .where('id', '=', invRes.id)
              .execute()
          );
        }
      }

      await primaryPool.query(
          `INSERT INTO users (id, team_id, email, password_hash, name, role, membership_status, skill_area, mobile)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            userId,
            targetTeamId,
            email,
            passwordHash,
            name,
            initialRole,
            initialStatus,
            prefilledSkillArea || null,
            prefilledMobile || null,
          ]
        );
        const tmInsertRes = await primaryPool.query<{
          id: string;
          rota_employee_id: string;
          company_staff_id: string | null;
        }>(
          `INSERT INTO team_memberships (id, user_id, team_id, role, membership_status, assigned_branch, authorized_branches, company_staff_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (user_id, team_id) DO UPDATE SET
             role = EXCLUDED.role,
             membership_status = EXCLUDED.membership_status,
             assigned_branch = COALESCE(EXCLUDED.assigned_branch, team_memberships.assigned_branch),
             authorized_branches = COALESCE(EXCLUDED.authorized_branches, team_memberships.authorized_branches),
             company_staff_id = COALESCE(EXCLUDED.company_staff_id, team_memberships.company_staff_id),
             updated_at = NOW()
           RETURNING id, rota_employee_id, company_staff_id`,
          [crypto.randomUUID(), userId, targetTeamId, initialRole, initialStatus, assignedBranch, authorizedBranches, companyStaffId]
        );
        const createdMembership = tmInsertRes.rows[0];
        await primaryPool.query(`INSERT INTO user_settings (user_id) VALUES ($1)`, [userId]);

        if (initialStatus === 'ACTIVE') {
          await withTenantPgClient(targetTeamId, (client) =>
            client.query(
              `UPDATE shifts SET user_id = $1, updated_at = NOW()
               WHERE team_id = $2 AND LOWER(invited_email) = LOWER($3) AND user_id IS NULL`,
              [userId, targetTeamId, email.trim()]
            )
          );
        }

      const memberships = upsertUserMembershipOffline(userId, {
        membershipId: createdMembership?.id,
        teamId: targetTeamId,
        teamName: targetTeamName,
        role: initialRole,
        membershipStatus: initialStatus,
        rotaEmployeeId: createdMembership?.rota_employee_id,
        companyStaffId: createdMembership?.company_staff_id ?? prefilledCompanyStaffId,
        assignedBranch: prefilledAssignedBranch,
        authorizedBranches: prefilledAuthorizedBranches,
      });

      const emailLower = email.trim().toLowerCase();
      const devVerificationCode = sendWelcomeAndVerificationForSignup({
        email: emailLower,
        userId,
        name,
        orgName: targetTeamName,
        role: initialRole,
      });

      const accessToken = issueSessionAccessToken({ userId, teamId: targetTeamId, email, role: initialRole });
      const { rawRefreshToken } = await issueRefreshToken(primaryPool, userId);

      res.status(201).json({
        accessToken,
        refreshToken: rawRefreshToken,
        ...(devVerificationCode ? { devVerificationCode } : {}),
        user: {
          id: userId,
          teamId: targetTeamId,
          teamName: targetTeamName,
          email,
          emailVerified: false,
          name,
          role: initialRole,
          skillArea: prefilledSkillArea,
          mobile: prefilledMobile,
          membershipStatus: initialStatus,
          membershipId: memberships[0]?.membershipId,
          rotaEmployeeId: memberships[0]?.rotaEmployeeId,
          companyStaffId: memberships[0]?.companyStaffId ?? null,
          memberships,
        },
      });
      return;
    } catch (err: any) {
      if (err.message?.includes('hard limit')) {
        res.status(403).json({ error: err.message });
        return;
      }
      if (err?.code === '23505') {
        res.status(409).json({
          error: err.message || 'Account email or Company Staff ID already exists in this organization.',
          code: 'CONFLICT',
        });
        return;
      }
      if (!isInMemoryFallbackAllowed()) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }

      const emailLower = email.trim().toLowerCase();
      const offlineMem = upsertOfflineTeamMember(targetTeamId, {
        id: userId,
        userId,
        teamId: targetTeamId,
        email,
        name,
        role: initialRole,
        skillArea: prefilledSkillArea || 'Staff Member',
        membershipStatus: initialStatus,
        companyStaffId: prefilledCompanyStaffId,
        assignedBranch: prefilledAssignedBranch,
        authorizedBranches: prefilledAuthorizedBranches,
      });
      inMemoryUsersByEmail.set(emailLower, {
        id: userId,
        teamId: targetTeamId,
        email,
        name,
        passwordHash,
        role: initialRole,
        membershipStatus: initialStatus,
        emailVerified: false,
      });
      const devVerificationCode = sendWelcomeAndVerificationForSignup({
        email: emailLower,
        userId,
        name,
        orgName: targetTeamName,
        role: initialRole,
      });
      if (initialStatus === 'ACTIVE') {
        bindPreAssignedShiftsOffline(targetTeamId, userId, email);
      }
      const memberships = upsertUserMembershipOffline(userId, {
        membershipId: offlineMem.membershipId,
        teamId: targetTeamId,
        teamName: targetTeamName,
        role: initialRole,
        membershipStatus: initialStatus,
        rotaEmployeeId: offlineMem.rotaEmployeeId,
        companyStaffId: offlineMem.companyStaffId ?? null,
        assignedBranch: prefilledAssignedBranch,
        authorizedBranches: prefilledAuthorizedBranches,
      });

      const accessToken = issueSessionAccessToken({ userId, teamId: targetTeamId, email, role: initialRole });
      res.status(201).json({
        accessToken,
        refreshToken: 'dev_refresh_' + crypto.randomUUID(),
        ...(devVerificationCode ? { devVerificationCode } : {}),
        user: {
          id: userId,
          teamId: targetTeamId,
          teamName: targetTeamName,
          email,
          emailVerified: false,
          name,
          role: initialRole,
          skillArea: prefilledSkillArea,
          mobile: prefilledMobile,
          membershipStatus: initialStatus,
          memberships,
        },
      });
      return;
    }
  }

  // COMPANY / OWNER SIGNUP: Starts with 14-Day Free Trial (BUSINESS tier, 40 seats, full access)
  const teamId = crypto.randomUUID();
  const generatedInviteCode = `ROTA-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const trialStartsAt = new Date();
  const trialEndsAt = new Date(trialStartsAt.getTime() + TRIAL_DURATION_DAYS * 24 * 60 * 60 * 1000);
  const resolvedOrgName = teamName || `${name}'s Organization`;
  const resolvedIndustry = industry
    ? normalizeIndustryKey(industry)
    : inferIndustryFromName(resolvedOrgName) || 'other';
  const resolvedCustomIndustry = customIndustry?.trim() || undefined;
  const matchedCountry = countryCode ? resolveCountry(countryCode) : null;
  if (countryCode && !matchedCountry) {
    res.status(400).json({ error: 'Invalid ISO 3166-1 alpha-2 countryCode.' });
    return;
  }
  const resolvedCountryCode = matchedCountry?.isoCode;
  const resolvedCountryName = matchedCountry?.name || (countryName?.trim() || undefined);

  try {
    const orgName = resolvedOrgName;
    const createdOwnerMem = await primaryDb.transaction().execute(async (trx) => {
      await trx
        .insertInto('teams')
        .values({
          id: teamId,
          name: orgName,
          plan: 'BUSINESS',
          seats_limit: TRIAL_SEAT_LIMIT,
          invite_code: generatedInviteCode,
          country_code: resolvedCountryCode || null,
          country_name: resolvedCountryName || null,
          industry: resolvedIndustry,
          custom_industry: resolvedCustomIndustry || null,
          subscription_status: 'TRIALING',
          trial_starts_at: trialStartsAt,
          trial_ends_at: trialEndsAt,
          updated_at: trialStartsAt,
        })
        .execute();

      await trx
        .insertInto('users')
        .values({
          id: userId,
          team_id: teamId,
          email,
          email_verified: false,
          password_hash: passwordHash,
          name,
          role: 'OWNER',
          membership_status: 'ACTIVE',
          updated_at: trialStartsAt,
        })
        .execute();

      const inserted = await trx
        .insertInto('team_memberships')
        .values({
          id: crypto.randomUUID(),
          user_id: userId,
          team_id: teamId,
          role: 'OWNER',
          membership_status: 'ACTIVE',
          updated_at: trialStartsAt,
        })
        .returning(['id', 'rota_employee_id', 'company_staff_id'])
        .executeTakeFirst();

      await trx
        .insertInto('user_settings')
        .values({
          user_id: userId,
          updated_at: trialStartsAt,
        })
        .execute();

      return inserted;
    });

    inMemoryTeams.set(teamId, {
      id: teamId,
      name: orgName,
      plan: 'BUSINESS',
      seatsLimit: TRIAL_SEAT_LIMIT,
      extraSeats: 0,
      inviteCode: generatedInviteCode,
      subscriptionStatus: 'TRIALING',
      trialStartsAt,
      trialEndsAt,
      industry: resolvedIndustry,
      ...(resolvedCustomIndustry ? { customIndustry: resolvedCustomIndustry } : {}),
      ...(resolvedCountryCode ? { countryCode: resolvedCountryCode, countryName: resolvedCountryName } : {}),
    });

    const memberships = upsertUserMembershipOffline(userId, {
      membershipId: createdOwnerMem?.id,
      teamId,
      teamName: orgName,
      role: 'OWNER',
      membershipStatus: 'ACTIVE',
      rotaEmployeeId: createdOwnerMem?.rota_employee_id,
      companyStaffId: createdOwnerMem?.company_staff_id ?? null,
    });

    const emailLower = email.trim().toLowerCase();
    const devVerificationCode = sendWelcomeAndVerificationForSignup({
      email: emailLower,
      userId,
      name,
      orgName,
      role: 'OWNER',
    });

    const accessToken = issueSessionAccessToken({ userId, teamId, email, role: 'OWNER' });
    const { rawRefreshToken } = await issueRefreshToken(primaryPool, userId);

    res.status(201).json({
      accessToken,
      refreshToken: rawRefreshToken,
      ...(devVerificationCode ? { devVerificationCode } : {}),
      user: {
        id: userId,
        teamId,
        teamName: orgName,
        email,
        emailVerified: false,
        name,
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships,
      },
      team: {
        id: teamId,
        name: orgName,
        plan: 'BUSINESS',
        seatsLimit: TRIAL_SEAT_LIMIT,
        subscriptionStatus: 'TRIALING',
        trialStartsAt: trialStartsAt.toISOString(),
        trialEndsAt: trialEndsAt.toISOString(),
        inviteCode: generatedInviteCode,
        industry: resolvedIndustry,
        ...(resolvedCustomIndustry ? { customIndustry: resolvedCustomIndustry } : {}),
        ...(resolvedCountryCode ? { countryCode: resolvedCountryCode, countryName: resolvedCountryName } : {}),
      },
    });
  } catch (dbErr: any) {
    if (dbErr?.code === '23505') {
      res.status(409).json({ error: 'An account with this email already exists.', code: 'EMAIL_EXISTS' });
      return;
    }
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable. Unable to create organization.' });
      return;
    }

    const emailLower = email.trim().toLowerCase();
    const orgName = teamName || `${name}'s Organization`;
    inMemoryTeams.set(teamId, {
      id: teamId,
      name: orgName,
      plan: 'BUSINESS',
      seatsLimit: TRIAL_SEAT_LIMIT,
      extraSeats: 0,
      inviteCode: generatedInviteCode,
      subscriptionStatus: 'TRIALING',
      trialStartsAt,
      trialEndsAt,
      industry: resolvedIndustry,
      ...(resolvedCustomIndustry ? { customIndustry: resolvedCustomIndustry } : {}),
      ...(resolvedCountryCode ? { countryCode: resolvedCountryCode, countryName: resolvedCountryName } : {}),
    });
    const offlineOwner = upsertOfflineTeamMember(teamId, {
      id: userId,
      userId,
      teamId,
      email,
      name,
      role: 'OWNER',
      skillArea: 'Operations Lead',
      membershipStatus: 'ACTIVE',
    });
    inMemoryUsersByEmail.set(emailLower, {
      id: userId,
      teamId,
      email,
      name,
      passwordHash,
      role: 'OWNER',
      membershipStatus: 'ACTIVE',
      emailVerified: false,
    });
    const devVerificationCode = sendWelcomeAndVerificationForSignup({
      email: emailLower,
      userId,
      name,
      orgName,
      role: 'OWNER',
    });
    const memberships = upsertUserMembershipOffline(userId, {
      membershipId: offlineOwner.membershipId,
      teamId,
      teamName: orgName,
      role: 'OWNER',
      membershipStatus: 'ACTIVE',
      rotaEmployeeId: offlineOwner.rotaEmployeeId,
    });

    const accessToken = issueSessionAccessToken({ userId, teamId, email, role: 'OWNER' });
    res.status(201).json({
      accessToken,
      refreshToken: 'dev_refresh_' + crypto.randomUUID(),
      ...(devVerificationCode ? { devVerificationCode } : {}),
      user: {
        id: userId,
        teamId,
        teamName: orgName,
        email,
        emailVerified: false,
        name,
        role: 'OWNER',
        membershipStatus: 'ACTIVE',
        memberships,
      },
      team: {
        id: teamId,
        name: teamName || `${name}'s Organization`,
        plan: 'BUSINESS',
        seatsLimit: TRIAL_SEAT_LIMIT,
        subscriptionStatus: 'TRIALING',
        trialStartsAt: trialStartsAt.toISOString(),
        trialEndsAt: trialEndsAt.toISOString(),
        inviteCode: generatedInviteCode,
        industry: resolvedIndustry,
        ...(resolvedCustomIndustry ? { customIndustry: resolvedCustomIndustry } : {}),
        ...(resolvedCountryCode ? { countryCode: resolvedCountryCode, countryName: resolvedCountryName } : {}),
      },
    });
  }
});

// Profile Update Endpoint
const ProfileUpdateSchema = z.object({
  name: z.string().min(2).optional(),
  mobile: z.string().optional(),
  location: z.string().optional(),
  language: z.string().optional(),
  gender: z.string().optional(),
  skillArea: z.string().optional(),
  dateOfBirth: z.string().optional(),
});

app.patch('/api/users/me', authenticate, async (req: Request, res: Response): Promise<void> => {
  const parse = ProfileUpdateSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Validation failed', details: parse.error.issues });
    return;
  }

  const d = parse.data;
  const changedLabels: string[] = [];
  if (d.name !== undefined) changedLabels.push('Name');
  if (d.mobile !== undefined) changedLabels.push('Mobile');
  if (d.location !== undefined) changedLabels.push('Location');
  if (d.language !== undefined) changedLabels.push('Preferred language');
  if (d.gender !== undefined) changedLabels.push('Gender');
  if (d.skillArea !== undefined) changedLabels.push('Role specialty');
  if (d.dateOfBirth !== undefined) changedLabels.push('Date of birth');

  try {
    await primaryPool.query(
      `UPDATE users SET
        name = COALESCE($1, name),
        mobile = COALESCE($2, mobile),
        location = COALESCE($3, location),
        language = COALESCE($4, language),
        gender = COALESCE($5, gender),
        skill_area = COALESCE($6, skill_area),
        date_of_birth = COALESCE($7, date_of_birth),
        updated_at = NOW()
       WHERE id = $8`,
      [d.name, d.mobile, d.location, d.language, d.gender, d.skillArea, d.dateOfBirth, req.user!.id]
    );
  } catch {
    // Graceful offline update
  }

  const emailLower = req.user!.email.trim().toLowerCase();
  const memUser = inMemoryUsersByEmail.get(emailLower);
  if (memUser && d.name !== undefined) {
    memUser.name = d.name;
  }
  if (req.user?.team_id) {
    const members = inMemoryMembersByTeam.get(req.user.team_id);
    if (members) {
      const m = members.find((item) => item.id === req.user!.id || item.email?.toLowerCase() === emailLower);
      if (m) {
        if (d.name !== undefined) m.name = d.name;
        if (d.skillArea !== undefined) m.skillArea = d.skillArea;
        if (d.mobile !== undefined) m.mobile = d.mobile;
      }
    }
  }

  let devSecurityToken: string | undefined;
  if (changedLabels.length > 0) {
    devSecurityToken = triggerSecurityAlert({
      userId: req.user!.id,
      email: emailLower,
      name: d.name || memUser?.name,
      actionTitle: 'Profile information updated',
      details: `Updated fields: ${changedLabels.join(', ')}.`,
      req,
    });
  }

  res.json({
    success: true,
    updates: d,
    ...(devSecurityToken ? { devSecurityToken } : {}),
  });
});

// Change Account Email Address (requires current password for password accounts; re-verifies new email; alerts both addresses)
const ChangeEmailSchema = z.object({
  newEmail: z.string().email('Enter a valid email address.'),
  currentPassword: z.string().optional(),
});

app.patch('/api/users/me/email', authenticate, async (req: Request, res: Response): Promise<void> => {
  const parse = ChangeEmailSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: parse.error.issues[0]?.message || 'Enter a valid email address.' });
    return;
  }

  const oldEmailLower = req.user!.email.trim().toLowerCase();
  const newEmailRaw = parse.data.newEmail.trim();
  const newEmailLower = newEmailRaw.toLowerCase();

  if (oldEmailLower === newEmailLower) {
    res.status(400).json({ error: 'New email matches your current email address.' });
    return;
  }

  if (inMemoryUsersByEmail.has(newEmailLower)) {
    res.status(409).json({ error: 'An account with this email already exists.', code: 'EMAIL_EXISTS' });
    return;
  }

  let verifiedCurrentPassword = false;
  const memUser = inMemoryUsersByEmail.get(oldEmailLower);
  if (memUser) {
    const isPasswordless = memUser.passwordHash.startsWith('google_oauth_');
    if (!isPasswordless) {
      if (!parse.data.currentPassword || !verifyPassword(parse.data.currentPassword, memUser.passwordHash)) {
        res.status(401).json({ error: 'Current password is incorrect.' });
        return;
      }
      verifiedCurrentPassword = true;
    }
  }

  try {
    const existingRes = await primaryPool.query(
      'SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id <> $2 LIMIT 1',
      [newEmailLower, req.user!.id]
    );
    if (existingRes.rowCount && existingRes.rowCount > 0) {
      res.status(409).json({ error: 'An account with this email already exists.', code: 'EMAIL_EXISTS' });
      return;
    }

    if (!verifiedCurrentPassword) {
      const uRes = await primaryPool.query('SELECT password_hash FROM users WHERE id = $1 LIMIT 1', [req.user!.id]);
      const dbHash: string | undefined = uRes.rows[0]?.password_hash;
      if (dbHash && !dbHash.startsWith('google_oauth_')) {
        if (!parse.data.currentPassword || !verifyPassword(parse.data.currentPassword, dbHash)) {
          res.status(401).json({ error: 'Current password is incorrect.' });
          return;
        }
      }
    }

    await primaryPool.query(
      'UPDATE users SET email = $1, email_verified = false, updated_at = NOW() WHERE id = $2',
      [newEmailLower, req.user!.id]
    );
  } catch { }

  if (memUser) {
    inMemoryUsersByEmail.delete(oldEmailLower);
    inMemoryUsersByEmail.set(newEmailLower, {
      ...memUser,
      email: newEmailRaw,
      emailVerified: false,
    });
  }
  emailVerificationStatusByEmail.delete(oldEmailLower);
  setUserEmailVerifiedState(newEmailLower, false);

  if (req.user?.team_id) {
    const members = inMemoryMembersByTeam.get(req.user.team_id);
    if (members) {
      const m = members.find((item) => item.id === req.user!.id || item.email?.toLowerCase() === oldEmailLower);
      if (m) m.email = newEmailRaw;
    }
  }

  const devVerificationCode = issueVerificationCodeForUser(newEmailLower, req.user!.id);
  const devSecurityToken = triggerSecurityAlert({
    userId: req.user!.id,
    email: oldEmailLower,
    name: memUser?.name,
    actionTitle: 'Email address changed',
    details: `Your Rota account email was changed from ${oldEmailLower} to ${newEmailLower}.`,
    req,
    extraRecipients: [newEmailLower],
  });

  const nextToken = issueSessionAccessToken({
    userId: req.user!.id,
    teamId: req.user!.team_id,
    email: newEmailLower,
    role: req.user!.role,
  });

  res.json({
    success: true,
    accessToken: nextToken,
    user: {
      id: req.user!.id,
      email: newEmailLower,
      emailVerified: false,
    },
    ...(devVerificationCode ? { devVerificationCode } : {}),
    ...(devSecurityToken ? { devSecurityToken } : {}),
  });
});

// Change Password (requires current password for password users; revokes other sessions & sends alert)
const ChangePasswordSchema = z.object({
  currentPassword: z.string().optional(),
  newPassword: z.string().superRefine((val, ctx) => {
    const err = validatePasswordAgainstPolicy(val, true);
    if (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: err });
    }
  }),
});

app.post('/api/users/me/password', authenticate, async (req: Request, res: Response): Promise<void> => {
  const parse = ChangePasswordSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: parse.error.issues[0]?.message || 'Invalid password format.' });
    return;
  }

  const emailLower = req.user!.email.trim().toLowerCase();
  const memUser = inMemoryUsersByEmail.get(emailLower);
  let verifiedCurrent = false;

  if (memUser) {
    const isPasswordless = memUser.passwordHash.startsWith('google_oauth_');
    if (!isPasswordless) {
      if (!parse.data.currentPassword || !verifyPassword(parse.data.currentPassword, memUser.passwordHash)) {
        res.status(401).json({ error: 'Current password is incorrect.' });
        return;
      }
      verifiedCurrent = true;
    }
  }

  const nextHash = hashPassword(parse.data.newPassword);

  try {
    if (!verifiedCurrent) {
      const uRes = await primaryPool.query('SELECT password_hash FROM users WHERE id = $1 LIMIT 1', [req.user!.id]);
      const dbHash: string | undefined = uRes.rows[0]?.password_hash;
      if (dbHash && !dbHash.startsWith('google_oauth_')) {
        if (!parse.data.currentPassword || !verifyPassword(parse.data.currentPassword, dbHash)) {
          res.status(401).json({ error: 'Current password is incorrect.' });
          return;
        }
      }
    }

    await primaryPool.query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [
      nextHash,
      req.user!.id,
    ]);
    await logoutAllDevices(primaryPool, req.user!.id);
  } catch { }

  if (memUser) {
    memUser.passwordHash = nextHash;
  }

  bumpUserSecurityEpoch(req.user!.id);
  const accessToken = issueSessionAccessToken({
    userId: req.user!.id,
    teamId: req.user!.team_id,
    email: emailLower,
    role: req.user!.role,
  });

  let refreshToken = 'dev_refresh_' + crypto.randomUUID();
  try {
    const issued = await issueRefreshToken(primaryPool, req.user!.id);
    refreshToken = issued.rawRefreshToken;
  } catch { }

  const devSecurityToken = triggerSecurityAlert({
    userId: req.user!.id,
    email: emailLower,
    name: memUser?.name,
    actionTitle: 'Password changed',
    details: 'Your Rota account password was updated. All other active sessions were signed out.',
    req,
  });

  res.json({
    success: true,
    accessToken,
    refreshToken,
    ...(devSecurityToken ? { devSecurityToken } : {}),
  });
});

// Security Alert Account Lock & Recovery Endpoints ("If this wasn't you" button in alert emails)
app.get('/api/auth/security-alert/open', async (req: Request, res: Response): Promise<void> => {
  const token = String(req.query.token || '').trim();
  if (!token) {
    res.status(400).send('<h1>Invalid security link</h1><p>Missing verification token.</p>');
    return;
  }

  const outcome = await redeemSecurityAlertToken(token);
  if (!outcome.ok) {
    res.status(outcome.status).send(`<h1>Unable to process security action</h1><p>${outcome.error}</p>`);
    return;
  }

  const loginUrl = `rota://auth?mode=LOGIN&email=${encodeURIComponent(outcome.email)}`;
  res.status(200).send(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Account Secured · Rota</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#F0F4FF;color:#0F172A;margin:0;padding:32px 16px;">
  <div style="max-width:480px;margin:0 auto;background:#FFFFFF;border-radius:20px;padding:28px;border:1px solid #DBEAFE;">
    <div style="display:inline-block;background:#DC2626;color:#FFFFFF;font-size:12px;font-weight:700;padding:4px 10px;border-radius:999px;margin-bottom:14px;">SECURITY ACTION COMPLETE</div>
    <h1 style="margin:0 0 10px;font-size:22px;">All active sessions signed out</h1>
    <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#475569;">We have immediately signed out all devices for <strong>${outcome.email}</strong> after the reported action: <strong>${outcome.actionTitle}</strong>.</p>
    <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#475569;">Next step: sign back in and update your password, or use recovery token <code style="background:#EFF6FF;padding:2px 6px;border-radius:6px;color:#1D4ED8;">${outcome.resetToken}</code>.</p>
    <a href="${loginUrl}" style="display:inline-block;background:#2563EB;color:#FFFFFF;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:12px;">Open Rota to Reset Password</a>
  </div>
</body>
</html>`);
});

app.post('/api/auth/security-alert/lock', async (req: Request, res: Response): Promise<void> => {
  const rawToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  if (!rawToken) {
    res.status(400).json({ error: 'Security token is required.' });
    return;
  }
  const outcome = await redeemSecurityAlertToken(rawToken);
  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error });
    return;
  }
  res.json({
    locked: true,
    sessionsRevoked: true,
    email: outcome.email,
    resetToken: outcome.resetToken,
    expiresAt: outcome.expiresAt,
  });
});

// Magic Link Dispatch (Resend -> SMTP -> Dev Preview) + 6-Digit Code Hybrid
const MagicLinkRequestSchema = z.object({
  email: z.string().email('Enter a valid email address'),
});

app.post('/api/auth/magic-link', async (req: Request, res: Response): Promise<void> => {
  const parse = MagicLinkRequestSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Please enter a valid work email address.' });
    return;
  }

  const normalizedEmail = parse.data.email.trim().toLowerCase();
  const magic = createMagicLink(normalizedEmail);
  const magicId = crypto.randomUUID();

  try {
    await primaryPool.query(
      `INSERT INTO magic_links (id, email, token_hash, otp_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [magicId, normalizedEmail, magic.tokenHash, magic.otpHash, magic.expiresAt]
    );
  } catch { }

  inMemoryMagicLinks.set(magic.tokenHash, {
    id: magicId,
    email: normalizedEmail,
    tokenHash: magic.tokenHash,
    otpHash: magic.otpHash,
    attempts: 0,
    isUsed: false,
    expiresAt: magic.expiresAt,
  });

  const publicBase =
    process.env.APP_PUBLIC_URL?.replace(/\/$/, '') ||
    `${req.protocol}://${req.get('host') || 'localhost:4000'}`;
  const openUrl = `${publicBase}/api/auth/magic-link/open?token=${encodeURIComponent(
    magic.rawToken
  )}&email=${encodeURIComponent(normalizedEmail)}`;

  try {
    const mailResult = await sendMagicLinkEmail({
      to: normalizedEmail,
      openUrl,
      otpCode: magic.otpCode,
      expiresMinutes: 15,
    });

    res.json({
      success: true,
      provider: mailResult.provider,
      message: mailResult.previewOnly
        ? 'Dev preview mode: enter the 6-digit code shown below or configure RESEND_API_KEY / SMTP_HOST.'
        : 'Magic sign-in link & 6-digit code sent to your email.',
      expiresAt: magic.expiresAt,
      ...(mailResult.previewOnly
        ? { devOtpCode: magic.otpCode, magicUrl: magic.magicUrl, openUrl }
        : {}),
    });
  } catch (err: any) {
    res.status(502).json({ error: err.message || 'Failed to dispatch magic link email.' });
  }
});

// HTTPS Email Button Bounce Page -> Opens native `rota://auth/magic-link?...`
app.get('/api/auth/magic-link/open', (req: Request, res: Response): void => {
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  const email = typeof req.query.email === 'string' ? req.query.email : '';
  const appUrl = `rota://auth/magic-link?token=${encodeURIComponent(token)}&email=${encodeURIComponent(email)}`;
  const safeAppUrl = appUrl.replace(/"/g, '&quot;');

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Opening Rota...</title>
  <script>window.location.href = ${JSON.stringify(appUrl)};</script>
</head>
<body style="font-family:system-ui,sans-serif;background:#F0F4FF;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;">
  <div style="background:#FFFFFF;border:1px solid #DBEAFE;border-radius:18px;padding:28px;max-width:420px;text-align:center;">
    <h2 style="margin:0 0 8px 0;color:#0F172A;">Open Rota App</h2>
    <p style="margin:0 0 18px 0;color:#475569;font-size:14px;">Tap below if the Rota app did not open automatically.</p>
    <a href="${safeAppUrl}" style="display:inline-block;background:#2563EB;color:#FFFFFF;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:10px;">Continue to Rota</a>
  </div>
</body>
</html>`);
});

// Single-Use Magic Link Token OR 6-Digit Code Verification
const VerifyMagicLinkSchema = z.object({
  token: z.string().min(10).optional(),
  email: z.string().email().optional(),
  code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit verification code').optional(),
});

app.post('/api/auth/magic-link/verify', async (req: Request, res: Response): Promise<void> => {
  const parse = VerifyMagicLinkSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: parse.error.issues[0]?.message || 'Invalid verification payload.' });
    return;
  }

  const { token, email, code } = parse.data;
  if (!token && !(email && code)) {
    res.status(400).json({ error: 'Provide either a magic link token or your email + 6-digit code.' });
    return;
  }

  const normalizedEmail = email?.trim().toLowerCase();
  const tokenHash = token ? crypto.createHash('sha256').update(token.trim()).digest('hex') : undefined;
  const codeHash = code ? crypto.createHash('sha256').update(code.trim()).digest('hex') : undefined;

  let verifiedEmail: string | null = null;

  try {
    const dbRes = tokenHash
      ? await primaryPool.query(
        `SELECT id, email, token_hash, otp_hash, attempts, is_used, expires_at
           FROM magic_links WHERE token_hash = $1 LIMIT 1`,
        [tokenHash]
      )
      : await primaryPool.query(
        `SELECT id, email, token_hash, otp_hash, attempts, is_used, expires_at
           FROM magic_links WHERE LOWER(email) = $1 ORDER BY created_at DESC LIMIT 1`,
        [normalizedEmail]
      );

    if (dbRes.rowCount && dbRes.rowCount > 0) {
      const rec = dbRes.rows[0];
      if (rec.is_used) {
        res.status(400).json({ error: 'This sign-in code has already been used. Request a new one.' });
        return;
      }
      if (new Date(rec.expires_at).getTime() <= Date.now()) {
        res.status(400).json({ error: 'This sign-in code has expired (15-minute limit). Request a new one.' });
        return;
      }
      if (rec.attempts >= 5) {
        res.status(429).json({ error: 'Too many invalid attempts. Please request a new code.' });
        return;
      }

      if (codeHash && rec.otp_hash !== codeHash) {
        await primaryPool.query(`UPDATE magic_links SET attempts = attempts + 1 WHERE id = $1`, [rec.id]);
        res.status(401).json({ error: 'Incorrect 6-digit code. Please double-check your email.' });
        return;
      }

      await primaryPool.query(`UPDATE magic_links SET is_used = TRUE WHERE id = $1`, [rec.id]);
      verifiedEmail = rec.email;
    }
  } catch { }

  if (!verifiedEmail) {
    let memRec = tokenHash ? inMemoryMagicLinks.get(tokenHash) : undefined;
    if (!memRec && normalizedEmail) {
      const candidates = Array.from(inMemoryMagicLinks.values())
        .filter((m) => m.email === normalizedEmail)
        .sort((a, b) => b.expiresAt.getTime() - a.expiresAt.getTime());
      memRec = candidates[0];
    }

    if (!memRec) {
      res.status(404).json({ error: 'No active magic link found for this email. Request a new code.' });
      return;
    }
    if (memRec.isUsed) {
      res.status(400).json({ error: 'This sign-in code has already been used. Request a new one.' });
      return;
    }
    if (memRec.expiresAt.getTime() <= Date.now()) {
      res.status(400).json({ error: 'This sign-in code has expired. Request a new one.' });
      return;
    }
    if (memRec.attempts >= 5) {
      res.status(429).json({ error: 'Too many invalid attempts. Please request a new code.' });
      return;
    }
    if (codeHash && memRec.otpHash !== codeHash) {
      memRec.attempts += 1;
      res.status(401).json({ error: 'Incorrect 6-digit code. Please double-check your email.' });
      return;
    }

    memRec.isUsed = true;
    verifiedEmail = memRec.email;
  }

  // Verification of a magic link confirms email ownership
  setUserEmailVerifiedState(verifiedEmail, true);

  // Look up user & memberships (DB first, then offline/dev store)
  try {
    const pool = await getDbClientForRead();
    const uRes = await pool.query(
      `SELECT id, team_id, email, name, role, membership_status, skill_area, mobile
       FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
      [verifiedEmail]
    );
    if (uRes.rowCount && uRes.rowCount > 0) {
      const u = uRes.rows[0];
      const mRes = await pool.query(
        `SELECT tm.id as "membershipId", tm.team_id as "teamId", t.name as "teamName",
                tm.role, tm.membership_status as "membershipStatus",
                tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId",
                tm.assigned_branch as "assignedBranch", tm.authorized_branches as "authorizedBranches",
                tm.joined_at as "joinedAt"
         FROM team_memberships tm JOIN teams t ON t.id = tm.team_id
         WHERE tm.user_id = $1 ORDER BY tm.joined_at DESC`,
        [u.id]
      );
      const memberships =
        mRes.rows.length > 0
          ? mRes.rows
          : [
            {
              teamId: u.team_id,
              teamName: getOrCreateOfflineTeam(u.team_id).name,
              role: u.role,
              membershipStatus: u.membership_status,
              joinedAt: new Date().toISOString(),
            },
          ];
      const accessToken = generateAccessToken({
        userId: u.id,
        teamId: u.team_id,
        email: u.email,
        role: u.role,
      });
      const { rawRefreshToken } = await issueRefreshToken(primaryPool, u.id);
      res.json({
        accessToken,
        refreshToken: rawRefreshToken,
        user: {
          id: u.id,
          teamId: u.team_id,
          teamName: memberships[0]?.teamName,
          email: u.email,
          emailVerified: true,
          name: u.name,
          role: u.role,
          membershipStatus: u.membership_status,
          skillArea: u.skill_area,
          mobile: u.mobile,
          memberships,
        },
      });
      return;
    }
  } catch { }

  const devUserId = 'usr_' + crypto.createHash('md5').update(verifiedEmail).digest('hex').substring(0, 10);
  const existingMems = inMemoryMembershipsByUser.get(devUserId);
  const matchedInvites = !existingMems ? await findPendingInvitesByEmail(verifiedEmail, true) : [];

  let memberships = existingMems || [];
  let primaryTeamId = memberships[0]?.teamId || '';
  let primaryTeamName = memberships[0]?.teamName || '';
  let primaryRole: 'OWNER' | 'MANAGER' | 'STAFF' = memberships[0]?.role || 'STAFF';
  let primaryStatus: 'ACTIVE' | 'PENDING' | 'UNASSIGNED' =
    (memberships[0]?.membershipStatus as any) || 'UNASSIGNED';

  if (matchedInvites.length > 0) {
    const inv = matchedInvites[0];
    memberships = upsertUserMembershipOffline(devUserId, {
      teamId: inv.teamId,
      teamName: inv.teamName,
      role: inv.role,
      membershipStatus: 'ACTIVE',
      companyStaffId: inv.companyStaffId ?? null,
      assignedBranch: inv.assignedBranch ?? null,
      authorizedBranches: inv.authorizedBranches ?? null,
    });
    primaryTeamId = inv.teamId;
    primaryTeamName = inv.teamName;
    primaryRole = inv.role;
    primaryStatus = 'ACTIVE';
    bindPreAssignedShiftsOffline(inv.teamId, devUserId, verifiedEmail);
  }

  const accessToken = generateAccessToken({
    userId: devUserId,
    teamId: primaryTeamId,
    email: verifiedEmail,
    role: primaryRole,
  });

  res.json({
    accessToken,
    refreshToken: 'dev_refresh_' + devUserId,
    user: {
      id: devUserId,
      teamId: primaryTeamId,
      teamName: primaryTeamName || undefined,
      email: verifiedEmail,
      emailVerified: true,
      name: matchedInvites[0]?.fullName || verifiedEmail.split('@')[0],
      role: primaryRole,
      membershipStatus: primaryStatus,
      memberships,
    },
  });
});

// Google Sign-In
const GoogleAuthSchema = z.object({
  idToken: z.string().min(10, 'Google ID token required'),
  teamId: z.string().uuid().optional(),
});

app.post('/api/auth/google', async (req: Request, res: Response): Promise<void> => {
  const parse = GoogleAuthSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Validation failed', details: parse.error.issues });
    return;
  }

  try {
    const googleProfile = await verifyGoogleIdToken(parse.data.idToken);
    const session = await handleGoogleSignIn(primaryPool, googleProfile, parse.data.teamId);
    setUserEmailVerifiedState(googleProfile.email, true);
    res.json(session);
  } catch (err: any) {
    res.status(401).json({ error: err.message || 'Google authentication failed' });
  }
});

// Post-onboarding Email Verification (Send / Resend & Confirm 6-digit OTP)
app.post('/api/auth/verification/send', authenticate, async (req: Request, res: Response): Promise<void> => {
  const email = req.user?.email;
  const userId = req.user?.id || 'user';
  if (!email) {
    res.status(400).json({ error: 'Account email is unavailable.' });
    return;
  }

  if (isUserEmailVerified(email)) {
    res.json({ verified: true, emailVerified: true });
    return;
  }

  const normalized = email.trim().toLowerCase();
  const existing = inMemoryEmailVerifications.get(normalized);
  if (existing) {
    const elapsedMs = Date.now() - existing.sentAt.getTime();
    if (elapsedMs < EMAIL_VERIFICATION_COOLDOWN_MS) {
      const waitSeconds = Math.max(1, Math.ceil((EMAIL_VERIFICATION_COOLDOWN_MS - elapsedMs) / 1000));
      res.status(429).json({
        error: `Please wait ${waitSeconds}s before requesting another verification code.`,
        cooldownSeconds: waitSeconds,
      });
      return;
    }
  }

  const devVerificationCode = issueVerificationCodeForUser(normalized, userId);
  res.json({
    sent: true,
    cooldownSeconds: EMAIL_VERIFICATION_COOLDOWN_MS / 1000,
    ...(devVerificationCode ? { devVerificationCode } : {}),
  });
});

const VerifyEmailCodeSchema = z.object({
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit verification code.'),
});

app.post('/api/auth/verification/verify', authenticate, async (req: Request, res: Response): Promise<void> => {
  const parse = VerifyEmailCodeSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Enter the 6-digit verification code.' });
    return;
  }

  const email = req.user?.email;
  if (!email) {
    res.status(400).json({ error: 'Account email is unavailable.' });
    return;
  }

  const normalized = email.trim().toLowerCase();
  if (isUserEmailVerified(normalized)) {
    res.json({ verified: true, emailVerified: true });
    return;
  }

  const record = inMemoryEmailVerifications.get(normalized);
  if (!record) {
    res.status(400).json({ error: 'No active verification code. Request a new code.' });
    return;
  }
  if (record.expiresAt.getTime() < Date.now()) {
    inMemoryEmailVerifications.delete(normalized);
    res.status(400).json({ error: 'This verification code has expired. Request a new code.' });
    return;
  }
  if (record.attempts >= 5) {
    res.status(429).json({ error: 'Too many invalid attempts. Request a new verification code.' });
    return;
  }

  const providedHash = crypto.createHash('sha256').update(parse.data.code).digest('hex');
  const matches = crypto.timingSafeEqual(Buffer.from(record.otpHash, 'hex'), Buffer.from(providedHash, 'hex'));
  if (!matches) {
    record.attempts += 1;
    res.status(401).json({ error: 'Incorrect 6-digit code. Please check your email and try again.' });
    return;
  }

  inMemoryEmailVerifications.delete(normalized);
  setUserEmailVerifiedState(normalized, true);

  try {
    await primaryPool.query(`UPDATE users SET email_verified = true WHERE LOWER(email) = LOWER($1)`, [normalized]);
  } catch { }

  const verifiedUser = inMemoryUsersByEmail.get(normalized);
  void sendEmailVerifiedConfirmationEmail({
    to: normalized,
    name: verifiedUser?.name,
  }).catch(() => { });

  res.json({ verified: true, emailVerified: true });
});

// -------------------------------------------------------------------
// TEAM INVITES & STAFF APPROVALS (COMPANY ONLY: OWNER / MANAGER)
// -------------------------------------------------------------------
const InviteSchema = z.object({
  email: z.string().email(),
  role: z.enum(['MANAGER', 'STAFF']),
  fullName: z.string().min(2).optional(),
  skillArea: z.string().optional(),
  mobile: z.string().optional(),
  assignedBranch: z.string().max(120).optional(),
  authorizedBranches: z.array(z.string().max(120)).optional(),
  companyStaffId: z.string().max(64).optional().nullable(),
});

app.post('/api/teams/:teamId/invites', authenticate, enforceTenantIsolation, requireRole(['OWNER', 'MANAGER']), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  if (!requireVerifiedEmailForAction(req, res)) {
    return;
  }

  const parse = InviteSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Validation failed', details: parse.error.issues });
    return;
  }

  const teamId = req.params.teamId;
  const cleanCompanyStaffId = normalizeCompanyStaffId(parse.data.companyStaffId);
  const staffIdCheck = await isCompanyStaffIdTaken(teamId, cleanCompanyStaffId);
  if (staffIdCheck.taken) {
    res.status(409).json({
      error: staffIdCheck.conflictMessage || 'Duplicate Company Staff ID within this organization.',
      code: 'DUPLICATE_COMPANY_STAFF_ID',
    });
    return;
  }

  let plan: PlanType = 'TEAM';
  let currentCount = 1;

  try {
    const teamRes = await primaryPool.query('SELECT plan FROM teams WHERE id = $1', [teamId]);
    if (teamRes.rowCount && teamRes.rowCount > 0) {
      plan = teamRes.rows[0].plan;
    }

    const countRes = await primaryPool.query(
      `SELECT COUNT(*)::int as count FROM team_memberships WHERE team_id = $1 AND membership_status IN ('ACTIVE', 'PENDING')`,
      [teamId]
    );
    currentCount = countRes.rows[0].count;
  } catch {
    const offlineTeam = getOrCreateOfflineTeam(teamId);
    plan = offlineTeam.plan;
    const members = inMemoryMembersByTeam.get(teamId) || [];
    currentCount = Math.max(1, members.length);
  }

  try {
    const offlineTeam = getOrCreateOfflineTeam(teamId);
    const invite = createTeamInvite(
      teamId,
      parse.data.email,
      parse.data.role,
      currentCount,
      plan,
      {
        fullName: parse.data.fullName?.trim(),
        skillArea: parse.data.skillArea?.trim(),
        inviteCode: offlineTeam.inviteCode,
      }
    );

    const cleanAssignedBranch = parse.data.assignedBranch?.trim() || null;
    const cleanAuthorizedBranches = normalizeAuthorizedBranches(cleanAssignedBranch, parse.data.authorizedBranches);

    const tokenHash = crypto.createHash('sha256').update(invite.rawToken).digest('hex');

    try {
      await withTenantTransaction(teamId, async (trx) => {
        await trx
          .updateTable('team_invitations')
          .set({ status: 'EXPIRED' })
          .where('team_id', '=', teamId)
          .where('status', '=', 'PENDING')
          .where('expires_at', '<=', new Date())
          .execute();

        await trx
          .insertInto('team_invitations')
          .values({
            id: invite.inviteId,
            team_id: teamId,
            email: parse.data.email.trim(),
            full_name: parse.data.fullName?.trim() || null,
            skill_area: parse.data.skillArea?.trim() || null,
            mobile: parse.data.mobile?.trim() || null,
            invite_code: offlineTeam.inviteCode,
            role: parse.data.role,
            assigned_branch: cleanAssignedBranch,
            authorized_branches: cleanAuthorizedBranches.length > 0 ? cleanAuthorizedBranches : null,
            company_staff_id: cleanCompanyStaffId,
            token_hash: tokenHash,
            status: 'PENDING',
            invited_by: req.user!.id,
            expires_at: invite.expiresAt,
          })
          .execute();
      });
    } catch (dbErr: any) {
      if (dbErr?.code === '23505') {
        res.status(409).json({
          error: dbErr.message || 'Company Staff ID is already assigned or reserved in this organization.',
          code: 'DUPLICATE_COMPANY_STAFF_ID',
        });
        return;
      }
      if (!isInMemoryFallbackAllowed()) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }
    }

    const existingInvites = inMemoryInvitationsByTeam.get(teamId) || [];
    inMemoryInvitationsByTeam.set(teamId, [
      {
        id: invite.inviteId,
        tokenHash,
        teamId,
        teamName: offlineTeam.name,
        inviteCode: offlineTeam.inviteCode,
        email: parse.data.email.trim(),
        fullName: parse.data.fullName?.trim() || parse.data.email.split('@')[0],
        skillArea: parse.data.skillArea?.trim() || (parse.data.role === 'MANAGER' ? 'Schedule Coordinator' : 'Staff Member'),
        mobile: parse.data.mobile?.trim(),
        role: parse.data.role,
        ...(cleanAssignedBranch ? { assignedBranch: cleanAssignedBranch } : {}),
        ...(cleanAuthorizedBranches.length > 0 ? { authorizedBranches: cleanAuthorizedBranches } : {}),
        companyStaffId: cleanCompanyStaffId,
        status: 'PENDING',
        expiresAt: invite.expiresAt,
      },
      ...existingInvites,
    ]);

    const publicBase =
      process.env.APP_PUBLIC_URL?.replace(/\/$/, '') ||
      `${req.protocol}://${req.get('host') || 'localhost:4000'}`;
    const openUrl = `${publicBase}/api/invites/open?token=${encodeURIComponent(
      invite.rawToken
    )}&code=${encodeURIComponent(offlineTeam.inviteCode)}&email=${encodeURIComponent(
      parse.data.email.trim()
    )}`;

    let emailError: string | null = null;
    const mailResult = await sendTeamInviteEmail({
      to: parse.data.email.trim(),
      inviteeName: parse.data.fullName?.trim(),
      companyName: offlineTeam.name,
      role: parse.data.role,
      skillArea: parse.data.skillArea?.trim(),
      inviteUrl: openUrl,
      inviteCode: offlineTeam.inviteCode,
    }).catch((mailErr: any) => {
      emailError = mailErr?.message || 'Email delivery failed.';
      console.error('[INVITE MAIL ERROR]', emailError);
      return null;
    });

    res.status(201).json({
      success: true,
      inviteId: invite.inviteId,
      rawToken: invite.rawToken,
      inviteCode: offlineTeam.inviteCode,
      companyStaffId: cleanCompanyStaffId,
      deepLink: invite.deepLink,
      openUrl,
      expiresAt: invite.expiresAt,
      emailProvider: mailResult?.provider || getMailDiagnostics().provider,
      emailDelivered: Boolean(mailResult && !mailResult.previewOnly),
      emailError,
    });
  } catch (err: any) {
    res.status(403).json({ error: err.message });
  }
});

app.get('/api/teams/:teamId/invites', authenticate, enforceTenantIsolation, requireRole(['OWNER', 'MANAGER']), async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  try {
    const rows = await withTenantTransaction(
      teamId,
      async (trx) => {
        await trx
          .updateTable('team_invitations')
          .set({ status: 'EXPIRED' })
          .where('team_id', '=', teamId)
          .where('status', '=', 'PENDING')
          .where('expires_at', '<=', new Date())
          .execute();
        return trx
          .selectFrom('team_invitations')
          .select([
            'id',
            'email',
            'full_name as fullName',
            'skill_area as skillArea',
            'mobile',
            'invite_code as inviteCode',
            'role',
            'assigned_branch as assignedBranch',
            'authorized_branches as authorizedBranches',
            'company_staff_id as companyStaffId',
            'status',
            'expires_at as expiresAt',
            'created_at as createdAt',
          ])
          .where('team_id', '=', teamId)
          .where('status', '=', 'PENDING')
          .orderBy('created_at', 'desc')
          .execute();
      }
    );
    res.json({ invites: rows });
    return;
  } catch {
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }

  const now = Date.now();
  const list = (inMemoryInvitationsByTeam.get(teamId) || [])
    .filter((i) => i.status === 'PENDING' && i.expiresAt.getTime() > now)
    .map((i) => ({
      id: i.id,
      email: i.email,
      fullName: i.fullName,
      skillArea: i.skillArea,
      mobile: i.mobile,
      inviteCode: i.inviteCode,
      role: i.role,
      assignedBranch: i.assignedBranch || null,
      authorizedBranches: i.authorizedBranches || null,
      companyStaffId: i.companyStaffId || null,
      status: i.status,
      expiresAt: i.expiresAt.toISOString(),
    }));
  res.json({ invites: list });
});

app.post('/api/teams/:teamId/invites/:inviteId/cancel', authenticate, enforceTenantIsolation, requireRole(['OWNER', 'MANAGER']), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const { teamId, inviteId } = req.params;
  let updated = false;
  try {
    const dbRes = await withTenantTransaction(teamId, (trx) =>
      trx
        .updateTable('team_invitations')
        .set({ status: 'CANCELLED' })
        .where('team_id', '=', teamId)
        .where('id', '=', inviteId)
        .where('status', '=', 'PENDING')
        .executeTakeFirst()
    );
    updated = Number(dbRes.numUpdatedRows || 0) > 0;
  } catch {
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }

  const offlineList = inMemoryInvitationsByTeam.get(teamId) || [];
  inMemoryInvitationsByTeam.set(
    teamId,
    offlineList.map((inv) => {
      if (inv.id === inviteId && inv.status === 'PENDING') {
        updated = true;
        return { ...inv, status: 'CANCELLED' };
      }
      return inv;
    })
  );

  if (!updated) {
    res.status(404).json({ error: 'Pending invitation not found.' });
    return;
  }
  res.json({ success: true, inviteId, status: 'CANCELLED' });
});

// HTTPS/HTTP Invite Email Button Bounce Page -> Opens native `rota://invite?...` or Web Browser `/invite?...`
app.get('/api/invites/open', (req: Request, res: Response): void => {
  const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
  const email = typeof req.query.email === 'string' ? req.query.email.trim() : '';

  const queryParams = new URLSearchParams();
  if (token) queryParams.set('token', token);
  if (code) queryParams.set('code', code);
  if (email) queryParams.set('email', email);
  const qs = queryParams.toString();

  const appUrl = `rota://invite${qs ? `?${qs}` : ''}`;
  const reqHost = req.get('host') || 'localhost:4000';
  const configuredWebBase = (process.env.ROTA_PUBLIC_URL || process.env.WEB_APP_URL || '').trim().replace(/\/$/, '');
  const webBase = configuredWebBase
    ? configuredWebBase
    : reqHost.includes(':4000')
      ? `${req.protocol}://${reqHost.replace(':4000', ':8081')}`
      : 'https://app.rota.work';
  const webUrl = `${webBase}/invite${qs ? `?${qs}` : ''}`;

  const safeAppUrl = appUrl.replace(/"/g, '&quot;');
  const safeWebUrl = webUrl.replace(/"/g, '&quot;');
  const safeCode = code.replace(/[<>&"]/g, '');

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Accept Your Rota Invitation</title>
  <script>
    if (/Android|iPhone|iPad|iPod/i.test(navigator.userAgent)) {
      window.location.href = ${JSON.stringify(appUrl)};
    }
  </script>
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#F0F4FF;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px;">
  <div style="background:#FFFFFF;border:1px solid #DBEAFE;border-radius:18px;padding:28px;max-width:440px;width:100%;text-align:center;box-shadow:0 10px 30px rgba(37,99,235,0.08);">
    <div style="width:44px;height:44px;line-height:44px;margin:0 auto 12px auto;border-radius:12px;background:#2563EB;color:#FFFFFF;font-size:20px;font-weight:800;">R</div>
    <h2 style="margin:0 0 8px 0;color:#0F172A;font-size:22px;">Join Your Team on Rota</h2>
    <p style="margin:0 0 20px 0;color:#475569;font-size:14px;line-height:1.5;">Tap below to complete your sign-up and view your assigned shifts.</p>
    <a href="${safeAppUrl}" style="display:block;background:#2563EB;color:#FFFFFF;text-decoration:none;font-weight:700;padding:13px 20px;border-radius:12px;margin-bottom:10px;font-size:15px;">Open in Rota Mobile App</a>
    <a href="${safeWebUrl}" style="display:block;background:#EFF6FF;color:#1D4ED8;border:1px solid #BFDBFE;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:12px;font-size:15px;">Sign Up in Browser</a>
    ${safeCode ? `<p style="margin:18px 0 0 0;font-size:12px;color:#64748B;">Company Invite Code: <strong style="color:#0F172A;">${safeCode}</strong></p>` : ''}
  </div>
</body>
</html>`);
});

// Mail configuration diagnostics & live SMTP connection test
app.get('/api/mail/status', authenticate, (_req: Request, res: Response): void => {
  res.json(getMailDiagnostics());
});

app.post('/api/mail/verify', authenticate, async (_req: Request, res: Response): Promise<void> => {
  const result = await verifySmtpConnection();
  res.status(result.ok ? 200 : 502).json(result);
});

// Public pre-signup invite resolution (`?token=...` for Targeted Personal Invite, `?code=...` for Universal Link)
app.get('/api/invites/resolve', async (req: Request, res: Response): Promise<void> => {
  const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  const code = typeof req.query.code === 'string' ? extractInviteCode(req.query.code) : '';

  if (token) {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    try {
      const pool = await getDbClientForRead();
      const dbRes = await pool.query(
        `SELECT id, team_id as "teamId", team_name as "teamName", invite_code as "inviteCode",
                email, full_name as "fullName", skill_area as "skillArea", mobile,
                role, status, assigned_branch as "assignedBranch", authorized_branches as "authorizedBranches",
                company_staff_id as "companyStaffId", expires_at as "expiresAt"
         FROM resolve_pending_invite_by_token($1)
         LIMIT 1`,
        [tokenHash]
      );
      if (dbRes.rowCount && dbRes.rowCount > 0) {
        const row = dbRes.rows[0];
        const shiftsRes = await withTenantPgClient(
          row.teamId,
          (client) =>
            client.query(
              `SELECT id, role_required as "roleRequired", department, branch, location, start_time as "startTime", end_time as "endTime"
               FROM shifts
               WHERE team_id = $1 AND LOWER(invited_email) = LOWER($2)
               ORDER BY start_time ASC
               LIMIT 5`,
              [row.teamId, row.email]
            ),
          pool
        );
        res.json({
          valid: true,
          mode: 'PERSONAL',
          ...row,
          preAssignedShiftsCount: shiftsRes.rows.length,
          preAssignedShifts: shiftsRes.rows,
        });
        return;
      }
    } catch { }

    for (const invites of inMemoryInvitationsByTeam.values()) {
      const found = invites.find(
        (i) => i.tokenHash === tokenHash && i.status === 'PENDING' && i.expiresAt.getTime() > Date.now()
      );
      if (found) {
        const teamShifts = inMemoryShiftsByTeam.get(found.teamId) || [];
        const preAssigned = teamShifts.filter(
          (s) => s.invitedEmail && s.invitedEmail.toLowerCase() === found.email.toLowerCase()
        );
        res.json({
          valid: true,
          mode: 'PERSONAL',
          id: found.id,
          teamId: found.teamId,
          teamName: found.teamName,
          inviteCode: found.inviteCode,
          email: found.email,
          fullName: found.fullName,
          skillArea: found.skillArea,
          mobile: found.mobile,
          role: found.role,
          assignedBranch: found.assignedBranch,
          authorizedBranches: found.authorizedBranches,
          companyStaffId: found.companyStaffId || null,
          expiresAt: found.expiresAt,
          preAssignedShiftsCount: preAssigned.length,
          preAssignedShifts: preAssigned.slice(0, 5),
        });
        return;
      }
    }

    res.status(404).json({ valid: false, error: 'Invite link is invalid or has expired.' });
    return;
  }

  if (code) {
    let teamId = resolveOfflineTeamByInviteCode(code).id;
    let teamName = resolveOfflineTeamByInviteCode(code).name;
    let openShiftsCount = 0;

    try {
      const pool = await getDbClientForRead();
      const teamRes = await pool.query(`SELECT id, name FROM teams WHERE invite_code = $1 LIMIT 1`, [code]);
      if (teamRes.rowCount && teamRes.rowCount > 0) {
        teamId = teamRes.rows[0].id;
        teamName = teamRes.rows[0].name;
      }
      const openRes = await withTenantPgClient(
        teamId,
        (client) => client.query(`SELECT COUNT(*)::int as cnt FROM shifts WHERE team_id = $1 AND status = 'OPEN'`, [teamId]),
        pool
      );
      openShiftsCount = openRes.rows[0]?.cnt || 0;
    } catch {
      openShiftsCount = (inMemoryShiftsByTeam.get(teamId) || []).filter((s) => s.status === 'OPEN').length;
    }

    res.json({
      valid: true,
      mode: 'UNIVERSAL',
      teamId,
      teamName,
      inviteCode: code,
      role: 'STAFF',
      openShiftsCount,
    });
    return;
  }

  res.status(400).json({ valid: false, error: 'Missing invite token or code.' });
});

// Rescue lookup when invited staff downloads app directly and types their email
app.get('/api/invites/lookup', async (req: Request, res: Response): Promise<void> => {
  const email = typeof req.query.email === 'string' ? req.query.email.trim().toLowerCase() : '';
  if (!email) {
    res.json({ found: false, invites: [] });
    return;
  }

  const results = await findPendingInvitesByEmail(email, false);
  res.json({ found: results.length > 0, invites: results });
});

// List Team Members & Pending Join Requests (Company Only)
app.get('/api/teams/:teamId/members', authenticate, enforceTenantIsolation, requireRole(['OWNER', 'MANAGER']), async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  try {
    const result = await getDbClientForRead().then((pool) =>
      pool.query(
        `SELECT u.id, u.id as "userId", tm.id as "membershipId",
                tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId",
                u.email, u.name, tm.role, tm.membership_status as "membershipStatus",
                u.skill_area as "skillArea", tm.assigned_branch as "assignedBranch",
                tm.authorized_branches as "authorizedBranches", tm.joined_at as "createdAt"
         FROM users u
         JOIN team_memberships tm ON tm.user_id = u.id
         WHERE tm.team_id = $1
         ORDER BY tm.joined_at DESC`,
        [teamId]
      )
    );
    if (result.rows.length > 0) {
      res.json({ members: result.rows });
      return;
    }
  } catch { }

  const members = inMemoryMembersByTeam.get(teamId) || [];
  res.json({
    members: members.map((m) => ({
      ...m,
      userId: m.userId || m.id,
      membershipId: m.membershipId || m.id,
      rotaEmployeeId: m.rotaEmployeeId || allocateOfflineRotaEmployeeId(teamId),
      companyStaffId: m.companyStaffId ?? null,
    })),
  });
});

const UpdateMemberIdentitySchema = z.object({
  companyStaffId: z.string().max(64).nullable().optional(),
  rotaEmployeeId: z.string().optional(),
});

app.patch(
  '/api/teams/:teamId/members/:userId/identity',
  authenticate,
  enforceTenantIsolation,
  requireRole(['OWNER', 'MANAGER']),
  requireActiveWorkspace,
  async (req: Request, res: Response): Promise<void> => {
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'rotaEmployeeId')) {
      res.status(403).json({
        error: 'Rota Employee ID is immutable and cannot be edited or reassigned by organization administrators.',
        code: 'IMMUTABLE_ROTA_EMPLOYEE_ID',
      });
      return;
    }

    const parse = UpdateMemberIdentitySchema.safeParse(req.body);
    if (!parse.success) {
      res.status(400).json({ error: 'Invalid employee identity payload', details: parse.error.issues });
      return;
    }

    const { teamId, userId } = req.params;
    const cleanStaffId = normalizeCompanyStaffId(parse.data.companyStaffId);

    const conflict = await isCompanyStaffIdTaken(teamId, cleanStaffId, { excludeUserId: userId });
    if (conflict.taken) {
      res.status(409).json({
        error: conflict.conflictMessage || 'Duplicate Company Staff ID within this organization.',
        code: 'DUPLICATE_COMPANY_STAFF_ID',
      });
      return;
    }

    let updatedRow: { id: string; rota_employee_id: string; company_staff_id: string | null } | undefined;
    try {
      const dbRes = await primaryPool.query<{ id: string; rota_employee_id: string; company_staff_id: string | null }>(
        `UPDATE team_memberships
         SET company_staff_id = $1, updated_at = NOW()
         WHERE team_id = $2 AND user_id = $3 AND membership_status <> 'REJECTED'
         RETURNING id, rota_employee_id, company_staff_id`,
        [cleanStaffId, teamId, userId]
      );
      if (!dbRes.rowCount || dbRes.rowCount === 0) {
        if (!inMemoryMembersByTeam.get(teamId)?.some((m) => m.id === userId)) {
          res.status(404).json({ error: 'Employee membership not found in this organization.' });
          return;
        }
      } else {
        updatedRow = dbRes.rows[0];
      }
      await markUserWrite(req.user!.id);
    } catch (err: any) {
      if (err?.code === '23505') {
        res.status(409).json({
          error: err.message || 'Company Staff ID is already assigned in this organization.',
          code: 'DUPLICATE_COMPANY_STAFF_ID',
        });
        return;
      }
      if (err?.code === '23514') {
        res.status(403).json({ error: err.message });
        return;
      }
      if (!isInMemoryFallbackAllowed()) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }
    }

    const mems = inMemoryMembersByTeam.get(teamId) || [];
    let resolvedOffline: any;
    inMemoryMembersByTeam.set(
      teamId,
      mems.map((m) => {
        if (m.id === userId) {
          resolvedOffline = { ...m, companyStaffId: cleanStaffId };
          return resolvedOffline;
        }
        return m;
      })
    );

    const userMems = inMemoryMembershipsByUser.get(userId) || [];
    if (userMems.length > 0) {
      inMemoryMembershipsByUser.set(
        userId,
        userMems.map((m) => (m.teamId === teamId ? { ...m, companyStaffId: cleanStaffId } : m))
      );
    }

    res.json({
      success: true,
      userId,
      teamId,
      membershipId: updatedRow?.id || resolvedOffline?.membershipId,
      rotaEmployeeId: updatedRow?.rota_employee_id || resolvedOffline?.rotaEmployeeId,
      companyStaffId: updatedRow ? updatedRow.company_staff_id : cleanStaffId,
    });
  }
);

const UpdateMemberWorkplaceSchema = z.object({
  assignedBranch: z.string().max(120).nullable().optional(),
  authorizedBranches: z.array(z.string().max(120)).nullable().optional(),
});

app.patch(
  '/api/teams/:teamId/members/:userId/workplace',
  authenticate,
  enforceTenantIsolation,
  requireRole(['OWNER', 'MANAGER']),
  requireActiveWorkspace,
  async (req: Request, res: Response): Promise<void> => {
    const parse = UpdateMemberWorkplaceSchema.safeParse(req.body);
    if (!parse.success) {
      res.status(400).json({ error: 'Invalid workplace scope', details: parse.error.issues });
      return;
    }
    const { teamId, userId } = req.params;
    const assignedBranch = parse.data.assignedBranch?.trim() || null;
    const normalizedBranches = normalizeAuthorizedBranches(assignedBranch, parse.data.authorizedBranches);

    try {
      await primaryPool.query(
        `UPDATE team_memberships
         SET assigned_branch = $1, authorized_branches = $2, updated_at = NOW()
         WHERE team_id = $3 AND user_id = $4`,
        [assignedBranch, normalizedBranches.length > 0 ? normalizedBranches : null, teamId, userId]
      );
    } catch {
      if (!isInMemoryFallbackAllowed()) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }
    }

    const mems = inMemoryMembersByTeam.get(teamId) || [];
    inMemoryMembersByTeam.set(
      teamId,
      mems.map((m) =>
        m.id === userId
          ? {
            ...m,
            assignedBranch,
            authorizedBranches: normalizedBranches.length > 0 ? normalizedBranches : null,
          }
          : m
      )
    );
    const userMems = inMemoryMembershipsByUser.get(userId) || [];
    if (userMems.length > 0) {
      inMemoryMembershipsByUser.set(
        userId,
        userMems.map((m: any) =>
          m.teamId === teamId
            ? {
              ...m,
              assignedBranch,
              authorizedBranches: normalizedBranches.length > 0 ? normalizedBranches : null,
            }
            : m
        )
      );
    }

    res.json({
      success: true,
      userId,
      teamId,
      assignedBranch,
      authorizedBranches: normalizedBranches,
    });
  }
);

// Approve or Reject Staff Joining Team (Company Only)
const ReviewMemberSchema = z.object({
  decision: z.enum(['APPROVE', 'REJECT']),
  email: z.string().email().optional(),
});

app.post('/api/teams/:teamId/members/:userId/review', authenticate, enforceTenantIsolation, requireRole(['OWNER', 'MANAGER']), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const parse = ReviewMemberSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Validation failed', details: parse.error.issues });
    return;
  }

  const { teamId, userId } = req.params;
  const emailHint = parse.data.email?.trim().toLowerCase();
  const newStatus = parse.data.decision === 'APPROVE' ? 'ACTIVE' : 'REJECTED';

  const cached = inMemoryMembersByTeam.get(teamId) || [];
  const matchedOffline = cached.find(
    (m) => m.id === userId || (emailHint && m.email?.toLowerCase().trim() === emailHint)
  );
  let targetUserId = matchedOffline?.id || userId;

  try {
    if (emailHint && targetUserId.startsWith('mem-')) {
      const byEmail = await primaryPool.query(
        `SELECT u.id
         FROM users u
         INNER JOIN team_memberships tm ON tm.user_id = u.id AND tm.team_id = $1
         WHERE LOWER(u.email) = LOWER($2)
         LIMIT 1`,
        [teamId, emailHint]
      );
      if (byEmail.rowCount && byEmail.rowCount > 0) {
        targetUserId = byEmail.rows[0].id;
      }
    }

    if (newStatus === 'ACTIVE') {
      const teamRes = await primaryPool.query('SELECT plan FROM teams WHERE id = $1', [teamId]);
      const countRes = await primaryPool.query(
        `SELECT COUNT(*)::int as count FROM team_memberships WHERE team_id = $1 AND membership_status = 'ACTIVE'`,
        [teamId]
      );
      if (teamRes.rowCount && teamRes.rowCount > 0) {
        assertSeatCapacityAllowed(teamRes.rows[0].plan, countRes.rows[0].count + 1);
      }
    }

    await primaryPool.query(
      `UPDATE users SET membership_status = $1, updated_at = NOW() WHERE id = $2 AND team_id = $3`,
      [newStatus, targetUserId, teamId]
    );
    await primaryPool.query(
      `UPDATE team_memberships SET membership_status = $1, updated_at = NOW() WHERE user_id = $2 AND team_id = $3`,
      [newStatus, targetUserId, teamId]
    );
    if (newStatus === 'ACTIVE') {
      const userInfo = await primaryPool.query(`SELECT email FROM users WHERE id = $1`, [targetUserId]);
      const memberEmail = userInfo.rows[0]?.email || emailHint;
      if (memberEmail) {
        await withTenantPgClient(teamId, (client) =>
          client.query(
            `UPDATE shifts SET user_id = $1, updated_at = NOW()
             WHERE team_id = $2 AND LOWER(invited_email) = LOWER($3) AND user_id IS NULL`,
            [targetUserId, teamId, memberEmail]
          )
        );
      }
    }
  } catch (err: any) {
    if (err.message?.includes('hard limit')) {
      res.status(403).json({ error: err.message });
      return;
    }
  }

  inMemoryMembersByTeam.set(
    teamId,
    cached.map((m) => (m.id === targetUserId ? { ...m, membershipStatus: newStatus } : m))
  );
  if (newStatus === 'ACTIVE' && matchedOffline) {
    bindPreAssignedShiftsOffline(teamId, targetUserId, matchedOffline.email);
  }
  const existingUserMems = inMemoryMembershipsByUser.get(targetUserId) || [];
  if (existingUserMems.length > 0) {
    inMemoryMembershipsByUser.set(
      targetUserId,
      existingUserMems.map((m) => (m.teamId === teamId ? { ...m, membershipStatus: newStatus } : m))
    );
  }

  res.json({
    success: true,
    userId: targetUserId,
    membershipStatus: newStatus,
    message: newStatus === 'ACTIVE' ? 'Staff member approved and added to team roster.' : 'Membership request rejected.',
  });
});

// Forgot Password
app.post('/api/auth/forgot-password', async (req: Request, res: Response): Promise<void> => {
  const { email } = req.body;
  if (!email) {
    res.status(400).json({ error: 'Email is required' });
    return;
  }
  const reset = createPasswordResetToken(email);
  res.json({
    success: true,
    message: 'If account exists, password reset token generated',
    resetToken: reset.rawToken,
    expiresAt: reset.expiresAt,
  });
});

// -------------------------------------------------------------------
// ACTIVITY FEED
// -------------------------------------------------------------------
app.get('/api/teams/:teamId/activity', authenticate, enforceTenantIsolation, async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  const cursor = req.query.cursor as string | undefined;
  const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 20;
  const scope = await getMemberWorkplaceScope(teamId, req.user!.id);
  const viewerRole = ((scope.role || req.user!.role) as 'OWNER' | 'MANAGER' | 'STAFF') || 'STAFF';

  try {
    const pool = await getDbClientForRead(req.user!.id);
    const result = await getActivityFeedCursorPaginated(pool, teamId, {
      cursor,
      limit,
      viewerRole,
      viewerUserId: req.user!.id,
    });
    if (result.items.length > 0 || !isInMemoryFallbackAllowed()) {
      res.json(result);
      return;
    }
  } catch {
    if (!isInMemoryFallbackAllowed()) {
      res.json({ items: [], nextCursor: null, hasMore: false });
      return;
    }
  }

  const isManager = viewerRole === 'OWNER' || viewerRole === 'MANAGER';
  const memItems = (inMemoryActivityFeedByTeam.get(teamId) || []).filter((item) => {
    if (isManager) return true;
    const vis = item.visibility || 'ALL';
    if (vis === 'ALL') return true;
    if (vis === 'MANAGERS_AND_TARGET' && item.targetUserId === req.user!.id) return true;
    return false;
  });
  res.json({
    items: memItems.slice(0, limit),
    nextCursor: null,
    hasMore: false,
  });
});

// -------------------------------------------------------------------
// SHIFTS (Company: Create / Modify / Reassign; Staff: Read-Only + Swap / Dispute)
// -------------------------------------------------------------------
const CreateShiftRotationSchema = z.object({
  roleRequired: z.string().min(2),
  department: z.string().default('General'),
  branch: z.string().optional(),
  location: z.string().optional(),
  startTime: z.string(),
  endTime: z.string(),
  rotationPattern: z.string().default('4-On 4-Off'),
  assignedStaffName: z.string().optional(),
  assignedUserId: z.string().min(1).optional(),
  invitedEmail: z.string().email().optional(),
  status: z.enum(['PUBLISHED', 'SWAP_REQUESTED', 'DRAFT', 'OPEN']).default('PUBLISHED'),
  notes: z.string().optional(),
});

app.patch(
  '/api/teams/:teamId/industry',
  authenticate,
  enforceTenantIsolation,
  requireRole(['OWNER', 'MANAGER']),
  async (req: Request, res: Response): Promise<void> => {
    const teamId = req.params.teamId;
    const rawIndustry = typeof req.body?.industry === 'string' ? req.body.industry : '';
    const customIndustry =
      typeof req.body?.customIndustry === 'string' ? req.body.customIndustry.trim().slice(0, 80) : undefined;
    const normalizedIndustry = normalizeIndustryKey(rawIndustry);
    try {
      await primaryDb
        .updateTable('teams')
        .set({
          industry: normalizedIndustry,
          custom_industry: customIndustry || null,
          updated_at: new Date(),
        })
        .where('id', '=', teamId)
        .execute();
    } catch {
      if (!isInMemoryFallbackAllowed()) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }
    }
    const team = getOrCreateOfflineTeam(teamId);
    team.industry = normalizedIndustry;
    team.customIndustry = customIndustry || undefined;
    res.json({
      success: true,
      industry: team.industry,
      ...(team.customIndustry ? { customIndustry: team.customIndustry } : {}),
    });
  }
);

app.patch(
  '/api/teams/:teamId/country',
  authenticate,
  enforceTenantIsolation,
  requireRole(['OWNER', 'MANAGER']),
  async (req: Request, res: Response): Promise<void> => {
    const teamId = req.params.teamId;
    const rawCode = typeof req.body?.countryCode === 'string' ? req.body.countryCode : '';
    const matched = resolveCountry(rawCode);
    if (!matched) {
      res.status(400).json({ error: 'Provide a valid ISO 3166-1 alpha-2 countryCode.' });
      return;
    }
    try {
      await primaryDb
        .updateTable('teams')
        .set({
          country_code: matched.isoCode,
          country_name: matched.name,
          updated_at: new Date(),
        })
        .where('id', '=', teamId)
        .execute();
    } catch {
      if (!isInMemoryFallbackAllowed()) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }
    }
    const team = getOrCreateOfflineTeam(teamId);
    team.countryCode = matched.isoCode;
    team.countryName = matched.name;
    res.json({
      success: true,
      countryCode: matched.isoCode,
      countryName: matched.name,
    });
  }
);

app.get('/api/teams/:teamId/shifts', authenticate, enforceTenantIsolation, async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  const requesterScope = await getMemberWorkplaceScope(teamId, req.user!.id);
  const filterByWorkplace = (rows: any[]) => {
    if (req.user!.role !== 'STAFF') return rows;
    return rows.filter((s) => isBranchAllowedForScope(s.branch, requesterScope));
  };

  const offlineTeam = getOrCreateOfflineTeam(teamId);
  let teamMeta = {
    id: offlineTeam.id,
    name: offlineTeam.name,
    plan: offlineTeam.plan,
    seatsLimit: offlineTeam.seatsLimit,
    subscriptionStatus: offlineTeam.subscriptionStatus,
    trialEndsAt: offlineTeam.trialEndsAt.toISOString(),
    inviteCode: offlineTeam.inviteCode,
    industry: offlineTeam.industry,
    ...(offlineTeam.customIndustry ? { customIndustry: offlineTeam.customIndustry } : {}),
    ...(offlineTeam.countryCode ? { countryCode: offlineTeam.countryCode, countryName: offlineTeam.countryName } : {}),
  };

  try {
    const readDb = await getKyselyForRead(req.user!.id);
    const dbTeam = await readDb
      .selectFrom('teams')
      .select([
        'id',
        'name',
        'plan',
        'seats_limit',
        'subscription_status',
        'trial_ends_at',
        'invite_code',
        'industry',
        'custom_industry',
        'country_code',
        'country_name',
      ])
      .where('id', '=', teamId)
      .executeTakeFirst();
    if (dbTeam) {
      teamMeta = {
        id: dbTeam.id,
        name: dbTeam.name,
        plan: dbTeam.plan as any,
        seatsLimit: dbTeam.seats_limit,
        subscriptionStatus: dbTeam.subscription_status as SubscriptionStatus,
        trialEndsAt: new Date(dbTeam.trial_ends_at).toISOString(),
        inviteCode: dbTeam.invite_code || offlineTeam.inviteCode,
        industry: dbTeam.industry || offlineTeam.industry,
        ...(dbTeam.custom_industry ? { customIndustry: dbTeam.custom_industry } : {}),
        ...(dbTeam.country_code
          ? { countryCode: dbTeam.country_code, countryName: dbTeam.country_name || undefined }
          : {}),
      };
    }

    const pool = await getDbClientForRead(req.user!.id);
    const result = await withTenantPgClient(
      teamId,
      (client) =>
        client.query(
          `SELECT s.id, s.team_id as "teamId", s.role_required as "roleRequired", s.department, s.branch, s.location,
                  s.rotation_pattern as "rotationPattern", s.notes, s.start_time as "startTime", s.end_time as "endTime", s.status,
                  COALESCE(s.needs_coverage, false) as "needsCoverage",
                  COALESCE(s.conflict_flag, false) as "conflictFlag",
                  s.conflict_reason as "conflictReason",
                  s.user_id as "assignedUserId", tm.id as "assignedMembershipId",
                  tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId",
                  s.invited_email as "invitedEmail",
                  COALESCE(u.name, inv.full_name, s.invited_email) as "assignedStaffName"
           FROM shifts s
           LEFT JOIN users u ON u.id = s.user_id
           LEFT JOIN team_memberships tm ON tm.user_id = s.user_id AND tm.team_id = s.team_id AND tm.membership_status <> 'REJECTED'
           LEFT JOIN LATERAL (
             SELECT ti.full_name
             FROM team_invitations ti
             WHERE ti.team_id = s.team_id
               AND s.invited_email IS NOT NULL
               AND LOWER(ti.email) = LOWER(s.invited_email)
             ORDER BY ti.created_at DESC
             LIMIT 1
           ) inv ON TRUE
           WHERE s.team_id = $1
           ORDER BY s.start_time ASC`,
          [teamId]
        ),
      pool
    );
    if (result.rows.length > 0) {
      res.json({ shifts: filterByWorkplace(result.rows), teamId, team: teamMeta, lastUpdated: new Date().toISOString() });
      return;
    }
  } catch {
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }

  const cached = inMemoryShiftsByTeam.get(teamId) || [];
  res.json({ shifts: filterByWorkplace(cached), teamId, team: teamMeta, lastUpdated: new Date().toISOString() });
});

app.get('/api/teams/:teamId/shifts/upcoming', authenticate, enforceTenantIsolation, async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  const requesterScope = await getMemberWorkplaceScope(teamId, req.user!.id);
  const cached = (inMemoryShiftsByTeam.get(teamId) || []).filter(
    (s) => req.user!.role !== 'STAFF' || isBranchAllowedForScope(s.branch, requesterScope)
  );
  res.json({ shifts: cached, teamId, lastUpdated: new Date().toISOString() });
});

// Only OWNER / MANAGER can create shifts (blocked if trial expired -> read-only mode)
app.post('/api/teams/:teamId/shifts', authenticate, enforceTenantIsolation, requireRole(['OWNER', 'MANAGER']), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const parse = CreateShiftRotationSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Validation failed', details: parse.error.issues });
    return;
  }

  const teamId = req.params.teamId;
  const teamName = getOrCreateOfflineTeam(teamId).name;
  const explicitAssignedUserId = parse.data.assignedUserId;
  const resolved = await resolveTeamAssignee(teamId, {
    assignedUserId: parse.data.assignedUserId,
    invitedEmail: parse.data.invitedEmail,
    assignedStaffName: parse.data.assignedStaffName,
    status: parse.data.status,
  });

  if (resolved.ambiguousNameConflict) {
    res.status(409).json({
      error: resolved.errorMessage || 'Multiple employees match this name. Select a specific employee ID.',
      code: 'AMBIGUOUS_EMPLOYEE_NAME',
    });
    return;
  }

  if (resolved.externalEmailConflict || resolved.invalidAssignee) {
    res.status(403).json({
      error: resolved.errorMessage || 'Employee email is not a valid member or pending invitee of this organization.',
    });
    return;
  }

  if (resolved.assignedUserId) {
    const scope = await getMemberWorkplaceScope(teamId, resolved.assignedUserId);
    if (!scope.exists && (explicitAssignedUserId || inMemoryMembersByTeam.has(teamId))) {
      res.status(403).json({ error: 'Cannot assign shift to an employee outside this organization.' });
      return;
    }
    if (scope.exists && !isBranchAllowedForScope(parse.data.branch, scope)) {
      res.status(403).json({
        error: `Employee is not authorized for workplace "${parse.data.branch}".`,
      });
      return;
    }
    const timeOffChk = await checkShiftAssignmentRestrictions(
      {
        teamId,
        userId: resolved.assignedUserId,
        startTime: parse.data.startTime,
        endTime: parse.data.endTime,
        includePendingRequests: false,
      },
      {
        getDbClientForRead,
        inMemoryTimeOffByTeam,
        inMemoryAvailabilityByTeamUser,
        inMemoryAvailabilityRequestsByTeam,
      }
    );
    if (timeOffChk.conflict) {
      res.status(409).json({
        error: timeOffChk.reason || 'Employee has approved time off during this shift.',
        code: 'APPROVED_TIME_OFF_CONFLICT',
      });
      return;
    }
  }

  const shiftId = crypto.randomUUID();
  const newShift = {
    id: shiftId,
    teamId,
    teamName,
    ...parse.data,
    assignedUserId: resolved.assignedUserId,
    userId: resolved.assignedUserId,
    assignedMembershipId: resolved.assignedMembershipId,
    rotaEmployeeId: resolved.rotaEmployeeId,
    companyStaffId: resolved.companyStaffId ?? null,
    invitedEmail: resolved.invitedEmail,
    assignedStaffName: resolved.assignedStaffName || parse.data.assignedStaffName,
    createdAt: new Date().toISOString(),
  };

  try {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const dbUserId = resolved.assignedUserId && uuidRegex.test(resolved.assignedUserId) ? resolved.assignedUserId : null;
    await withTenantTransaction(teamId, (trx) =>
      trx
        .insertInto('shifts')
        .values({
          id: shiftId,
          team_id: teamId,
          user_id: dbUserId,
          invited_email: resolved.invitedEmail || null,
          role_required: parse.data.roleRequired,
          department: parse.data.department,
          branch: parse.data.branch || null,
          location: parse.data.location || null,
          rotation_pattern: parse.data.rotationPattern,
          notes: parse.data.notes || null,
          start_time: new Date(parse.data.startTime),
          end_time: new Date(parse.data.endTime),
          status: parse.data.status,
          updated_at: new Date(),
        })
        .execute()
    );
    await markUserWrite(req.user!.id);
  } catch (err: any) {
    if (err?.code === '23514') {
      res.status(403).json({ error: err.message || 'Shift assignment violates organization or workplace integrity.' });
      return;
    }
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }

  const existing = inMemoryShiftsByTeam.get(teamId) || [];
  inMemoryShiftsByTeam.set(teamId, [newShift, ...existing]);

  res.status(201).json({
    success: true,
    message: 'Shift rotation created successfully',
    shift: newShift,
  });
});

// Only OWNER / MANAGER can modify / reassign shifts
app.patch('/api/teams/:teamId/shifts/:shiftId', authenticate, enforceTenantIsolation, requireRole(['OWNER', 'MANAGER']), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const { teamId, shiftId } = req.params;
  const updates = req.body || {};
  const explicitAssignedUserId = updates.assignedUserId;
  const clearingAssignee = updates.status === 'OPEN';
  const resolved = await resolveTeamAssignee(teamId, {
    assignedUserId: clearingAssignee ? undefined : updates.assignedUserId,
    invitedEmail: clearingAssignee ? undefined : updates.invitedEmail,
    assignedStaffName: clearingAssignee ? 'Unassigned (Open)' : updates.assignedStaffName,
    status: updates.status,
  });

  if (resolved.ambiguousNameConflict) {
    res.status(409).json({
      error: resolved.errorMessage || 'Multiple employees match this name. Select a specific employee ID.',
      code: 'AMBIGUOUS_EMPLOYEE_NAME',
    });
    return;
  }

  if (resolved.externalEmailConflict || resolved.invalidAssignee) {
    res.status(403).json({
      error: resolved.errorMessage || 'Employee email is not a valid member or pending invitee of this organization.',
    });
    return;
  }

  if (resolved.assignedUserId) {
    const scope = await getMemberWorkplaceScope(teamId, resolved.assignedUserId);
    if (!scope.exists && (explicitAssignedUserId || inMemoryMembersByTeam.has(teamId))) {
      res.status(403).json({ error: 'Cannot assign shift to an employee outside this organization.' });
      return;
    }
    if (scope.exists && !isBranchAllowedForScope(updates.branch, scope)) {
      res.status(403).json({ error: `Employee is not authorized for workplace "${updates.branch}".` });
      return;
    }

    let checkStart = updates.startTime as string | undefined;
    let checkEnd = updates.endTime as string | undefined;
    if (!checkStart || !checkEnd) {
      const memShift = (inMemoryShiftsByTeam.get(teamId) || []).find((s) => s.id === shiftId);
      if (memShift) {
        checkStart = checkStart || memShift.startTime;
        checkEnd = checkEnd || memShift.endTime;
      } else {
        try {
          const sRes = await withTenantPgClient(teamId, (client) =>
            client.query(`SELECT start_time as "startTime", end_time as "endTime" FROM shifts WHERE id = $1 AND team_id = $2 LIMIT 1`, [shiftId, teamId])
          );
          if (sRes.rows[0]) {
            checkStart = checkStart || new Date(sRes.rows[0].startTime).toISOString();
            checkEnd = checkEnd || new Date(sRes.rows[0].endTime).toISOString();
          }
        } catch { }
      }
    }
    if (checkStart && checkEnd) {
      const timeOffChk = await checkShiftAssignmentRestrictions(
        {
          teamId,
          userId: resolved.assignedUserId,
          startTime: checkStart,
          endTime: checkEnd,
          includePendingRequests: false,
        },
        {
          getDbClientForRead,
          inMemoryTimeOffByTeam,
          inMemoryAvailabilityByTeamUser,
          inMemoryAvailabilityRequestsByTeam,
        }
      );
      if (timeOffChk.conflict) {
        res.status(409).json({
          error: timeOffChk.reason || 'Employee has approved time off during this shift.',
          code: 'APPROVED_TIME_OFF_CONFLICT',
        });
        return;
      }
    }
  }

  try {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const dbUserId = resolved.assignedUserId && uuidRegex.test(resolved.assignedUserId) ? resolved.assignedUserId : null;
    await withTenantPgClient(teamId, (client) =>
      client.query(
        `UPDATE shifts SET
          role_required = COALESCE($1, role_required),
          department = COALESCE($2, department),
          branch = COALESCE($3, branch),
          location = COALESCE($4, location),
          user_id = CASE WHEN $11::boolean THEN NULL ELSE COALESCE($5, user_id) END,
          invited_email = CASE WHEN $11::boolean THEN NULL ELSE COALESCE($6, invited_email) END,
          status = COALESCE($7, status),
          notes = COALESCE($8, notes),
          start_time = COALESCE($12::timestamptz, start_time),
          end_time = COALESCE($13::timestamptz, end_time),
          updated_at = NOW()
         WHERE id = $9 AND team_id = $10`,
        [
          updates.roleRequired || null,
          updates.department || null,
          updates.branch || null,
          updates.location || null,
          dbUserId,
          resolved.invitedEmail || null,
          updates.status || null,
          updates.notes || null,
          shiftId,
          teamId,
          clearingAssignee,
          updates.startTime || null,
          updates.endTime || null,
        ]
      )
    );
    await markUserWrite(req.user!.id);
  } catch (err: any) {
    if (err?.code === '23514') {
      res.status(403).json({ error: err.message || 'Shift assignment violates organization or workplace integrity.' });
      return;
    }
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }

  const mergedUpdates = {
    ...updates,
    ...(clearingAssignee
      ? {
          assignedUserId: undefined,
          userId: undefined,
          assignedMembershipId: undefined,
          rotaEmployeeId: undefined,
          companyStaffId: null,
          invitedEmail: undefined,
          assignedStaffName: 'Unassigned (Open)',
        }
      : {
          ...(resolved.assignedUserId ? { assignedUserId: resolved.assignedUserId, userId: resolved.assignedUserId } : {}),
          ...(resolved.assignedMembershipId ? { assignedMembershipId: resolved.assignedMembershipId } : {}),
          ...(resolved.rotaEmployeeId ? { rotaEmployeeId: resolved.rotaEmployeeId } : {}),
          ...(resolved.companyStaffId !== undefined ? { companyStaffId: resolved.companyStaffId } : {}),
          ...(resolved.invitedEmail ? { invitedEmail: resolved.invitedEmail } : {}),
          ...(resolved.assignedStaffName ? { assignedStaffName: resolved.assignedStaffName } : {}),
        }),
  };

  const existing = inMemoryShiftsByTeam.get(teamId) || [];
  inMemoryShiftsByTeam.set(
    teamId,
    existing.map((s) => (s.id === shiftId ? { ...s, ...mergedUpdates } : s))
  );

  res.json({ success: true, shiftId, updates: mergedUpdates });
});

app.delete('/api/teams/:teamId/shifts/:shiftId', authenticate, enforceTenantIsolation, requireRole(['OWNER', 'MANAGER']), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const { teamId, shiftId } = req.params;
  try {
    await withTenantTransaction(teamId, (trx) =>
      trx.deleteFrom('shifts').where('id', '=', shiftId).where('team_id', '=', teamId).execute()
    );
  } catch {
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }

  const existing = inMemoryShiftsByTeam.get(teamId) || [];
  inMemoryShiftsByTeam.set(teamId, existing.filter((s) => s.id !== shiftId));

  res.json({ success: true, shiftId });
});

// -------------------------------------------------------------------
// SWAPS & PEER RESPONSES
// -------------------------------------------------------------------
const CreateSwapSchema = z.object({
  shiftId: z.string(),
  targetUserId: z.string().optional(),
});

app.post('/api/teams/:teamId/swaps', authenticate, enforceTenantIsolation, async (req: Request, res: Response): Promise<void> => {
  const parse = CreateSwapSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Invalid input', details: parse.error.issues });
    return;
  }

  const { shiftId, targetUserId } = parse.data;
  const teamId = req.params.teamId;

  // Enforce workplace-level authorization on shift mutations
  if (req.user!.role === 'STAFF') {
    const scope = await getMemberWorkplaceScope(teamId, req.user!.id);
    let shiftBranch: string | null | undefined = (inMemoryShiftsByTeam.get(teamId) || []).find((s) => s.id === shiftId)?.branch;
    if (!shiftBranch) {
      try {
        const bRes = await withTenantPgClient(teamId, (client) =>
          client.query(`SELECT branch FROM shifts WHERE id = $1 AND team_id = $2 LIMIT 1`, [shiftId, teamId])
        );
        shiftBranch = bRes.rows[0]?.branch;
      } catch { }
    }
    if (!isBranchAllowedForScope(shiftBranch, scope)) {
      res.status(403).json({ error: `Workplace access denied for "${shiftBranch}".` });
      return;
    }
  }

  const swapId = crypto.randomUUID();

  try {
    await withTenantPgClient(teamId, (client) =>
      client.query(
        `INSERT INTO shift_swaps (id, team_id, shift_id, requester_id, target_user_id, peer_status, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')`,
        [swapId, teamId, shiftId, req.user!.id, targetUserId || null, targetUserId ? 'PENDING_PEER' : 'ACCEPTED']
      )
    );
    await markUserWrite(req.user!.id);
    await notificationQueue.add('manager-swap-notification', {
      userId: req.user!.id,
      type: 'SWAP_REQUEST',
      title: 'New Shift Swap Requested',
      body: `A staff member requested a swap for shift ${shiftId}`,
      data: { swapId, teamId },
    });
  } catch { }

  res.status(201).json({
    success: true,
    swap: { id: swapId, teamId, shiftId, requesterId: req.user!.id, status: 'PENDING' },
  });
});

// Peer Staff Accept or Reject Swap Offer
// Mutually agreed swaps auto-complete WITHOUT waiting for admin unless a hard conflict exists!
const PeerSwapRespondSchema = z.object({
  decision: z.enum(['ACCEPT', 'REJECT']),
  shiftId: z.string().optional(),
  staffName: z.string().optional(),
});

app.post('/api/teams/:teamId/swaps/:swapId/peer-respond', authenticate, enforceTenantIsolation, async (req: Request, res: Response): Promise<void> => {
  const parse = PeerSwapRespondSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Invalid decision' });
    return;
  }

  const { teamId, swapId } = req.params;
  const { decision, shiftId, staffName } = parse.data;
  const acceptingName = staffName || req.user!.email.split('@')[0];

  if (decision === 'REJECT') {
    try {
      await withTenantPgClient(teamId, (client) =>
        client.query(
          `UPDATE shift_swaps SET peer_status = 'DECLINED', status = 'REJECTED', updated_at = NOW() WHERE id = $1 AND team_id = $2`,
          [swapId, teamId]
        )
      );
    } catch { }

    res.json({
      success: true,
      swapId,
      peerStatus: 'DECLINED',
      status: 'REJECTED',
      autoApproved: false,
      message: 'Swap request declined.',
    });
    return;
  }

  // Enforce workplace authorization for peer responding to swap
  if (req.user!.role === 'STAFF' && shiftId) {
    const scope = await getMemberWorkplaceScope(teamId, req.user!.id);
    const cachedBranch = (inMemoryShiftsByTeam.get(teamId) || []).find((s) => s.id === shiftId)?.branch;
    if (!isBranchAllowedForScope(cachedBranch, scope)) {
      res.status(403).json({ error: `Workplace access denied for "${cachedBranch}".` });
      return;
    }
  }

  // Check if accepting peer has a hard conflict (Overlap / Leave)
  const cachedShifts = inMemoryShiftsByTeam.get(teamId) || [];
  const targetShift = cachedShifts.find((s) => s.id === shiftId);
  let hasHardConflict = false;
  let conflictReason = '';

  if (targetShift) {
    let resolvedMaxWeeklyHours: number | null = null;
    let resolvedMinRestHours: number | null = null;
    try {
      const ruleRes = await primaryPool.query<{ defaultMaxWeeklyHours: number | null; defaultMinRestHours: number | null; memberMaxWeeklyHours: number | null }>(
        `SELECT t.default_weekly_hours_limit::float as "defaultMaxWeeklyHours",
                t.default_min_rest_hours::float as "defaultMinRestHours",
                tm.max_weekly_hours::float as "memberMaxWeeklyHours"
         FROM teams t
         LEFT JOIN team_memberships tm ON tm.team_id = t.id AND tm.user_id = $2
         WHERE t.id = $1
         LIMIT 1`,
        [teamId, req.user!.id]
      );
      const row = ruleRes.rows[0];
      if (row) {
        resolvedMaxWeeklyHours = row.memberMaxWeeklyHours ?? row.defaultMaxWeeklyHours ?? null;
        resolvedMinRestHours = row.defaultMinRestHours ?? null;
      }
    } catch {
      // If config cannot be resolved, do not invent universal policy defaults.
    }

    const alerts = detectShiftConflicts(
      {
        id: targetShift.id,
        assignedUserId: req.user!.id,
        assignedStaffName: acceptingName,
        startTime: targetShift.startTime,
        endTime: targetShift.endTime,
      },
      cachedShifts,
      [],
      [],
      { maxWeeklyHours: resolvedMaxWeeklyHours, minRestHours: resolvedMinRestHours }
    );
    const errAlert = alerts.find((a) => a.severity === 'ERROR');
    if (errAlert) {
      hasHardConflict = true;
      conflictReason = errAlert.message;
    }
  }

  if (hasHardConflict) {
    // Route conflict exception to Admin Pending Approvals
    try {
      await withTenantPgClient(teamId, (client) =>
        client.query(
          `UPDATE shift_swaps SET peer_status = 'ACCEPTED', requires_admin = TRUE, status = 'PENDING', updated_at = NOW() WHERE id = $1 AND team_id = $2`,
          [swapId, teamId]
        )
      );
    } catch { }

    res.json({
      success: true,
      swapId,
      peerStatus: 'ACCEPTED',
      status: 'PENDING',
      autoApproved: false,
      requiresAdmin: true,
      message: `Swap escalated to Admin due to conflict: ${conflictReason}`,
    });
    return;
  }

  // Mutually agreed & clean -> AUTO-APPROVE immediately + broadcast to Team & Admin!
  try {
    await withTenantPgClient(teamId, async (client) => {
      await client.query(
        `UPDATE shift_swaps SET peer_status = 'ACCEPTED', auto_approved = TRUE, requires_admin = FALSE, status = 'APPROVED', updated_at = NOW() WHERE id = $1 AND team_id = $2`,
        [swapId, teamId]
      );
      if (shiftId) {
        await client.query(
          `UPDATE shifts SET user_id = $1, status = 'PUBLISHED', updated_at = NOW() WHERE id = $2 AND team_id = $3`,
          [req.user!.id, shiftId, teamId]
        );
      }
      await client.query(
        `INSERT INTO activity_feed (id, team_id, actor_id, type, details)
         VALUES ($1, $2, $3, 'PEER_SWAP_COMPLETED', $4)`,
        [
          crypto.randomUUID(),
          teamId,
          req.user!.id,
          JSON.stringify({
            message: `${acceptingName} accepted a peer shift swap (auto-confirmed, team notified).`,
            actor: acceptingName,
            shiftId,
          }),
        ]
      );
    });
    await notificationQueue.add('team-swap-broadcast', {
      userId: req.user!.id,
      type: 'PEER_SWAP_COMPLETED',
      title: 'Shift Swap Completed',
      body: `${acceptingName} is now covering the swapped shift.`,
      data: { swapId, shiftId, teamId },
    });
  } catch { }

  if (shiftId) {
    inMemoryShiftsByTeam.set(
      teamId,
      cachedShifts.map((s) =>
        s.id === shiftId
          ? { ...s, status: 'PUBLISHED', assignedUserId: req.user!.id, userId: req.user!.id, assignedStaffName: acceptingName }
          : s
      )
    );
  }

  res.json({
    success: true,
    swapId,
    peerStatus: 'ACCEPTED',
    status: 'APPROVED',
    autoApproved: true,
    requiresAdmin: false,
    message: 'Peer swap completed immediately! Team members and admin have been notified.',
  });
});

// Manager Swap Approval / Rejection
const ReviewSwapSchema = z.object({
  shiftId: z.string(),
  decision: z.enum(['APPROVE', 'REJECT']),
  targetStaffName: z.string().optional(),
  targetUserId: z.string().optional(),
  reviewerNotes: z.string().optional(),
});

app.post('/api/teams/:teamId/swaps/review', authenticate, enforceTenantIsolation, requireRole(['OWNER', 'MANAGER']), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const parse = ReviewSwapSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Invalid input', details: parse.error.issues });
    return;
  }

  const { shiftId, decision, targetStaffName, targetUserId } = parse.data;
  const teamId = req.params.teamId;

  let resolvedTarget: {
    assignedUserId?: string;
    assignedMembershipId?: string;
    rotaEmployeeId?: string;
    companyStaffId?: string | null;
    assignedStaffName?: string;
  } = {};

  if (decision === 'APPROVE') {
    if (!targetUserId && !targetStaffName) {
      res.status(400).json({ error: 'targetUserId is required to approve a swap reassignment.' });
      return;
    }
    const resolved = await resolveTeamAssignee(teamId, {
      assignedUserId: targetUserId,
      assignedStaffName: targetUserId ? undefined : targetStaffName,
    });
    if (resolved.ambiguousNameConflict) {
      res.status(409).json({
        error: resolved.errorMessage || 'Multiple employees match this name. Select a specific employee ID.',
        code: 'AMBIGUOUS_EMPLOYEE_NAME',
      });
      return;
    }
    if (resolved.invalidAssignee || resolved.externalEmailConflict || !resolved.assignedUserId) {
      res.status(403).json({
        error: resolved.errorMessage || 'Target replacement employee does not belong to this organization.',
      });
      return;
    }

    // Enforce workplace scope if replacement is STAFF
    let shiftBranch: string | null | undefined = (inMemoryShiftsByTeam.get(teamId) || []).find((s) => s.id === shiftId)?.branch;
    if (!shiftBranch) {
      try {
        const bRes = await withTenantPgClient(teamId, (client) =>
          client.query(`SELECT branch FROM shifts WHERE id = $1 AND team_id = $2 LIMIT 1`, [shiftId, teamId])
        );
        shiftBranch = bRes.rows[0]?.branch;
      } catch { }
    }
    const scope = await getMemberWorkplaceScope(teamId, resolved.assignedUserId);
    if (scope.exists && !isBranchAllowedForScope(shiftBranch, scope)) {
      res.status(403).json({
        error: `Target employee is not authorized for workplace "${shiftBranch}".`,
      });
      return;
    }

    resolvedTarget = {
      assignedUserId: resolved.assignedUserId,
      assignedMembershipId: resolved.assignedMembershipId,
      rotaEmployeeId: resolved.rotaEmployeeId,
      companyStaffId: resolved.companyStaffId ?? null,
      assignedStaffName: resolved.assignedStaffName || targetStaffName,
    };
  }

  try {
    await withTenantPgClient(teamId, async (client) => {
      if (decision === 'APPROVE') {
        await client.query(
          `UPDATE shift_swaps SET status = 'APPROVED', target_user_id = COALESCE($4, target_user_id), reviewed_by = $1, updated_at = NOW() WHERE shift_id = $2 AND team_id = $3`,
          [req.user!.id, shiftId, teamId, resolvedTarget.assignedUserId || null]
        );
        if (resolvedTarget.assignedUserId) {
          await client.query(
            `UPDATE shifts SET user_id = $1, status = 'PUBLISHED', updated_at = NOW() WHERE id = $2 AND team_id = $3`,
            [resolvedTarget.assignedUserId, shiftId, teamId]
          );
        }
      } else {
        await client.query(
          `UPDATE shift_swaps SET status = 'REJECTED', reviewed_by = $1, updated_at = NOW() WHERE shift_id = $2 AND team_id = $3`,
          [req.user!.id, shiftId, teamId]
        );
        await client.query(
          `UPDATE shifts SET status = 'PUBLISHED', updated_at = NOW() WHERE id = $1 AND team_id = $2`,
          [shiftId, teamId]
        );
      }
    });
    await markUserWrite(req.user!.id);
  } catch (err: any) {
    if (err?.code === '23514') {
      res.status(403).json({ error: err.message });
      return;
    }
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }

  const cached = inMemoryShiftsByTeam.get(teamId) || [];
  inMemoryShiftsByTeam.set(
    teamId,
    cached.map((s) =>
      s.id === shiftId
        ? {
          ...s,
          status: 'PUBLISHED',
          ...(decision === 'APPROVE' && resolvedTarget.assignedUserId
            ? {
                assignedUserId: resolvedTarget.assignedUserId,
                userId: resolvedTarget.assignedUserId,
                assignedMembershipId: resolvedTarget.assignedMembershipId,
                rotaEmployeeId: resolvedTarget.rotaEmployeeId,
                companyStaffId: resolvedTarget.companyStaffId ?? null,
                assignedStaffName: resolvedTarget.assignedStaffName || s.assignedStaffName,
              }
            : {}),
        }
        : s
    )
  );

  res.json({
    success: true,
    decision,
    shiftId,
    targetUserId: resolvedTarget.assignedUserId,
    targetStaffName: resolvedTarget.assignedStaffName,
    message:
      decision === 'APPROVE'
        ? `Shift swap approved and reassigned to ${resolvedTarget.assignedStaffName || 'covering staff'}.`
        : 'Shift swap request declined.',
  });
});

// -------------------------------------------------------------------
// STAFF SHIFT DISPUTES & ADMIN REQUESTS
// -------------------------------------------------------------------
const DisputeSchema = z.object({
  shiftId: z.string(),
  category: z.enum(['SCHEDULE_DISPUTE', 'HOURS_ERROR', 'CONFLICT', 'ADMIN_REQUEST']).default('SCHEDULE_DISPUTE'),
  reason: z.string().min(5),
});

app.post('/api/teams/:teamId/disputes', authenticate, enforceTenantIsolation, async (req: Request, res: Response): Promise<void> => {
  const parse = DisputeSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Please describe your dispute or request (min 5 characters).' });
    return;
  }

  const teamId = req.params.teamId;
  const disputeId = crypto.randomUUID();
  const newDispute = {
    id: disputeId,
    teamId,
    shiftId: parse.data.shiftId,
    userId: req.user!.id,
    category: parse.data.category,
    reason: parse.data.reason,
    status: 'PENDING',
    createdAt: new Date().toISOString(),
  };

  try {
    await withTenantPgClient(teamId, (client) =>
      client.query(
        `INSERT INTO shift_disputes (id, team_id, shift_id, user_id, category, reason, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')`,
        [disputeId, teamId, parse.data.shiftId, req.user!.id, parse.data.category, parse.data.reason]
      )
    );
  } catch { }

  const existing = inMemoryDisputesByTeam.get(teamId) || [];
  inMemoryDisputesByTeam.set(teamId, [newDispute, ...existing]);

  res.status(201).json({
    success: true,
    dispute: newDispute,
    message: 'Request submitted to organization admin for review.',
  });
});

const ReviewDisputeSchema = z.object({
  decision: z.enum(['RESOLVED', 'REJECTED']),
  adminNotes: z.string().optional(),
});

app.post('/api/teams/:teamId/disputes/:disputeId/review', authenticate, enforceTenantIsolation, requireRole(['OWNER', 'MANAGER']), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const parse = ReviewDisputeSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Invalid review decision' });
    return;
  }

  const { teamId, disputeId } = req.params;
  try {
    await withTenantPgClient(teamId, (client) =>
      client.query(
        `UPDATE shift_disputes SET status = $1, admin_notes = $2, reviewed_by = $3, updated_at = NOW()
         WHERE id = $4 AND team_id = $5`,
        [parse.data.decision, parse.data.adminNotes || null, req.user!.id, disputeId, teamId]
      )
    );
  } catch { }

  const existing = inMemoryDisputesByTeam.get(teamId) || [];
  inMemoryDisputesByTeam.set(
    teamId,
    existing.map((d) =>
      d.id === disputeId ? { ...d, status: parse.data.decision, adminNotes: parse.data.adminNotes } : d
    )
  );

  res.json({ success: true, disputeId, status: parse.data.decision });
});

// Join Company Schedule by Invitation Code (supports already signed-in users joining a 2nd/3rd company!)
const JoinTeamSchema = z.object({
  inviteCode: z.string().min(3),
  userId: z.string().optional(),
  name: z.string().optional(),
  email: z.string().email().optional(),
});

app.post('/api/teams/join', async (req: Request, res: Response): Promise<void> => {
  const parse = JoinTeamSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Validation failed', details: parse.error.issues });
    return;
  }

  let authUserId = parse.data.userId;
  let authEmail = parse.data.email;
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    try {
      const decoded = verifyAccessToken(authHeader.substring(7));
      authUserId = decoded.userId;
      authEmail = decoded.email;
    } catch { }
  }

  const normalizedCode = extractInviteCode(parse.data.inviteCode);
  const resolved = resolveOfflineTeamByInviteCode(normalizedCode);
  let teamId = resolved.id;
  let teamName = resolved.name;
  let joinedRole: 'MANAGER' | 'STAFF' = 'STAFF';
  let membershipStatus: 'PENDING' | 'ACTIVE' = 'PENDING';

  let joinedCompanyStaffId: string | null = null;
  let joinedAssignedBranch: string | null = null;
  let joinedAuthorizedBranches: string[] | null = null;
  let joinedMembershipId: string | undefined;
  let joinedRotaEmployeeId: string | undefined;

  const offlineInvites = inMemoryInvitationsByTeam.get(teamId) || [];
  if (authEmail) {
    const matched = offlineInvites.find(
      (inv) =>
        inv.status === 'PENDING' &&
        inv.email.toLowerCase() === authEmail!.toLowerCase().trim() &&
        inv.expiresAt.getTime() > Date.now()
    );
    if (matched) {
      matched.status = 'ACCEPTED';
      joinedRole = matched.role;
      membershipStatus = 'ACTIVE';
      joinedCompanyStaffId = normalizeCompanyStaffId(matched.companyStaffId);
      joinedAssignedBranch = matched.assignedBranch || null;
      joinedAuthorizedBranches = matched.authorizedBranches || null;
    }
  }

  try {
    const teamLookup = await primaryPool.query(
      'SELECT id, name, plan FROM teams WHERE invite_code = $1',
      [normalizedCode]
    );
    if (teamLookup.rowCount && teamLookup.rowCount > 0) {
      teamId = teamLookup.rows[0].id;
      teamName = teamLookup.rows[0].name;

      const countRes = await primaryPool.query(
        `SELECT COUNT(*)::int as count FROM team_memberships WHERE team_id = $1 AND membership_status IN ('ACTIVE', 'PENDING')`,
        [teamId]
      );
      assertSeatCapacityAllowed(teamLookup.rows[0].plan, countRes.rows[0].count + 1);

      let assignedBranch: string | null = joinedAssignedBranch;
      let authorizedBranches: string[] | null = joinedAuthorizedBranches;
      let companyStaffId: string | null = joinedCompanyStaffId;
      if (authEmail) {
        const invRes = await withTenantTransaction(teamId, (trx) =>
          trx
            .selectFrom('team_invitations')
            .select(['id', 'role', 'assigned_branch', 'authorized_branches', 'company_staff_id'])
            .where('team_id', '=', teamId)
            .where(({ eb, fn }) => eb(fn('LOWER', ['email']), '=', authEmail!.trim().toLowerCase()))
            .where('status', '=', 'PENDING')
            .where('expires_at', '>', new Date())
            .limit(1)
            .executeTakeFirst()
        );
        if (invRes) {
          joinedRole = invRes.role === 'MANAGER' ? 'MANAGER' : 'STAFF';
          membershipStatus = 'ACTIVE';
          assignedBranch = invRes.assigned_branch;
          authorizedBranches = invRes.authorized_branches;
          companyStaffId = normalizeCompanyStaffId(invRes.company_staff_id) ?? companyStaffId;
          joinedAssignedBranch = assignedBranch;
          joinedAuthorizedBranches = authorizedBranches;
          joinedCompanyStaffId = companyStaffId;
          await withTenantTransaction(teamId, (trx) =>
            trx.updateTable('team_invitations').set({ status: 'ACCEPTED' }).where('id', '=', invRes.id).execute()
          );
        }
      }

      if (authUserId) {
        const tmJoinRes = await primaryPool.query<{
          id: string;
          rota_employee_id: string;
          company_staff_id: string | null;
        }>(
          `INSERT INTO team_memberships (id, user_id, team_id, role, membership_status, assigned_branch, authorized_branches, company_staff_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (user_id, team_id) DO UPDATE SET
             role = EXCLUDED.role,
             membership_status = EXCLUDED.membership_status,
             assigned_branch = COALESCE(EXCLUDED.assigned_branch, team_memberships.assigned_branch),
             authorized_branches = COALESCE(EXCLUDED.authorized_branches, team_memberships.authorized_branches),
             company_staff_id = COALESCE(EXCLUDED.company_staff_id, team_memberships.company_staff_id),
             updated_at = NOW()
           RETURNING id, rota_employee_id, company_staff_id`,
          [crypto.randomUUID(), authUserId, teamId, joinedRole, membershipStatus, assignedBranch, authorizedBranches, companyStaffId]
        );
        joinedMembershipId = tmJoinRes.rows[0]?.id;
        joinedRotaEmployeeId = tmJoinRes.rows[0]?.rota_employee_id;
        joinedCompanyStaffId = tmJoinRes.rows[0]?.company_staff_id ?? companyStaffId;
        if (membershipStatus === 'ACTIVE' && authEmail) {
          await withTenantPgClient(teamId, (client) =>
            client.query(
              `UPDATE shifts SET user_id = $1, updated_at = NOW()
               WHERE team_id = $2 AND LOWER(invited_email) = LOWER($3) AND user_id IS NULL`,
              [authUserId, teamId, authEmail.trim()]
            )
          );
        }
      }
    }
  } catch (err: any) {
    if (err.message?.includes('hard limit')) {
      res.status(403).json({ error: err.message });
      return;
    }
  }

  let memberships: any[] = [];
  if (authUserId) {
    const offlineMem = upsertOfflineTeamMember(teamId, {
      id: authUserId,
      userId: authUserId,
      membershipId: joinedMembershipId,
      rotaEmployeeId: joinedRotaEmployeeId,
      companyStaffId: joinedCompanyStaffId,
      teamId,
      email: authEmail || 'staff@rota.app',
      name: parse.data.name || authEmail?.split('@')[0] || 'Staff Member',
      role: joinedRole,
      membershipStatus,
      assignedBranch: joinedAssignedBranch,
      authorizedBranches: joinedAuthorizedBranches,
    });
    memberships = upsertUserMembershipOffline(authUserId, {
      membershipId: offlineMem.membershipId,
      teamId,
      teamName,
      role: joinedRole,
      membershipStatus,
      rotaEmployeeId: offlineMem.rotaEmployeeId,
      companyStaffId: offlineMem.companyStaffId ?? null,
      assignedBranch: joinedAssignedBranch,
      authorizedBranches: joinedAuthorizedBranches,
    });
    joinedMembershipId = offlineMem.membershipId;
    joinedRotaEmployeeId = offlineMem.rotaEmployeeId;
    joinedCompanyStaffId = offlineMem.companyStaffId ?? null;
    if (membershipStatus === 'ACTIVE') {
      bindPreAssignedShiftsOffline(teamId, authUserId, authEmail);
    }
  }

  res.json({
    success: true,
    message:
      membershipStatus === 'ACTIVE'
        ? `Joined ${teamName} immediately via invitation!`
        : `Join request submitted to ${teamName}! Pending team approval.`,
    team: {
      id: teamId,
      name: teamName,
      role: joinedRole,
      membershipStatus,
      membershipId: joinedMembershipId,
      rotaEmployeeId: joinedRotaEmployeeId,
      companyStaffId: joinedCompanyStaffId,
      joinedAt: new Date().toISOString(),
    },
    memberships,
  });
});

// Unified Multi-Company Overview for Logged-In Staff
app.get('/api/me/overview', authenticate, async (req: Request, res: Response): Promise<void> => {
  const userId = req.user!.id;
  const userEmail = req.user!.email;

  let memberships: any[] = [];
  let shifts: any[] = [];

  try {
    const pool = await getDbClientForRead();
    const memRes = await pool.query(
      `SELECT tm.id as "membershipId", tm.team_id as "teamId", t.name as "teamName",
              tm.role, tm.membership_status as "membershipStatus",
              tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId",
              tm.assigned_branch as "assignedBranch", tm.authorized_branches as "authorizedBranches",
              tm.joined_at as "joinedAt"
       FROM team_memberships tm
       JOIN teams t ON t.id = tm.team_id
       WHERE tm.user_id = $1
       ORDER BY tm.joined_at DESC`,
      [userId]
    );
    memberships = memRes.rows;

    const activeTeams = memberships.filter((m) => m.membershipStatus === 'ACTIVE');
    for (const mem of activeTeams) {
      const scope = await getMemberWorkplaceScope(mem.teamId, userId);
      const teamShiftRes = await withTenantPgClient(
        mem.teamId,
        (client) =>
          client.query(
            `SELECT s.id, s.team_id as "teamId", t.name as "teamName", s.user_id as "assignedUserId",
                    tm.id as "assignedMembershipId", tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId",
                    s.invited_email as "invitedEmail",
                    s.role_required as "roleRequired", s.department, s.branch, s.location, s.rotation_pattern as "rotationPattern",
                    s.notes, s.start_time as "startTime", s.end_time as "endTime", s.status
             FROM shifts s
             JOIN teams t ON t.id = s.team_id
             LEFT JOIN team_memberships tm ON tm.user_id = s.user_id AND tm.team_id = s.team_id
             WHERE s.team_id = $1
               AND (s.user_id = $2 OR LOWER(s.invited_email) = LOWER($3) OR s.status = 'OPEN')
             ORDER BY s.start_time ASC`,
            [mem.teamId, userId, userEmail]
          ),
        pool
      );
      for (const s of teamShiftRes.rows) {
        if (mem.role === 'STAFF' && !isBranchAllowedForScope(s.branch, scope)) {
          continue;
        }
        shifts.push(s);
      }
    }
  } catch { }

  if (memberships.length === 0) {
    const offlineMems = inMemoryMembershipsByUser.get(userId);
    if (offlineMems) {
      memberships = offlineMems;
    } else if (req.user!.team_id) {
      memberships = [
        {
          teamId: req.user!.team_id,
          teamName: getOrCreateOfflineTeam(req.user!.team_id).name,
          role: req.user!.role,
          membershipStatus: 'ACTIVE',
          joinedAt: new Date().toISOString(),
        },
      ];
    }
  }

  if (shifts.length === 0) {
    const userEmailLower = userEmail.toLowerCase().trim();
    const activeTeams = memberships.filter((m) => m.membershipStatus === 'ACTIVE');
    for (const mem of activeTeams) {
      const teamShifts = inMemoryShiftsByTeam.get(mem.teamId) || [];
      for (const s of teamShifts) {
        const isAssignedToMe =
          s.assignedUserId === userId ||
          s.userId === userId ||
          (s.invitedEmail && s.invitedEmail.toLowerCase().trim() === userEmailLower);
        if (isAssignedToMe || s.status === 'OPEN') {
          shifts.push({ ...s, teamId: mem.teamId, teamName: mem.teamName });
        }
      }
    }
  }

  const pendingInvites = await findPendingInvitesByEmail(userEmail, false);

  res.json({ memberships, shifts, pendingInvites });
});

function getWeekStartMondayUtc(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) {
    const now = new Date();
    const utcDay = now.getUTCDay();
    const diff = (utcDay + 6) % 7;
    now.setUTCDate(now.getUTCDate() - diff);
    return now.toISOString().slice(0, 10);
  }
  const utcDay = d.getUTCDay();
  const diff = (utcDay + 6) % 7; // Monday=0
  const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diff));
  return monday.toISOString().slice(0, 10);
}

function addDaysToIsoDate(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function getActiveTeamIdsForUser(userId: string, excludeTeamId: string): Promise<string[]> {
  try {
    const res = await primaryPool.query<{ teamId: string }>(
      `SELECT team_id as "teamId" FROM team_memberships WHERE user_id = $1 AND membership_status = 'ACTIVE'`,
      [userId]
    );
    return res.rows
      .map((r) => r.teamId)
      .filter((id) => typeof id === 'string' && id && id !== excludeTeamId);
  } catch (err) {
    throw err;
  }
}

async function checkOrgScheduleLimitsForClaim(params: {
  teamId: string;
  userId: string;
  weekStart: string;
  weekEndExclusive: string;
  candidateShift: { id: string; startTime: string; endTime: string };
  existingWeekShifts: any[];
  memberOverride: { maxWorkingDays: number | null; maxWeeklyHours: number | null };
}): Promise<{
  dbError?: boolean;
  errorMessage?: string;
  warningMessage?: string;
  resolvedMaxWorkingDays?: number | null;
  resolvedMaxWeeklyHours?: number | null;
  resolvedMinRestHours?: number | null;
}> {
  const { teamId, userId, weekStart, candidateShift, existingWeekShifts } = params;
  try {
    // Source of truth: team defaults + membership override (same as Schedule Builder).
    const ruleRes = await primaryPool.query<{
      defaultMaxWorkingDays: number | null;
      defaultMaxWeeklyHours: number | null;
      defaultMinRestHours: number | null;
      memberMaxWorkingDays: number | null;
      memberMaxWeeklyHours: number | null;
    }>(
      `SELECT t.default_max_working_days as "defaultMaxWorkingDays",
              t.default_weekly_hours_limit::float as "defaultMaxWeeklyHours",
              t.default_min_rest_hours::float as "defaultMinRestHours",
              tm.max_working_days as "memberMaxWorkingDays",
              tm.max_weekly_hours::float as "memberMaxWeeklyHours"
       FROM teams t
       LEFT JOIN team_memberships tm ON tm.team_id = t.id AND tm.user_id = $2
       WHERE t.id = $1
       LIMIT 1`,
      [teamId, userId]
    );
    const row = ruleRes.rows[0];
    if (!row) return {};

    const maxWorkingDays = row.memberMaxWorkingDays ?? row.defaultMaxWorkingDays;
    const maxWeeklyHours = row.memberMaxWeeklyHours ?? row.defaultMaxWeeklyHours;
    const minRestHours = row.defaultMinRestHours;

    // If org has not configured a limit (null/invalid), do not invent a restriction.
    const hasDaysLimit = typeof maxWorkingDays === 'number' && Number.isFinite(maxWorkingDays) && maxWorkingDays > 0;
    const hasHoursLimit = typeof maxWeeklyHours === 'number' && Number.isFinite(maxWeeklyHours) && maxWeeklyHours > 0;
    if (!hasDaysLimit && !hasHoursLimit) {
      return { resolvedMaxWorkingDays: maxWorkingDays ?? null, resolvedMaxWeeklyHours: maxWeeklyHours ?? null, resolvedMinRestHours: minRestHours ?? null };
    }

    // Count assigned shifts in week (DRAFT+PUBLISHED, status != OPEN) - same as builder.
    const weekStartMs = new Date(`${weekStart}T00:00:00Z`).getTime();
    const shiftsForCalc = existingWeekShifts
      .filter((s) => s && s.id !== candidateShift.id && s.status !== 'OPEN')
      .concat([{ ...candidateShift, status: 'PUBLISHED' }]);

    let totalHours = 0;
    const workedDays = new Set<number>();
    for (const sh of shiftsForCalc) {
      const sMs = new Date(sh.startTime).getTime();
      const eMs = new Date(sh.endTime).getTime();
      if (isNaN(sMs) || isNaN(eMs) || eMs <= sMs) continue;
      totalHours += (eMs - sMs) / 3600000;
      const utcDayStart = Date.UTC(new Date(sh.startTime).getUTCFullYear(), new Date(sh.startTime).getUTCMonth(), new Date(sh.startTime).getUTCDate());
      const diffDays = Math.floor((utcDayStart - weekStartMs) / 86400000);
      if (diffDays >= 0 && diffDays <= 6) workedDays.add(diffDays);
    }

    const roundedHours = Math.round(totalHours * 10) / 10;
    const workingDaysCount = workedDays.size;
    const warnings: string[] = [];
    if (hasDaysLimit && workingDaysCount > (maxWorkingDays as number)) {
      warnings.push(`Scheduled ${workingDaysCount} days exceeds organisation max ${maxWorkingDays} days.`);
    }
    if (hasHoursLimit && roundedHours > (maxWeeklyHours as number)) {
      warnings.push(`Scheduled ${roundedHours}h exceeds organisation max ${maxWeeklyHours}h.`);
    }
    if (warnings.length > 0) {
      // Preserve builder semantics: max days/hours are WARNING issues, not hard blockers.
      return {
        warningMessage: warnings.join(' '),
        resolvedMaxWorkingDays: maxWorkingDays ?? null,
        resolvedMaxWeeklyHours: maxWeeklyHours ?? null,
        resolvedMinRestHours: minRestHours ?? null,
      };
    }
    return { resolvedMaxWorkingDays: maxWorkingDays ?? null, resolvedMaxWeeklyHours: maxWeeklyHours ?? null, resolvedMinRestHours: minRestHours ?? null };
  } catch (err) {
    console.error('[claim] schedule limit check failed', err);
    return { dbError: true };
  }
}

// Claim an OPEN shift from any company where the worker has ACTIVE membership
app.post('/api/me/shifts/:shiftId/claim', authenticate, async (req: Request, res: Response): Promise<void> => {
  const { shiftId } = req.params;
  const { teamId, staffName } = req.body || {};
  const userId = req.user!.id;
  const claimerName = typeof staffName === 'string' && staffName.trim()
    ? staffName.trim().slice(0, 120)
    : req.user!.email.split('@')[0];

  if (typeof teamId !== 'string' || !teamId.trim()) {
    res.status(400).json({ error: 'teamId is required to claim an open shift.' });
    return;
  }
  const cleanTeamId = teamId.trim();

  // Environment: production claims must fail closed on DB unavailability.
  // Demo/in-memory fallback is only allowed when explicitly enabled by trusted server config.
  const allowInMemoryFallback = isInMemoryFallbackAllowed();

  // 1) Authoritative active membership verification (no JWT team shortcut).
  let claimerMembership: { role: string; membershipStatus: string; assignedBranch: string | null; authorizedBranches: string[] | null } | null = null;
  try {
    const dbMem = await primaryPool.query<{
      role: string;
      membershipStatus: string;
      assignedBranch: string | null;
      authorizedBranches: string[] | null;
    }>(
      `SELECT role, membership_status as "membershipStatus", assigned_branch as "assignedBranch", authorized_branches as "authorizedBranches"
       FROM team_memberships WHERE user_id = $1 AND team_id = $2 LIMIT 1`,
      [userId, cleanTeamId]
    );
    claimerMembership = dbMem.rowCount && dbMem.rows[0] ? dbMem.rows[0] : null;
  } catch (err) {
    console.error('[claim] membership verification failed', err);
    if (!allowInMemoryFallback) {
      res.status(503).json({ error: 'Database unavailable while verifying shift claim eligibility.' });
      return;
    }
    // Explicit dev/demo fallback only
    const mems = inMemoryMembershipsByUser.get(userId) || [];
    const mem = mems.find((m: any) => m.teamId === cleanTeamId && m.membershipStatus === 'ACTIVE');
    if (mem) {
      claimerMembership = {
        role: mem.role,
        membershipStatus: mem.membershipStatus,
        assignedBranch: mem.assignedBranch ?? null,
        authorizedBranches: mem.authorizedBranches ?? null,
      };
    }
  }

  if (!claimerMembership || claimerMembership.membershipStatus !== 'ACTIVE') {
    res.status(403).json({ error: 'Active membership in this company is required to claim open shifts.' });
    return;
  }

  // 2) Load target shift authoritatively from DB when possible.
  let targetShift: { id: string; teamId: string; status: string; branch: string | null; startTime: string; endTime: string; roleRequired: string; assignedUserId: string | null; userId: string | null } | null = null;
  try {
    const dbShift = await withTenantPgClient(cleanTeamId, (client) =>
      client.query(
        `SELECT id, team_id as "teamId", status, branch, start_time as "startTime", end_time as "endTime",
                role_required as "roleRequired", user_id as "userId"
         FROM shifts WHERE id = $1 AND team_id = $2 LIMIT 1`,
        [shiftId, cleanTeamId]
      )
    );
    if (dbShift.rows[0]) {
      const r = dbShift.rows[0];
      targetShift = {
        id: r.id,
        teamId: r.teamId,
        status: r.status,
        branch: r.branch ?? null,
        startTime: new Date(r.startTime).toISOString(),
        endTime: new Date(r.endTime).toISOString(),
        roleRequired: r.roleRequired,
        assignedUserId: r.userId ?? null,
        userId: r.userId ?? null,
      };
    }
  } catch (err) {
    console.error('[claim] target shift lookup failed', err);
    if (!allowInMemoryFallback) {
      res.status(503).json({ error: 'Database unavailable while verifying shift claim.' });
      return;
    }
    const teamShifts = inMemoryShiftsByTeam.get(cleanTeamId) || [];
    const mem = teamShifts.find((s: any) => s.id === shiftId);
    if (mem) {
      targetShift = {
        id: mem.id,
        teamId: cleanTeamId,
        status: mem.status,
        branch: mem.branch ?? null,
        startTime: mem.startTime,
        endTime: mem.endTime,
        roleRequired: mem.roleRequired,
        assignedUserId: mem.assignedUserId ?? mem.userId ?? null,
        userId: mem.userId ?? mem.assignedUserId ?? null,
      };
    }
  }

  if (!targetShift) {
    res.status(404).json({ error: 'Shift not found in this organisation.' });
    return;
  }
  if (targetShift.status !== 'OPEN' || targetShift.assignedUserId) {
    res.status(409).json({ error: 'This shift is no longer available to claim.', code: 'SHIFT_NOT_OPEN' });
    return;
  }

  // 3) Workplace/branch restriction (DB-authoritative scope already loaded).
  const claimerScope = {
    exists: true,
    membershipStatus: claimerMembership.membershipStatus,
    role: claimerMembership.role,
    assignedBranch: claimerMembership.assignedBranch,
    authorizedBranches: claimerMembership.authorizedBranches,
  };
  if (!isBranchAllowedForScope(targetShift.branch, claimerScope)) {
    res.status(403).json({
      error: `Cannot claim open shift at "${targetShift.branch}": employee is not authorized for that workplace.`,
    });
    return;
  }

  // 4) Authoritative restriction checks (leave/availability/pending requests as currently required).
  try {
    const restrictionChk = await checkShiftAssignmentRestrictions(
      {
        teamId: cleanTeamId,
        userId,
        startTime: targetShift.startTime,
        endTime: targetShift.endTime,
        includePendingRequests: true,
        strictDb: !allowInMemoryFallback,
      },
      {
        getDbClientForRead,
        inMemoryTimeOffByTeam,
        inMemoryAvailabilityByTeamUser,
        inMemoryAvailabilityRequestsByTeam,
      }
    );
    if (restrictionChk.conflict) {
      res.status(409).json({
        error: restrictionChk.reason || 'Shift conflicts with your availability or time-off request.',
        code: 'AVAILABILITY_OR_TIME_OFF_CONFLICT',
      });
      return;
    }
  } catch (err) {
    console.error('[claim] restriction check failed', err);
    res.status(503).json({ error: 'Database unavailable while verifying availability and time-off restrictions.' });
    return;
  }

  // 5) Authoritative conflict checks (overlap/fatigue/overtime) using DB-backed shifts.
  //    Preserve existing severities: ERROR blocks, WARNING does not.
  try {
    const weekStart = getWeekStartMondayUtc(targetShift.startTime);
    const weekEndExclusive = addDaysToIsoDate(weekStart, 7);

    // Load claimant's assigned shifts in target org week (DRAFT+PUBLISHED, same as builder).
    const targetTeamShiftsRes = await withTenantPgClient(cleanTeamId, (client) =>
      client.query(
        `SELECT id, team_id as "teamId", user_id as "userId",
                start_time as "startTime", end_time as "endTime", status, role_required as "roleRequired"
         FROM shifts
         WHERE team_id = $1
           AND user_id = $2
           AND status <> 'OPEN'
           AND start_time < $3::timestamptz
           AND end_time > $4::timestamptz`,
        [cleanTeamId, userId, `${weekEndExclusive}T00:00:00Z`, `${weekStart}T00:00:00Z`]
      )
    );

    const userShifts: any[] = targetTeamShiftsRes.rows.map((r: any) => ({
      id: r.id,
      teamId: r.teamId || cleanTeamId,
      assignedUserId: r.userId,
      userId: r.userId,
      assignedStaffName: claimerName,
      startTime: new Date(r.startTime).toISOString(),
      endTime: new Date(r.endTime).toISOString(),
      status: r.status,
      roleRequired: r.roleRequired,
    }));

    // Cross-org overlap check (DB-backed, RLS-respecting, no detail leakage).
    const otherActiveTeamIds = await getActiveTeamIdsForUser(userId, cleanTeamId);
    for (const otherTeamId of otherActiveTeamIds) {
      try {
        const overlapRes = await withTenantPgClient(otherTeamId, (client) =>
          client.query(
            `SELECT 1
             FROM shifts
             WHERE team_id = $1
               AND user_id = $2
               AND status <> 'OPEN'
               AND start_time < $3::timestamptz
               AND end_time > $4::timestamptz
             LIMIT 1`,
            [otherTeamId, userId, targetShift.endTime, targetShift.startTime]
          )
        );
        if ((overlapRes.rowCount || 0) > 0) {
          res.status(409).json({
            error: 'Cross-company conflict: this shift overlaps an assigned shift in another organisation.',
            code: 'CROSS_ORG_OVERLAP',
          });
          return;
        }
      } catch (crossErr) {
        console.error('[claim] cross-org overlap check failed', { otherTeamId, err: crossErr });
        if (!allowInMemoryFallback) {
          res.status(503).json({ error: 'Database unavailable while verifying cross-organisation conflicts.' });
          return;
        }
      }
    }

    const weekShifts = userShifts.filter(
      (s) => s.startTime >= `${weekStart}T00:00:00Z` && s.startTime < `${weekEndExclusive}T00:00:00Z`
    );

    // 6) Org-configured maxWorkingDays/maxWeeklyHours (existing source of truth, WARNING semantics preserved).
    const ruleCheck = await checkOrgScheduleLimitsForClaim({
      teamId: cleanTeamId,
      userId,
      weekStart,
      weekEndExclusive,
      candidateShift: targetShift,
      existingWeekShifts: weekShifts,
      memberOverride: {
        maxWorkingDays: null,
        maxWeeklyHours: null,
      },
    });
    if (ruleCheck.dbError) {
      if (!allowInMemoryFallback) {
        res.status(503).json({ error: 'Database unavailable while verifying organisation scheduling limits.' });
        return;
      }
    } else if (ruleCheck.warningMessage) {
      // Existing builder treats max days/hours as WARNING issues; preserve warning severity (do not block).
      console.info('[claim] org schedule limit warning (non-blocking)', { userId, teamId: cleanTeamId, warning: ruleCheck.warningMessage });
    }

    // In-target-org DB-backed overlap/fatigue/overtime warnings/errors using existing detector.
    // Overtime warning uses org-configured maxWeeklyHours only; no universal 40h default.
    const alerts = detectShiftConflicts(
      {
        id: targetShift.id,
        assignedUserId: userId,
        assignedStaffName: claimerName,
        startTime: targetShift.startTime,
        endTime: targetShift.endTime,
      },
      userShifts,
      [],
      [],
      { maxWeeklyHours: ruleCheck.resolvedMaxWeeklyHours ?? null, minRestHours: ruleCheck.resolvedMinRestHours ?? null }
    );
    const errAlert = alerts.find((a) => a.severity === 'ERROR');
    if (errAlert) {
      res.status(409).json({ error: `Shift conflict: ${errAlert.message}`, code: 'SHIFT_CONFLICT' });
      return;
    }
  } catch (err) {
    console.error('[claim] conflict validation failed', err);
    if (!allowInMemoryFallback) {
      res.status(503).json({ error: 'Database unavailable while verifying shift conflicts.' });
      return;
    }
  }

  // 7) Atomic claim transaction: conditional UPDATE ... RETURNING + activity insert.
  let claimedRow: { id: string; startTime: string; endTime: string; branch: string | null } | null = null;
  try {
    claimedRow = await withTenantPgClient(cleanTeamId, async (client) => {
      const upd = await client.query(
        `UPDATE shifts
         SET user_id = $1, status = 'PUBLISHED', updated_at = NOW()
         WHERE id = $2 AND team_id = $3 AND status = 'OPEN' AND user_id IS NULL
         RETURNING id, start_time as "startTime", end_time as "endTime", branch`,
        [userId, shiftId, cleanTeamId]
      );
      if (upd.rowCount !== 1) {
        const err: any = new Error('SHIFT_NOT_OPEN');
        err.code = 'SHIFT_NOT_OPEN';
        throw err;
      }
      await client.query(
        `INSERT INTO activity_feed (id, team_id, actor_id, type, details)
         VALUES ($1, $2, $3, 'SHIFT_CLAIMED', $4)`,
        [
          crypto.randomUUID(),
          cleanTeamId,
          userId,
          JSON.stringify({ message: `${claimerName} picked up an open shift`, shiftId }),
        ]
      );
      return {
        id: upd.rows[0].id,
        startTime: new Date(upd.rows[0].startTime).toISOString(),
        endTime: new Date(upd.rows[0].endTime).toISOString(),
        branch: upd.rows[0].branch ?? null,
      };
    });
    await markUserWrite(userId);
  } catch (err: any) {
    if (err?.code === 'SHIFT_NOT_OPEN') {
      res.status(409).json({ error: 'This shift is no longer available to claim.', code: 'SHIFT_NOT_OPEN' });
      return;
    }
    if (err?.code === '23514') {
      res.status(403).json({ error: err.message || 'Shift claim violates workplace or membership restrictions.' });
      return;
    }
    console.error('[claim] transaction failed', err);
    if (!allowInMemoryFallback) {
      res.status(503).json({ error: 'Database unavailable while claiming shift. No changes were applied.' });
      return;
    }
    // Explicit dev/demo fallback only: apply in-memory claim when DB transaction cannot be completed.
    const fallbackTeamShifts = inMemoryShiftsByTeam.get(cleanTeamId) || [];
    const fallbackIdx = fallbackTeamShifts.findIndex((s: any) => s.id === shiftId);
    if (fallbackIdx < 0) {
      res.status(409).json({ error: 'This shift is no longer available to claim.', code: 'SHIFT_NOT_OPEN' });
      return;
    }
    const fallbackShift = fallbackTeamShifts[fallbackIdx];
    if (fallbackShift.status !== 'OPEN' || fallbackShift.assignedUserId || fallbackShift.userId) {
      res.status(409).json({ error: 'This shift is no longer available to claim.', code: 'SHIFT_NOT_OPEN' });
      return;
    }
    const next = [...fallbackTeamShifts];
    next[fallbackIdx] = {
      ...fallbackShift,
      status: 'PUBLISHED',
      assignedUserId: userId,
      userId,
      assignedStaffName: claimerName,
    };
    inMemoryShiftsByTeam.set(cleanTeamId, next);
    res.json({
      success: true,
      shiftId,
      teamId: cleanTeamId,
      assignedStaffName: claimerName,
      status: 'PUBLISHED',
      startTime: fallbackShift.startTime,
      endTime: fallbackShift.endTime,
      demoFallback: true,
    });
    return;
  }

  // 8) Update in-memory cache only after successful commit.
  const teamShifts = inMemoryShiftsByTeam.get(cleanTeamId) || [];
  const existingIdx = teamShifts.findIndex((s: any) => s.id === shiftId);
  if (existingIdx >= 0) {
    const next = [...teamShifts];
    next[existingIdx] = {
      ...next[existingIdx],
      status: 'PUBLISHED',
      assignedUserId: userId,
      userId,
      assignedStaffName: claimerName,
    };
    inMemoryShiftsByTeam.set(cleanTeamId, next);
  }

  res.json({
    success: true,
    shiftId,
    teamId: cleanTeamId,
    assignedStaffName: claimerName,
    status: 'PUBLISHED',
    startTime: claimedRow?.startTime || targetShift.startTime,
    endTime: claimedRow?.endTime || targetShift.endTime,
  });
});

// -------------------------------------------------------------------
// BILLING & PRORATION (STRICTLY COMPANY / OWNER ONLY — ZERO STAFF ACCESS)
// -------------------------------------------------------------------
app.get('/api/teams/:teamId/billing/summary', authenticate, enforceTenantIsolation, requireRole(['OWNER', 'MANAGER']), async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  try {
    const teamRes = await primaryPool.query(
      'SELECT plan, seats_limit, subscription_status, trial_starts_at, trial_ends_at FROM teams WHERE id = $1',
      [teamId]
    );
    const countRes = await primaryPool.query(
      `SELECT
        COUNT(*) FILTER (WHERE membership_status = 'ACTIVE')::int as active,
        COUNT(*) FILTER (WHERE membership_status = 'PENDING')::int as pending
       FROM team_memberships WHERE team_id = $1`,
      [teamId]
    );

    if (teamRes.rowCount && teamRes.rowCount > 0) {
      const t = teamRes.rows[0];
      const trialEndsAt = t.trial_ends_at ? new Date(t.trial_ends_at) : new Date(Date.now() + 14 * 86400000);
      const trialEval = evaluateTrialStatus(t.subscription_status, trialEndsAt);

      res.json({
        plan: t.plan,
        seatsLimit: t.seats_limit,
        activeSeats: countRes.rows[0].active,
        pendingSeats: countRes.rows[0].pending,
        subscriptionStatus: trialEval.isReadOnlyLocked ? 'EXPIRED' : t.subscription_status,
        trialEndsAt: trialEndsAt.toISOString(),
        ...trialEval,
        plans: PLANS,
      });
      return;
    }
  } catch { }

  const offlineTeam = getOrCreateOfflineTeam(teamId);
  const trialEval = evaluateTrialStatus(offlineTeam.subscriptionStatus, offlineTeam.trialEndsAt);
  res.json({
    plan: offlineTeam.plan,
    seatsLimit: offlineTeam.seatsLimit,
    activeSeats: 3,
    pendingSeats: 1,
    subscriptionStatus: trialEval.isReadOnlyLocked ? 'EXPIRED' : offlineTeam.subscriptionStatus,
    trialEndsAt: offlineTeam.trialEndsAt.toISOString(),
    ...trialEval,
    plans: PLANS,
  });
});

const ActivatePlanSchema = z.object({
  targetPlan: z.enum(['STARTER', 'TEAM', 'BUSINESS']),
  targetSeats: z.number().int().positive().optional(),
});

app.post('/api/teams/:teamId/billing/activate', authenticate, enforceTenantIsolation, requireRole(['OWNER']), async (req: Request, res: Response): Promise<void> => {
  if (!requireVerifiedEmailForAction(req, res)) {
    return;
  }

  const parse = ActivatePlanSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Invalid plan or seat count selected' });
    return;
  }

  const teamId = req.params.teamId;
  const cfg = PLANS[parse.data.targetPlan];
  const requestedSeats = parse.data.targetSeats ?? cfg.includedSeats;

  try {
    assertSeatCapacityAllowed(cfg.type, requestedSeats);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
    return;
  }

  const extraSeats = Math.max(0, requestedSeats - cfg.includedSeats);

  try {
    await primaryPool.query(
      `UPDATE teams SET plan = $1, seats_limit = $2, extra_seats = $3, subscription_status = 'ACTIVE', billing_cycle_anchor = NOW(), updated_at = NOW() WHERE id = $4`,
      [cfg.type, requestedSeats, extraSeats, teamId]
    );
  } catch { }

  const offline = getOrCreateOfflineTeam(teamId);
  offline.plan = cfg.type;
  offline.seatsLimit = requestedSeats;
  offline.extraSeats = extraSeats;
  offline.subscriptionStatus = 'ACTIVE';

  res.json({
    success: true,
    plan: cfg.type,
    seatsLimit: requestedSeats,
    extraSeats,
    subscriptionStatus: 'ACTIVE',
    message: `${cfg.name} plan (${requestedSeats} seats) activated! Full workspace access enabled.`,
  });
});

// -------------------------------------------------------------------
// TIME CLOCK, BREAKS & TIMESHEETS
// -------------------------------------------------------------------
app.get('/api/teams/:teamId/time-entries', authenticate, enforceTenantIsolation, async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  try {
    const resDb = await withTenantPgClient(
      teamId,
      (client) =>
        client.query(
          `SELECT te.id, te.team_id as "teamId", te.shift_id as "shiftId",
                  te.user_id as "userId", tm.id as "membershipId",
                  tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId",
                  u.name as "staffName", COALESCE(s.role_required, 'Shift') as "roleRequired",
                  te.clock_in_at as "clockInAt", te.break_start_at as "breakStartAt",
                  te.break_minutes as "breakMinutes", te.clock_out_at as "clockOutAt",
                  te.status, te.is_approved as "isApproved", te.location_note as "locationNote"
           FROM time_entries te
           JOIN users u ON u.id = te.user_id
           LEFT JOIN team_memberships tm ON tm.user_id = te.user_id AND tm.team_id = te.team_id
           LEFT JOIN shifts s ON s.id = te.shift_id
           WHERE te.team_id = $1
           ORDER BY te.clock_in_at DESC
           LIMIT 100`,
          [teamId]
        ),
      await getDbClientForRead(req.user!.id)
    );
    if (resDb.rows.length > 0 || !isInMemoryFallbackAllowed()) {
      res.json({ entries: resDb.rows });
      return;
    }
  } catch { }

  res.json({ entries: inMemoryTimeEntriesByTeam.get(teamId) || [] });
});

app.post('/api/teams/:teamId/time-entries/clock-in', authenticate, enforceTenantIsolation, async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  const { shiftId, locationNote, roleRequired } = req.body || {};
  const entryId = crypto.randomUUID();
  let staffName = req.user!.email.split('@')[0];
  let membershipId: string | undefined;
  let rotaEmployeeId: string | undefined;
  let companyStaffId: string | null = null;
  let resolvedRoleRequired = typeof roleRequired === 'string' && roleRequired.trim() ? roleRequired.trim() : 'Shift';

  try {
    const memRes = await primaryPool.query<{
      name: string;
      membershipId: string;
      rotaEmployeeId: string;
      companyStaffId: string | null;
    }>(
      `SELECT u.name, tm.id as "membershipId", tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId"
       FROM users u
       JOIN team_memberships tm ON tm.user_id = u.id AND tm.team_id = $1
       WHERE u.id = $2
       LIMIT 1`,
      [teamId, req.user!.id]
    );
    if (memRes.rows[0]) {
      staffName = memRes.rows[0].name;
      membershipId = memRes.rows[0].membershipId;
      rotaEmployeeId = memRes.rows[0].rotaEmployeeId;
      companyStaffId = memRes.rows[0].companyStaffId;
    }
    if (shiftId) {
      const sRes = await withTenantPgClient(teamId, (client) =>
        client.query<{ role_required: string }>(`SELECT role_required FROM shifts WHERE id = $1 AND team_id = $2 LIMIT 1`, [shiftId, teamId])
      );
      if (sRes.rows[0]?.role_required) {
        resolvedRoleRequired = sRes.rows[0].role_required;
      }
    }
  } catch {
    const offlineMember = (inMemoryMembersByTeam.get(teamId) || []).find((m) => m.id === req.user!.id);
    if (offlineMember) {
      staffName = offlineMember.name;
      membershipId = offlineMember.membershipId;
      rotaEmployeeId = offlineMember.rotaEmployeeId;
      companyStaffId = offlineMember.companyStaffId ?? null;
    }
  }

  const entry = {
    id: entryId,
    teamId,
    shiftId: shiftId || null,
    userId: req.user!.id,
    membershipId,
    rotaEmployeeId,
    companyStaffId,
    staffName,
    roleRequired: resolvedRoleRequired,
    clockInAt: new Date().toISOString(),
    breakStartAt: null,
    breakMinutes: 0,
    clockOutAt: null,
    status: 'CLOCKED_IN',
    isApproved: false,
    locationNote: locationNote || 'Verified GPS Zone',
  };

  try {
    await withTenantPgClient(teamId, (client) =>
      client.query(
        `INSERT INTO time_entries (id, team_id, shift_id, user_id, location_note, status)
         VALUES ($1, $2, $3, $4, $5, 'CLOCKED_IN')`,
        [entryId, teamId, shiftId || null, req.user!.id, entry.locationNote]
      )
    );
    await markUserWrite(req.user!.id);
  } catch {
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }

  const list = inMemoryTimeEntriesByTeam.get(teamId) || [];
  inMemoryTimeEntriesByTeam.set(teamId, [entry, ...list]);
  res.status(201).json({ success: true, entry });
});

app.post('/api/teams/:teamId/time-entries/:entryId/approve', authenticate, enforceTenantIsolation, requireRole(['OWNER', 'MANAGER']), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const { teamId, entryId } = req.params;
  try {
    await withTenantPgClient(teamId, (client) =>
      client.query(
        `UPDATE time_entries SET is_approved = TRUE, approved_by = $1 WHERE id = $2 AND team_id = $3`,
        [req.user!.id, entryId, teamId]
      )
    );
    await markUserWrite(req.user!.id);
  } catch {
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }

  const list = inMemoryTimeEntriesByTeam.get(teamId) || [];
  inMemoryTimeEntriesByTeam.set(
    teamId,
    list.map((e) => (e.id === entryId ? { ...e, isApproved: true } : e))
  );
  res.json({ success: true, entryId, isApproved: true });
});

app.post('/api/teams/:teamId/time-entries/break', authenticate, enforceTenantIsolation, async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  const { entryId } = req.body || {};
  const list = inMemoryTimeEntriesByTeam.get(teamId) || [];
  let updated: any = null;

  inMemoryTimeEntriesByTeam.set(
    teamId,
    list.map((e) => {
      if (e.id === entryId || (!entryId && e.userId === req.user!.id && e.status !== 'CLOCKED_OUT')) {
        if (e.status === 'CLOCKED_IN') {
          updated = { ...e, status: 'ON_BREAK', breakStartAt: new Date().toISOString() };
        } else if (e.status === 'ON_BREAK') {
          const addedMins = e.breakStartAt
            ? Math.max(1, Math.round((Date.now() - new Date(e.breakStartAt).getTime()) / 60000))
            : 15;
          updated = {
            ...e,
            status: 'CLOCKED_IN',
            breakStartAt: null,
            breakMinutes: (e.breakMinutes || 0) + addedMins,
          };
        }
        return updated || e;
      }
      return e;
    })
  );

  res.json({ success: true, entry: updated });
});

app.post('/api/teams/:teamId/time-entries/clock-out', authenticate, enforceTenantIsolation, async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  const { entryId } = req.body || {};
  const nowIso = new Date().toISOString();

  try {
    await withTenantPgClient(teamId, (client) =>
      client.query(
        `UPDATE time_entries SET clock_out_at = NOW(), status = 'CLOCKED_OUT' WHERE id = $1 AND team_id = $2`,
        [entryId, teamId]
      )
    );
  } catch { }

  const list = inMemoryTimeEntriesByTeam.get(teamId) || [];
  inMemoryTimeEntriesByTeam.set(
    teamId,
    list.map((e) => (e.id === entryId ? { ...e, status: 'CLOCKED_OUT', clockOutAt: nowIso } : e))
  );

  res.json({ success: true, clockOutAt: nowIso });
});

// -------------------------------------------------------------------
// STAFF AVAILABILITY CHANGE REQUESTS, TIME OFF & URGENT ABSENCES
// -------------------------------------------------------------------
registerAvailabilityAndTimeOffRoutes(app, {
  authenticate,
  enforceTenantIsolation,
  requireRole,
  requireActiveWorkspace,
  primaryPool,
  getDbClientForRead,
  isInMemoryFallbackAllowed,
  markUserWrite,
  getMemberWorkplaceScope,
  inMemoryAvailabilityByTeamUser,
  inMemoryAvailabilityHistoryByTeam,
  inMemoryAvailabilityRequestsByTeam,
  inMemoryTimeOffByTeam,
  inMemoryAbsenceReportsByTeam,
  inMemoryShiftsByTeam,
  inMemoryMembersByTeam,
  inMemoryMembershipsByUser,
  inMemoryActivityFeedByTeam,
  notificationQueue,
});

registerScheduleBuilderRoutes(app, {
  authenticate,
  enforceTenantIsolation,
  requireActiveWorkspace,
  primaryPool,
  getDbClientForRead,
  isInMemoryFallbackAllowed,
  markUserWrite,
  getMemberWorkplaceScope,
  inMemoryTeams,
  inMemoryShiftsByTeam,
  inMemoryMembersByTeam,
  inMemoryTimeOffByTeam,
  inMemoryAvailabilityByTeamUser,
  inMemoryStaffingReqByTeamWeek,
  inMemoryActivityFeedByTeam,
  notificationQueue,
});

// -------------------------------------------------------------------
// CUSTOM ORG DEPARTMENTS & USER SETTINGS
// -------------------------------------------------------------------
app.get('/api/teams/:teamId/departments', authenticate, enforceTenantIsolation, async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  try {
    const rows = await withTenantTransaction(
      teamId,
      (trx) =>
        trx
          .selectFrom('departments')
          .select(['id', 'name', 'category', 'sort_order as sortOrder', 'location_label as locationLabel'])
          .where('team_id', '=', teamId)
          .orderBy('sort_order', 'asc')
          .orderBy('created_at', 'asc')
          .execute(),
      await getDbClientForRead(req.user!.id)
    );
    if (rows.length > 0 || !isInMemoryFallbackAllowed()) {
      res.json({ departments: rows });
      return;
    }
  } catch {
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }
  const cached = inMemoryDeptsByTeam.get(teamId) || [];
  res.json({ departments: cached });
});

app.post('/api/teams/:teamId/departments', authenticate, enforceTenantIsolation, requireRole(['OWNER', 'MANAGER']), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  const { name, locationLabel, category, sortOrder } = req.body || {};
  if (!name || typeof name !== 'string' || !name.trim()) {
    res.status(400).json({ error: 'Department or location name is required' });
    return;
  }

  const cleanCat = typeof category === 'string' && category.trim() ? category.trim() : 'Departments';
  const existing = inMemoryDeptsByTeam.get(teamId) || [];
  const nextSort = typeof sortOrder === 'number' ? sortOrder : existing.length;
  const newDept = {
    id: crypto.randomUUID(),
    name: name.trim(),
    category: cleanCat,
    sortOrder: nextSort,
    locationLabel: locationLabel || 'Main Site',
  };
  try {
    await withTenantTransaction(teamId, (trx) =>
      trx
        .insertInto('departments')
        .values({
          id: newDept.id,
          team_id: teamId,
          name: newDept.name,
          category: newDept.category,
          sort_order: newDept.sortOrder,
          location_label: newDept.locationLabel,
        })
        .execute()
    );
    await markUserWrite(req.user!.id);
  } catch {
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }
  inMemoryDeptsByTeam.set(teamId, [...existing, newDept]);
  res.status(201).json({ success: true, department: newDept });
});

app.post('/api/teams/:teamId/departments/batch', authenticate, enforceTenantIsolation, requireRole(['OWNER', 'MANAGER']), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  const rows = Array.isArray(req.body?.departments) ? req.body.departments : [];
  const fallbackCategory =
    typeof req.body?.category === 'string' && req.body.category.trim()
      ? req.body.category.trim()
      : 'Departments';
  const existing = inMemoryDeptsByTeam.get(teamId) || [];
  const existingSet = new Set(
    existing.map((d: any) => `${String(d.category || 'Departments').toLowerCase()}::${String(d.name || '').toLowerCase()}`)
  );

  try {
    const dbExisting = await withTenantTransaction(teamId, (trx) =>
      trx.selectFrom('departments').select(['name', 'category']).where('team_id', '=', teamId).execute()
    );
    for (const d of dbExisting) {
      existingSet.add(`${String(d.category || 'Departments').toLowerCase()}::${String(d.name || '').toLowerCase()}`);
    }
  } catch { }

  const created: any[] = [];
  for (const row of rows) {
    const rawName = typeof row === 'string' ? row : row?.name;
    if (typeof rawName !== 'string' || !rawName.trim()) continue;
    const cleanName = rawName.trim().slice(0, 40);
    const cleanCat =
      typeof row?.category === 'string' && row.category.trim() ? row.category.trim() : fallbackCategory;
    const key = `${cleanCat.toLowerCase()}::${cleanName.toLowerCase()}`;
    if (existingSet.has(key)) continue;
    existingSet.add(key);
    created.push({
      id: crypto.randomUUID(),
      name: cleanName,
      category: cleanCat,
      sortOrder: typeof row?.sortOrder === 'number' ? row.sortOrder : existing.length + created.length,
    });
  }

  if (created.length > 0) {
    try {
      await withTenantTransaction(teamId, (trx) =>
        trx
          .insertInto('departments')
          .values(
            created.map((item) => ({
              id: item.id,
              team_id: teamId,
              name: item.name,
              category: item.category,
              sort_order: item.sortOrder,
              location_label: null,
            }))
          )
          .execute()
      );
      await markUserWrite(req.user!.id);
    } catch {
      if (!isInMemoryFallbackAllowed()) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }
    }
  }

  inMemoryDeptsByTeam.set(teamId, [...existing, ...created]);
  res.status(201).json({ success: true, departments: created });
});

// Transactionally rename a Branch / Department / Location and propagate references without touching users.location
app.patch('/api/teams/:teamId/departments/:deptId', authenticate, enforceTenantIsolation, requireRole(['OWNER', 'MANAGER']), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const { teamId, deptId } = req.params;
  const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!rawName || rawName.length > 120) {
    res.status(400).json({ error: 'Valid name (1-120 characters) is required.' });
    return;
  }

  let oldName = '';
  let category = 'Departments';

  try {
    const txOutcome = await withTenantPgClient(teamId, async (client) => {
      const existingRes = await client.query<{ id: string; name: string; category: string }>(
        `SELECT id, name, category FROM departments WHERE id = $1 AND team_id = $2 LIMIT 1`,
        [deptId, teamId]
      );
      if (!existingRes.rowCount || existingRes.rowCount === 0) {
        return { kind: 'NOT_FOUND' as const };
      }

      const row = existingRes.rows[0];
      const dupRes = await client.query(
        `SELECT id FROM departments
         WHERE team_id = $1 AND category = $2 AND LOWER(btrim(name)) = LOWER(btrim($3)) AND id <> $4
         LIMIT 1`,
        [teamId, row.category, rawName, deptId]
      );
      if (dupRes.rowCount && dupRes.rowCount > 0) {
        return { kind: 'DUPLICATE' as const };
      }

      await client.query(`UPDATE departments SET name = $1 WHERE id = $2 AND team_id = $3`, [
        rawName,
        deptId,
        teamId,
      ]);

      if (row.name !== rawName) {
        if (row.category === 'Branches') {
          // Update membership and invitation branch references BEFORE updating shifts so
          // trg_enforce_shift_assignment_integrity sees the new authorized branch name.
          await client.query(
            `UPDATE team_memberships
             SET
               assigned_branch = CASE
                 WHEN assigned_branch IS NOT NULL AND LOWER(btrim(assigned_branch)) = LOWER(btrim($3)) THEN $1
                 ELSE assigned_branch
               END,
               authorized_branches = CASE
                 WHEN authorized_branches IS NOT NULL THEN ARRAY(
                   SELECT CASE WHEN LOWER(btrim(x)) = LOWER(btrim($3)) THEN $1 ELSE x END
                   FROM unnest(authorized_branches) AS x
                 )
                 ELSE authorized_branches
               END,
               updated_at = NOW()
             WHERE team_id = $2
               AND (
                 (assigned_branch IS NOT NULL AND LOWER(btrim(assigned_branch)) = LOWER(btrim($3)))
                 OR EXISTS (
                   SELECT 1 FROM unnest(COALESCE(authorized_branches, ARRAY[]::TEXT[])) AS x
                   WHERE LOWER(btrim(x)) = LOWER(btrim($3))
                 )
               )`,
            [rawName, teamId, row.name]
          );
          await client.query(
            `UPDATE team_invitations
             SET
               assigned_branch = CASE
                 WHEN assigned_branch IS NOT NULL AND LOWER(btrim(assigned_branch)) = LOWER(btrim($3)) THEN $1
                 ELSE assigned_branch
               END,
               authorized_branches = CASE
                 WHEN authorized_branches IS NOT NULL THEN ARRAY(
                   SELECT CASE WHEN LOWER(btrim(x)) = LOWER(btrim($3)) THEN $1 ELSE x END
                   FROM unnest(authorized_branches) AS x
                 )
                 ELSE authorized_branches
               END
             WHERE team_id = $2
               AND (
                 (assigned_branch IS NOT NULL AND LOWER(btrim(assigned_branch)) = LOWER(btrim($3)))
                 OR EXISTS (
                   SELECT 1 FROM unnest(COALESCE(authorized_branches, ARRAY[]::TEXT[])) AS x
                   WHERE LOWER(btrim(x)) = LOWER(btrim($3))
                 )
               )`,
            [rawName, teamId, row.name]
          );
          await client.query(
            `UPDATE shifts SET branch = $1, updated_at = NOW()
             WHERE team_id = $2 AND branch IS NOT NULL AND LOWER(btrim(branch)) = LOWER(btrim($3))`,
            [rawName, teamId, row.name]
          );
        } else if (row.category === 'Locations') {
          await client.query(
            `UPDATE shifts SET location = $1, updated_at = NOW()
             WHERE team_id = $2 AND location IS NOT NULL AND LOWER(btrim(location)) = LOWER(btrim($3))`,
            [rawName, teamId, row.name]
          );
        } else {
          await client.query(
            `UPDATE shifts SET department = $1, updated_at = NOW()
             WHERE team_id = $2 AND LOWER(btrim(department)) = LOWER(btrim($3))`,
            [rawName, teamId, row.name]
          );
        }
      }

      return { kind: 'OK' as const, oldName: row.name, category: row.category };
    });

    if (txOutcome.kind === 'NOT_FOUND') {
      res.status(404).json({ error: 'Item not found.' });
      return;
    }
    if (txOutcome.kind === 'DUPLICATE') {
      res.status(409).json({ error: `"${rawName}" already exists in this category.` });
      return;
    }
    oldName = txOutcome.oldName;
    category = txOutcome.category;
    await markUserWrite(req.user!.id);
  } catch (err: any) {
    if (err?.code?.startsWith('23')) {
      res.status(409).json({ error: err.message || 'Integrity constraint prevented rename.' });
      return;
    }
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
    const existingList = inMemoryDeptsByTeam.get(teamId) || [];
    const target = existingList.find((d) => d.id === deptId);
    if (!target) {
      res.status(404).json({ error: 'Item not found.' });
      return;
    }
    oldName = target.name;
    category = target.category || 'Departments';
    if (
      existingList.some(
        (d) => d.id !== deptId && (d.category || 'Departments') === category && d.name.trim().toLowerCase() === rawName.toLowerCase()
      )
    ) {
      res.status(409).json({ error: `"${rawName}" already exists in this category.` });
      return;
    }
  }

  // Keep in-memory caches consistent without modifying users.location
  const oldNorm = oldName.trim().toLowerCase();
  inMemoryDeptsByTeam.set(
    teamId,
    (inMemoryDeptsByTeam.get(teamId) || []).map((d) => (d.id === deptId ? { ...d, name: rawName } : d))
  );
  inMemoryShiftsByTeam.set(
    teamId,
    (inMemoryShiftsByTeam.get(teamId) || []).map((sh) => {
      if (category === 'Branches' && sh.branch?.trim().toLowerCase() === oldNorm) return { ...sh, branch: rawName };
      if (category === 'Locations' && sh.location?.trim().toLowerCase() === oldNorm) return { ...sh, location: rawName };
      if ((category === 'Departments' || category === 'Units') && sh.department?.trim().toLowerCase() === oldNorm) {
        return { ...sh, department: rawName };
      }
      return sh;
    })
  );
  if (category === 'Branches') {
    inMemoryMembersByTeam.set(
      teamId,
      (inMemoryMembersByTeam.get(teamId) || []).map((m) => ({
        ...m,
        ...(m.assignedBranch?.trim().toLowerCase() === oldNorm ? { assignedBranch: rawName } : {}),
        ...(Array.isArray(m.authorizedBranches)
          ? {
            authorizedBranches: m.authorizedBranches.map((b: string) =>
              b.trim().toLowerCase() === oldNorm ? rawName : b
            ),
          }
          : {}),
      }))
    );
  }

  res.json({ success: true, id: deptId, name: rawName, category, previousName: oldName });
});

// Safe deletion guard: rejects deletion if any historical/future shifts or employee memberships reference it
app.delete('/api/teams/:teamId/departments/:deptId', authenticate, enforceTenantIsolation, requireRole(['OWNER', 'MANAGER']), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const { teamId, deptId } = req.params;

  try {
    const delOutcome = await withTenantPgClient(teamId, async (client) => {
      const existingRes = await client.query<{ id: string; name: string; category: string }>(
        `SELECT id, name, category FROM departments WHERE id = $1 AND team_id = $2 LIMIT 1`,
        [deptId, teamId]
      );
      if (!existingRes.rowCount || existingRes.rowCount === 0) {
        return { kind: 'NOT_FOUND' as const };
      }
      const row = existingRes.rows[0];

      if (row.category === 'Branches') {
        const shiftRef = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM shifts
           WHERE team_id = $1 AND branch IS NOT NULL AND LOWER(btrim(branch)) = LOWER(btrim($2))`,
          [teamId, row.name]
        );
        const attendanceRef = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt
           FROM time_entries te
           LEFT JOIN shifts s ON s.id = te.shift_id
           WHERE te.team_id = $1
             AND (
               (s.branch IS NOT NULL AND LOWER(btrim(s.branch)) = LOWER(btrim($2)))
               OR (te.location_note IS NOT NULL AND LOWER(btrim(te.location_note)) = LOWER(btrim($2)))
             )`,
          [teamId, row.name]
        );
        const memRef = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM team_memberships
           WHERE team_id = $1 AND (
             (assigned_branch IS NOT NULL AND LOWER(btrim(assigned_branch)) = LOWER(btrim($2)))
             OR EXISTS (
               SELECT 1 FROM unnest(COALESCE(authorized_branches, ARRAY[]::TEXT[])) AS x
               WHERE LOWER(btrim(x)) = LOWER(btrim($2))
             )
           )`,
          [teamId, row.name]
        );
        const invRef = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM team_invitations
           WHERE team_id = $1 AND status = 'PENDING' AND (
             (assigned_branch IS NOT NULL AND LOWER(btrim(assigned_branch)) = LOWER(btrim($2)))
             OR EXISTS (
               SELECT 1 FROM unnest(COALESCE(authorized_branches, ARRAY[]::TEXT[])) AS x
               WHERE LOWER(btrim(x)) = LOWER(btrim($2))
             )
           )`,
          [teamId, row.name]
        );
        if (
          (shiftRef.rows[0]?.cnt || 0) > 0 ||
          (attendanceRef.rows[0]?.cnt || 0) > 0 ||
          (memRef.rows[0]?.cnt || 0) > 0 ||
          (invRef.rows[0]?.cnt || 0) > 0
        ) {
          return { kind: 'IN_USE' as const, name: row.name, category: row.category };
        }
      } else if (row.category === 'Locations') {
        const locRef = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM shifts
           WHERE team_id = $1 AND location IS NOT NULL AND LOWER(btrim(location)) = LOWER(btrim($2))`,
          [teamId, row.name]
        );
        const locAttendanceRef = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt
           FROM time_entries te
           LEFT JOIN shifts s ON s.id = te.shift_id
           WHERE te.team_id = $1
             AND (
               (s.location IS NOT NULL AND LOWER(btrim(s.location)) = LOWER(btrim($2)))
               OR (te.location_note IS NOT NULL AND LOWER(btrim(te.location_note)) = LOWER(btrim($2)))
             )`,
          [teamId, row.name]
        );
        if ((locRef.rows[0]?.cnt || 0) > 0 || (locAttendanceRef.rows[0]?.cnt || 0) > 0) {
          return { kind: 'IN_USE' as const, name: row.name, category: row.category };
        }
      } else {
        const deptRef = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM shifts
           WHERE team_id = $1 AND LOWER(btrim(department)) = LOWER(btrim($2))`,
          [teamId, row.name]
        );
        const deptAttendanceRef = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt
           FROM time_entries te
           JOIN shifts s ON s.id = te.shift_id
           WHERE te.team_id = $1 AND LOWER(btrim(s.department)) = LOWER(btrim($2))`,
          [teamId, row.name]
        );
        if ((deptRef.rows[0]?.cnt || 0) > 0 || (deptAttendanceRef.rows[0]?.cnt || 0) > 0) {
          return { kind: 'IN_USE' as const, name: row.name, category: row.category };
        }
      }

      await client.query(`DELETE FROM departments WHERE id = $1 AND team_id = $2`, [deptId, teamId]);
      return { kind: 'DELETED' as const };
    });

    if (delOutcome.kind === 'NOT_FOUND') {
      res.status(404).json({ error: 'Item not found.' });
      return;
    }
    if (delOutcome.kind === 'IN_USE') {
      res.status(409).json({
        error: `Cannot delete "${delOutcome.name}" because existing shifts or employee assignments reference it. Rename it or keep it archived instead.`,
      });
      return;
    }
    await markUserWrite(req.user!.id);
  } catch {
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
    const existingList = inMemoryDeptsByTeam.get(teamId) || [];
    const target = existingList.find((d) => d.id === deptId);
    if (!target) {
      res.status(404).json({ error: 'Item not found.' });
      return;
    }
    const targetNorm = target.name.trim().toLowerCase();
    const cat = target.category || 'Departments';
    const hasShiftRef = (inMemoryShiftsByTeam.get(teamId) || []).some((sh) => {
      if (cat === 'Branches') return sh.branch?.trim().toLowerCase() === targetNorm;
      if (cat === 'Locations') return sh.location?.trim().toLowerCase() === targetNorm;
      return sh.department?.trim().toLowerCase() === targetNorm;
    });
    const hasMemberRef =
      cat === 'Branches' &&
      (inMemoryMembersByTeam.get(teamId) || []).some(
        (m) =>
          m.assignedBranch?.trim().toLowerCase() === targetNorm ||
          (Array.isArray(m.authorizedBranches) &&
            m.authorizedBranches.some((b: string) => b.trim().toLowerCase() === targetNorm))
      );
    const hasTimeEntryRef = (inMemoryTimeEntriesByTeam.get(teamId) || []).some(
      (te) => te.locationNote?.trim().toLowerCase() === targetNorm
    );
    if (hasShiftRef || hasMemberRef || hasTimeEntryRef) {
      res.status(409).json({
        error: `Cannot delete "${target.name}" because existing shifts, attendance entries, or employee assignments reference it.`,
      });
      return;
    }
  }

  inMemoryDeptsByTeam.set(
    teamId,
    (inMemoryDeptsByTeam.get(teamId) || []).filter((d) => d.id !== deptId)
  );
  res.json({ success: true, id: deptId });
});

app.get('/api/users/me/settings', authenticate, async (req: Request, res: Response): Promise<void> => {
  const saved = inMemorySettingsByUser.get(req.user!.id) || {
    quietHoursEnabled: true,
    quietHoursStart: '22:00',
    quietHoursEnd: '06:00',
    timezone: 'UTC',
    notifyShiftChanges: true,
    notifySwapRequests: true,
    notifyBilling: req.user!.role !== 'STAFF',
  };
  res.json({ settings: saved });
});

app.patch('/api/users/me/settings', authenticate, async (req: Request, res: Response): Promise<void> => {
  const current = inMemorySettingsByUser.get(req.user!.id) || {};
  const merged = { ...current, ...req.body };
  inMemorySettingsByUser.set(req.user!.id, merged);
  res.json({ success: true, settings: merged });
});

const ProrationPreviewSchema = z.object({
  targetPlan: z.enum(['STARTER', 'TEAM', 'BUSINESS']),
  targetSeats: z.number().int().positive(),
});

app.post('/api/teams/:teamId/billing/proration-preview', authenticate, enforceTenantIsolation, requireRole(['OWNER']), async (req: Request, res: Response): Promise<void> => {
  const parse = ProrationPreviewSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Invalid plan or seats', details: parse.error.issues });
    return;
  }

  try {
    const teamRes = await primaryPool.query(
      'SELECT plan, seats_limit, billing_cycle_anchor, subscription_status FROM teams WHERE id = $1',
      [req.params.teamId]
    );

    if (teamRes.rowCount === 0) {
      res.status(404).json({ error: 'Team not found' });
      return;
    }

    const team = teamRes.rows[0];
    const cycleStart = new Date(team.billing_cycle_anchor);
    const cycleEnd = new Date(cycleStart);
    cycleEnd.setDate(cycleEnd.getDate() + 30);

    const proration = calculateProration(
      {
        plan: team.plan,
        seats: team.seats_limit ?? 5,
        cycleStart,
        cycleEnd,
        status: team.subscription_status,
      },
      parse.data.targetPlan,
      parse.data.targetSeats,
      new Date()
    );

    res.json(proration);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Paystack Webhook
app.post('/api/webhooks/paystack', async (req: any, res: Response): Promise<void> => {
  const signature = req.headers['x-paystack-signature'] as string;
  const secretKey = process.env.PAYSTACK_SECRET_KEY || 'sk_test_paystack_secret_default_key';

  if (!verifyPaystackSignature(req.rawBody || JSON.stringify(req.body), signature, secretKey)) {
    res.status(400).json({ error: 'Invalid Paystack signature verification' });
    return;
  }

  try {
    const outcome = await processPaystackWebhook(primaryPool, req.body);
    res.status(200).json(outcome);
  } catch (err: any) {
    res.status(500).json({ error: 'Internal webhook worker error' });
  }
});

// Shard Routing Endpoint
app.get('/api/teams/:teamId/shard-info', authenticate, enforceTenantIsolation, (req: Request, res: Response): void => {
  const teamId = req.params.teamId;
  const { shardId } = getShardPoolForTeam(teamId);
  res.json({
    teamId,
    allocatedShardId: shardId,
    shardDatabase: shardId === 0 ? 'rota_primary (Port 5432)' : 'rota_shard2 (Port 5434)',
    explanation: 'Routed via SHA-256(team_id) modulo 2 to eliminate cross-team joins.',
  });
});

export default app;

async function startServer(): Promise<void> {
  try {
    const health = await assertDatabaseReady();
    if (health.primaryConnected && process.env.NODE_ENV !== 'production' && process.env.AUTO_MIGRATE === 'true') {
      const migrationRes = await runMigrationsForPool(primaryPool);
      if (migrationRes.applied.length > 0 || migrationRes.initializedBaseline) {
        console.log('[DB MIGRATOR]', JSON.stringify(migrationRes));
      }
    } else if (!health.primaryConnected) {
      console.warn(
        `[DB WARNING] PostgreSQL unreachable (${health.error || 'unknown'}); running with in-memory fallback (dev/test only).`
      );
    }
  } catch (err: any) {
    console.error('[STARTUP BLOCKED]', err?.message || err);
    process.exit(1);
  }

  app.listen(PORT, () => {
    console.log(`Rota Backend Server running on port ${PORT}`);
  });
}

if (process.env.NODE_ENV !== 'test') {
  void startServer();
}
