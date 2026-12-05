import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { z } from 'zod';
import crypto from 'crypto';
import type { PoolClient } from 'pg';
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
import { decodeCursor, getActivityFeedCursorPaginated } from './modules/shifts/cursor.js';
import { detectShiftConflicts } from './modules/shifts/conflicts.js';
import {
  registerAvailabilityAndTimeOffRoutes,
  checkShiftAssignmentRestrictions,
} from './modules/requests/requestRoutes.js';
import { registerScheduleBuilderRoutes } from './modules/schedules/scheduleBuilderRoutes.js';
import { registerWorkplaceRoutes } from './modules/workplaces/workplaceRoutes.js';
import {
  WorkplaceServiceError,
  copyInvitationWorkplacesToMembershipInTx,
  resolveInvitationWorkplacesInput,
  resolveWorkplaceInput,
  setMemberWorkplaceRelationships,
  syncInvitationWorkplacesInTx,
} from './modules/workplaces/workplaceService.js';
import { registerReconciliationRoutes } from './modules/workplaces/reconciliationRoutes.js';
import { registerAuditRoutes } from './modules/audit/auditRoutes.js';
import { startAuditExportWorkerLoop } from './modules/audit/auditExportService.js';
import { recordAuditEvent, recordAuditEventInKysely } from './modules/audit/auditService.js';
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
import { authorizeActiveOrgMembership, canAccessBranch, normalizeBranchList, resolveOrgMembership, toWorkplaceScope, MANAGER_PERMISSION_CATALOGUE, MANAGER_PERMISSION_IDS, OWNER_ONLY_PERMISSION_IDS, isKnownPermissionId, isOwnerOnlyPermission, type WorkplaceScope } from './modules/auth/authorization.js';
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
  (req as any).requestId = requestId;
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

const requireOrgAccess = (opts?: { allowedRoles?: Array<'OWNER' | 'MANAGER' | 'STAFF'>; requiredPermissions?: string[]; requiredAnyPermissions?: string[]; requireManagerConfigured?: boolean }) => {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) { res.status(401).json({ error: 'Authentication required' }); return; }
    const teamId = String(req.params.teamId || req.body?.team_id || req.query.team_id || '').trim();
    if (!teamId) { res.status(403).json({ error: 'Organisation scope is required.', code: 'TENANT_MISMATCH' }); return; }
    if (teamId !== req.user.team_id) { res.status(403).json({ error: 'Tenant isolation violation: Cross-tenant data access is strictly forbidden', code: 'TENANT_MISMATCH' }); return; }
    let auth: Awaited<ReturnType<typeof authorizeActiveOrgMembership>>;
    try {
      auth = await withTenantPgClient(teamId, (client) =>
        authorizeActiveOrgMembership(client, teamId, req.user!.id, opts as any)
      );
    } catch (err: any) {
      auth = {
        ok: false,
        status: 503,
        error: 'Database unavailable while verifying organization authorization.',
        code: 'DB_UNAVAILABLE',
        details: { reason: err instanceof Error ? err.message : String(err || 'unknown') },
      };
    }
    if (!auth.ok && auth.code === 'DB_UNAVAILABLE' && isInMemoryFallbackAllowed()) {
      const mems = inMemoryMembershipsByUser.get(req.user.id) || [];
      const m = mems.find((x: any) => x.teamId === teamId);
      if (!m) {
        res.status(403).json({ error: 'Active organisation membership required.', code: 'MEMBERSHIP_NOT_FOUND' }); return;
      }
      const role = String(m.role || '').toUpperCase();
      const status = String(m.membershipStatus || '').toUpperCase();
      if (status !== 'ACTIVE') { res.status(403).json({ error: 'Active organisation membership required.', code: 'MEMBERSHIP_INACTIVE' }); return; }
      if (opts?.allowedRoles && opts.allowedRoles.length > 0 && !opts.allowedRoles.includes(role as any)) {
        res.status(403).json({ error: 'You do not have permission for this organisation action.', code: 'ROLE_FORBIDDEN' }); return;
      }
      const requiredPermissions = Array.from(new Set((opts?.requiredPermissions || []).map(p => String(p||'').trim()).filter(Boolean)));
      const requiredAny = Array.from(new Set((opts?.requiredAnyPermissions || []).map(p => String(p||'').trim()).filter(Boolean)));
      const managerRoleGatedProtected = role === 'MANAGER' && Array.isArray(opts?.allowedRoles) && opts!.allowedRoles.length > 0 && !opts!.allowedRoles.includes('STAFF');
      const needsManagerConfig = role === 'MANAGER' && (opts?.requireManagerConfigured || requiredPermissions.length > 0 || requiredAny.length > 0 || managerRoleGatedProtected);
      const managerPermissionsConfigured = (m as any).managerPermissionsConfigured === true;
      const granted: string[] = Array.isArray((m as any).permissions) ? (m as any).permissions : [];
      if (requiredPermissions.length > 0 || requiredAny.length > 0) {
        const allReq = [...requiredPermissions, ...requiredAny];
        for (const p of allReq) { if (!MANAGER_PERMISSION_IDS.has(p)) { res.status(403).json({ error: 'Unknown or unsupported permission required.', code: 'PERMISSION_REQUIRED', details: { permission: p } }); return; } }
        if (role === 'OWNER') { /* owner allowed */ }
        else if (role !== 'MANAGER') { res.status(403).json({ error: 'You do not have permission for this organisation action.', code: 'PERMISSION_REQUIRED' }); return; }
        else if (!managerPermissionsConfigured) { res.status(403).json({ error: 'Manager permissions must be configured by an Owner before protected Manager operations are allowed.', code: 'MANAGER_NOT_CONFIGURED' }); return; }
        else {
          const missing = requiredPermissions.filter(p => !granted.includes(p));
          const anyOk = requiredAny.length === 0 || requiredAny.some(p => granted.includes(p));
          if (missing.length > 0 || !anyOk) { res.status(403).json({ error: 'Required Manager permission is not granted.', code: 'PERMISSION_REQUIRED', details: { missingPermissions: missing } }); return; }
        }
      } else if (needsManagerConfig && !managerPermissionsConfigured) {
        res.status(403).json({ error: 'Manager permissions must be configured by an Owner before protected Manager operations are allowed.', code: 'MANAGER_NOT_CONFIGURED' }); return;
      }
      const authorizedBranches = normalizeBranchList(m.assignedBranch ?? null, m.authorizedBranches ?? null);
      const isOrgWide = role === 'OWNER' ? authorizedBranches.length === 0 : false;
      (req as any).orgScope = { teamId, userId: req.user.id, membershipId: m.membershipId, role, membershipStatus: status, assignedBranch: m.assignedBranch ?? null, authorizedBranches, isOrgWide, managerPermissionsConfigured: role === 'MANAGER' ? managerPermissionsConfigured : false, permissions: role === 'OWNER' ? [...requiredPermissions, ...requiredAny] : granted };
      req.user.role = role as any;
      next();
      return;
    }
    if (!auth.ok) { res.status(auth.status).json({ error: auth.error, code: auth.code, ...(auth.details ? { details: auth.details } : {}) }); return; }
    (req as any).orgScope = auth.value;
    // Bind authoritative role for downstream handlers that still read req.user.role
    req.user.role = auth.value.role;
    next();
  };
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
    workplaces?: {
      primaryWorkplaceId: string | null;
      additionalWorkplaceIds: string[];
      managerScopeWorkplaceIds: string[];
    };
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
    plan: PlanType | 'STARTER' | 'TEAM' | 'BUSINESS';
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
  isOrgWide?: boolean;
  dbUnavailable?: boolean;
  membershipId?: string;
  managerPermissionsConfigured?: boolean;
  permissions?: string[];
}

function normalizeAuthorizedBranches(assignedBranch?: string | null, authorizedBranches?: string[] | null): string[] {
  return normalizeBranchList(assignedBranch, authorizedBranches);
}

function isBranchAllowedForScope(
  shiftBranch: string | null | undefined,
  scope: WorkplaceScope | MemberWorkplaceScope
): boolean {
  if (('exists' in scope && scope.exists === false) || ('dbUnavailable' in scope && scope.dbUnavailable)) {
    return false;
  }
  if (scope.membershipStatus !== 'ACTIVE') return false;
  const role = (scope.role || '').toUpperCase();
  if (role !== 'OWNER' && role !== 'MANAGER' && role !== 'STAFF') return false;
  const allowed = normalizeAuthorizedBranches(scope.assignedBranch, scope.authorizedBranches);
  const isOrgWide = role === 'OWNER' ? allowed.length === 0 : false; // MANAGER/STAFF never implicitly org-wide (PD-3.0-007/011/012)
  const cleanShiftBranch = typeof shiftBranch === 'string' ? shiftBranch.trim() : '';
  if (!cleanShiftBranch) return isOrgWide;
  if (isOrgWide) return true;
  if (allowed.length === 0) return false;
  return allowed.some((b) => b.toLowerCase() === cleanShiftBranch.toLowerCase());
}

async function getMemberWorkplaceScope(teamId: string, userId: string): Promise<MemberWorkplaceScope> {
  const resolved = await resolveOrgMembership(primaryPool, teamId, userId);
  if (!resolved.ok) {
    if (resolved.code === 'DB_UNAVAILABLE' && isInMemoryFallbackAllowed()) {
      const mems = inMemoryMembershipsByUser.get(userId) || [];
      const m = mems.find((x: any) => x.teamId === teamId);
      if (!m) return { exists: false };
      const role = String(m.role || '').toUpperCase();
      const status = String(m.membershipStatus || '').toUpperCase();
      const authorizedBranches = normalizeBranchList(m.assignedBranch ?? null, m.authorizedBranches ?? null);
      const isOrgWide = role === 'OWNER' ? authorizedBranches.length === 0 : false;
      return {
        exists: status === 'ACTIVE',
        membershipStatus: status,
        role,
        assignedBranch: m.assignedBranch ?? null,
        authorizedBranches: m.authorizedBranches ?? null,
        isOrgWide,
        membershipId: (m as any).membershipId,
        managerPermissionsConfigured: (m as any).managerPermissionsConfigured === true,
        permissions: Array.isArray((m as any).permissions) ? (m as any).permissions : [],
      };
    }
    if (resolved.code === 'DB_UNAVAILABLE') {
      return { exists: false, dbUnavailable: true };
    }
    return { exists: false };
  }
  const m = resolved.value;
  const ws = toWorkplaceScope(m);
  return {
    exists: m.membershipStatus === 'ACTIVE',
    membershipStatus: m.membershipStatus,
    role: m.role,
    assignedBranch: m.assignedBranch,
    authorizedBranches: m.authorizedBranches,
    isOrgWide: ws.isOrgWide,
    membershipId: m.membershipId,
    managerPermissionsConfigured: m.managerPermissionsConfigured === true,
    permissions: [],
  };
}

type TxQueryable = { query: (text: string, params?: any[]) => Promise<any> };

async function authorizeActorMutationInTx(
  tx: TxQueryable,
  teamId: string,
  userId: string,
  opts: {
    allowedRoles?: Array<'OWNER' | 'MANAGER' | 'STAFF'>;
    requiredPermissions?: string[];
    requireManagerConfigured?: boolean;
  }
): Promise<{ ok: true; scope: WorkplaceScope } | { ok: false; status: number; body: any }> {
  const requiredPermissions = Array.from(new Set((opts.requiredPermissions || []).map((p) => String(p || '').trim()).filter(Boolean)));
  for (const perm of requiredPermissions) {
    if (!MANAGER_PERMISSION_IDS.has(perm)) {
      return { ok: false, status: 403, body: { error: 'Unknown or unsupported permission required.', code: 'PERMISSION_REQUIRED', details: { permission: perm } } };
    }
  }

  let mRes: any;
  try {
    mRes = await tx.query(
      `SELECT id, role, membership_status, assigned_branch, authorized_branches, manager_permissions_configured
       FROM team_memberships
       WHERE team_id = $1 AND user_id = $2
       FOR UPDATE`,
      [teamId, userId]
    );
  } catch (err: any) {
    const msg = String(err?.message || '').toLowerCase();
    if (msg.includes('manager_permissions_configured') && msg.includes('column')) {
      try {
        mRes = await tx.query(
          `SELECT id, role, membership_status, assigned_branch, authorized_branches
           FROM team_memberships
           WHERE team_id = $1 AND user_id = $2
           FOR UPDATE`,
          [teamId, userId]
        );
      } catch {
        return { ok: false, status: 503, body: { error: 'Database unavailable while verifying authorisation.', code: 'DB_UNAVAILABLE' } };
      }
    } else {
      return { ok: false, status: 503, body: { error: 'Database unavailable while verifying authorisation.', code: 'DB_UNAVAILABLE' } };
    }
  }

  if ((mRes.rowCount ?? 0) === 0) {
    return { ok: false, status: 403, body: { error: 'Active organisation membership required.', code: 'MEMBERSHIP_NOT_FOUND' } };
  }
  const m = mRes.rows[0];
  const role = String(m.role || '').toUpperCase();
  const status = String(m.membership_status || '').toUpperCase();
  if (status !== 'ACTIVE') {
    return { ok: false, status: 403, body: { error: 'Active organisation membership required.', code: 'MEMBERSHIP_INACTIVE', details: { membershipStatus: status } } };
  }
  if (role !== 'OWNER' && role !== 'MANAGER' && role !== 'STAFF') {
    return { ok: false, status: 403, body: { error: 'Membership role is invalid.', code: 'ROLE_FORBIDDEN' } };
  }
  if (opts.allowedRoles && opts.allowedRoles.length > 0 && !opts.allowedRoles.includes(role as any)) {
    return { ok: false, status: 403, body: { error: 'You do not have permission for this organisation action.', code: 'ROLE_FORBIDDEN', details: { role, allowedRoles: opts.allowedRoles } } };
  }

  const scope = toWorkplaceScope({
    teamId: String(m.team_id ?? teamId),
    userId: String(m.user_id ?? userId),
    membershipId: String(m.id),
    role: role as any,
    membershipStatus: status as any,
    assignedBranch: m.assigned_branch ?? null,
    authorizedBranches: Array.isArray(m.authorized_branches) ? m.authorized_branches : (m.authorized_branches ?? null),
    managerPermissionsConfigured: m.manager_permissions_configured === true,
  } as any);

  const needsManagerConfig = role === 'MANAGER' && (opts.requireManagerConfigured === true || requiredPermissions.length > 0 || (opts.allowedRoles && opts.allowedRoles.length > 0 && !opts.allowedRoles.includes('STAFF' as any)));
  if (role === 'MANAGER') {
    if (needsManagerConfig && m.manager_permissions_configured !== true) {
      return { ok: false, status: 403, body: { error: 'Manager permissions must be configured by an Owner before protected Manager operations are allowed.', code: 'MANAGER_NOT_CONFIGURED' } };
    }
    if (requiredPermissions.length > 0) {
      let permRes: any;
      try {
        permRes = await tx.query(
          `SELECT permission_id FROM membership_permission_grants WHERE team_id = $1 AND membership_id = $2`,
          [teamId, m.id]
        );
      } catch {
        return { ok: false, status: 503, body: { error: 'Database unavailable while verifying authorisation.', code: 'DB_UNAVAILABLE' } };
      }
      const granted = new Set<string>((permRes.rows || []).map((r: any) => String(r.permission_id || '')));
      const missing = requiredPermissions.filter((p) => !granted.has(p));
      if (missing.length > 0) {
        return { ok: false, status: 403, body: { error: 'Required Manager permission is not granted.', code: 'PERMISSION_REQUIRED', details: { missingPermissions: missing } } };
      }
      scope.permissions = Array.from(granted);
    }
  } else if (role === 'OWNER' && requiredPermissions.length > 0) {
    scope.permissions = Array.from(new Set(requiredPermissions));
  }

  return { ok: true, scope };
}

async function findPendingInvitesByEmail(email: string) {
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
    workplaces?: {
      primaryWorkplaceId: string | null;
      additionalWorkplaceIds: string[];
      managerScopeWorkplaceIds: string[];
    };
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
        }
      }
    }
  }

  return results;
}

// -------------------------------------------------------------------
// E1-S: TOKEN-BOUND INVITATION ACCEPTANCE
// Every acceptance below locks the invitation row, re-validates the full
// contract under that lock, consumes it conditionally, and creates the
// membership/binds shifts in the same transaction. No email, code, userId,
// or magic-link verification alone can reach this path.
// -------------------------------------------------------------------

class InvitationAcceptanceError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'InvitationAcceptanceError';
  }
}

type InvitationRole = 'MANAGER' | 'STAFF';

interface LockedInvitation {
  id: string;
  teamId: string;
  teamName: string;
  inviteCode: string;
  email: string;
  role: InvitationRole;
  skillArea: string | null;
  mobile: string | null;
  companyStaffId: string | null;
  assignedBranch: string | null;
  authorizedBranches: string[] | null;
  invitedBy: string | null;
  requestedManagerPermissions: string[];
  managerPermissionsConfigured: boolean;
}

interface AcceptedInvitationDetails extends LockedInvitation {
  membershipId?: string;
  rotaEmployeeId?: string;
}

function hashInviteToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken.trim()).digest('hex');
}

