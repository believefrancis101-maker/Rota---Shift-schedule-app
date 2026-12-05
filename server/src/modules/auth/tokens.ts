import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import pg from 'pg';

const ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'dev_access_secret_super_secure_key_123';
const REFRESH_TOKEN_SECRET = process.env.REFRESH_TOKEN_SECRET || 'dev_refresh_secret_super_secure_key_456';

export const ACCESS_TOKEN_EXPIRY = '15m'; // 15 minutes short-lived
export const REFRESH_TOKEN_EXPIRY_DAYS = 7;

export interface TokenUserPayload {
  userId: string;
  teamId: string;
  email: string;
  role: 'OWNER' | 'MANAGER' | 'STAFF';
  secEpoch?: number;
}

/**
 * Generates short-lived access token
 */
export function generateAccessToken(payload: TokenUserPayload): string {
  return jwt.sign(payload, ACCESS_TOKEN_SECRET, { expiresIn: ACCESS_TOKEN_EXPIRY });
}

/**
 * Verifies access token
 */
export function verifyAccessToken(token: string): TokenUserPayload {
  return jwt.verify(token, ACCESS_TOKEN_SECRET) as TokenUserPayload;
}

/**
 * Issue new refresh token with Family ID for rotation and reuse detection.
 */
export async function issueRefreshToken(
  dbPool: pg.Pool,
  userId: string,
  familyId?: string
): Promise<{ rawRefreshToken: string; familyId: string }> {
  const currentFamilyId = familyId || crypto.randomUUID();
  const rawToken = `${crypto.randomUUID()}_${crypto.randomBytes(32).toString('hex')}`;
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + REFRESH_TOKEN_EXPIRY_DAYS);

  await dbPool.query(
    `INSERT INTO refresh_tokens (id, user_id, family_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [crypto.randomUUID(), userId, currentFamilyId, tokenHash, expiresAt]
  );

  return {
    rawRefreshToken: rawToken,
    familyId: currentFamilyId,
  };
}

/**
 * Rotates a refresh token.
 * CRUCIAL SECURITY PATTERN: Refresh Token Rotation & Theft Detection.
 * If a token has ALREADY been revoked or marked used, this signals token theft!
 * Immediately invalidate the ENTIRE token family and force a re-login.
 */
export async function rotateRefreshToken(
  dbPool: pg.Pool,
  rawToken: string
): Promise<{ newAccessToken: string; newRefreshToken: string; user: TokenUserPayload }> {
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

  const tokenRes = await dbPool.query(
    `SELECT rt.id, rt.user_id, rt.family_id, rt.is_revoked, rt.expires_at,
            u.team_id, u.email, u.role
     FROM refresh_tokens rt
     JOIN users u ON u.id = rt.user_id
     WHERE rt.token_hash = $1`,
    [tokenHash]
  );

  if (tokenRes.rowCount === 0) {
    throw new Error('Invalid refresh token');
  }

  const tokenRecord = tokenRes.rows[0];

  // THEFT DETECTION:
  // If token is already revoked, an attacker or compromised client re-sent an old token!
  if (tokenRecord.is_revoked) {
    // Invalidate entire family immediately
    await dbPool.query(
      'UPDATE refresh_tokens SET is_revoked = TRUE WHERE family_id = $1',
      [tokenRecord.family_id]
    );
    throw new Error('Stolen token detected: All sessions in family have been revoked. Please log in again.');
  }

  // Check expiration
  if (new Date() > new Date(tokenRecord.expires_at)) {
    throw new Error('Refresh token expired');
  }

  // Revoke current token
  await dbPool.query(
    'UPDATE refresh_tokens SET is_revoked = TRUE WHERE id = $1',
    [tokenRecord.id]
  );

  const activeMemRes = await dbPool.query<{ team_id: string; role: 'OWNER' | 'MANAGER' | 'STAFF' }>(
    `SELECT team_id, role
     FROM team_memberships
     WHERE user_id = $1 AND membership_status = 'ACTIVE'
     ORDER BY CASE WHEN team_id = $2 THEN 0 ELSE 1 END, joined_at DESC
     LIMIT 1`,
    [tokenRecord.user_id, tokenRecord.team_id || '']
  );
  const activeMem = activeMemRes.rows[0];

  // Issue new token in same family
  const { rawRefreshToken } = await issueRefreshToken(
    dbPool,
    tokenRecord.user_id,
    tokenRecord.family_id
  );

  const userPayload: TokenUserPayload = {
    userId: tokenRecord.user_id,
    teamId: activeMem?.team_id ?? '',
    email: tokenRecord.email,
    role: activeMem?.role ?? 'STAFF',
  };

  const newAccessToken = generateAccessToken(userPayload);

  return {
    newAccessToken,
    newRefreshToken: rawRefreshToken,
    user: userPayload,
  };
}

/**
 * Log out of all devices:
 * Invalidates every active refresh token for this user across all device families.
 */
export async function logoutAllDevices(dbPool: pg.Pool, userId: string): Promise<void> {
  await dbPool.query(
    'UPDATE refresh_tokens SET is_revoked = TRUE WHERE user_id = $1',
    [userId]
  );
}