function respondInvitationFailure(res: Response, err: unknown): void {
  if (err instanceof InvitationAcceptanceError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  const message = err instanceof Error ? err.message : 'Unknown invitation acceptance failure';
  if (message.includes('hard limit')) {
    res.status(403).json({ error: message, code: 'SEAT_LIMIT_REACHED' });
    return;
  }
  res.status(503).json({
    error: `Invitation acceptance failed: ${message}`,
    code: 'INVITE_ACCEPTANCE_DB_ERROR',
  });
}

function markInMemoryInvitationAccepted(teamId: string, tokenHash: string): void {
  for (const inv of inMemoryInvitationsByTeam.get(teamId) || []) {
    if (inv.tokenHash === tokenHash) inv.status = 'ACCEPTED';
  }
}

async function resolveInvitationTarget(rawToken: string, intendedTeamId?: string) {
  const token = rawToken.trim();
  if (!token) {
    throw new InvitationAcceptanceError(400, 'INVITE_TOKEN_REQUIRED', 'A personal invitation token is required.');
  }
  const tokenHash = hashInviteToken(token);
  const lookup = await primaryPool.query(
    `SELECT id, team_id AS "teamId", team_name AS "teamName", invite_code AS "inviteCode"
     FROM resolve_pending_invite_by_token($1) LIMIT 1`,
    [tokenHash]
  );
  const row = lookup.rows[0];
  if (!row) {
    throw new InvitationAcceptanceError(
      400,
      'INVITE_TOKEN_INVALID',
      'Invitation token is invalid, expired, cancelled, or already accepted.'
    );
  }
  if (intendedTeamId && row.teamId !== intendedTeamId) {
    throw new InvitationAcceptanceError(
      403,
      'INVITE_ORG_MISMATCH',
      'Invitation does not belong to the intended organization.'
    );
  }
  return {
    token,
    tokenHash,
    teamId: row.teamId as string,
    teamName: row.teamName as string,
    inviteCode: row.inviteCode as string,
  };
}

async function insertAcceptedMembership(
  client: PoolClient,
  params: {
    invitationId: string;
    teamId: string;
    userId: string;
    role: InvitationRole;
    assignedBranch: string | null;
    authorizedBranches: string[] | null;
    companyStaffId: string | null;
    invitedBy: string | null;
    requestedManagerPermissions: string[];
    managerPermissionsConfigured: boolean;
  }
): Promise<{ membershipId?: string; rotaEmployeeId?: string; companyStaffId: string | null }> {
  const existing = await client.query(
    `SELECT id FROM team_memberships WHERE team_id = $1 AND user_id = $2 LIMIT 1`,
    [params.teamId, params.userId]
  );
  if (!existing.rows.length) {
    const teamRes = await client.query(`SELECT plan FROM teams WHERE id = $1 LIMIT 1`, [params.teamId]);
    const countRes = await client.query(
      `SELECT COUNT(*)::int AS count FROM team_memberships
       WHERE team_id = $1 AND membership_status IN ('ACTIVE', 'PENDING')`,
      [params.teamId]
    );
    assertSeatCapacityAllowed((teamRes.rows[0]?.plan || 'TEAM') as PlanType, (countRes.rows[0]?.count || 0) + 1);
  }

  const configureManagerNow = params.role === 'MANAGER' && params.managerPermissionsConfigured === true;

  const membershipRes = await client.query<{
    id: string;
    rota_employee_id: string;
    company_staff_id: string | null;
  }>(
    `INSERT INTO team_memberships
       (id, user_id, team_id, role, membership_status, assigned_branch, authorized_branches, company_staff_id,
        manager_permissions_configured, manager_permissions_configured_at, manager_permissions_configured_by)
     VALUES ($1, $2, $3, $4::varchar, 'ACTIVE', $5, $6, $7, $8::boolean, CASE WHEN $8::boolean THEN NOW() ELSE NULL END, CASE WHEN $8::boolean THEN $9::varchar ELSE NULL END)
     ON CONFLICT (user_id, team_id) DO UPDATE SET
       role = EXCLUDED.role,
       membership_status = 'ACTIVE',
       assigned_branch = COALESCE(EXCLUDED.assigned_branch, team_memberships.assigned_branch),
       authorized_branches = COALESCE(EXCLUDED.authorized_branches, team_memberships.authorized_branches),
       company_staff_id = COALESCE(EXCLUDED.company_staff_id, team_memberships.company_staff_id),
       manager_permissions_configured = CASE WHEN EXCLUDED.role = 'MANAGER' THEN EXCLUDED.manager_permissions_configured ELSE FALSE END,
       manager_permissions_configured_at = CASE WHEN EXCLUDED.role = 'MANAGER' AND EXCLUDED.manager_permissions_configured THEN NOW() ELSE NULL END,
       manager_permissions_configured_by = CASE WHEN EXCLUDED.role = 'MANAGER' AND EXCLUDED.manager_permissions_configured THEN EXCLUDED.manager_permissions_configured_by ELSE NULL END,
       updated_at = NOW()
     RETURNING id, rota_employee_id, company_staff_id`,
    [
      crypto.randomUUID(),
      params.userId,
      params.teamId,
      params.role,
      params.assignedBranch,
      params.authorizedBranches,
      params.companyStaffId,
      configureManagerNow,
      params.invitedBy,
    ]
  );

  const membershipId = membershipRes.rows[0]?.id;
  if (membershipId) {
    await client.query(
      `DELETE FROM membership_permission_grants WHERE team_id = $1 AND membership_id = $2`,
      [params.teamId, membershipId]
    );
    if (configureManagerNow) {
      let grantRows: string[] = [];
      try {
        const invGrantRes = await client.query<{ permission_id: string }>(
          `SELECT permission_id FROM invitation_permission_grants WHERE team_id = $1 AND invitation_id = $2`,
          [params.teamId, params.invitationId]
        );
        grantRows = invGrantRes.rows.map((r) => String(r.permission_id));
      } catch {
        // Fallback to column if invitation_permission_grants is queried on pre-019 test DB
      }
      const sourcePerms = grantRows.length > 0 ? grantRows : params.requestedManagerPermissions;
      const safePerms = Array.from(
        new Set(
          sourcePerms
            .map((p) => String(p || '').trim())
            .filter((p) => MANAGER_PERMISSION_IDS.has(p) && !OWNER_ONLY_PERMISSION_IDS.has(p))
        )
      );
      for (const perm of safePerms) {
        await client.query(
          `INSERT INTO membership_permission_grants (id, team_id, membership_id, permission_id, granted_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
           ON CONFLICT (team_id, membership_id, permission_id) DO UPDATE SET granted_by = EXCLUDED.granted_by, updated_at = NOW()`,
          [crypto.randomUUID(), params.teamId, membershipId, perm, params.invitedBy]
        );
      }
    }
  }

  let acceptedWorkplaceId: string | null = null;
  let acceptedWorkplaceName: string | null = params.assignedBranch;
  if (membershipId) {
    try {
      const copied = await copyInvitationWorkplacesToMembershipInTx(client, {
        teamId: params.teamId,
        invitationId: params.invitationId,
        membershipId,
        userId: params.userId,
        role: params.role,
        actorUserId: params.invitedBy ?? params.userId,
        fallbackAssignedBranch: params.assignedBranch,
        fallbackAuthorizedBranches: params.authorizedBranches,
      });
      acceptedWorkplaceId = copied.workplaceId;
      acceptedWorkplaceName = copied.workplaceName ?? params.assignedBranch;
    } catch (err) {
      if (err instanceof WorkplaceServiceError) {
        throw new InvitationAcceptanceError(err.status, err.code, err.message);
      }
      throw err;
    }
  }

  await recordAuditEvent(client, {
    teamId: params.teamId,
    eventType: 'INVITATION_ACCEPTED',
    visibility: 'PERSONAL_AND_ADMIN',
    actorUserId: params.userId,
    actorMembershipId: membershipId ?? null,
    actorRole: params.role,
    subjectUserId: params.userId,
    subjectMembershipId: membershipId ?? null,
    workplaceId: acceptedWorkplaceId,
    workplaceName: acceptedWorkplaceName,
    resourceType: 'team_invitation',
    resourceId: params.invitationId,
    outcome: 'SUCCESS',
    before: { status: 'PENDING' },
    after: {
      status: 'ACCEPTED',
      role: params.role,
      workplaceId: acceptedWorkplaceId,
      assignedBranch: acceptedWorkplaceName,
      authorizedBranches: params.authorizedBranches,
      managerPermissionsConfigured: configureManagerNow,
    },
    metadata: {
      invitedBy: params.invitedBy,
    },
    idempotencyKey: `invite_accepted:${params.invitationId}`,
  });

  return {
    membershipId,
    rotaEmployeeId: membershipRes.rows[0]?.rota_employee_id,
    companyStaffId: membershipRes.rows[0]?.company_staff_id ?? params.companyStaffId,
  };
}

async function bindInvitationShifts(client: PoolClient, teamId: string, userId: string, email: string): Promise<void> {
  await client.query(
    `UPDATE shifts SET user_id = $1, updated_at = NOW()
     WHERE team_id = $2 AND LOWER(invited_email) = LOWER($3) AND user_id IS NULL`,
    [userId, teamId, email.trim()]
  );
}

async function withLockedInvitation<T>(params: {
  rawToken: string;
  intendedTeamId?: string;
  identityEmail: string;
  onAccepted: (client: PoolClient, invitation: LockedInvitation, tokenHash: string) => Promise<T>;
}): Promise<T> {
  const target = await resolveInvitationTarget(params.rawToken, params.intendedTeamId);
  const identityEmail = params.identityEmail.trim().toLowerCase();
  if (!identityEmail) {
    throw new InvitationAcceptanceError(401, 'IDENTITY_REQUIRED', 'A verified user identity is required.');
  }

  return withTenantPgClient(target.teamId, async (client) => {
    const lockedRes = await client.query(
      `SELECT id, team_id, email, role, skill_area, mobile, assigned_branch,
              authorized_branches, company_staff_id, status, expires_at,
              invited_by, requested_manager_permissions, manager_permissions_configured
       FROM team_invitations
       WHERE token_hash = $1 AND team_id = $2
       FOR UPDATE`,
      [target.tokenHash, target.teamId]
    );
    const row = lockedRes.rows[0];
    if (!row) {
      throw new InvitationAcceptanceError(
        400,
        'INVITE_TOKEN_INVALID',
        'Invitation token is invalid, expired, cancelled, or already accepted.'
      );
    }
    if (row.status !== 'PENDING' || new Date(row.expires_at).getTime() <= Date.now()) {
      throw new InvitationAcceptanceError(
        400,
        'INVITE_TOKEN_INVALID',
        'Invitation token is invalid, expired, cancelled, or already accepted.'
      );
    }
    if (!row.email || String(row.email).trim().toLowerCase() !== identityEmail) {
      throw new InvitationAcceptanceError(
        403,
        'INVITE_IDENTITY_MISMATCH',
        'This invitation was issued to a different verified identity.'
      );
    }

    const consumed = await client.query(
      `UPDATE team_invitations SET status = 'ACCEPTED'
       WHERE id = $1 AND team_id = $2 AND token_hash = $3
         AND status = 'PENDING' AND expires_at > NOW()
       RETURNING id`,
      [row.id, target.teamId, target.tokenHash]
    );
    if (consumed.rowCount !== 1) {
      throw new InvitationAcceptanceError(
        409,
        'INVITE_ACCEPTANCE_CONFLICT',
        'Invitation could not be accepted because its state changed.'
      );
    }

    const invitation: LockedInvitation = {
      id: row.id,
      teamId: target.teamId,
      teamName: target.teamName,
      inviteCode: target.inviteCode,
      email: String(row.email).trim(),
      role: row.role === 'MANAGER' ? 'MANAGER' : 'STAFF',
      skillArea: row.skill_area ?? null,
      mobile: row.mobile ?? null,
      companyStaffId: normalizeCompanyStaffId(row.company_staff_id),
      assignedBranch: row.assigned_branch ?? null,
      authorizedBranches: Array.isArray(row.authorized_branches) ? row.authorized_branches : null,
      invitedBy: row.invited_by ?? null,
      requestedManagerPermissions: Array.isArray(row.requested_manager_permissions)
        ? row.requested_manager_permissions.map((p: unknown) => String(p))
        : [],
      managerPermissionsConfigured: row.manager_permissions_configured === true,
    };
    return params.onAccepted(client, invitation, target.tokenHash);
  });
}

async function acceptInvitationForExistingUser(params: {
  rawToken: string;
  intendedTeamId?: string;
  userId: string;
}): Promise<AcceptedInvitationDetails> {
  const userRes = await primaryPool.query(
    `SELECT id, email, name, email_verified FROM users WHERE id = $1 LIMIT 1`,
    [params.userId]
  );
  const user = userRes.rows[0];
  if (!user) {
    throw new InvitationAcceptanceError(401, 'INVALID_IDENTITY', 'Authenticated identity no longer exists.');
  }
  if (!user.email_verified) {
    throw new InvitationAcceptanceError(
      403,
      'EMAIL_VERIFICATION_REQUIRED',
      'Verify your email before accepting an invitation.'
    );
  }

  return withLockedInvitation({
    rawToken: params.rawToken,
    intendedTeamId: params.intendedTeamId,
    identityEmail: user.email,
    onAccepted: async (client, invitation, tokenHash) => {
      const membership = await insertAcceptedMembership(client, {
        invitationId: invitation.id,
        teamId: invitation.teamId,
        userId: user.id,
        role: invitation.role,
        assignedBranch: invitation.assignedBranch,
        authorizedBranches: invitation.authorizedBranches,
        companyStaffId: invitation.companyStaffId,
        invitedBy: invitation.invitedBy,
        requestedManagerPermissions: invitation.requestedManagerPermissions,
        managerPermissionsConfigured: invitation.managerPermissionsConfigured,
      });
      await bindInvitationShifts(client, invitation.teamId, user.id, user.email);
      markInMemoryInvitationAccepted(invitation.teamId, tokenHash);
      return { ...invitation, ...membership };
    },
  });
}

async function acceptInvitationForNewUser(params: {
  rawToken: string;
  intendedTeamId?: string;
  userId: string;
  email: string;
  passwordHash: string;
  name: string;
}): Promise<AcceptedInvitationDetails> {
  return withLockedInvitation({
    rawToken: params.rawToken,
    intendedTeamId: params.intendedTeamId,
    identityEmail: params.email,
    onAccepted: async (client, invitation, tokenHash) => {
      const existingUser = await client.query(
        `SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
        [params.email]
      );
      if (existingUser.rows.length) {
        throw new InvitationAcceptanceError(409, 'EMAIL_EXISTS', 'An account already exists for this email.');
      }

      await client.query(
        `INSERT INTO users
           (id, team_id, email, password_hash, name, role, membership_status, email_verified, skill_area, mobile)
         VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', true, $7, $8)`,
        [
          params.userId,
          invitation.teamId,
          params.email,
          params.passwordHash,
          params.name,
          invitation.role,
          invitation.skillArea,
          invitation.mobile,
        ]
      );
      await client.query(`INSERT INTO user_settings (user_id) VALUES ($1)`, [params.userId]);

      const membership = await insertAcceptedMembership(client, {
        invitationId: invitation.id,
        teamId: invitation.teamId,
        userId: params.userId,
        role: invitation.role,
        assignedBranch: invitation.assignedBranch,
        authorizedBranches: invitation.authorizedBranches,
        companyStaffId: invitation.companyStaffId,
        invitedBy: invitation.invitedBy,
        requestedManagerPermissions: invitation.requestedManagerPermissions,
        managerPermissionsConfigured: invitation.managerPermissionsConfigured,
      });
      await bindInvitationShifts(client, invitation.teamId, params.userId, params.email);
      markInMemoryInvitationAccepted(invitation.teamId, tokenHash);
      return { ...invitation, ...membership };
    },
  });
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

function resolvePrimaryMembershipForSession(
  memberships: any[],
  preferredTeamId?: string | null
): {
  teamId: string;
  teamName?: string;
  role: 'OWNER' | 'MANAGER' | 'STAFF';
  membershipStatus: 'PENDING' | 'ACTIVE' | 'REJECTED' | 'UNASSIGNED';
} {
  if (!Array.isArray(memberships) || memberships.length === 0) {
    return { teamId: '', teamName: undefined, role: 'STAFF', membershipStatus: 'UNASSIGNED' };
  }
  const preferred = (preferredTeamId || '').trim();
  const activePreferred = preferred
    ? memberships.find((m) => m.teamId === preferred && String(m.membershipStatus || '').toUpperCase() === 'ACTIVE')
    : undefined;
  const firstActive = memberships.find(
    (m) => String(m.membershipStatus || '').toUpperCase() === 'ACTIVE'
  );
  const chosen = activePreferred || firstActive || memberships[0];
  const rawRole = String(chosen?.role || '').toUpperCase();
  const role: 'OWNER' | 'MANAGER' | 'STAFF' =
    rawRole === 'OWNER' || rawRole === 'MANAGER' ? rawRole : 'STAFF';
  const rawStatus = String(chosen?.membershipStatus || '').toUpperCase();
  const membershipStatus: 'PENDING' | 'ACTIVE' | 'REJECTED' | 'UNASSIGNED' =
    rawStatus === 'ACTIVE' || rawStatus === 'PENDING' || rawStatus === 'REJECTED'
      ? rawStatus
      : 'UNASSIGNED';
  return {
    teamId: String(chosen?.teamId || ''),
    teamName: chosen?.teamName ? String(chosen.teamName) : undefined,
    role,
    membershipStatus,
  };
}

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

    let memberships: any[] = [];
    let membershipQueryFailed = false;
    try {
      const mRes = await primaryPool.query(
        `SELECT tm.id as "membershipId", tm.team_id as "teamId", t.name as "teamName",
                tm.role, tm.membership_status as "membershipStatus",
                tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId",
                tm.assigned_branch as "assignedBranch", tm.authorized_branches as "authorizedBranches",
                tm.department, tm.position, tm.joined_at as "joinedAt"
         FROM team_memberships tm
         JOIN teams t ON t.id = tm.team_id
         WHERE tm.user_id = $1
         ORDER BY tm.joined_at DESC`,
        [user.id]
      );
      memberships = mRes.rows;
    } catch {
      membershipQueryFailed = true;
    }

    if (membershipQueryFailed && isInMemoryFallbackAllowed()) {
      memberships = inMemoryMembershipsByUser.get(user.id) || [];
    }

    // AF-05: team_memberships is the sole authoritative organisation membership source.
    const primary = resolvePrimaryMembershipForSession(memberships, user.team_id);
    const accessToken = issueSessionAccessToken({
      userId: user.id,
      teamId: primary.teamId,
      email: user.email,
      role: primary.role,
    });

    const emailLower = user.email.trim().toLowerCase();
    res.json({
      accessToken,
      user: {
        id: user.id,
        teamId: primary.teamId,
        teamName: primary.teamName,
        email: user.email,
        emailVerified: Boolean(user.email_verified) || isUserEmailVerified(emailLower),
        name: user.name,
        role: primary.role,
        membershipStatus: primary.membershipStatus,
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

  let resolvedRole: 'OWNER' | 'MANAGER' | 'STAFF' | undefined;
  let resolvedStatus: string | undefined;
  let resolvedMembershipId: string | undefined;

  let auth: Awaited<ReturnType<typeof authorizeActiveOrgMembership>>;
  try {
    auth = await withTenantPgClient(targetTeamId, (client) =>
      authorizeActiveOrgMembership(client, targetTeamId, req.user!.id)
    );
  } catch (err: any) {
    auth = {
      ok: false,
      status: 503,
      error: 'Database unavailable while verifying organization authorization.',
      code: 'DB_UNAVAILABLE',
      details: { reason: err instanceof Error ? err.message : String(err || 'unknown') },
    };
  }
  if (!auth.ok) {
    if (auth.code === 'DB_UNAVAILABLE' && isInMemoryFallbackAllowed()) {
      const mems = inMemoryMembershipsByUser.get(req.user!.id) || [];
      const m = mems.find((x: any) => x.teamId === targetTeamId);
      const roleUpper = String(m?.role || '').toUpperCase();
      const statusUpper = String(m?.membershipStatus || '').toUpperCase();
      if (!m) {
        res.status(403).json({ error: 'Active organisation membership required.', code: 'MEMBERSHIP_NOT_FOUND' });
        return;
      }
      if (statusUpper !== 'ACTIVE') {
        res.status(403).json({
          error: 'You do not have an active membership in this organization.',
          code: 'MEMBERSHIP_INACTIVE',
        });
        return;
      }
      if (roleUpper !== 'OWNER' && roleUpper !== 'MANAGER' && roleUpper !== 'STAFF') {
        res.status(403).json({ error: 'Membership role is invalid.', code: 'ROLE_FORBIDDEN' });
        return;
      }
      resolvedRole = roleUpper;
      resolvedStatus = 'ACTIVE';
      resolvedMembershipId = m.membershipId;
    } else {
      res.status(auth.status).json({
        error:
          auth.code === 'MEMBERSHIP_INACTIVE'
            ? 'You do not have an active membership in this organization.'
            : auth.error,
        code: auth.code,
        ...(auth.details ? { details: auth.details } : {}),
      });
      return;
    }
  } else {
    resolvedRole = auth.value.role;
    resolvedStatus = auth.value.membershipStatus;
    resolvedMembershipId = auth.value.membershipId;
  }

  let teamName: string | undefined;
  let rotaEmployeeId: string | undefined;
  let companyStaffId: string | null = null;
  try {
    const extra = await primaryPool.query<{
      teamName: string;
      rotaEmployeeId: string | null;
      companyStaffId: string | null;
    }>(
      `SELECT t.name as "teamName", tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId"
       FROM team_memberships tm
       JOIN teams t ON t.id = tm.team_id
       WHERE tm.user_id = $1 AND tm.team_id = $2
       LIMIT 1`,
      [req.user!.id, targetTeamId]
    );
    if (extra.rows[0]) {
      teamName = extra.rows[0].teamName;
      rotaEmployeeId = extra.rows[0].rotaEmployeeId ?? undefined;
      companyStaffId = extra.rows[0].companyStaffId ?? null;
    }
  } catch {
    // Non-authoritative metadata lookup; authorization already passed.
  }

  const accessToken = issueSessionAccessToken({
    userId: req.user!.id,
    teamId: targetTeamId,
    email: req.user!.email,
    role: resolvedRole,
  });

  res.json({
    accessToken,
    teamId: targetTeamId,
    teamName: teamName || (isInMemoryFallbackAllowed() ? getOrCreateOfflineTeam(targetTeamId).name : undefined),
    role: resolvedRole,
    membershipStatus: resolvedStatus,
    membershipId: resolvedMembershipId,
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
  inviteToken: z.string().min(1).optional(),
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
    inviteToken,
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

  // E1-S: invitation acceptance requires personal token proof. Code-only or
  // email-only signup never consumes an invitation or creates ACTIVE state.
  if (accountType === 'WORKER') {
    const normalizedCode = extractInviteCode(inviteCode || '');
    const rawInviteToken = inviteToken?.trim() || '';
    const emailLower = email.trim().toLowerCase();

    const issueWorkerRefreshToken = async (): Promise<string> => {
      try {
        return (await issueRefreshToken(primaryPool, userId)).rawRefreshToken;
      } catch {
        return 'dev_refresh_' + crypto.randomUUID();
      }
    };

    if (rawInviteToken) {
      try {
        let intendedTeamId: string | undefined;
        if (normalizedCode) {
          const teamLookup = await primaryPool.query(
            `SELECT id FROM teams WHERE invite_code = $1 LIMIT 1`,
            [normalizedCode]
          );
          if (!teamLookup.rows.length) {
            res.status(404).json({ error: 'Invitation code not found.', code: 'TEAM_CODE_NOT_FOUND' });
            return;
          }
          intendedTeamId = teamLookup.rows[0].id;
        }

        const accepted = await acceptInvitationForNewUser({
          rawToken: rawInviteToken,
          intendedTeamId,
          userId,
          email: emailLower,
          passwordHash,
          name,
        });

        upsertOfflineTeamMember(accepted.teamId, {
          id: userId,
          userId,
          teamId: accepted.teamId,
          email: emailLower,
          name,
          role: accepted.role,
          skillArea: accepted.skillArea || 'Staff Member',
          membershipStatus: 'ACTIVE',
          membershipId: accepted.membershipId,
          rotaEmployeeId: accepted.rotaEmployeeId,
          companyStaffId: accepted.companyStaffId,
          assignedBranch: accepted.assignedBranch,
          authorizedBranches: accepted.authorizedBranches,
        });
        inMemoryUsersByEmail.set(emailLower, {
          id: userId,
          teamId: accepted.teamId,
          email,
          name,
          passwordHash,
          role: accepted.role,
          membershipStatus: 'ACTIVE',
          emailVerified: true,
        });
        const memberships = upsertUserMembershipOffline(userId, {
          membershipId: accepted.membershipId,
          teamId: accepted.teamId,
          teamName: accepted.teamName,
          role: accepted.role,
          membershipStatus: 'ACTIVE',
          rotaEmployeeId: accepted.rotaEmployeeId,
          companyStaffId: accepted.companyStaffId,
          assignedBranch: accepted.assignedBranch,
          authorizedBranches: accepted.authorizedBranches,
        });
        bindPreAssignedShiftsOffline(accepted.teamId, userId, emailLower);

        const devVerificationCode = sendWelcomeAndVerificationForSignup({
          email: emailLower,
          userId,
          name,
          orgName: accepted.teamName,
          role: accepted.role,
        });
        const accessToken = issueSessionAccessToken({
          userId,
          teamId: accepted.teamId,
          email: emailLower,
          role: accepted.role,
        });
        const refreshToken = await issueWorkerRefreshToken();

        res.status(201).json({
          accessToken,
          refreshToken,
          ...(devVerificationCode ? { devVerificationCode } : {}),
          user: {
            id: userId,
            teamId: accepted.teamId,
            teamName: accepted.teamName,
            email: emailLower,
            emailVerified: true,
            name,
            role: accepted.role,
            skillArea: accepted.skillArea ?? undefined,
            mobile: accepted.mobile ?? undefined,
            membershipStatus: 'ACTIVE',
            membershipId: memberships[0]?.membershipId,
            rotaEmployeeId: memberships[0]?.rotaEmployeeId,
            companyStaffId: memberships[0]?.companyStaffId ?? null,
            memberships,
          },
        });
        return;
      } catch (err) {
        respondInvitationFailure(res, err);
        return;
      }
    }

    if (!normalizedCode) {
      // Uninvited Worker -> create account in UNASSIGNED state ("Waiting for Workplace")
      try {
        await primaryPool.query(
          `INSERT INTO users (id, team_id, email, password_hash, name, role, membership_status, email_verified)
           VALUES ($1, NULL, $2, $3, $4, 'STAFF', 'UNASSIGNED', false)`,
          [userId, emailLower, passwordHash, name]
        );
        await primaryPool.query(`INSERT INTO user_settings (user_id) VALUES ($1)`, [userId]);
      } catch (err: any) {
        if (!isInMemoryFallbackAllowed()) {
          res.status(503).json({ error: 'Database unavailable.', code: 'DB_UNAVAILABLE' });
          return;
        }
      }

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
      const refreshToken = await issueWorkerRefreshToken();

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

    // Code-only worker signup -> explicit PENDING join request only. No
    // invitation is consumed, no staff ID is assigned, no shifts are bound.
    const offlineResolved = resolveOfflineTeamByInviteCode(normalizedCode);
    let targetTeamId = offlineResolved.id;
    let targetTeamName = offlineResolved.name;
    let createdMembershipId: string | undefined;
    let createdRotaEmployeeId: string | undefined;

    const sendCodeOnlyResponse = async (): Promise<void> => {
      upsertOfflineTeamMember(targetTeamId, {
        id: userId,
        userId,
        teamId: targetTeamId,
        email: emailLower,
        name,
        role: 'STAFF',
        skillArea: 'Staff Member',
        membershipStatus: 'PENDING',
        membershipId: createdMembershipId,
        rotaEmployeeId: createdRotaEmployeeId,
      });
      inMemoryUsersByEmail.set(emailLower, {
        id: userId,
        teamId: targetTeamId,
        email,
        name,
        passwordHash,
        role: 'STAFF',
        membershipStatus: 'PENDING',
        emailVerified: false,
      });
      const memberships = upsertUserMembershipOffline(userId, {
        membershipId: createdMembershipId,
        teamId: targetTeamId,
        teamName: targetTeamName,
        role: 'STAFF',
        membershipStatus: 'PENDING',
        rotaEmployeeId: createdRotaEmployeeId,
      });
      const devVerificationCode = sendWelcomeAndVerificationForSignup({
        email: emailLower,
        userId,
        name,
        orgName: targetTeamName,
        role: 'STAFF',
      });
      const accessToken = issueSessionAccessToken({ userId, teamId: targetTeamId, email, role: 'STAFF' });
      const refreshToken = await issueWorkerRefreshToken();
      res.status(201).json({
        accessToken,
        refreshToken,
        ...(devVerificationCode ? { devVerificationCode } : {}),
        user: {
          id: userId,
          teamId: targetTeamId,
          teamName: targetTeamName,
          email,
          emailVerified: false,
          name,
          role: 'STAFF',
          membershipStatus: 'PENDING',
          membershipId: memberships[0]?.membershipId,
          rotaEmployeeId: memberships[0]?.rotaEmployeeId,
          memberships,
        },
      });
    };

    try {
      const teamLookup = await primaryPool.query(
        `SELECT id, name, plan FROM teams WHERE invite_code = $1 LIMIT 1`,
        [normalizedCode]
      );
      if (!teamLookup.rows.length) {
        res.status(404).json({ error: 'Invitation code not found.', code: 'TEAM_CODE_NOT_FOUND' });
        return;
      }
      targetTeamId = teamLookup.rows[0].id;
      targetTeamName = teamLookup.rows[0].name;

      await withTenantPgClient(targetTeamId, async (client) => {
        const existingUser = await client.query(
          `SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
          [emailLower]
        );
        if (existingUser.rows.length) {
          throw new InvitationAcceptanceError(409, 'EMAIL_EXISTS', 'An account with this email already exists.');
        }
        const countRes = await client.query(
          `SELECT COUNT(*)::int AS count FROM team_memberships
           WHERE team_id = $1 AND membership_status IN ('ACTIVE', 'PENDING')`,
          [targetTeamId]
        );
        assertSeatCapacityAllowed((teamLookup.rows[0]?.plan || 'TEAM') as PlanType, (countRes.rows[0]?.count || 0) + 1);

        await client.query(
          `INSERT INTO users (id, team_id, email, password_hash, name, role, membership_status, email_verified)
           VALUES ($1, $2, $3, $4, $5, 'STAFF', 'PENDING', false)`,
          [userId, targetTeamId, emailLower, passwordHash, name]
        );
        await client.query(`INSERT INTO user_settings (user_id) VALUES ($1)`, [userId]);
        const membershipRes = await client.query(
          `INSERT INTO team_memberships (id, user_id, team_id, role, membership_status)
           VALUES ($1, $2, $3, 'STAFF', 'PENDING')
           RETURNING id, rota_employee_id`,
          [crypto.randomUUID(), userId, targetTeamId]
        );
        createdMembershipId = membershipRes.rows[0]?.id;
        createdRotaEmployeeId = membershipRes.rows[0]?.rota_employee_id;
      });

      await sendCodeOnlyResponse();
      return;
    } catch (err: any) {
      if (err instanceof InvitationAcceptanceError) {
        respondInvitationFailure(res, err);
        return;
      }
      if (err.message?.includes('hard limit')) {
        res.status(403).json({ error: err.message, code: 'SEAT_LIMIT_REACHED' });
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
        res.status(503).json({ error: 'Database unavailable.', code: 'DB_UNAVAILABLE' });
        return;
      }
      await sendCodeOnlyResponse();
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
                tm.department, tm.position, tm.joined_at as "joinedAt"
         FROM team_memberships tm JOIN teams t ON t.id = tm.team_id
         WHERE tm.user_id = $1 ORDER BY tm.joined_at DESC`,
        [u.id]
      );
      const memberships = mRes.rows;
      const primary = resolvePrimaryMembershipForSession(memberships, u.team_id);
      const accessToken = generateAccessToken({
        userId: u.id,
        teamId: primary.teamId,
        email: u.email,
        role: primary.role,
      });
      const { rawRefreshToken } = await issueRefreshToken(primaryPool, u.id);
      res.json({
        accessToken,
        refreshToken: rawRefreshToken,
        user: {
          id: u.id,
          teamId: primary.teamId,
          teamName: primary.teamName,
          email: u.email,
          emailVerified: true,
          name: u.name,
          role: primary.role,
          membershipStatus: primary.membershipStatus,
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

  let memberships = existingMems || [];
  let primaryTeamId = memberships[0]?.teamId || '';
  let primaryTeamName = memberships[0]?.teamName || '';
  let primaryRole: 'OWNER' | 'MANAGER' | 'STAFF' = memberships[0]?.role || 'STAFF';
  let primaryStatus: 'ACTIVE' | 'PENDING' | 'UNASSIGNED' =
    (memberships[0]?.membershipStatus as any) || 'UNASSIGNED';

  // E1-S: magic-link verification proves only email ownership. It never
  // consumes an invitation or activates invitation-derived membership.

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
      name: verifiedEmail.split('@')[0],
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
  primaryWorkplaceId: z.string().min(1).max(36).nullable().optional(),
  additionalWorkplaceIds: z.array(z.string().min(1).max(36)).optional(),
  managerScopeWorkplaceIds: z.array(z.string().min(1).max(36)).optional(),
  companyStaffId: z.string().max(64).optional().nullable(),
  permissions: z.array(z.string().min(1)).optional(),
  requestedManagerPermissions: z.array(z.string().min(1)).optional(),
});

app.post('/api/teams/:teamId/invites', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER','MANAGER'], requiredPermissions: ['ORG.MEMBERS.INVITE'] }), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  if (!requireVerifiedEmailForAction(req, res)) {
    return;
  }

  const parse = InviteSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Validation failed', details: parse.error.issues });
    return;
  }

  const teamId = req.params.teamId;
  const actorScope = (req as any).orgScope as WorkplaceScope | undefined;
  const rawPermissionInput = parse.data.permissions ?? parse.data.requestedManagerPermissions;

  if (parse.data.role === 'MANAGER' && actorScope?.role !== 'OWNER') {
    res.status(403).json({
      error: 'Only an organisation Owner can create Manager invitations or configure Manager permissions.',
      code: 'PERMISSION_REQUIRED',
    });
    return;
  }
  if (parse.data.role === 'STAFF' && rawPermissionInput !== undefined) {
    res.status(400).json({
      error: 'Manager permissions cannot be assigned to STAFF invitations.',
      code: 'PERMISSION_REQUIRED',
    });
    return;
  }

  let configuredManagerInvite = false;
  let configuredPermissions: string[] = [];
  if (parse.data.role === 'MANAGER' && rawPermissionInput !== undefined) {
    configuredPermissions = Array.from(
      new Set(rawPermissionInput.map((p) => String(p || '').trim()).filter(Boolean))
    );
    const unknownPerms = configuredPermissions.filter((p) => !MANAGER_PERMISSION_IDS.has(p));
    if (unknownPerms.length > 0) {
      res.status(400).json({
        error: 'Unknown permission identifiers.',
        code: 'PERMISSION_REQUIRED',
        unknownPermissions: unknownPerms,
      });
      return;
    }
    const ownerOnlyPerms = configuredPermissions.filter((p) => OWNER_ONLY_PERMISSION_IDS.has(p));
    if (ownerOnlyPerms.length > 0) {
      res.status(403).json({
        error: 'Owner-only permissions cannot be granted as Manager permissions.',
        code: 'PERMISSION_REQUIRED',
        ownerOnlyPermissions: ownerOnlyPerms,
      });
      return;
    }
    configuredManagerInvite = true;
  }

  if (
    parse.data.role === 'STAFF' &&
    Array.isArray(parse.data.managerScopeWorkplaceIds) &&
    parse.data.managerScopeWorkplaceIds.length > 0
  ) {
    res.status(400).json({
      error: 'MANAGER_SCOPE workplace authority may only be assigned to MANAGER invitations.',
      code: 'INVALID_MANAGER_SCOPE_ROLE',
    });
    return;
  }

  let effectiveAssignedBranch = parse.data.assignedBranch?.trim() || null;
  let effectiveAuthorizedBranches = normalizeAuthorizedBranches(effectiveAssignedBranch, parse.data.authorizedBranches);
  const hasExplicitWorkplaceIds =
    (parse.data.primaryWorkplaceId !== undefined && parse.data.primaryWorkplaceId !== null) ||
    (Array.isArray(parse.data.additionalWorkplaceIds) && parse.data.additionalWorkplaceIds.length > 0) ||
    (Array.isArray(parse.data.managerScopeWorkplaceIds) && parse.data.managerScopeWorkplaceIds.length > 0);

  if (!hasExplicitWorkplaceIds && actorScope && !actorScope.isOrgWide) {
    if (actorScope.authorizedBranches.length === 0 || effectiveAuthorizedBranches.length === 0) {
      res.status(403).json({
        error: 'Workplace scope could not be verified for this invitation.',
        code: 'WORKPLACE_SCOPE_UNVERIFIABLE',
      });
      return;
    }
    if (effectiveAuthorizedBranches.some((b) => !isBranchAllowedForScope(b, actorScope))) {
      res.status(403).json({
        error: 'Cannot invite members to workplaces outside your authorized branches.',
        code: 'WORKPLACE_FORBIDDEN',
      });
      return;
    }
  }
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

    const tokenHash = crypto.createHash('sha256').update(invite.rawToken).digest('hex');
    let inviteWorkplaceSummary: {
      primaryWorkplaceId: string | null;
      additionalWorkplaceIds: string[];
      managerScopeWorkplaceIds: string[];
    } = {
      primaryWorkplaceId: null,
      additionalWorkplaceIds: [],
      managerScopeWorkplaceIds: [],
    };

    try {
      await withTenantPgClient(teamId, async (client) => {
        const resolvedWps = await resolveInvitationWorkplacesInput(client, teamId, parse.data.role, {
          primaryWorkplaceId: parse.data.primaryWorkplaceId,
          additionalWorkplaceIds: parse.data.additionalWorkplaceIds,
          managerScopeWorkplaceIds: parse.data.managerScopeWorkplaceIds,
          assignedBranch: parse.data.assignedBranch,
          authorizedBranches: parse.data.authorizedBranches,
        });

        effectiveAssignedBranch = resolvedWps.legacyAssignedBranch;
        effectiveAuthorizedBranches = resolvedWps.legacyAuthorizedBranches || [];

        if (actorScope && !actorScope.isOrgWide) {
          if (actorScope.authorizedBranches.length === 0 || effectiveAuthorizedBranches.length === 0) {
            throw new WorkplaceServiceError(
              403,
              'WORKPLACE_SCOPE_UNVERIFIABLE',
              'Workplace scope could not be verified for this invitation.'
            );
          }
          if (effectiveAuthorizedBranches.some((b) => !isBranchAllowedForScope(b, actorScope))) {
            throw new WorkplaceServiceError(
              403,
              'WORKPLACE_FORBIDDEN',
              'Cannot invite members to workplaces outside your authorized branches.'
            );
          }
        }

        await client.query(
          `UPDATE team_invitations
           SET status = 'EXPIRED'
           WHERE team_id = $1 AND status = 'PENDING' AND expires_at <= NOW()`,
          [teamId]
        );

        await client.query(
          `INSERT INTO team_invitations
             (id, team_id, email, full_name, skill_area, mobile, invite_code, role,
              assigned_branch, authorized_branches, company_staff_id, token_hash, status,
              invited_by, requested_manager_permissions, manager_permissions_configured,
              manager_permissions_configured_at, manager_permissions_configured_by, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'PENDING', $13, $14, $15, $16, $17, $18)`,
          [
            invite.inviteId,
            teamId,
            parse.data.email.trim(),
            parse.data.fullName?.trim() || null,
            parse.data.skillArea?.trim() || null,
            parse.data.mobile?.trim() || null,
            offlineTeam.inviteCode,
            parse.data.role,
            effectiveAssignedBranch,
            effectiveAuthorizedBranches.length > 0 ? effectiveAuthorizedBranches : null,
            cleanCompanyStaffId,
            tokenHash,
            req.user!.id,
            configuredManagerInvite ? configuredPermissions : [],
            configuredManagerInvite,
            configuredManagerInvite ? new Date() : null,
            configuredManagerInvite ? req.user!.id : null,
            invite.expiresAt,
          ]
        );

        if (configuredManagerInvite && configuredPermissions.length > 0) {
          for (const permissionId of configuredPermissions) {
            await client.query(
              `INSERT INTO invitation_permission_grants
                 (id, team_id, invitation_id, permission_id, granted_by, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
              [crypto.randomUUID(), teamId, invite.inviteId, permissionId, req.user!.id]
            );
          }
        }

        await syncInvitationWorkplacesInTx(client, teamId, invite.inviteId, req.user!.id, resolvedWps);

        inviteWorkplaceSummary = {
          primaryWorkplaceId: resolvedWps.primaryWorkplace?.id ?? null,
          additionalWorkplaceIds: resolvedWps.additionalWorkplaces.map((w) => w.id),
          managerScopeWorkplaceIds: resolvedWps.managerScopeWorkplaces.map((w) => w.id),
        };

        const primaryAuditWorkplaceId =
          resolvedWps.primaryWorkplace?.id ??
          resolvedWps.managerScopeWorkplaces[0]?.id ??
          resolvedWps.additionalWorkplaces[0]?.id ??
          null;

        await recordAuditEvent(client, {
          teamId,
          eventType: 'INVITATION_CREATED',
          visibility: 'ADMIN_ONLY',
          actorUserId: req.user!.id,
          actorMembershipId: (req as any).orgScope?.membershipId ?? null,
          actorRole: (req as any).orgScope?.role ?? req.user!.role,
          workplaceId: primaryAuditWorkplaceId,
          workplaceName: effectiveAssignedBranch,
          resourceType: 'team_invitation',
          resourceId: invite.inviteId,
          outcome: 'SUCCESS',
          after: {
            role: parse.data.role,
            assignedBranch: effectiveAssignedBranch,
            authorizedBranches: effectiveAuthorizedBranches.length > 0 ? effectiveAuthorizedBranches : null,
            workplaces: inviteWorkplaceSummary,
            managerPermissionsConfigured: configuredManagerInvite,
            status: 'PENDING',
          },
          metadata: {
            configuredPermissionCount: configuredPermissions.length,
          },
          correlationId: (req.headers['x-correlation-id'] as string) || null,
          requestId: (req as any).requestId || null,
          idempotencyKey: `invite_created:${invite.inviteId}`,
        });
      });
    } catch (dbErr: any) {
      if (dbErr instanceof WorkplaceServiceError) {
        res.status(dbErr.status).json({
          error: dbErr.message,
          code: dbErr.code,
          ...(dbErr.details ? { details: dbErr.details } : {}),
        });
        return;
      }
      if (dbErr?.code === '23505') {
        res.status(409).json({
          error: dbErr.message || 'Company Staff ID is already assigned or reserved in this organization.',
          code: 'DUPLICATE_COMPANY_STAFF_ID',
        });
        return;
      }
      if (dbErr?.code === '23514' || dbErr?.code === '23503') {
        res.status(400).json({
          error: dbErr.message || 'Invalid invitation workplace assignment.',
          code: 'WORKPLACE_CONSTRAINT_VIOLATION',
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
        ...(effectiveAssignedBranch ? { assignedBranch: effectiveAssignedBranch } : {}),
        ...(effectiveAuthorizedBranches.length > 0 ? { authorizedBranches: effectiveAuthorizedBranches } : {}),
        workplaces: inviteWorkplaceSummary,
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
      assignedBranch: effectiveAssignedBranch,
      authorizedBranches: effectiveAuthorizedBranches,
      workplaces: inviteWorkplaceSummary,
      managerPermissionsConfigured: configuredManagerInvite,
      requestedManagerPermissions: configuredManagerInvite ? configuredPermissions : [],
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

app.get('/api/teams/:teamId/invites', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER','MANAGER'], requiredAnyPermissions: ['ORG.MEMBERS.INVITE', 'ORG.MEMBERS.MANAGE_INVITES', 'ORG.MEMBERS.VIEW'] }), async (req: Request, res: Response): Promise<void> => {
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

app.post('/api/teams/:teamId/invites/:inviteId/cancel', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER','MANAGER'], requiredPermissions: ['ORG.MEMBERS.MANAGE_INVITES'] }), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const { teamId, inviteId } = req.params;
  let updated = false;
  try {
    const cancelledInvite = await withTenantTransaction(teamId, async (trx) => {
      const row = await trx
        .updateTable('team_invitations')
        .set({ status: 'CANCELLED' })
        .where('team_id', '=', teamId)
        .where('id', '=', inviteId)
        .where('status', '=', 'PENDING')
        .returning(['id', 'role', 'assigned_branch'])
        .executeTakeFirst();

      if (row) {
        await recordAuditEventInKysely(trx, {
          teamId,
          eventType: 'INVITATION_CANCELLED',
          visibility: 'ADMIN_ONLY',
          actorUserId: req.user!.id,
          actorMembershipId: (req as any).orgScope?.membershipId ?? null,
          actorRole: (req as any).orgScope?.role ?? req.user!.role,
          workplaceName: row.assigned_branch ?? null,
          resourceType: 'team_invitation',
          resourceId: inviteId,
          outcome: 'SUCCESS',
          before: { status: 'PENDING', role: row.role },
          after: { status: 'CANCELLED', role: row.role },
          correlationId: (req.headers['x-correlation-id'] as string) || null,
          requestId: (req as any).requestId || null,
          idempotencyKey: `invite_cancelled:${inviteId}`,
        });
      }
      return row;
    });
    updated = Boolean(cancelledInvite);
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
    let teamId = '';
    let teamName = '';
    let openShiftsCount = 0;
    let resolvedFromDb = false;

    try {
      const pool = await getDbClientForRead();
      const teamRes = await pool.query(`SELECT id, name FROM teams WHERE invite_code = $1 LIMIT 1`, [code]);
      if (teamRes.rowCount && teamRes.rowCount > 0) {
        teamId = teamRes.rows[0].id;
        teamName = teamRes.rows[0].name;
        resolvedFromDb = true;
        const openRes = await withTenantPgClient(
          teamId,
          (client) => client.query(`SELECT COUNT(*)::int as cnt FROM shifts WHERE team_id = $1 AND status = 'OPEN'`, [teamId]),
          pool
        );
        openShiftsCount = openRes.rows[0]?.cnt || 0;
      } else if (!isInMemoryFallbackAllowed()) {
        res.status(404).json({ valid: false, error: 'Invite link is invalid or has expired.' });
        return;
      }
    } catch {
      if (!isInMemoryFallbackAllowed()) {
        res.status(503).json({ valid: false, error: 'Database unavailable.' });
        return;
      }
    }

    if (!resolvedFromDb) {
      if (!isInMemoryFallbackAllowed()) {
        res.status(404).json({ valid: false, error: 'Invite link is invalid or has expired.' });
        return;
      }
      const offline = resolveOfflineTeamByInviteCode(code);
      teamId = offline.id;
      teamName = offline.name;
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

const ACTIVITY_VIEW_PERMISSIONS = [
  'ORG.MEMBERS.VIEW',
  'SCHED.SHIFTS.VIEW',
  'ATTENDANCE.VIEW',
  'DISPUTES.VIEW',
  'REPORTS.VIEW',
  'ORG.SETTINGS.VIEW',
] as const;

function filterMembersForWorkplaceScope<
  T extends {
    assignedBranch?: string | null;
    authorizedBranches?: string[] | null;
    membershipStatus?: string | null;
  },
>(rows: T[], actorScope?: WorkplaceScope): T[] {
  if (!actorScope || actorScope.isOrgWide) return rows;
  const canReviewPending = actorScope.permissions.includes('ORG.MEMBERS.REVIEW_JOIN_REQUESTS');
  return rows.filter((m) => {
    const memberBranches = normalizeAuthorizedBranches(m.assignedBranch ?? null, m.authorizedBranches ?? null);
    if (memberBranches.length > 0) {
      return memberBranches.some((b) => isBranchAllowedForScope(b, actorScope));
    }
    const status = String(m.membershipStatus || '').toUpperCase();
    return status === 'PENDING' && canReviewPending;
  });
}

// Authenticated, email-verified invite lookup (AF-03: no public email enumeration).
app.get('/api/invites/lookup', authenticate, async (req: Request, res: Response): Promise<void> => {
  const requestedEmail = typeof req.query.email === 'string' ? req.query.email.trim().toLowerCase() : '';
  let verifiedEmail = '';
  let emailVerified = false;

  try {
    const userRes = await primaryPool.query<{ email: string; email_verified: boolean }>(
      `SELECT email, COALESCE(email_verified, false) AS email_verified
       FROM users
       WHERE id = $1
       LIMIT 1`,
      [req.user!.id]
    );
    if (!userRes.rows.length) {
      res.status(401).json({ error: 'Authenticated identity no longer exists.', code: 'INVALID_IDENTITY' });
      return;
    }
    verifiedEmail = String(userRes.rows[0].email || '').trim().toLowerCase();
    emailVerified = userRes.rows[0].email_verified === true;
  } catch {
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.', code: 'DB_UNAVAILABLE' });
      return;
    }
    verifiedEmail = String(req.user!.email || '').trim().toLowerCase();
    emailVerified = isUserEmailVerified(verifiedEmail);
  }

  if (!emailVerified || !verifiedEmail) {
    res.status(403).json({
      error: 'Verify your email before checking pending invitations.',
      code: 'EMAIL_VERIFICATION_REQUIRED',
    });
    return;
  }

  if (requestedEmail && requestedEmail !== verifiedEmail) {
    res.status(403).json({
      error: 'You may only check pending invitations for your own verified email address.',
      code: 'INVITE_LOOKUP_FORBIDDEN',
    });
    return;
  }

  const results = await findPendingInvitesByEmail(verifiedEmail);
  const minimizedInvites = results.map((inv) => ({
    id: inv.id,
    teamId: inv.teamId,
    teamName: inv.teamName,
    role: inv.role,
    ...(inv.skillArea ? { skillArea: inv.skillArea } : {}),
  }));
  res.json({ found: minimizedInvites.length > 0, invites: minimizedInvites });
});

// List Team Members & Pending Join Requests (Company Only)
app.get('/api/teams/:teamId/members', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER','MANAGER'], requiredPermissions: ['ORG.MEMBERS.VIEW'] }), async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  const actorScope = (req as any).orgScope as WorkplaceScope | undefined;

  if (actorScope && !actorScope.isOrgWide && actorScope.authorizedBranches.length === 0) {
    res.status(403).json({
      error: 'Workplace scope could not be verified for this membership.',
      code: 'WORKPLACE_SCOPE_UNVERIFIABLE',
    });
    return;
  }

  try {
    const result = await getDbClientForRead().then((pool) =>
      pool.query(
        `SELECT u.id, u.id as "userId", tm.id as "membershipId",
                tm.rota_employee_id as "rotaEmployeeId", tm.company_staff_id as "companyStaffId",
                u.email, u.name, tm.role, tm.membership_status as "membershipStatus",
                u.skill_area as "skillArea", tm.department, tm.position,
                tm.relationship_verified as "relationshipVerified",
                tm.relationship_type as "relationshipType",
                tm.manager_permissions_configured as "managerPermissionsConfigured",
                tm.assigned_branch as "assignedBranch",
                tm.authorized_branches as "authorizedBranches", tm.joined_at as "createdAt"
         FROM users u
         JOIN team_memberships tm ON tm.user_id = u.id
         WHERE tm.team_id = $1
         ORDER BY tm.joined_at DESC`,
        [teamId]
      )
    );
    if (result.rows.length > 0 || !isInMemoryFallbackAllowed()) {
      res.json({ members: filterMembersForWorkplaceScope(result.rows, actorScope) });
      return;
    }
  } catch {
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable while loading members.', code: 'DB_UNAVAILABLE' });
      return;
    }
  }

  const members = inMemoryMembersByTeam.get(teamId) || [];
  const mapped = members.map((m) => ({
    ...m,
    userId: m.userId || m.id,
    membershipId: m.membershipId || m.id,
    rotaEmployeeId: m.rotaEmployeeId || allocateOfflineRotaEmployeeId(teamId),
    companyStaffId: m.companyStaffId ?? null,
  }));
  res.json({ members: filterMembersForWorkplaceScope(mapped, actorScope) });
});

const UpdateMemberIdentitySchema = z.object({
  companyStaffId: z.string().max(64).nullable().optional(),
  rotaEmployeeId: z.string().optional(),
});

app.patch(
  '/api/teams/:teamId/members/:userId/identity',
  authenticate,
  enforceTenantIsolation,
  requireOrgAccess({ allowedRoles: ['OWNER', 'MANAGER'], requiredPermissions: ['ORG.MEMBERS.MANAGE_PROFILES'] }),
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
    let dbAuthoritative = false;
    try {
      await withTenantPgClient(teamId, async (client) => {
        const actorAuth = await authorizeActorMutationInTx(client, teamId, req.user!.id, {
          allowedRoles: ['OWNER', 'MANAGER'],
          requiredPermissions: ['ORG.MEMBERS.MANAGE_PROFILES'],
        });
        if (!actorAuth.ok) {
          throw Object.assign(new Error('AUTHZ_FAIL'), { authz: actorAuth });
        }

        const targetRes = await client.query(
          `SELECT id, user_id, role, membership_status, assigned_branch, authorized_branches
           FROM team_memberships
           WHERE team_id = $1 AND user_id = $2
           FOR UPDATE`,
          [teamId, userId]
        );
        if ((targetRes.rowCount ?? 0) === 0) {
          throw Object.assign(new Error('NOT_FOUND'), { httpStatus: 404 });
        }
        const target = targetRes.rows[0];
        const targetStatus = String(target.membership_status || '').toUpperCase();
        if (targetStatus === 'REJECTED') {
          throw Object.assign(new Error('NOT_FOUND'), { httpStatus: 404 });
        }
        dbAuthoritative = true;

        if (actorAuth.scope.role === 'MANAGER') {
          if (targetStatus !== 'ACTIVE') {
            throw Object.assign(new Error('Target member membership is not active.'), {
              httpStatus: 403,
              code: 'MEMBERSHIP_INACTIVE',
            });
          }
          const targetAssigned = typeof target.assigned_branch === 'string' ? target.assigned_branch.trim() : '';
          const targetAuthorized = Array.isArray(target.authorized_branches)
            ? target.authorized_branches.map((b: any) => String(b || '').trim()).filter(Boolean)
            : [];
          const candidateBranches = Array.from(new Set([...(targetAssigned ? [targetAssigned] : []), ...targetAuthorized]));
          if (candidateBranches.length === 0) {
            throw Object.assign(new Error('Target member workplace scope is missing or unverifiable.'), {
              httpStatus: 403,
              code: 'WORKPLACE_SCOPE_UNVERIFIABLE',
            });
          }
          const allowed = candidateBranches.every((b) => canAccessBranch(actorAuth.scope, b));
          if (!allowed) {
            throw Object.assign(new Error('You do not have workplace access to this member.'), {
              httpStatus: 403,
              code: 'WORKPLACE_FORBIDDEN',
            });
          }
        }

        const dbRes = await client.query<{ id: string; rota_employee_id: string; company_staff_id: string | null }>(
          `UPDATE team_memberships
           SET company_staff_id = $1, updated_at = NOW()
           WHERE team_id = $2 AND user_id = $3 AND membership_status <> 'REJECTED'
           RETURNING id, rota_employee_id, company_staff_id`,
          [cleanStaffId, teamId, userId]
        );
        if ((dbRes.rowCount ?? 0) === 0) {
          throw Object.assign(new Error('NOT_FOUND'), { httpStatus: 404 });
        }
        updatedRow = dbRes.rows[0];
      });
      await markUserWrite(req.user!.id);
    } catch (err: any) {
      if (err?.message === 'AUTHZ_FAIL' && err?.authz) {
        res.status(err.authz.status).json(err.authz.body);
        return;
      }
      if (err?.httpStatus === 404 || err?.message === 'NOT_FOUND') {
        res.status(404).json({ error: 'Employee membership not found in this organization.' });
        return;
      }
      if (err?.httpStatus) {
        res.status(err.httpStatus).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
        return;
      }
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
      if (!isInMemoryFallbackAllowed() || dbAuthoritative) {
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
  primaryWorkplaceId: z.string().min(1).max(36).nullable().optional(),
  additionalWorkplaceIds: z.array(z.string().min(1).max(36)).optional(),
  managerScopeWorkplaceIds: z.array(z.string().min(1).max(36)).optional(),
});

app.patch(
  '/api/teams/:teamId/members/:userId/workplace',
  authenticate,
  enforceTenantIsolation,
  requireOrgAccess({ allowedRoles: ['OWNER'] }),
  requireActiveWorkspace,
  async (req: Request, res: Response): Promise<void> => {
    const parse = UpdateMemberWorkplaceSchema.safeParse(req.body);
    if (!parse.success) {
      res.status(400).json({ error: 'Invalid workplace scope', details: parse.error.issues });
      return;
    }
    const { teamId, userId } = req.params;
    let assignedBranch = parse.data.assignedBranch?.trim() || null;
    let normalizedBranches = normalizeAuthorizedBranches(assignedBranch, parse.data.authorizedBranches);
    const hasExplicitIds =
      parse.data.primaryWorkplaceId !== undefined ||
      parse.data.additionalWorkplaceIds !== undefined ||
      parse.data.managerScopeWorkplaceIds !== undefined;

    try {
      await withTenantPgClient(teamId, async (client) => {
        const actorAuth = await authorizeActorMutationInTx(client, teamId, req.user!.id, {
          allowedRoles: ['OWNER'],
        });
        if (!actorAuth.ok) {
          throw Object.assign(new Error('AUTHZ_FAIL'), { authz: actorAuth });
        }

        const targetMemRes = await client.query<{
          id: string;
          role: string;
          membership_status: string;
          assigned_branch: string | null;
          authorized_branches: string[] | null;
        }>(
          `SELECT id, role, membership_status, assigned_branch, authorized_branches
           FROM team_memberships
           WHERE team_id = $1 AND user_id = $2
           FOR UPDATE`,
          [teamId, userId]
        );
        if ((targetMemRes.rowCount ?? 0) === 0 || String(targetMemRes.rows[0].membership_status).toUpperCase() === 'REJECTED') {
          throw new WorkplaceServiceError(404, 'MEMBER_NOT_FOUND', 'Organisation membership not found.');
        }

        const targetMem = targetMemRes.rows[0];
        const targetRole = String(targetMem.role).toUpperCase();

        if (hasExplicitIds) {
          const updatedSummary = await setMemberWorkplaceRelationships(client, teamId, userId, req.user!.id, {
            ...(parse.data.primaryWorkplaceId !== undefined ? { primaryWorkplaceId: parse.data.primaryWorkplaceId } : {}),
            ...(parse.data.additionalWorkplaceIds !== undefined ? { additionalWorkplaceIds: parse.data.additionalWorkplaceIds } : {}),
            ...(parse.data.managerScopeWorkplaceIds !== undefined ? { managerScopeWorkplaceIds: parse.data.managerScopeWorkplaceIds } : {}),
            actorRole: 'OWNER',
          });
          if (targetRole === 'OWNER') {
            assignedBranch = null;
            normalizedBranches = [];
          } else if (targetRole === 'MANAGER') {
            normalizedBranches = updatedSummary.managerScopeWorkplaces.map((w) => w.name);
            assignedBranch = normalizedBranches[0] ?? null;
          } else {
            assignedBranch = updatedSummary.primaryWorkplace?.name ?? updatedSummary.additionalAuthorizedWorkplaces[0]?.name ?? null;
            normalizedBranches = normalizeAuthorizedBranches(
              assignedBranch,
              updatedSummary.additionalAuthorizedWorkplaces.map((w) => w.name)
            );
          }
          return;
        }

        // Legacy branch payload path
        if (targetRole === 'OWNER') {
          // Never convert an Owner's organisation-wide authority into workplace-limited authority.
          assignedBranch = null;
          normalizedBranches = [];
          return;
        }

        const resolvedWps = await resolveInvitationWorkplacesInput(client, teamId, targetRole, {
          assignedBranch,
          authorizedBranches: parse.data.authorizedBranches,
        });

        const hasCanonicalResolved =
          resolvedWps.primaryWorkplace !== null ||
          resolvedWps.additionalWorkplaces.length > 0 ||
          resolvedWps.managerScopeWorkplaces.length > 0;
        const clearingAll = !assignedBranch && (!parse.data.authorizedBranches || parse.data.authorizedBranches.length === 0);

        if (hasCanonicalResolved || clearingAll) {
          if (targetRole === 'MANAGER') {
            await setMemberWorkplaceRelationships(client, teamId, userId, req.user!.id, {
              managerScopeWorkplaceIds: resolvedWps.managerScopeWorkplaces.map((w) => w.id),
              actorRole: 'OWNER',
            });
          } else {
            await setMemberWorkplaceRelationships(client, teamId, userId, req.user!.id, {
              primaryWorkplaceId: resolvedWps.primaryWorkplace?.id ?? null,
              additionalWorkplaceIds: resolvedWps.additionalWorkplaces.map((w) => w.id),
              actorRole: 'OWNER',
            });
          }
          // Preserve any additional unmapped legacy branch names if the caller sent a mixed set.
          const finalBranches = resolvedWps.legacyAuthorizedBranches || [];
          assignedBranch = resolvedWps.legacyAssignedBranch;
          normalizedBranches = finalBranches;
          await client.query(
            `UPDATE team_memberships
             SET assigned_branch = $1, authorized_branches = $2, updated_at = NOW()
             WHERE team_id = $3 AND id = $4`,
            [assignedBranch, normalizedBranches.length > 0 ? normalizedBranches : null, teamId, targetMem.id]
          );
        } else {
          // Pure legacy org with no matching canonical workplaces rows yet: preserve legacy update + audit.
          const prevBranches = normalizeAuthorizedBranches(targetMem.assigned_branch, targetMem.authorized_branches);
          assignedBranch = resolvedWps.legacyAssignedBranch;
          normalizedBranches = resolvedWps.legacyAuthorizedBranches || [];
          await client.query(
            `UPDATE team_memberships
             SET assigned_branch = $1, authorized_branches = $2, updated_at = NOW()
             WHERE team_id = $3 AND id = $4`,
            [assignedBranch, normalizedBranches.length > 0 ? normalizedBranches : null, teamId, targetMem.id]
          );

          const prevLower = new Set(prevBranches.map((b) => b.toLowerCase()));
          const nextLower = new Set(normalizedBranches.map((b) => b.toLowerCase()));
          for (const b of normalizedBranches) {
            if (!prevLower.has(b.toLowerCase())) {
              await recordAuditEvent(client, {
                teamId,
                eventType: 'WORKPLACE_ACCESS_GRANTED',
                visibility: 'PERSONAL_AND_ADMIN',
                actorUserId: req.user!.id,
                actorRole: 'OWNER',
                subjectUserId: userId,
                subjectMembershipId: targetMem.id,
                workplaceName: b,
                resourceType: 'team_membership',
                resourceId: targetMem.id,
                outcome: 'SUCCESS',
                after: { branch: b, assignedBranch, authorizedBranches: normalizedBranches },
              });
            }
          }
          for (const b of prevBranches) {
            if (!nextLower.has(b.toLowerCase())) {
              await recordAuditEvent(client, {
                teamId,
                eventType: 'WORKPLACE_ACCESS_REVOKED',
                visibility: 'PERSONAL_AND_ADMIN',
                actorUserId: req.user!.id,
                actorRole: 'OWNER',
                subjectUserId: userId,
                subjectMembershipId: targetMem.id,
                workplaceName: b,
                resourceType: 'team_membership',
                resourceId: targetMem.id,
                outcome: 'SUCCESS',
                before: { branch: b },
                after: { assignedBranch, authorizedBranches: normalizedBranches },
              });
            }
          }
        }
      });
    } catch (err: any) {
      if (err?.message === 'AUTHZ_FAIL' && err?.authz) {
        res.status(err.authz.status).json(err.authz.body);
        return;
      }
      if (err instanceof WorkplaceServiceError) {
        res.status(err.status).json({
          error: err.message,
          code: err.code,
          ...(err.details ? { details: err.details } : {}),
        });
        return;
      }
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

// ---------------------------------------------------------------------------
// Stage 3.1 RBAC v1 - Owner-managed Manager permissions (PD-3.0-007..012)
// ---------------------------------------------------------------------------
app.get('/api/teams/:teamId/permissions/catalogue', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER', 'MANAGER'] }), async (req: Request, res: Response): Promise<void> => {
  res.json({ catalogue: MANAGER_PERMISSION_CATALOGUE });
});

app.get('/api/teams/:teamId/members/:userId/manager-permissions', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER'] }), async (req: Request, res: Response): Promise<void> => {
  const { teamId, userId } = req.params;
  try {
    const result = await withTenantPgClient(teamId, async (client) => {
      const mRes = await client.query(
        `SELECT id, role, membership_status, manager_permissions_configured, manager_permissions_configured_at, manager_permissions_configured_by, assigned_branch, authorized_branches
         FROM team_memberships WHERE team_id = $1 AND user_id = $2 LIMIT 1`,
        [teamId, userId]
      );
      if ((mRes.rowCount ?? 0) === 0) return { status: 404 as const, body: { error: 'Membership not found.' } };
      const m = mRes.rows[0];
      if (String(m.role).toUpperCase() !== 'MANAGER') return { status: 400 as const, body: { error: 'Target member is not a Manager.' } };
      if (String(m.membership_status).toUpperCase() !== 'ACTIVE') return { status: 409 as const, body: { error: 'Target Manager membership is not active.' } };
      const pRes = await client.query(
        `SELECT permission_id FROM membership_permission_grants WHERE team_id = $1 AND membership_id = $2 ORDER BY permission_id ASC`,
        [teamId, String(m.id)]
      );
      return {
        status: 200 as const,
        body: {
          teamId,
          userId,
          membershipId: String(m.id),
          role: 'MANAGER',
          managerPermissionsConfigured: m.manager_permissions_configured === true,
          managerPermissionsConfiguredAt: m.manager_permissions_configured_at || null,
          managerPermissionsConfiguredBy: m.manager_permissions_configured_by || null,
          assignedBranch: m.assigned_branch ?? null,
          authorizedBranches: Array.isArray(m.authorized_branches) ? m.authorized_branches : [],
          permissions: pRes.rows.map((r: any) => String(r.permission_id)).filter((id: string) => MANAGER_PERMISSION_IDS.has(id)),
        },
      };
    });
    res.status(result.status).json(result.body);
  } catch (err: any) {
    console.error('GET manager-permissions failed:', err?.message || err);
    res.status(503).json({ error: 'Database unavailable while loading manager permissions.', code: 'DB_UNAVAILABLE' });
  }
});

const UpdateManagerPermissionsSchema = z.object({
  permissions: z.array(z.string().min(1)).default([]),
});

app.put('/api/teams/:teamId/members/:userId/manager-permissions', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER'] }), async (req: Request, res: Response): Promise<void> => {
  const parse = UpdateManagerPermissionsSchema.safeParse(req.body);
  if (!parse.success) { res.status(400).json({ error: 'Validation failed', details: parse.error.issues }); return; }
  const { teamId, userId } = req.params;
  const actorId = req.user!.id;
  if (actorId === userId) { res.status(403).json({ error: 'Managers cannot change their own permissions.', code: 'PERMISSION_REQUIRED' }); return; }

  const requested = Array.from(new Set(parse.data.permissions.map(p => String(p).trim()).filter(Boolean)));
  const unknown = requested.filter(p => !MANAGER_PERMISSION_IDS.has(p));
  if (unknown.length > 0) { res.status(400).json({ error: 'Unknown permission identifiers.', code: 'PERMISSION_REQUIRED', unknownPermissions: unknown }); return; }
  const ownerOnlyRequested = requested.filter(p => OWNER_ONLY_PERMISSION_IDS.has(p));
  if (ownerOnlyRequested.length > 0) { res.status(403).json({ error: 'Owner-only permissions cannot be granted as Manager permissions.', code: 'PERMISSION_REQUIRED', ownerOnlyPermissions: ownerOnlyRequested }); return; }

  try {
    const result = await withTenantPgClient(teamId, async (client) => {
      const mRes = await client.query(
        `SELECT id, role, membership_status, manager_permissions_configured, assigned_branch
         FROM team_memberships WHERE team_id = $1 AND user_id = $2 FOR UPDATE`,
        [teamId, userId]
      );
      if ((mRes.rowCount ?? 0) === 0) return { status: 404 as const, body: { error: 'Membership not found.' } };
      const m = mRes.rows[0];
      const role = String(m.role || '').toUpperCase();
      const status = String(m.membership_status || '').toUpperCase();
      if (role !== 'MANAGER') return { status: 400 as const, body: { error: 'Target member is not a Manager.' } };
      if (status !== 'ACTIVE') return { status: 409 as const, body: { error: 'Target Manager membership is not active.' } };

      const membershipId = String(m.id);
      const prevPermsRes = await client.query<{ permission_id: string }>(
        `SELECT permission_id FROM membership_permission_grants
         WHERE team_id = $1 AND membership_id = $2 ORDER BY permission_id ASC`,
        [teamId, membershipId]
      );
      const previousPermissions = prevPermsRes.rows.map((r) => String(r.permission_id));

      await client.query(`DELETE FROM membership_permission_grants WHERE team_id = $1 AND membership_id = $2`, [teamId, membershipId]);
      for (const perm of requested) {
        await client.query(
          `INSERT INTO membership_permission_grants (id, team_id, membership_id, permission_id, granted_by, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
           ON CONFLICT (team_id, membership_id, permission_id) DO UPDATE SET granted_by = EXCLUDED.granted_by, updated_at = NOW()`,
          [crypto.randomUUID(), teamId, membershipId, perm, actorId]
        );
      }
      await client.query(
        `UPDATE team_memberships SET manager_permissions_configured = TRUE, manager_permissions_configured_at = NOW(), manager_permissions_configured_by = $3, updated_at = NOW()
         WHERE team_id = $1 AND id = $2`,
        [teamId, membershipId, actorId]
      );

      await recordAuditEvent(client, {
        teamId,
        eventType: 'MANAGER_PERMISSIONS_UPDATED',
        visibility: 'PERSONAL_AND_ADMIN',
        actorUserId: actorId,
        actorMembershipId: (req as any).orgScope?.membershipId ?? null,
        actorRole: 'OWNER',
        subjectUserId: userId,
        subjectMembershipId: membershipId,
        workplaceName: m.assigned_branch ? String(m.assigned_branch) : null,
        resourceType: 'team_membership',
        resourceId: membershipId,
        outcome: 'SUCCESS',
        requestId: (req as any).requestId ?? null,
        before: {
          managerPermissionsConfigured: m.manager_permissions_configured === true,
          permissions: previousPermissions,
        },
        after: {
          managerPermissionsConfigured: true,
          permissions: requested,
        },
      });

      return {
        status: 200 as const,
        body: { success: true, teamId, userId, membershipId, managerPermissionsConfigured: true, permissions: requested },
      };
    });
    res.status(result.status).json(result.body);
  } catch (err: any) {
    console.error('PUT manager-permissions failed:', err?.message || err);
    res.status(503).json({ error: 'Database unavailable while updating manager permissions.', code: 'DB_UNAVAILABLE' });
  }
});


// Approve or Reject Staff Joining Team (PD-3.0-014 + AF-05)
const ReviewMemberSchema = z.object({
  decision: z.enum(['APPROVE', 'REJECT']),
  email: z.string().email().optional(),
  relationshipConfirmed: z.boolean().optional(),
  relationshipType: z.string().trim().min(1).max(60).optional(),
  relationshipNote: z.string().trim().max(300).optional(),
  primaryWorkplace: z.string().trim().min(1).max(120).optional(),
  assignedBranch: z.string().trim().min(1).max(120).nullable().optional(),
  additionalWorkplaces: z.array(z.string().trim().min(1).max(120)).optional(),
  authorizedBranches: z.array(z.string().trim().min(1).max(120)).nullable().optional(),
  primaryWorkplaceId: z.string().trim().min(1).max(36).optional(),
  additionalWorkplaceIds: z.array(z.string().trim().min(1).max(36)).optional(),
  managerScopeWorkplaceIds: z.array(z.string().trim().min(1).max(36)).optional(),
  department: z.string().trim().min(1).max(120).optional(),
  role: z.enum(['STAFF', 'MANAGER', 'OWNER']).optional(),
  position: z.string().trim().min(1).max(120).optional(),
});

app.post('/api/teams/:teamId/members/:userId/review', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER','MANAGER'], requiredPermissions: ['ORG.MEMBERS.REVIEW_JOIN_REQUESTS'] }), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const parse = ReviewMemberSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Validation failed', details: parse.error.issues });
    return;
  }

  const { teamId, userId } = req.params;
  const actorScope = (req as any).orgScope as WorkplaceScope | undefined;
  const emailHint = parse.data.email?.trim().toLowerCase();
  const newStatus = parse.data.decision === 'APPROVE' ? 'ACTIVE' : 'REJECTED';

  let primaryWorkplace = (parse.data.primaryWorkplace ?? parse.data.assignedBranch ?? '').trim();
  const additionalWorkplaces = [
    ...(parse.data.additionalWorkplaces ?? []),
    ...(Array.isArray(parse.data.authorizedBranches) ? parse.data.authorizedBranches : []),
  ];
  let normalizedWorkplaces = primaryWorkplace
    ? normalizeAuthorizedBranches(primaryWorkplace, additionalWorkplaces)
    : [];
  const hasExplicitWorkplaceIds =
    Boolean(parse.data.primaryWorkplaceId) ||
    (Array.isArray(parse.data.additionalWorkplaceIds) && parse.data.additionalWorkplaceIds.length > 0) ||
    (Array.isArray(parse.data.managerScopeWorkplaceIds) && parse.data.managerScopeWorkplaceIds.length > 0);
  const cleanDepartment = (parse.data.department ?? '').trim();
  const approvedRole = parse.data.role;
  const cleanPosition = (parse.data.position ?? '').trim();
  const cleanRelationshipType = (parse.data.relationshipType ?? '').trim() || 'EMPLOYEE';
  const cleanRelationshipNote = parse.data.relationshipNote?.trim() || null;

  if (parse.data.decision === 'APPROVE') {
    const missingFields: string[] = [];
    if (parse.data.relationshipConfirmed !== true) missingFields.push('relationshipConfirmed');
    const hasWorkplaceProvision =
      Boolean(primaryWorkplace) ||
      Boolean(parse.data.primaryWorkplaceId) ||
      (approvedRole === 'MANAGER' &&
        Array.isArray(parse.data.managerScopeWorkplaceIds) &&
        parse.data.managerScopeWorkplaceIds.length > 0);
    if (!hasWorkplaceProvision) missingFields.push('primaryWorkplace');
    if (!cleanDepartment) missingFields.push('department');
    if (!approvedRole) missingFields.push('role');
    if (!cleanPosition) missingFields.push('position');

    if (missingFields.length > 0) {
      res.status(400).json({
        error:
          'PD-3.0-014 requires confirmed organisation relationship, primary workplace, department, role, and position before activating membership.',
        code: 'PD3014_APPROVAL_FIELDS_REQUIRED',
        missingFields,
      });
      return;
    }

    if (approvedRole === 'OWNER') {
      res.status(403).json({
        error: 'Owner role cannot be assigned through join-request approval.',
        code: 'ROLE_FORBIDDEN',
      });
      return;
    }
    if (approvedRole === 'MANAGER' && actorScope?.role !== 'OWNER') {
      res.status(403).json({
        error: 'Only an organisation Owner can approve a member into a Manager role.',
        code: 'ROLE_FORBIDDEN',
      });
      return;
    }

    if (!hasExplicitWorkplaceIds && actorScope && !actorScope.isOrgWide) {
      if (actorScope.authorizedBranches.length === 0 || normalizedWorkplaces.length === 0) {
        res.status(403).json({
          error: 'Workplace scope could not be verified for this approval.',
          code: 'WORKPLACE_SCOPE_UNVERIFIABLE',
        });
        return;
      }
      if (normalizedWorkplaces.some((b) => !isBranchAllowedForScope(b, actorScope))) {
        res.status(403).json({
          error: 'Cannot assign workplace access outside your authorized branches.',
          code: 'WORKPLACE_FORBIDDEN',
        });
        return;
      }
    }
  } else if (actorScope && !actorScope.isOrgWide && actorScope.authorizedBranches.length === 0) {
    res.status(403).json({
      error: 'Workplace scope could not be verified for this membership.',
      code: 'WORKPLACE_SCOPE_UNVERIFIABLE',
    });
    return;
  }

  const cached = inMemoryMembersByTeam.get(teamId) || [];
  const matchedOffline = cached.find(
    (m) => m.id === userId || (emailHint && m.email?.toLowerCase().trim() === emailHint)
  );
  let targetUserId = matchedOffline?.id || userId;
  let approvedMembershipId: string | undefined;

  try {
    await withTenantPgClient(teamId, async (client) => {
      const actorAuth = await authorizeActorMutationInTx(client, teamId, req.user!.id, {
        allowedRoles: ['OWNER', 'MANAGER'],
        requiredPermissions: ['ORG.MEMBERS.REVIEW_JOIN_REQUESTS'],
      });
      if (!actorAuth.ok) {
        throw Object.assign(new Error('AUTHZ_FAIL'), { authz: actorAuth });
      }
      let resolvedApproveWps: Awaited<ReturnType<typeof resolveInvitationWorkplacesInput>> | null = null;
      if (parse.data.decision === 'APPROVE') {
        if (approvedRole === 'MANAGER' && actorAuth.scope.role !== 'OWNER') {
          throw Object.assign(new Error('REVIEW_FAIL'), {
            reviewStatus: 403,
            reviewBody: { error: 'Only an organisation Owner can approve a member into a Manager role.', code: 'ROLE_FORBIDDEN' },
          });
        }
        resolvedApproveWps = await resolveInvitationWorkplacesInput(client, teamId, approvedRole!, {
          primaryWorkplaceId: parse.data.primaryWorkplaceId,
          additionalWorkplaceIds: parse.data.additionalWorkplaceIds,
          managerScopeWorkplaceIds: parse.data.managerScopeWorkplaceIds,
          assignedBranch: primaryWorkplace || null,
          authorizedBranches: additionalWorkplaces,
        });
        primaryWorkplace = resolvedApproveWps.legacyAssignedBranch || primaryWorkplace;
        normalizedWorkplaces = resolvedApproveWps.legacyAuthorizedBranches || normalizedWorkplaces;

        if (!actorAuth.scope.isOrgWide) {
          if (actorAuth.scope.authorizedBranches.length === 0 || normalizedWorkplaces.length === 0) {
            throw Object.assign(new Error('REVIEW_FAIL'), {
              reviewStatus: 403,
              reviewBody: { error: 'Workplace scope could not be verified for this approval.', code: 'WORKPLACE_SCOPE_UNVERIFIABLE' },
            });
          }
          if (normalizedWorkplaces.some((b) => !isBranchAllowedForScope(b, actorAuth.scope))) {
            throw Object.assign(new Error('REVIEW_FAIL'), {
              reviewStatus: 403,
              reviewBody: { error: 'Cannot assign workplace access outside your authorized branches.', code: 'WORKPLACE_FORBIDDEN' },
            });
          }
        }
      } else if (!actorAuth.scope.isOrgWide && actorAuth.scope.authorizedBranches.length === 0) {
        throw Object.assign(new Error('REVIEW_FAIL'), {
          reviewStatus: 403,
          reviewBody: { error: 'Workplace scope could not be verified for this membership.', code: 'WORKPLACE_SCOPE_UNVERIFIABLE' },
        });
      }

      if (emailHint && targetUserId.startsWith('mem-')) {
        const byEmail = await client.query(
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

      const lockedMemRes = await client.query<{
        id: string;
        membership_status: string;
        assigned_branch: string | null;
        authorized_branches: string[] | null;
      }>(
        `SELECT id, membership_status, assigned_branch, authorized_branches
         FROM team_memberships
         WHERE user_id = $1 AND team_id = $2
         FOR UPDATE`,
        [targetUserId, teamId]
      );
      if (!lockedMemRes.rows.length) {
        throw Object.assign(new Error('REVIEW_FAIL'), {
          reviewStatus: 404,
          reviewBody: { error: 'Membership request not found.' },
        });
      }
      const lockedMem = lockedMemRes.rows[0];

      if (newStatus === 'ACTIVE') {
        if (String(lockedMem.membership_status || '').toUpperCase() !== 'PENDING') {
          throw Object.assign(new Error('REVIEW_FAIL'), {
            reviewStatus: 409,
            reviewBody: {
              error: 'Only PENDING membership requests can be approved.',
              code: 'MEMBERSHIP_NOT_PENDING',
            },
          });
        }
        const teamRes = await client.query('SELECT plan FROM teams WHERE id = $1', [teamId]);
        const countRes = await client.query(
          `SELECT COUNT(*)::int as count FROM team_memberships WHERE team_id = $1 AND membership_status = 'ACTIVE'`,
          [teamId]
        );
        if (teamRes.rowCount && teamRes.rowCount > 0) {
          assertSeatCapacityAllowed(teamRes.rows[0].plan, countRes.rows[0].count + 1);
        }

        // AF-05: team_memberships is sole org authority; do not mutate users.membership_status.
        const updated = await client.query<{ id: string }>(
          `UPDATE team_memberships
           SET membership_status = 'ACTIVE',
               role = $3::varchar,
               assigned_branch = $4,
               authorized_branches = $5,
               department = $6,
               position = $7,
               relationship_verified = TRUE,
               relationship_type = $8,
               relationship_verified_at = NOW(),
               relationship_verified_by = $9,
               relationship_note = $10,
               manager_permissions_configured = CASE WHEN $3::varchar = 'MANAGER' THEN FALSE ELSE manager_permissions_configured END,
               updated_at = NOW()
           WHERE team_id = $1 AND id = $2
           RETURNING id`,
          [
            teamId,
            lockedMem.id,
            approvedRole,
            primaryWorkplace || null,
            normalizedWorkplaces.length > 0 ? normalizedWorkplaces : null,
            cleanDepartment,
            cleanPosition,
            cleanRelationshipType,
            req.user!.id,
            cleanRelationshipNote,
          ]
        );
        approvedMembershipId = updated.rows[0]?.id;

        if (
          approvedMembershipId &&
          resolvedApproveWps &&
          (resolvedApproveWps.primaryWorkplace ||
            resolvedApproveWps.additionalWorkplaces.length > 0 ||
            resolvedApproveWps.managerScopeWorkplaces.length > 0)
        ) {
          await setMemberWorkplaceRelationships(client, teamId, targetUserId, req.user!.id, {
            ...(resolvedApproveWps.primaryWorkplace ? { primaryWorkplaceId: resolvedApproveWps.primaryWorkplace.id } : {}),
            ...(resolvedApproveWps.additionalWorkplaces.length > 0
              ? { additionalWorkplaceIds: resolvedApproveWps.additionalWorkplaces.map((w) => w.id) }
              : {}),
            ...(resolvedApproveWps.managerScopeWorkplaces.length > 0
              ? { managerScopeWorkplaceIds: resolvedApproveWps.managerScopeWorkplaces.map((w) => w.id) }
              : {}),
            actorRole: actorAuth.scope.role === 'MANAGER' ? 'MANAGER' : 'OWNER',
          });
          if (normalizedWorkplaces.length > 0) {
            await client.query(
              `UPDATE team_memberships
               SET assigned_branch = $1, authorized_branches = $2, updated_at = NOW()
               WHERE team_id = $3 AND id = $4`,
              [primaryWorkplace || null, normalizedWorkplaces, teamId, approvedMembershipId]
            );
          }
        }

        if (approvedRole === 'MANAGER' && approvedMembershipId) {
          await client.query(
            `DELETE FROM membership_permission_grants WHERE team_id = $1 AND membership_id = $2`,
            [teamId, approvedMembershipId]
          );
        }

        const userInfo = await client.query(`SELECT email FROM users WHERE id = $1`, [targetUserId]);
        const memberEmail = userInfo.rows[0]?.email || emailHint;
        if (memberEmail) {
          await client.query(
            `UPDATE shifts SET user_id = $1, updated_at = NOW()
             WHERE team_id = $2 AND LOWER(invited_email) = LOWER($3) AND user_id IS NULL`,
            [targetUserId, teamId, memberEmail]
          );
        }
      } else {
        if (!actorAuth.scope.isOrgWide) {
          const targetBranches = normalizeAuthorizedBranches(
            lockedMem.assigned_branch ?? null,
            lockedMem.authorized_branches ?? null
          );
          if (targetBranches.length > 0 && targetBranches.some((b) => !isBranchAllowedForScope(b, actorAuth.scope))) {
            throw Object.assign(new Error('REVIEW_FAIL'), {
              reviewStatus: 403,
              reviewBody: {
                error: 'Cannot review a member assigned outside your authorized workplaces.',
                code: 'WORKPLACE_FORBIDDEN',
              },
            });
          }
        }
        await client.query(
          `UPDATE team_memberships
           SET membership_status = 'REJECTED',
               updated_at = NOW()
           WHERE team_id = $1 AND id = $2`,
          [teamId, lockedMem.id]
        );
      }
    });
  } catch (err: any) {
    if (err?.message === 'AUTHZ_FAIL' && err?.authz) {
      res.status(err.authz.status).json(err.authz.body);
      return;
    }
    if (err?.message === 'REVIEW_FAIL' && err?.reviewStatus) {
      res.status(err.reviewStatus).json(err.reviewBody);
      return;
    }
    if (err instanceof WorkplaceServiceError) {
      res.status(err.status).json({
        error: err.message,
        code: err.code,
        ...(err.details ? { details: err.details } : {}),
      });
      return;
    }
    if (err.message?.includes('hard limit')) {
      res.status(403).json({ error: err.message });
      return;
    }
    if (!isInMemoryFallbackAllowed()) {
      console.error('[REVIEW DB ERROR]', err?.code, err?.message || err);
      res.status(503).json({ error: 'Database unavailable while reviewing membership request.' });
      return;
    }
  }

  inMemoryMembersByTeam.set(
    teamId,
    cached.map((m) =>
      m.id === targetUserId
        ? {
            ...m,
            membershipStatus: newStatus,
            ...(newStatus === 'ACTIVE'
              ? {
                  role: approvedRole!,
                  assignedBranch: primaryWorkplace,
                  authorizedBranches: normalizedWorkplaces,
                  department: cleanDepartment,
                  position: cleanPosition,
                }
              : {}),
          }
        : m
    )
  );
  if (newStatus === 'ACTIVE' && matchedOffline) {
    bindPreAssignedShiftsOffline(teamId, targetUserId, matchedOffline.email);
  }
  const existingUserMems = inMemoryMembershipsByUser.get(targetUserId) || [];
  if (existingUserMems.length > 0) {
    inMemoryMembershipsByUser.set(
      targetUserId,
      existingUserMems.map((m) =>
        m.teamId === teamId
          ? {
              ...m,
              membershipStatus: newStatus,
              ...(newStatus === 'ACTIVE'
                ? {
                    role: approvedRole!,
                    assignedBranch: primaryWorkplace,
                    authorizedBranches: normalizedWorkplaces,
                  }
                : {}),
            }
          : m
      )
    );
  }

  res.json({
    success: true,
    userId: targetUserId,
    membershipStatus: newStatus,
    ...(newStatus === 'ACTIVE'
      ? {
          membershipId: approvedMembershipId,
          role: approvedRole,
          primaryWorkplace,
          authorizedBranches: normalizedWorkplaces,
          department: cleanDepartment,
          position: cleanPosition,
          relationshipVerified: true,
          relationshipType: cleanRelationshipType,
        }
      : {}),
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
app.get('/api/teams/:teamId/activity', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER', 'MANAGER', 'STAFF'] }), async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  const cursor = typeof req.query.cursor === 'string' && req.query.cursor.trim() ? req.query.cursor.trim() : undefined;
  const rawLimit = req.query.limit !== undefined ? Number.parseInt(String(req.query.limit), 10) : 20;
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 20;

  const orgScope = (req as any).orgScope as WorkplaceScope | undefined;
  if (!orgScope) {
    res.status(403).json({ error: 'Active organisation membership required.', code: 'MEMBERSHIP_NOT_FOUND' });
    return;
  }

  if (orgScope.role === 'MANAGER') {
    if (!orgScope.managerPermissionsConfigured) {
      res.status(403).json({
        error: 'Manager permissions must be configured by an Owner before protected Manager operations are allowed.',
        code: 'MANAGER_NOT_CONFIGURED',
      });
      return;
    }
    const hasActivityPerm = ACTIVITY_VIEW_PERMISSIONS.some((p) => orgScope.permissions.includes(p));
    if (!hasActivityPerm) {
      res.status(403).json({
        error: 'Required Manager permission is not granted.',
        code: 'PERMISSION_REQUIRED',
        details: { requiredAnyPermissions: ACTIVITY_VIEW_PERMISSIONS },
      });
      return;
    }
  }

  const authorizedBranches = orgScope.authorizedBranches || [];
  if (!orgScope.isOrgWide && authorizedBranches.length === 0) {
    res.status(403).json({ error: 'Workplace scope could not be verified for this membership.', code: 'WORKPLACE_SCOPE_UNVERIFIABLE' });
    return;
  }
  const viewerRole = orgScope.role || 'STAFF';

  if (cursor) {
    try {
      decodeCursor(cursor);
    } catch {
      res.status(400).json({ error: 'Invalid cursor parameter.' });
      return;
    }
  }

  try {
    const pool = await getDbClientForRead(req.user!.id);
      const result = await getActivityFeedCursorPaginated(pool, teamId, {
        cursor,
        limit,
        viewerRole,
        viewerUserId: req.user!.id,
        allowedBranches: orgScope.isOrgWide ? null : authorizedBranches,
      });
      if (result.items.length > 0 || !isInMemoryFallbackAllowed()) {
        res.json(result);
        return;
      }
    } catch (err: any) {
      if (String(err?.message || '').includes('cursor')) {
        res.status(400).json({ error: 'Invalid cursor parameter.' });
        return;
      }
      if (!isInMemoryFallbackAllowed()) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }
    }

    const isManager = viewerRole === 'OWNER' || viewerRole === 'MANAGER';
    const memItems = (inMemoryActivityFeedByTeam.get(teamId) || []).filter((item) => {
      const itemBranch = item.details?.branch;
      if (!orgScope.isOrgWide) {
        if (itemBranch) {
          if (!isBranchAllowedForScope(itemBranch, orgScope)) return false;
        } else if (item.actorId !== req.user!.id && item.targetUserId !== req.user!.id) {
          return false;
        }
      }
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
  workplaceId: z.string().min(1).max(36).nullable().optional(),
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
  requireOrgAccess({ allowedRoles: ['OWNER'] }),
  async (req: Request, res: Response): Promise<void> => {
    const teamId = req.params.teamId;
    const rawIndustry = typeof req.body?.industry === 'string' ? req.body.industry : '';
    const customIndustry =
      typeof req.body?.customIndustry === 'string' ? req.body.customIndustry.trim().slice(0, 80) : undefined;
    const normalizedIndustry = normalizeIndustryKey(rawIndustry);
    try {
      await withTenantPgClient(teamId, async (client) => {
        const actorAuth = await authorizeActorMutationInTx(client, teamId, req.user!.id, {
          allowedRoles: ['OWNER'],
        });
        if (!actorAuth.ok) {
          throw Object.assign(new Error('AUTHZ_FAIL'), { authz: actorAuth });
        }
        await client.query(
          `UPDATE teams SET industry = $1, custom_industry = $2, updated_at = NOW() WHERE id = $3`,
          [normalizedIndustry, customIndustry || null, teamId]
        );
      });
    } catch (err: any) {
      if (err?.message === 'AUTHZ_FAIL' && err?.authz) {
        res.status(err.authz.status).json(err.authz.body);
        return;
      }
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
  requireOrgAccess({ allowedRoles: ['OWNER'] }),
  async (req: Request, res: Response): Promise<void> => {
    const teamId = req.params.teamId;
    const rawCode = typeof req.body?.countryCode === 'string' ? req.body.countryCode : '';
    const matched = resolveCountry(rawCode);
    if (!matched) {
      res.status(400).json({ error: 'Provide a valid ISO 3166-1 alpha-2 countryCode.' });
      return;
    }
    try {
      await withTenantPgClient(teamId, async (client) => {
        const actorAuth = await authorizeActorMutationInTx(client, teamId, req.user!.id, {
          allowedRoles: ['OWNER'],
        });
        if (!actorAuth.ok) {
          throw Object.assign(new Error('AUTHZ_FAIL'), { authz: actorAuth });
        }
        await client.query(
          `UPDATE teams SET country_code = $1, country_name = $2, updated_at = NOW() WHERE id = $3`,
          [matched.isoCode, matched.name, teamId]
        );
      });
    } catch (err: any) {
      if (err?.message === 'AUTHZ_FAIL' && err?.authz) {
        res.status(err.authz.status).json(err.authz.body);
        return;
      }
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

app.get('/api/teams/:teamId/shifts', authenticate, enforceTenantIsolation, requireOrgAccess(), async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  const requesterScope = await getMemberWorkplaceScope(teamId, req.user!.id);
  if (requesterScope.dbUnavailable) {
    res.status(503).json({ error: 'Database unavailable while verifying organisation access.' });
    return;
  }
  if (!requesterScope.exists || requesterScope.membershipStatus !== 'ACTIVE') {
    res.status(403).json({ error: 'Active organisation membership required.' });
    return;
  }
  if (!requesterScope.isOrgWide && normalizeAuthorizedBranches(requesterScope.assignedBranch, requesterScope.authorizedBranches).length === 0) {
    res.status(403).json({ error: 'Workplace scope could not be verified for this membership.', code: 'WORKPLACE_SCOPE_UNVERIFIABLE' });
    return;
  }
  const filterByWorkplace = (rows: any[]) => {
    if (requesterScope.isOrgWide) return rows;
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
          `SELECT s.id, s.team_id as "teamId", s.role_required as "roleRequired", s.department, s.branch, s.workplace_id as "workplaceId", s.location,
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

app.get('/api/teams/:teamId/shifts/upcoming', authenticate, enforceTenantIsolation, requireOrgAccess(), async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  const requesterScope = await getMemberWorkplaceScope(teamId, req.user!.id);
  if (requesterScope.dbUnavailable) {
    res.status(503).json({ error: 'Database unavailable while verifying organisation access.' });
    return;
  }
  if (!requesterScope.exists || requesterScope.membershipStatus !== 'ACTIVE') {
    res.status(403).json({ error: 'Active organisation membership required.' });
    return;
  }
  if (!requesterScope.isOrgWide && normalizeAuthorizedBranches(requesterScope.assignedBranch, requesterScope.authorizedBranches).length === 0) {
    res.status(403).json({ error: 'Workplace scope could not be verified for this membership.', code: 'WORKPLACE_SCOPE_UNVERIFIABLE' });
    return;
  }
  const isStaffViewer = requesterScope.role === 'STAFF';
  const filterUpcoming = (rows: any[]) => {
    const nowMs = Date.now();
    return rows.filter((s) => {
      if (isStaffViewer && s.status === 'DRAFT') return false;
      if (!requesterScope.isOrgWide && !isBranchAllowedForScope(s.branch, requesterScope)) return false;
      const endMs = s.endTime ? new Date(s.endTime).getTime() : NaN;
      const startMs = s.startTime ? new Date(s.startTime).getTime() : NaN;
      if (Number.isFinite(endMs)) return endMs >= nowMs;
      if (Number.isFinite(startMs)) return startMs >= nowMs;
      return true;
    });
  };

  try {
    const pool = await getDbClientForRead(req.user!.id);
    const result = await withTenantPgClient(
      teamId,
      (client) =>
        client.query(
          `SELECT s.id, s.team_id as "teamId", s.role_required as "roleRequired", s.department, s.branch, s.workplace_id as "workplaceId", s.location,
                  s.rotation_pattern as "rotationPattern", s.notes, s.start_time as "startTime", s.end_time as "endTime", s.status,
                  s.user_id as "assignedUserId", s.invited_email as "invitedEmail"
           FROM shifts s
           WHERE s.team_id = $1
             AND COALESCE(s.end_time, s.start_time) >= NOW()
             ${isStaffViewer ? "AND s.status <> 'DRAFT'" : ''}
           ORDER BY s.start_time ASC`,
          [teamId]
        ),
      pool
    );
    if (result.rows.length > 0 || !isInMemoryFallbackAllowed()) {
      res.json({
        shifts: filterUpcoming(result.rows),
        teamId,
        lastUpdated: new Date().toISOString(),
      });
      return;
    }
  } catch {
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }

  const cached = filterUpcoming(inMemoryShiftsByTeam.get(teamId) || []);
  res.json({ shifts: cached, teamId, lastUpdated: new Date().toISOString() });
});

// Only OWNER / MANAGER can create shifts (blocked if trial expired -> read-only mode)
app.post('/api/teams/:teamId/shifts', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER','MANAGER'], requiredPermissions: ['SCHED.SHIFTS.CREATE'] }), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const parse = CreateShiftRotationSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Validation failed', details: parse.error.issues });
    return;
  }

  const teamId = req.params.teamId;
  const teamName = getOrCreateOfflineTeam(teamId).name;
  const actorScope = (req as any).orgScope as any;
  if (!parse.data.workplaceId && (!actorScope || !isBranchAllowedForScope(parse.data.branch || null, actorScope))) {
    res.status(403).json({ error: 'Workplace access denied for this shift branch.', code: 'WORKPLACE_FORBIDDEN' });
    return;
  }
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

  let assigneeScope: Awaited<ReturnType<typeof getMemberWorkplaceScope>> | null = null;
  if (resolved.assignedUserId) {
    assigneeScope = await getMemberWorkplaceScope(teamId, resolved.assignedUserId);
    if (assigneeScope.dbUnavailable) {
      res.status(503).json({ error: 'Database unavailable while verifying assignee workplace access.' });
      return;
    }
    if (!assigneeScope.exists || assigneeScope.membershipStatus !== 'ACTIVE') {
      res.status(403).json({ error: 'Cannot assign shift to an employee outside this organization or with inactive membership.' });
      return;
    }
    if (!parse.data.workplaceId && !isBranchAllowedForScope(parse.data.branch, assigneeScope)) {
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
  let effectiveWorkplaceId: string | null = parse.data.workplaceId?.trim() || null;
  let effectiveBranch: string | null = parse.data.branch?.trim() || null;

  try {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const dbUserId = resolved.assignedUserId && uuidRegex.test(resolved.assignedUserId) ? resolved.assignedUserId : null;
    await withTenantPgClient(teamId, async (client) => {
      const resolvedWp = await resolveWorkplaceInput(
        client,
        teamId,
        { workplaceId: parse.data.workplaceId, branch: parse.data.branch },
        { requireActive: true }
      );
      effectiveWorkplaceId = resolvedWp.workplaceId;
      effectiveBranch = resolvedWp.branchName;

      if (!actorScope || !isBranchAllowedForScope(effectiveBranch, actorScope)) {
        throw new WorkplaceServiceError(403, 'WORKPLACE_FORBIDDEN', 'Workplace access denied for this shift branch.');
      }
      if (assigneeScope && !isBranchAllowedForScope(effectiveBranch, assigneeScope)) {
        throw new WorkplaceServiceError(
          403,
          'WORKPLACE_FORBIDDEN',
          `Employee is not authorized for workplace "${effectiveBranch ?? ''}".`
        );
      }

      await client.query(
        `INSERT INTO shifts
           (id, team_id, user_id, invited_email, role_required, department, branch, workplace_id,
            location, rotation_pattern, notes, start_time, end_time, status, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW())`,
        [
          shiftId,
          teamId,
          dbUserId,
          resolved.invitedEmail || null,
          parse.data.roleRequired,
          parse.data.department,
          effectiveBranch,
          effectiveWorkplaceId,
          parse.data.location || null,
          parse.data.rotationPattern,
          parse.data.notes || null,
          new Date(parse.data.startTime),
          new Date(parse.data.endTime),
          parse.data.status,
        ]
      );

      await recordAuditEvent(client, {
        teamId,
        eventType: dbUserId ? 'SHIFT_ASSIGNED' : 'SHIFT_CREATED',
        visibility: 'PERSONAL_AND_ADMIN',
        actorUserId: req.user!.id,
        actorMembershipId: (req as any).orgScope?.membershipId ?? null,
        actorRole: (req as any).orgScope?.role ?? req.user!.role,
        subjectUserId: dbUserId,
        subjectMembershipId: resolved.assignedMembershipId ?? null,
        workplaceId: effectiveWorkplaceId,
        workplaceName: effectiveBranch,
        shiftId,
        resourceType: 'shift',
        resourceId: shiftId,
        outcome: 'SUCCESS',
        after: {
          userId: dbUserId,
          roleRequired: parse.data.roleRequired,
          department: parse.data.department,
          branch: effectiveBranch,
          workplaceId: effectiveWorkplaceId,
          location: parse.data.location || null,
          startTime: new Date(parse.data.startTime).toISOString(),
          endTime: new Date(parse.data.endTime).toISOString(),
          status: parse.data.status,
        },
        correlationId: (req.headers['x-correlation-id'] as string) || null,
        requestId: (req as any).requestId || null,
        idempotencyKey: `shift_created:${shiftId}`,
      });
    });
    await markUserWrite(req.user!.id);
  } catch (err: any) {
    if (err instanceof WorkplaceServiceError) {
      res.status(err.status).json({
        error: err.message,
        code: err.code,
        ...(err.details ? { details: err.details } : {}),
      });
      return;
    }
    if (err?.httpStatus) {
      res.status(err.httpStatus).json({ error: err.message });
      return;
    }
    if (err?.code === '23514') {
      res.status(403).json({ error: err.message || 'Shift assignment violates organization or workplace integrity.' });
      return;
    }
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }

  const newShift = {
    id: shiftId,
    teamId,
    teamName,
    ...parse.data,
    branch: effectiveBranch ?? undefined,
    workplaceId: effectiveWorkplaceId,
    assignedUserId: resolved.assignedUserId,
    userId: resolved.assignedUserId,
    assignedMembershipId: resolved.assignedMembershipId,
    rotaEmployeeId: resolved.rotaEmployeeId,
    companyStaffId: resolved.companyStaffId ?? null,
    invitedEmail: resolved.invitedEmail,
    assignedStaffName: resolved.assignedStaffName || parse.data.assignedStaffName,
    createdAt: new Date().toISOString(),
  };

  const existing = inMemoryShiftsByTeam.get(teamId) || [];
  inMemoryShiftsByTeam.set(teamId, [newShift, ...existing]);

  res.status(201).json({
    success: true,
    message: 'Shift rotation created successfully',
    shift: newShift,
  });
});

// Only OWNER / MANAGER can modify / reassign shifts
app.patch('/api/teams/:teamId/shifts/:shiftId', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER','MANAGER'], requiredAnyPermissions: ['SCHED.SHIFTS.EDIT', 'SCHED.SHIFTS.ASSIGN'] }), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const { teamId, shiftId } = req.params;
  const updates = req.body || {};
  const actorScope = (req as any).orgScope as WorkplaceScope | undefined;
  let existingBranch: string | null | undefined = (inMemoryShiftsByTeam.get(teamId) || []).find((s) => s.id === shiftId)?.branch;
  if (existingBranch === undefined) {
    try {
      const bRes = await withTenantPgClient(teamId, (client) => client.query(`SELECT branch FROM shifts WHERE id = $1 AND team_id = $2 LIMIT 1`, [shiftId, teamId]));
      existingBranch = bRes.rowCount ? bRes.rows[0].branch : undefined;
    } catch { res.status(503).json({ error: 'Database unavailable while verifying shift workplace scope.' }); return; }
  }
  if (existingBranch === undefined) { res.status(404).json({ error: 'Shift not found.' }); return; }
  if (actorScope) {
    if (!isBranchAllowedForScope(existingBranch, actorScope as any)) { res.status(403).json({ error: 'Workplace access denied for this shift.' }); return; }
    if (updates.branch !== undefined && updates.workplaceId === undefined && !isBranchAllowedForScope(updates.branch, actorScope as any)) { res.status(403).json({ error: 'Workplace access denied for target branch.' }); return; }
  }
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

  let assigneeScope: Awaited<ReturnType<typeof getMemberWorkplaceScope>> | null = null;
  if (resolved.assignedUserId) {
    assigneeScope = await getMemberWorkplaceScope(teamId, resolved.assignedUserId);
    if (assigneeScope.dbUnavailable) {
      res.status(503).json({ error: 'Database unavailable while verifying assignee workplace access.' });
      return;
    }
    if (!assigneeScope.exists || assigneeScope.membershipStatus !== 'ACTIVE') {
      res.status(403).json({ error: 'Cannot assign shift to an employee outside this organization or with inactive membership.' });
      return;
    }
    if (updates.workplaceId === undefined) {
      const effectiveBranch = updates.branch !== undefined ? updates.branch : existingBranch;
      if (!isBranchAllowedForScope(effectiveBranch, assigneeScope)) {
        res.status(403).json({ error: `Employee is not authorized for workplace "${effectiveBranch ?? ''}".` });
        return;
      }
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

  let updatedBranchResult: string | null | undefined = updates.branch;
  let updatedWorkplaceIdResult: string | null | undefined = updates.workplaceId;

  try {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const dbUserId = resolved.assignedUserId && uuidRegex.test(resolved.assignedUserId) ? resolved.assignedUserId : null;
    await withTenantPgClient(teamId, async (client) => {
      const beforeRes = await client.query(
        `SELECT id, user_id, role_required, department, branch, workplace_id, location, status, notes, start_time, end_time
         FROM shifts
         WHERE id = $1 AND team_id = $2
         FOR UPDATE`,
        [shiftId, teamId]
      );
      const prev = beforeRes.rows[0] || null;
      if (!prev) {
        throw new WorkplaceServiceError(404, 'SHIFT_NOT_FOUND', 'Shift not found.');
      }

      const changingWorkplace = updates.workplaceId !== undefined || updates.branch !== undefined;
      let nextBranch: string | null = prev.branch ?? null;
      let nextWorkplaceId: string | null = prev.workplace_id ?? null;

      if (changingWorkplace) {
        const resolvedWp = await resolveWorkplaceInput(
          client,
          teamId,
          { workplaceId: updates.workplaceId, branch: updates.branch },
          { requireActive: true }
        );
        nextBranch = resolvedWp.branchName;
        nextWorkplaceId = resolvedWp.workplaceId;
        if (actorScope && !isBranchAllowedForScope(nextBranch, actorScope as any)) {
          throw new WorkplaceServiceError(403, 'WORKPLACE_FORBIDDEN', 'Workplace access denied for target branch.');
        }
        if (assigneeScope && !isBranchAllowedForScope(nextBranch, assigneeScope)) {
          throw new WorkplaceServiceError(
            403,
            'WORKPLACE_FORBIDDEN',
            `Employee is not authorized for workplace "${nextBranch ?? ''}".`
          );
        }
      } else if (assigneeScope && !isBranchAllowedForScope(nextBranch, assigneeScope)) {
        throw new WorkplaceServiceError(
          403,
          'WORKPLACE_FORBIDDEN',
          `Employee is not authorized for workplace "${nextBranch ?? ''}".`
        );
      }

      updatedBranchResult = nextBranch;
      updatedWorkplaceIdResult = nextWorkplaceId;

      const upd = await client.query(
        `UPDATE shifts SET
          role_required = COALESCE($1, role_required),
          department = COALESCE($2, department),
          branch = $3,
          workplace_id = $14,
          location = COALESCE($4, location),
          user_id = CASE WHEN $11::boolean THEN NULL ELSE COALESCE($5, user_id) END,
          invited_email = CASE WHEN $11::boolean THEN NULL ELSE COALESCE($6, invited_email) END,
          status = COALESCE($7, status),
          notes = COALESCE($8, notes),
          start_time = COALESCE($12::timestamptz, start_time),
          end_time = COALESCE($13::timestamptz, end_time),
          updated_at = NOW()
         WHERE id = $9 AND team_id = $10
         RETURNING id, user_id, role_required, department, branch, workplace_id, location, status, notes, start_time, end_time`,
        [
          updates.roleRequired || null,
          updates.department || null,
          nextBranch,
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
          nextWorkplaceId,
        ]
      );

      if ((upd.rowCount ?? 0) === 1 && prev) {
        const next = upd.rows[0];
        const prevUserId = prev.user_id ?? null;
        const nextUserId = next.user_id ?? null;
        const eventType =
          !prevUserId && nextUserId
            ? 'SHIFT_ASSIGNED'
            : prevUserId && !nextUserId
              ? 'SHIFT_UNASSIGNED'
              : prevUserId && nextUserId && prevUserId !== nextUserId
                ? 'SHIFT_REASSIGNED'
                : 'SHIFT_EDITED';

        await recordAuditEvent(client, {
          teamId,
          eventType,
          visibility: 'PERSONAL_AND_ADMIN',
          actorUserId: req.user!.id,
          actorMembershipId: (req as any).orgScope?.membershipId ?? null,
          actorRole: (req as any).orgScope?.role ?? req.user!.role,
          subjectUserId: nextUserId ?? prevUserId,
          subjectMembershipId: resolved.assignedMembershipId ?? null,
          workplaceId: next.workplace_id ?? prev.workplace_id ?? null,
          workplaceName: next.branch ?? prev.branch ?? null,
          shiftId,
          resourceType: 'shift',
          resourceId: shiftId,
          outcome: 'SUCCESS',
          before: {
            userId: prevUserId,
            roleRequired: prev.role_required,
            department: prev.department,
            branch: prev.branch ?? null,
            workplaceId: prev.workplace_id ?? null,
            location: prev.location ?? null,
            status: prev.status,
            startTime: prev.start_time ? new Date(prev.start_time).toISOString() : null,
            endTime: prev.end_time ? new Date(prev.end_time).toISOString() : null,
          },
          after: {
            userId: nextUserId,
            roleRequired: next.role_required,
            department: next.department,
            branch: next.branch ?? null,
            workplaceId: next.workplace_id ?? null,
            location: next.location ?? null,
            status: next.status,
            startTime: next.start_time ? new Date(next.start_time).toISOString() : null,
            endTime: next.end_time ? new Date(next.end_time).toISOString() : null,
          },
          metadata: {
            previousUserId: prevUserId,
            nextUserId,
          },
          correlationId: (req.headers['x-correlation-id'] as string) || null,
          requestId: (req as any).requestId || null,
        });
      }
    });
    await markUserWrite(req.user!.id);
  } catch (err: any) {
    if (err instanceof WorkplaceServiceError) {
      res.status(err.status).json({
        error: err.message,
        code: err.code,
        ...(err.details ? { details: err.details } : {}),
      });
      return;
    }
    if (err?.httpStatus) {
      res.status(err.httpStatus).json({ error: err.message });
      return;
    }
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
    ...(updatedBranchResult !== undefined ? { branch: updatedBranchResult } : {}),
    ...(updatedWorkplaceIdResult !== undefined ? { workplaceId: updatedWorkplaceIdResult } : {}),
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

app.delete('/api/teams/:teamId/shifts/:shiftId', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER','MANAGER'], requiredPermissions: ['SCHED.SHIFTS.DELETE'] }), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const { teamId, shiftId } = req.params;
  try {
    const actorScope = (req as any).orgScope as WorkplaceScope | undefined;
    if (actorScope) {
      let existingBranch: string | null | undefined = (inMemoryShiftsByTeam.get(teamId) || []).find((s) => s.id === shiftId)?.branch;
      if (existingBranch === undefined) {
        try {
          const bRes = await withTenantPgClient(teamId, (client) => client.query(`SELECT branch FROM shifts WHERE id = $1 AND team_id = $2 LIMIT 1`, [shiftId, teamId]));
          existingBranch = bRes.rowCount ? bRes.rows[0].branch : undefined;
        } catch { res.status(503).json({ error: 'Database unavailable while verifying shift workplace scope.' }); return; }
      }
      if (existingBranch === undefined) { res.status(404).json({ error: 'Shift not found.' }); return; }
      if (!isBranchAllowedForScope(existingBranch, actorScope as any)) { res.status(403).json({ error: 'Workplace access denied for this shift.' }); return; }
    }
    await withTenantTransaction(teamId, async (trx) => {
      const prev = await trx
        .selectFrom('shifts')
        .select(['id', 'user_id', 'role_required', 'department', 'branch', 'workplace_id', 'location', 'status', 'start_time', 'end_time'])
        .where('id', '=', shiftId)
        .where('team_id', '=', teamId)
        .forUpdate()
        .executeTakeFirst();

      if (!prev) return;

      await trx.deleteFrom('shifts').where('id', '=', shiftId).where('team_id', '=', teamId).execute();

      await recordAuditEventInKysely(trx, {
        teamId,
        eventType: 'SHIFT_DELETED',
        visibility: 'PERSONAL_AND_ADMIN',
        actorUserId: req.user!.id,
        actorMembershipId: (req as any).orgScope?.membershipId ?? null,
        actorRole: (req as any).orgScope?.role ?? req.user!.role,
        subjectUserId: prev.user_id ?? null,
        workplaceId: prev.workplace_id ?? null,
        workplaceName: prev.branch ?? null,
        shiftId,
        resourceType: 'shift',
        resourceId: shiftId,
        outcome: 'SUCCESS',
        before: {
          userId: prev.user_id ?? null,
          roleRequired: prev.role_required,
          department: prev.department,
          branch: prev.branch ?? null,
          workplaceId: prev.workplace_id ?? null,
          location: prev.location ?? null,
          status: prev.status,
          startTime: prev.start_time ? new Date(prev.start_time).toISOString() : null,
          endTime: prev.end_time ? new Date(prev.end_time).toISOString() : null,
        },
        after: null,
        correlationId: (req.headers['x-correlation-id'] as string) || null,
        requestId: (req as any).requestId || null,
        idempotencyKey: `shift_deleted:${shiftId}`,
      });
    });
  } catch (err: any) {
    if (err?.code === '23503') {
      res.status(409).json({
        error:
          'Shift cannot be deleted because it is referenced by workplace reconciliation or deactivation audit records. Cancel the shift instead.',
        code: 'SHIFT_REFERENCED_BY_AUDIT_OR_RECONCILIATION',
      });
      return;
    }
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

app.post('/api/teams/:teamId/swaps', authenticate, enforceTenantIsolation, requireOrgAccess(), async (req: Request, res: Response): Promise<void> => {
  const parse = CreateSwapSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Invalid input', details: parse.error.issues });
    return;
  }

  const { shiftId, targetUserId } = parse.data;
  const teamId = req.params.teamId;

  // Enforce workplace-level authorization on shift mutations
  {
    const scope = await getMemberWorkplaceScope(teamId, req.user!.id);
    if (scope.dbUnavailable) { res.status(503).json({ error: 'Database unavailable while verifying organisation access.' }); return; }
    if (!scope.exists || scope.membershipStatus !== 'ACTIVE') { res.status(403).json({ error: 'Active organisation membership required.' }); return; }
    let shiftBranch: string | null | undefined = (inMemoryShiftsByTeam.get(teamId) || []).find((s) => s.id === shiftId)?.branch;
    if (!shiftBranch) {
      try {
        const bRes = await withTenantPgClient(teamId, (client) =>
          client.query(`SELECT branch FROM shifts WHERE id = $1 AND team_id = $2 LIMIT 1`, [shiftId, teamId])
        );
        shiftBranch = bRes.rows[0]?.branch;
      } catch {
        res.status(503).json({ error: 'Database unavailable while verifying shift workplace scope.' });
        return;
      }
    }
    if (!isBranchAllowedForScope(shiftBranch, scope)) {
      res.status(403).json({ error: `Workplace access denied for "${shiftBranch || 'unknown workplace'}".` });
      return;
    }
  }

  const swapId = crypto.randomUUID();
  let resolvedSwapBranch: string | null =
    (inMemoryShiftsByTeam.get(teamId) || []).find((s) => s.id === shiftId)?.branch ?? null;

  try {
    await withTenantPgClient(teamId, async (client) => {
      if (!resolvedSwapBranch) {
        const sRes = await client.query(`SELECT branch FROM shifts WHERE id = $1 AND team_id = $2 LIMIT 1`, [shiftId, teamId]);
        resolvedSwapBranch = sRes.rows[0]?.branch ?? null;
      }
      await client.query(
        `INSERT INTO shift_swaps (id, team_id, shift_id, requester_id, target_user_id, peer_status, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')`,
        [swapId, teamId, shiftId, req.user!.id, targetUserId || null, targetUserId ? 'PENDING_PEER' : 'ACCEPTED']
      );
      await recordAuditEvent(client, {
        teamId,
        eventType: 'SWAP_REQUESTED',
        visibility: 'PERSONAL_AND_ADMIN',
        actorUserId: req.user!.id,
        actorMembershipId: (req as any).orgScope?.membershipId ?? null,
        actorRole: (req as any).orgScope?.role ?? req.user!.role,
        subjectUserId: req.user!.id,
        workplaceName: resolvedSwapBranch,
        shiftId,
        resourceType: 'shift_swap',
        resourceId: swapId,
        outcome: 'SUCCESS',
        after: {
          shiftId,
          requesterId: req.user!.id,
          targetUserId: targetUserId || null,
          peerStatus: targetUserId ? 'PENDING_PEER' : 'ACCEPTED',
          status: 'PENDING',
        },
        correlationId: (req.headers['x-correlation-id'] as string) || null,
        requestId: (req as any).requestId || null,
        idempotencyKey: `swap_requested:${swapId}`,
      });
    });
    await markUserWrite(req.user!.id);
  } catch (err: any) {
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }

  try {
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

app.post('/api/teams/:teamId/swaps/:swapId/peer-respond', authenticate, enforceTenantIsolation, requireOrgAccess(), async (req: Request, res: Response): Promise<void> => {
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
      await withTenantPgClient(teamId, async (client) => {
        const beforeRes = await client.query(
          `SELECT sw.id, sw.shift_id, sw.requester_id, sw.target_user_id, sw.peer_status, sw.status, s.branch
           FROM shift_swaps sw
           LEFT JOIN shifts s ON s.id = sw.shift_id AND s.team_id = sw.team_id
           WHERE sw.id = $1 AND sw.team_id = $2
           FOR UPDATE OF sw`,
          [swapId, teamId]
        );
        const prev = beforeRes.rows[0] || null;
        await client.query(
          `UPDATE shift_swaps SET peer_status = 'DECLINED', status = 'REJECTED', updated_at = NOW() WHERE id = $1 AND team_id = $2`,
          [swapId, teamId]
        );
        if (prev) {
          await recordAuditEvent(client, {
            teamId,
            eventType: 'SWAP_DECLINED',
            visibility: 'PERSONAL_AND_ADMIN',
            actorUserId: req.user!.id,
            actorMembershipId: (req as any).orgScope?.membershipId ?? null,
            actorRole: (req as any).orgScope?.role ?? req.user!.role,
            subjectUserId: prev.requester_id ?? req.user!.id,
            workplaceName: prev.branch ?? null,
            shiftId: prev.shift_id ?? shiftId ?? null,
            resourceType: 'shift_swap',
            resourceId: swapId,
            outcome: 'DENIED',
            before: { peerStatus: prev.peer_status, status: prev.status },
            after: { peerStatus: 'DECLINED', status: 'REJECTED' },
            metadata: { peerDecision: 'REJECT' },
            correlationId: (req.headers['x-correlation-id'] as string) || null,
            requestId: (req as any).requestId || null,
            idempotencyKey: `swap_peer_declined:${swapId}`,
          });
        }
      });
    } catch {
      if (!isInMemoryFallbackAllowed()) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }
    }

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
  if (shiftId) {
    const scope = await getMemberWorkplaceScope(teamId, req.user!.id);
    if (scope.dbUnavailable) { res.status(503).json({ error: 'Database unavailable while verifying organisation access.' }); return; }
    if (!scope.exists || scope.membershipStatus !== 'ACTIVE') { res.status(403).json({ error: 'Active organisation membership required.' }); return; }
    let shiftBranch = (inMemoryShiftsByTeam.get(teamId) || []).find((s) => s.id === shiftId)?.branch;
    if (!shiftBranch) {
      try {
        const bRes = await withTenantPgClient(teamId, (client) =>
          client.query(`SELECT branch FROM shifts WHERE id = $1 AND team_id = $2 LIMIT 1`, [shiftId, teamId])
        );
        shiftBranch = bRes.rows[0]?.branch;
      } catch {
        res.status(503).json({ error: 'Database unavailable while verifying shift workplace scope.' });
        return;
      }
    }
    if (!shiftBranch) { res.status(403).json({ error: 'Shift workplace scope could not be verified.' }); return; }
    if (!isBranchAllowedForScope(shiftBranch, scope)) {
      res.status(403).json({ error: `Workplace access denied for "${shiftBranch}".` });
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
      await withTenantPgClient(teamId, async (client) => {
        const beforeRes = await client.query(
          `SELECT sw.id, sw.shift_id, sw.requester_id, sw.peer_status, sw.status, s.branch
           FROM shift_swaps sw
           LEFT JOIN shifts s ON s.id = sw.shift_id AND s.team_id = sw.team_id
           WHERE sw.id = $1 AND sw.team_id = $2
           FOR UPDATE OF sw`,
          [swapId, teamId]
        );
        const prev = beforeRes.rows[0] || null;
        await client.query(
          `UPDATE shift_swaps SET peer_status = 'ACCEPTED', requires_admin = TRUE, status = 'PENDING', updated_at = NOW() WHERE id = $1 AND team_id = $2`,
          [swapId, teamId]
        );
        if (prev) {
          await recordAuditEvent(client, {
            teamId,
            eventType: 'SWAP_ACCEPTED',
            visibility: 'PERSONAL_AND_ADMIN',
            actorUserId: req.user!.id,
            actorMembershipId: (req as any).orgScope?.membershipId ?? null,
            actorRole: (req as any).orgScope?.role ?? req.user!.role,
            subjectUserId: prev.requester_id ?? req.user!.id,
            workplaceName: prev.branch ?? null,
            shiftId: prev.shift_id ?? shiftId ?? null,
            resourceType: 'shift_swap',
            resourceId: swapId,
            outcome: 'PARTIAL',
            reasonCode: 'REQUIRES_ADMIN_CONFLICT_REVIEW',
            reasonText: conflictReason || null,
            before: { peerStatus: prev.peer_status, status: prev.status },
            after: { peerStatus: 'ACCEPTED', status: 'PENDING', requiresAdmin: true },
            metadata: { autoApproved: false, requiresAdmin: true },
            correlationId: (req.headers['x-correlation-id'] as string) || null,
            requestId: (req as any).requestId || null,
            idempotencyKey: `swap_peer_accepted_escalated:${swapId}`,
          });
        }
      });
    } catch {
      if (!isInMemoryFallbackAllowed()) {
        res.status(503).json({ error: 'Database unavailable.' });
        return;
      }
    }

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
      const beforeRes = await client.query(
        `SELECT sw.id, sw.shift_id, sw.requester_id, sw.peer_status, sw.status, s.branch, s.user_id as shift_user_id
         FROM shift_swaps sw
         LEFT JOIN shifts s ON s.id = sw.shift_id AND s.team_id = sw.team_id
         WHERE sw.id = $1 AND sw.team_id = $2
         FOR UPDATE OF sw`,
        [swapId, teamId]
      );
      const prev = beforeRes.rows[0] || null;
      const effectiveShiftId = shiftId || prev?.shift_id || null;

      await client.query(
        `UPDATE shift_swaps SET peer_status = 'ACCEPTED', auto_approved = TRUE, requires_admin = FALSE, status = 'APPROVED', updated_at = NOW() WHERE id = $1 AND team_id = $2`,
        [swapId, teamId]
      );
      if (effectiveShiftId) {
        await client.query(
          `UPDATE shifts SET user_id = $1, status = 'PUBLISHED', updated_at = NOW() WHERE id = $2 AND team_id = $3`,
          [req.user!.id, effectiveShiftId, teamId]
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
            shiftId: effectiveShiftId,
          }),
        ]
      );
      if (prev) {
        await recordAuditEvent(client, {
          teamId,
          eventType: 'SWAP_ACCEPTED',
          visibility: 'PERSONAL_AND_ADMIN',
          actorUserId: req.user!.id,
          actorMembershipId: (req as any).orgScope?.membershipId ?? null,
          actorRole: (req as any).orgScope?.role ?? req.user!.role,
          subjectUserId: prev.requester_id ?? req.user!.id,
          workplaceName: prev.branch ?? null,
          shiftId: effectiveShiftId,
          resourceType: 'shift_swap',
          resourceId: swapId,
          outcome: 'SUCCESS',
          before: {
            peerStatus: prev.peer_status,
            status: prev.status,
            assignedUserId: prev.shift_user_id ?? null,
          },
          after: {
            peerStatus: 'ACCEPTED',
            status: 'APPROVED',
            assignedUserId: req.user!.id,
            autoApproved: true,
          },
          metadata: {
            autoApproved: true,
            newAssigneeUserId: req.user!.id,
          },
          correlationId: (req.headers['x-correlation-id'] as string) || null,
          requestId: (req as any).requestId || null,
          idempotencyKey: `swap_peer_approved:${swapId}`,
        });
      }
    });
  } catch (err: any) {
    if (err?.httpStatus) {
      res.status(err.httpStatus).json({ error: err.message });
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

  try {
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

app.post('/api/teams/:teamId/swaps/review', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER','MANAGER'], requiredPermissions: ['REQ.SWAP.REVIEW'] }), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const parse = ReviewSwapSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Invalid input', details: parse.error.issues });
    return;
  }

  const { shiftId, decision, targetStaffName, targetUserId } = parse.data;
  const teamId = req.params.teamId;
  const actorScope = (req as any).orgScope as WorkplaceScope | undefined;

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
      const prevShiftRes = await client.query(
        `SELECT id, user_id, branch, status FROM shifts WHERE id = $1 AND team_id = $2 FOR UPDATE`,
        [shiftId, teamId]
      );
      const prevShift = prevShiftRes.rows[0] || null;
      if (actorScope && prevShift?.branch && !isBranchAllowedForScope(prevShift.branch, actorScope as any)) {
        throw Object.assign(new Error('Workplace access denied for this swap.'), { httpStatus: 403 });
      }

      const prevSwapRes = await client.query(
        `SELECT id, requester_id, target_user_id, status FROM shift_swaps
         WHERE shift_id = $1 AND team_id = $2
         ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [shiftId, teamId]
      );
      const prevSwap = prevSwapRes.rows[0] || null;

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

      await recordAuditEvent(client, {
        teamId,
        eventType: decision === 'APPROVE' ? 'SWAP_ACCEPTED' : 'SWAP_DECLINED',
        visibility: 'PERSONAL_AND_ADMIN',
        actorUserId: req.user!.id,
        actorMembershipId: (req as any).orgScope?.membershipId ?? null,
        actorRole: (req as any).orgScope?.role ?? req.user!.role,
        subjectUserId: prevSwap?.requester_id ?? prevShift?.user_id ?? resolvedTarget.assignedUserId ?? null,
        workplaceName: prevShift?.branch ?? null,
        shiftId,
        resourceType: 'shift_swap',
        resourceId: prevSwap?.id ?? shiftId,
        outcome: decision === 'APPROVE' ? 'SUCCESS' : 'DENIED',
        reasonText: parse.data.reviewerNotes?.trim() || null,
        before: {
          swapStatus: prevSwap?.status ?? null,
          assignedUserId: prevShift?.user_id ?? null,
          shiftStatus: prevShift?.status ?? null,
        },
        after: {
          swapStatus: decision === 'APPROVE' ? 'APPROVED' : 'REJECTED',
          assignedUserId:
            decision === 'APPROVE'
              ? (resolvedTarget.assignedUserId ?? prevShift?.user_id ?? null)
              : (prevShift?.user_id ?? null),
          shiftStatus: 'PUBLISHED',
        },
        metadata: {
          reviewedByManager: true,
          decision,
          targetUserId: resolvedTarget.assignedUserId ?? null,
        },
        correlationId: (req.headers['x-correlation-id'] as string) || null,
        requestId: (req as any).requestId || null,
        idempotencyKey: prevSwap?.id ? `swap_review:${prevSwap.id}:${decision}` : null,
      });
    });
    await markUserWrite(req.user!.id);
  } catch (err: any) {
    if (err?.httpStatus) {
      res.status(err.httpStatus).json({ error: err.message });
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

app.post('/api/teams/:teamId/disputes', authenticate, enforceTenantIsolation, requireOrgAccess(), async (req: Request, res: Response): Promise<void> => {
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
    await withTenantPgClient(teamId, async (client) => {
      const shiftRes = await client.query(
        `SELECT branch FROM shifts WHERE id = $1 AND team_id = $2 LIMIT 1`,
        [parse.data.shiftId, teamId]
      );
      const shiftBranch = shiftRes.rows[0]?.branch ?? null;
      await client.query(
        `INSERT INTO shift_disputes (id, team_id, shift_id, user_id, category, reason, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')`,
        [disputeId, teamId, parse.data.shiftId, req.user!.id, parse.data.category, parse.data.reason]
      );
      await recordAuditEvent(client, {
        teamId,
        eventType: 'DISPUTE_CREATED',
        visibility: 'PERSONAL_AND_ADMIN',
        actorUserId: req.user!.id,
        actorMembershipId: (req as any).orgScope?.membershipId ?? null,
        actorRole: (req as any).orgScope?.role ?? req.user!.role,
        subjectUserId: req.user!.id,
        workplaceName: shiftBranch,
        shiftId: parse.data.shiftId,
        resourceType: 'shift_dispute',
        resourceId: disputeId,
        outcome: 'SUCCESS',
        reasonCode: parse.data.category,
        reasonText: parse.data.reason,
        after: {
          shiftId: parse.data.shiftId,
          category: parse.data.category,
          status: 'PENDING',
        },
        correlationId: (req.headers['x-correlation-id'] as string) || null,
        requestId: (req as any).requestId || null,
        idempotencyKey: `dispute_created:${disputeId}`,
      });
    });
  } catch {
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }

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

app.post('/api/teams/:teamId/disputes/:disputeId/review', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER','MANAGER'], requiredPermissions: ['DISPUTES.REVIEW'] }), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const parse = ReviewDisputeSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Invalid review decision' });
    return;
  }

  const { teamId, disputeId } = req.params;
  const actorScope = (req as any).orgScope as WorkplaceScope | undefined;
  try {
    await withTenantPgClient(teamId, async (client) => {
      const beforeRes = await client.query(
        `SELECT d.id, d.shift_id, d.user_id, d.category, d.status, d.admin_notes, s.branch
         FROM shift_disputes d
         LEFT JOIN shifts s ON s.id = d.shift_id AND s.team_id = d.team_id
         WHERE d.id = $1 AND d.team_id = $2
         FOR UPDATE OF d`,
        [disputeId, teamId]
      );
      const prev = beforeRes.rows[0] || null;
      if (prev && actorScope && prev.branch && !isBranchAllowedForScope(prev.branch, actorScope as any)) {
        throw Object.assign(new Error('Workplace access denied for this dispute.'), { httpStatus: 403 });
      }
      await client.query(
        `UPDATE shift_disputes SET status = $1, admin_notes = $2, reviewed_by = $3, updated_at = NOW()
         WHERE id = $4 AND team_id = $5`,
        [parse.data.decision, parse.data.adminNotes || null, req.user!.id, disputeId, teamId]
      );
      if (prev) {
        await recordAuditEvent(client, {
          teamId,
          eventType: 'DISPUTE_REVIEWED',
          visibility: 'PERSONAL_AND_ADMIN',
          actorUserId: req.user!.id,
          actorMembershipId: (req as any).orgScope?.membershipId ?? null,
          actorRole: (req as any).orgScope?.role ?? req.user!.role,
          subjectUserId: prev.user_id ?? null,
          workplaceName: prev.branch ?? null,
          shiftId: prev.shift_id ?? null,
          resourceType: 'shift_dispute',
          resourceId: disputeId,
          outcome: parse.data.decision === 'RESOLVED' ? 'SUCCESS' : 'DENIED',
          reasonCode: prev.category ?? null,
          reasonText: parse.data.adminNotes?.trim() || null,
          before: { status: prev.status, adminNotes: prev.admin_notes ?? null },
          after: { status: parse.data.decision, adminNotes: parse.data.adminNotes || null },
          correlationId: (req.headers['x-correlation-id'] as string) || null,
          requestId: (req as any).requestId || null,
          idempotencyKey: `dispute_reviewed:${disputeId}:${parse.data.decision}`,
        });
      }
    });
  } catch (err: any) {
    if (err?.httpStatus) {
      res.status(err.httpStatus).json({ error: err.message });
      return;
    }
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }

  const existing = inMemoryDisputesByTeam.get(teamId) || [];
  inMemoryDisputesByTeam.set(
    teamId,
    existing.map((d) =>
      d.id === disputeId ? { ...d, status: parse.data.decision, adminNotes: parse.data.adminNotes } : d
    )
  );

  res.json({ success: true, disputeId, status: parse.data.decision });
});

// Join Company Schedule: token-bound invitation acceptance, or an explicit
// PENDING join request when only a public team code is supplied.
const JoinTeamSchema = z.object({
  inviteCode: z.string().min(3),
  inviteToken: z.string().min(1).optional(),
  name: z.string().optional(),
});

app.post('/api/teams/join', authenticate, async (req: Request, res: Response): Promise<void> => {
  const parse = JoinTeamSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: 'Validation failed', details: parse.error.issues });
    return;
  }

  const userId = req.user!.id;
  const normalizedCode = extractInviteCode(parse.data.inviteCode);
  const rawInviteToken = parse.data.inviteToken?.trim() || '';
  let identityEmail = (req.user!.email || '').trim();
  let identityName = parse.data.name?.trim() || identityEmail.split('@')[0] || 'Staff Member';

  const sendOfflinePendingResponse = (): void => {
    const offline = resolveOfflineTeamByInviteCode(normalizedCode);
    const offlineMem = upsertOfflineTeamMember(offline.id, {
      id: userId,
      userId,
      teamId: offline.id,
      email: identityEmail || 'staff@rota.app',
      name: identityName,
      role: 'STAFF',
      membershipStatus: 'PENDING',
    });
    const memberships = upsertUserMembershipOffline(userId, {
      membershipId: offlineMem.membershipId,
      teamId: offline.id,
      teamName: offline.name,
      role: 'STAFF',
      membershipStatus: 'PENDING',
      rotaEmployeeId: offlineMem.rotaEmployeeId,
    });
    res.json({
      success: true,
      message: `Join request submitted to ${offline.name}! Pending team approval.`,
      team: {
        id: offline.id,
        name: offline.name,
        role: 'STAFF',
        membershipStatus: 'PENDING',
        membershipId: offlineMem.membershipId,
        rotaEmployeeId: offlineMem.rotaEmployeeId,
        joinedAt: new Date().toISOString(),
      },
      memberships,
    });
  };

  try {
    const userRes = await primaryPool.query(
      `SELECT email, name FROM users WHERE id = $1 LIMIT 1`,
      [userId]
    );
    if (!userRes.rows.length) {
      res.status(401).json({ error: 'Authenticated identity no longer exists.', code: 'INVALID_IDENTITY' });
      return;
    }
    identityEmail = String(userRes.rows[0].email || identityEmail).trim();
    identityName = String(userRes.rows[0].name || identityName);
  } catch (err) {
    if (rawInviteToken || !isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.', code: 'DB_UNAVAILABLE' });
      return;
    }
  }

  try {
    const teamLookup = await primaryPool.query(
      `SELECT id, name, plan FROM teams WHERE invite_code = $1 LIMIT 1`,
      [normalizedCode]
    );
    if (!teamLookup.rows.length) {
      if (rawInviteToken || !isInMemoryFallbackAllowed()) {
        res.status(404).json({ error: 'Invitation code not found.', code: 'TEAM_CODE_NOT_FOUND' });
        return;
      }
      sendOfflinePendingResponse();
      return;
    }

    const teamId = teamLookup.rows[0].id as string;
    const teamName = teamLookup.rows[0].name as string;

    if (rawInviteToken) {
      const accepted = await acceptInvitationForExistingUser({
        rawToken: rawInviteToken,
        intendedTeamId: teamId,
        userId,
      });

      const offlineMem = upsertOfflineTeamMember(teamId, {
        id: userId,
        userId,
        teamId,
        email: identityEmail || accepted.email,
        name: identityName,
        role: accepted.role,
        skillArea: accepted.skillArea || 'Staff Member',
        membershipStatus: 'ACTIVE',
        membershipId: accepted.membershipId,
        rotaEmployeeId: accepted.rotaEmployeeId,
        companyStaffId: accepted.companyStaffId,
        assignedBranch: accepted.assignedBranch,
        authorizedBranches: accepted.authorizedBranches,
      });
      const memberships = upsertUserMembershipOffline(userId, {
        membershipId: accepted.membershipId || offlineMem.membershipId,
        teamId,
        teamName,
        role: accepted.role,
        membershipStatus: 'ACTIVE',
        rotaEmployeeId: accepted.rotaEmployeeId || offlineMem.rotaEmployeeId,
        companyStaffId: accepted.companyStaffId,
        assignedBranch: accepted.assignedBranch,
        authorizedBranches: accepted.authorizedBranches,
      });
      bindPreAssignedShiftsOffline(teamId, userId, identityEmail || accepted.email);

      res.json({
        success: true,
        message: `Joined ${teamName} immediately via invitation!`,
        team: {
          id: teamId,
          name: teamName,
          role: accepted.role,
          membershipStatus: 'ACTIVE',
          membershipId: memberships[0]?.membershipId,
          rotaEmployeeId: memberships[0]?.rotaEmployeeId,
          companyStaffId: memberships[0]?.companyStaffId ?? null,
          joinedAt: new Date().toISOString(),
        },
        memberships,
      });
      return;
    }

    // Code-only: never consume an invitation, assign a staff ID, or bind shifts.
    await withTenantPgClient(teamId, async (client) => {
      const existing = await client.query(
        `SELECT id FROM team_memberships WHERE team_id = $1 AND user_id = $2 LIMIT 1`,
        [teamId, userId]
      );
      if (!existing.rows.length) {
        const countRes = await client.query(
          `SELECT COUNT(*)::int AS count FROM team_memberships
           WHERE team_id = $1 AND membership_status IN ('ACTIVE', 'PENDING')`,
          [teamId]
        );
        assertSeatCapacityAllowed((teamLookup.rows[0]?.plan || 'TEAM') as PlanType, (countRes.rows[0]?.count || 0) + 1);
        await client.query(
          `INSERT INTO team_memberships (id, user_id, team_id, role, membership_status)
           VALUES ($1, $2, $3, 'STAFF', 'PENDING')`,
          [crypto.randomUUID(), userId, teamId]
        );
      }
    });

    const membershipRes = await withTenantPgClient(teamId, (client) =>
      client.query(
        `SELECT id, role, membership_status, rota_employee_id, company_staff_id, assigned_branch, authorized_branches
         FROM team_memberships WHERE team_id = $1 AND user_id = $2 LIMIT 1`,
        [teamId, userId]
      )
    );
    const membership = membershipRes.rows[0];
    const joinedRole: 'MANAGER' | 'STAFF' = membership?.role === 'MANAGER' ? 'MANAGER' : 'STAFF';
    const membershipStatus: 'PENDING' | 'ACTIVE' | 'REJECTED' = membership?.membership_status || 'PENDING';
    const joinedCompanyStaffId = normalizeCompanyStaffId(membership?.company_staff_id);
    const joinedAssignedBranch: string | null = membership?.assigned_branch ?? null;
    const joinedAuthorizedBranches: string[] | null = Array.isArray(membership?.authorized_branches)
      ? membership.authorized_branches
      : null;

    const offlineMem = upsertOfflineTeamMember(teamId, {
      id: userId,
      userId,
      teamId,
      email: identityEmail || 'staff@rota.app',
      name: identityName,
      role: joinedRole,
      membershipStatus,
      membershipId: membership?.id,
      rotaEmployeeId: membership?.rota_employee_id,
      companyStaffId: joinedCompanyStaffId,
      assignedBranch: joinedAssignedBranch,
      authorizedBranches: joinedAuthorizedBranches,
    });
    const memberships = upsertUserMembershipOffline(userId, {
      membershipId: membership?.id || offlineMem.membershipId,
      teamId,
      teamName,
      role: joinedRole,
      membershipStatus,
      rotaEmployeeId: membership?.rota_employee_id || offlineMem.rotaEmployeeId,
      companyStaffId: joinedCompanyStaffId,
      assignedBranch: joinedAssignedBranch,
      authorizedBranches: joinedAuthorizedBranches,
    });

    res.json({
      success: true,
      message:
        membershipStatus === 'ACTIVE'
          ? `Already active in ${teamName}.`
          : `Join request submitted to ${teamName}! Pending team approval.`,
      team: {
        id: teamId,
        name: teamName,
        role: joinedRole,
        membershipStatus,
        membershipId: memberships[0]?.membershipId,
        rotaEmployeeId: memberships[0]?.rotaEmployeeId,
        companyStaffId: memberships[0]?.companyStaffId ?? null,
        joinedAt: new Date().toISOString(),
      },
      memberships,
    });
  } catch (err: any) {
    if (rawInviteToken) {
      respondInvitationFailure(res, err);
      return;
    }
    if (err instanceof InvitationAcceptanceError) {
      respondInvitationFailure(res, err);
      return;
    }
    if (err.message?.includes('hard limit')) {
      res.status(403).json({ error: err.message, code: 'SEAT_LIMIT_REACHED' });
      return;
    }
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.', code: 'DB_UNAVAILABLE' });
      return;
    }
    sendOfflinePendingResponse();
  }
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

  const pendingInvites = await findPendingInvitesByEmail(userEmail);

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
  let claimerMembership: { membershipId?: string | null; role: string; membershipStatus: string; assignedBranch: string | null; authorizedBranches: string[] | null } | null = null;
  try {
    const dbMem = await primaryPool.query<{
      membershipId: string;
      role: string;
      membershipStatus: string;
      assignedBranch: string | null;
      authorizedBranches: string[] | null;
    }>(
      `SELECT id as "membershipId", role, membership_status as "membershipStatus", assigned_branch as "assignedBranch", authorized_branches as "authorizedBranches"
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
  let targetShift: { id: string; teamId: string; status: string; branch: string | null; workplaceId: string | null; workplaceStatus: string | null; startTime: string; endTime: string; roleRequired: string; assignedUserId: string | null; userId: string | null } | null = null;
  try {
    const dbShift = await withTenantPgClient(cleanTeamId, (client) =>
      client.query(
        `SELECT s.id, s.team_id as "teamId", s.status, s.branch, s.workplace_id as "workplaceId",
                w.status as "workplaceStatus",
                s.start_time as "startTime", s.end_time as "endTime",
                s.role_required as "roleRequired", s.user_id as "userId"
         FROM shifts s
         LEFT JOIN workplaces w ON w.id = s.workplace_id AND w.team_id = s.team_id
         WHERE s.id = $1 AND s.team_id = $2
         LIMIT 1`,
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
        workplaceId: r.workplaceId ?? null,
        workplaceStatus: r.workplaceStatus ?? null,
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
        workplaceId: mem.workplaceId ?? null,
        workplaceStatus: null,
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
  if (targetShift.workplaceId && targetShift.workplaceStatus && String(targetShift.workplaceStatus).toUpperCase() !== 'ACTIVE') {
    res.status(409).json({ error: 'Cannot claim an open shift at an inactive workplace.', code: 'WORKPLACE_INACTIVE' });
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

  // 7) Atomic claim transaction: verify workplace active + conditional UPDATE ... RETURNING + activity + audit insert.
  let claimedRow: { id: string; startTime: string; endTime: string; branch: string | null; workplaceId: string | null } | null = null;
  try {
    claimedRow = await withTenantPgClient(cleanTeamId, async (client) => {
      const lockCheck = await client.query<{ workplace_id: string | null; workplace_status: string | null }>(
        `SELECT s.workplace_id, w.status AS workplace_status
         FROM shifts s
         LEFT JOIN workplaces w ON w.id = s.workplace_id AND w.team_id = s.team_id
         WHERE s.id = $1 AND s.team_id = $2
         FOR UPDATE OF s`,
        [shiftId, cleanTeamId]
      );
      if (
        lockCheck.rows[0]?.workplace_id &&
        String(lockCheck.rows[0]?.workplace_status || '').toUpperCase() !== 'ACTIVE'
      ) {
        throw new WorkplaceServiceError(409, 'WORKPLACE_INACTIVE', 'Cannot claim an open shift at an inactive workplace.');
      }

      const upd = await client.query(
        `UPDATE shifts
         SET user_id = $1, status = 'PUBLISHED', updated_at = NOW()
         WHERE id = $2 AND team_id = $3 AND status = 'OPEN' AND user_id IS NULL
         RETURNING id, start_time as "startTime", end_time as "endTime", branch, workplace_id as "workplaceId"`,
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
          JSON.stringify({
            message: `${claimerName} picked up an open shift`,
            shiftId,
            ...(upd.rows[0].branch ? { branch: upd.rows[0].branch } : {}),
            ...(upd.rows[0].workplaceId ? { workplaceId: upd.rows[0].workplaceId } : {}),
          }),
        ]
      );
      await recordAuditEvent(client, {
        teamId: cleanTeamId,
        eventType: 'SHIFT_CLAIMED',
        visibility: 'PERSONAL_AND_ADMIN',
        actorUserId: userId,
        actorMembershipId: claimerMembership?.membershipId ?? null,
        actorRole: claimerMembership?.role ?? req.user!.role,
        subjectUserId: userId,
        subjectMembershipId: claimerMembership?.membershipId ?? null,
        workplaceId: upd.rows[0].workplaceId ?? null,
        workplaceName: upd.rows[0].branch ?? null,
        shiftId,
        resourceType: 'shift',
        resourceId: shiftId,
        outcome: 'SUCCESS',
        before: { status: 'OPEN', userId: null },
        after: {
          status: 'PUBLISHED',
          userId,
          startTime: new Date(upd.rows[0].startTime).toISOString(),
          endTime: new Date(upd.rows[0].endTime).toISOString(),
          branch: upd.rows[0].branch ?? null,
          workplaceId: upd.rows[0].workplaceId ?? null,
        },
        correlationId: (req.headers['x-correlation-id'] as string) || null,
        requestId: (req as any).requestId || null,
        idempotencyKey: `shift_claimed:${shiftId}:${userId}`,
      });
      return {
        id: upd.rows[0].id,
        startTime: new Date(upd.rows[0].startTime).toISOString(),
        endTime: new Date(upd.rows[0].endTime).toISOString(),
        branch: upd.rows[0].branch ?? null,
        workplaceId: upd.rows[0].workplaceId ?? null,
      };
    });
    await markUserWrite(userId);
  } catch (err: any) {
    if (err instanceof WorkplaceServiceError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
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
app.get('/api/teams/:teamId/billing/summary', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER'], requiredPermissions: ['ORG.OWNERSHIP.MANAGE'] }), async (req: Request, res: Response): Promise<void> => {
  const teamId = req.params.teamId;
  // Fail closed: never fabricate entitlement/seat data from in-memory state.
  try {
    const teamRes = await primaryPool.query(
      'SELECT plan, seats_limit, subscription_status, trial_starts_at, trial_ends_at FROM teams WHERE id = $1',
      [teamId]
    );
    if (!teamRes.rowCount || teamRes.rowCount === 0) {
      res.status(404).json({ error: 'Team not found' });
      return;
    }
    const countRes = await primaryPool.query(
      `SELECT
        COUNT(*) FILTER (WHERE membership_status = 'ACTIVE')::int as active,
        COUNT(*) FILTER (WHERE membership_status = 'PENDING')::int as pending
       FROM team_memberships WHERE team_id = $1`,
      [teamId]
    );

    const t = teamRes.rows[0];
    const trialEndsAt = t.trial_ends_at ? new Date(t.trial_ends_at) : null;
    const effectiveStatus = (t.subscription_status === 'TRIALING' && !trialEndsAt
      ? 'EXPIRED'
      : t.subscription_status) as SubscriptionStatus;
    const trialEval = evaluateTrialStatus(effectiveStatus, trialEndsAt ?? new Date(0));

    res.json({
      plan: t.plan,
      seatsLimit: t.seats_limit,
      activeSeats: countRes.rows[0].active,
      pendingSeats: countRes.rows[0].pending,
      subscriptionStatus: trialEval.isReadOnlyLocked ? 'EXPIRED' : effectiveStatus,
      trialEndsAt: trialEndsAt ? trialEndsAt.toISOString() : null,
      ...trialEval,
      plans: PLANS,
    });
  } catch (err: any) {
    res.status(503).json({ error: 'Billing data unavailable', message: err.message });
  }
});

// Legacy compatibility route is DISABLED. Plan and seat reductions must be
// scheduled for the end of the billing cycle with a transactional seat-capacity
// recheck; no such mechanism exists yet. This route is retained only so that
// existing clients/tests receive a stable error instead of a 404. It never
// changes plan, seats, subscription status, memberships, or billing_cycle_anchor.
app.post('/api/teams/:teamId/billing/activate', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER'], requiredPermissions: ['ORG.OWNERSHIP.MANAGE'] }), async (req: Request, res: Response): Promise<void> => {
  if (!requireVerifiedEmailForAction(req, res)) {
    return;
  }
  res.status(410).json({
    error: 'Billing changes require the scheduled billing flow. This legacy endpoint is disabled.',
    code: 'BILLING_CHANGE_REQUIRES_SCHEDULED_FLOW',
  });
});

// -------------------------------------------------------------------
// TIME CLOCK, BREAKS & TIMESHEETS
// -------------------------------------------------------------------
app.get('/api/teams/:teamId/time-entries', authenticate, enforceTenantIsolation, requireOrgAccess(), async (req: Request, res: Response): Promise<void> => {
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

app.post('/api/teams/:teamId/time-entries/clock-in', authenticate, enforceTenantIsolation, requireOrgAccess(), async (req: Request, res: Response): Promise<void> => {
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

app.post('/api/teams/:teamId/time-entries/:entryId/approve', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER','MANAGER'], requiredPermissions: ['ATTENDANCE.MANAGE'] }), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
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

app.post('/api/teams/:teamId/time-entries/break', authenticate, enforceTenantIsolation, requireOrgAccess(), async (req: Request, res: Response): Promise<void> => {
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

app.post('/api/teams/:teamId/time-entries/clock-out', authenticate, enforceTenantIsolation, requireOrgAccess(), async (req: Request, res: Response): Promise<void> => {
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
  requireOrgAccess,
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
  requireOrgAccess,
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

registerWorkplaceRoutes(app, {
  authenticate,
  enforceTenantIsolation,
  requireActiveWorkspace,
  requireOrgAccess,
  markUserWrite,
});

registerReconciliationRoutes(app, {
  authenticate,
  enforceTenantIsolation,
  requireActiveWorkspace,
  requireOrgAccess,
  markUserWrite,
});

registerAuditRoutes(app, {
  authenticate,
  enforceTenantIsolation,
  requireActiveWorkspace,
  requireOrgAccess,
  markUserWrite,
});

// -------------------------------------------------------------------
// CUSTOM ORG DEPARTMENTS & USER SETTINGS
// -------------------------------------------------------------------
app.get('/api/teams/:teamId/departments', authenticate, enforceTenantIsolation, requireOrgAccess(), async (req: Request, res: Response): Promise<void> => {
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

app.post('/api/teams/:teamId/departments', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER'] }), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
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
    await withTenantPgClient(teamId, async (client) => {
      const actorAuth = await authorizeActorMutationInTx(client, teamId, req.user!.id, {
        allowedRoles: ['OWNER'],
      });
      if (!actorAuth.ok) {
        throw Object.assign(new Error('AUTHZ_FAIL'), { authz: actorAuth });
      }
      await client.query(
        `INSERT INTO departments (id, team_id, name, category, sort_order, location_label)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [newDept.id, teamId, newDept.name, newDept.category, newDept.sortOrder, newDept.locationLabel]
      );
    });
    await markUserWrite(req.user!.id);
  } catch (err: any) {
    if (err?.message === 'AUTHZ_FAIL' && err?.authz) {
      res.status(err.authz.status).json(err.authz.body);
      return;
    }
    if (!isInMemoryFallbackAllowed()) {
      res.status(503).json({ error: 'Database unavailable.' });
      return;
    }
  }
  inMemoryDeptsByTeam.set(teamId, [...existing, newDept]);
  res.status(201).json({ success: true, department: newDept });
});

app.post('/api/teams/:teamId/departments/batch', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER'] }), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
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
    const dbExisting = await withTenantPgClient(teamId, async (client) => {
      const actorAuth = await authorizeActorMutationInTx(client, teamId, req.user!.id, {
        allowedRoles: ['OWNER'],
      });
      if (!actorAuth.ok) {
        throw Object.assign(new Error('AUTHZ_FAIL'), { authz: actorAuth });
      }
      const resExisting = await client.query(
        `SELECT name, category FROM departments WHERE team_id = $1`,
        [teamId]
      );
      return resExisting.rows || [];
    });
    for (const d of dbExisting) {
      existingSet.add(`${String(d.category || 'Departments').toLowerCase()}::${String(d.name || '').toLowerCase()}`);
    }
  } catch (err: any) {
    if (err?.message === 'AUTHZ_FAIL' && err?.authz) {
      res.status(err.authz.status).json(err.authz.body);
      return;
    }
    // Preserve best-effort dedupe behavior when DB read unavailable in fallback mode.
  }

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
      await withTenantPgClient(teamId, async (client) => {
        const actorAuth = await authorizeActorMutationInTx(client, teamId, req.user!.id, {
          allowedRoles: ['OWNER'],
        });
        if (!actorAuth.ok) {
          throw Object.assign(new Error('AUTHZ_FAIL'), { authz: actorAuth });
        }
        for (const item of created) {
          await client.query(
            `INSERT INTO departments (id, team_id, name, category, sort_order, location_label)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [item.id, teamId, item.name, item.category, item.sortOrder, null]
          );
        }
      });
      await markUserWrite(req.user!.id);
    } catch (err: any) {
      if (err?.message === 'AUTHZ_FAIL' && err?.authz) {
        res.status(err.authz.status).json(err.authz.body);
        return;
      }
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
app.patch('/api/teams/:teamId/departments/:deptId', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER'] }), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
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
      const actorAuth = await authorizeActorMutationInTx(client, teamId, req.user!.id, {
        allowedRoles: ['OWNER'],
      });
      if (!actorAuth.ok) {
        throw Object.assign(new Error('AUTHZ_FAIL'), { authz: actorAuth });
      }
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
    if (err?.message === 'AUTHZ_FAIL' && err?.authz) {
      res.status(err.authz.status).json(err.authz.body);
      return;
    }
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
app.delete('/api/teams/:teamId/departments/:deptId', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER'] }), requireActiveWorkspace, async (req: Request, res: Response): Promise<void> => {
  const { teamId, deptId } = req.params;

  try {
    const delOutcome = await withTenantPgClient(teamId, async (client) => {
      const actorAuth = await authorizeActorMutationInTx(client, teamId, req.user!.id, {
        allowedRoles: ['OWNER'],
      });
      if (!actorAuth.ok) {
        throw Object.assign(new Error('AUTHZ_FAIL'), { authz: actorAuth });
      }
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
  } catch (err: any) {
    if (err?.message === 'AUTHZ_FAIL' && err?.authz) {
      res.status(err.authz.status).json(err.authz.body);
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

app.post('/api/teams/:teamId/billing/proration-preview', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER'], requiredPermissions: ['ORG.OWNERSHIP.MANAGE'] }), async (req: Request, res: Response): Promise<void> => {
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

// Paystack webhook retired. Flutterwave is the sole intended active provider.
// Historical Paystack ledger entries, references and processed_webhooks rows are preserved.
// Shard Routing Endpoint
app.get('/api/teams/:teamId/shard-info', authenticate, enforceTenantIsolation, requireOrgAccess({ allowedRoles: ['OWNER', 'MANAGER'] }), (req: Request, res: Response): void => {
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
    if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
      startAuditExportWorkerLoop(primaryPool);
    }
  });
}

if (process.env.NODE_ENV !== 'test') {
  void startServer();
}
