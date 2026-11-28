import { describe, it, expect, vi } from 'vitest';
import crypto from 'crypto';
import {
  hashPassword,
  verifyPassword,
  createMagicLink,
  createTeamInvite,
  createPasswordResetToken
} from '../src/modules/auth/authService';
import {
  verifyGoogleIdToken,
  handleGoogleSignIn
} from '../src/modules/auth/google';
import {
  generateAccessToken,
  verifyAccessToken,
  issueRefreshToken,
  rotateRefreshToken,
  logoutAllDevices,
  ACCESS_TOKEN_EXPIRY,
  TokenUserPayload
} from '../src/modules/auth/tokens';

describe('Requirement 3: Authentication & Token Security Unit Tests', () => {

  // -------------------------------------------------------------
  // Test 1: Email and Password Hashing & Verification
  // -------------------------------------------------------------
  it('Req 3.1: Should hash passwords with PBKDF2 salt and verify cryptographically', () => {
    const rawPassword = 'SuperSecretHospitalPassword2026!';
    const hashedPassword = hashPassword(rawPassword);

    expect(hashedPassword).toContain(':');
    expect(verifyPassword(rawPassword, hashedPassword)).toBe(true);
    expect(verifyPassword('WrongPassword123', hashedPassword)).toBe(false);
  });

  // -------------------------------------------------------------
  // Test 2: Magic Link Sign-In (Single-Use, 15m Expiration)
  // -------------------------------------------------------------
  it('Req 3.2: Should generate single-use magic link with 15m expiration and deep link URL', () => {
    const email = 'doctor.sarah@hospital.org';
    const magicLink = createMagicLink(email);

    expect(magicLink.rawToken).toBeDefined();
    expect(magicLink.tokenHash).toHaveLength(64); // SHA-256
    expect(magicLink.magicUrl).toContain('rota://auth/magic-link?token=');
    expect(magicLink.magicUrl).toContain(encodeURIComponent(email));

    const durationMinutes = (magicLink.expiresAt.getTime() - Date.now()) / (1000 * 60);
    expect(Math.round(durationMinutes)).toBe(15);
  });

  // -------------------------------------------------------------
  // Test 3: Short-Lived Access Tokens (15 Minutes)
  // -------------------------------------------------------------
  it('Req 3.3: Access tokens must be short-lived (15 minutes) with user claims', () => {
    expect(ACCESS_TOKEN_EXPIRY).toBe('15m');

    const payload: TokenUserPayload = {
      userId: 'usr-nurse-1',
      teamId: 'team-clinic-a',
      email: 'nurse1@clinic.com',
      role: 'STAFF',
    };

    const token = generateAccessToken(payload);
    const decoded = verifyAccessToken(token);

    expect(decoded.userId).toBe(payload.userId);
    expect(decoded.teamId).toBe(payload.teamId);
    expect(decoded.role).toBe(payload.role);
  });

  // -------------------------------------------------------------
  // Test 4: Refresh Token Rotation (RTR) on Use
  // -------------------------------------------------------------
  it('Req 3.4: Should rotate refresh token on valid use and return new tokens in same family', async () => {
    const storedTokens: any[] = [];
    const mockDb: any = {
      query: vi.fn(async (sql: string, params: any[]) => {
        if (sql.includes('INSERT INTO refresh_tokens')) {
          storedTokens.push({
            id: params[0],
            user_id: params[1],
            family_id: params[2],
            token_hash: params[3],
            is_revoked: false,
            expires_at: params[4],
          });
          return { rowCount: 1 };
        }
        if (sql.includes('SELECT rt.id')) {
          const found = storedTokens.find((t) => t.token_hash === params[0]);
          return {
            rowCount: found ? 1 : 0,
            rows: found
              ? [{ ...found, team_id: 'team-1', email: 'test@example.com', role: 'STAFF' }]
              : [],
          };
        }
        if (sql.includes('UPDATE refresh_tokens SET is_revoked = TRUE WHERE id = $1')) {
          const found = storedTokens.find((t) => t.id === params[0]);
          if (found) found.is_revoked = true;
          return { rowCount: 1 };
        }
        return { rowCount: 0, rows: [] };
      }),
    };

    // 1. Issue initial refresh token
    const initial = await issueRefreshToken(mockDb, 'usr-test-1');
    expect(initial.familyId).toBeDefined();

    // 2. Rotate it
    const rotated = await rotateRefreshToken(mockDb, initial.rawRefreshToken);
    expect(rotated.newAccessToken).toBeDefined();
    expect(rotated.newRefreshToken).not.toBe(initial.rawRefreshToken);

    // Verify first token was marked revoked
    expect(storedTokens[0].is_revoked).toBe(true);
    // Verify second token was issued in the same family
    expect(storedTokens[1].family_id).toBe(initial.familyId);
    expect(storedTokens[1].is_revoked).toBe(false);
  });

  // -------------------------------------------------------------
  // Test 5: Refresh Token Theft Detection (Family Revocation)
  // -------------------------------------------------------------
  it('Req 3.5: Replay of an already-used refresh token MUST trigger Family Revocation (theft detection)', async () => {
    const familyId = 'family-alpha-99';
    const storedTokens = [
      {
        id: 'tok-1',
        user_id: 'usr-victim',
        family_id: familyId,
        token_hash: crypto.createHash('sha256').update('stolen_raw_token').digest('hex'),
        is_revoked: true, // ALREADY REVOKED!
        expires_at: new Date(Date.now() + 1000000),
      },
      {
        id: 'tok-2',
        user_id: 'usr-victim',
        family_id: familyId,
        token_hash: 'hash-of-active-legitimate-token',
        is_revoked: false,
        expires_at: new Date(Date.now() + 1000000),
      },
    ];

    let entireFamilyRevoked = false;

    const mockDb: any = {
      query: vi.fn(async (sql: string, params: any[]) => {
        if (sql.includes('SELECT rt.id')) {
          const found = storedTokens.find((t) => t.token_hash === params[0]);
          return {
            rowCount: found ? 1 : 0,
            rows: found
              ? [{ ...found, team_id: 'team-1', email: 'victim@hospital.org', role: 'STAFF' }]
              : [],
          };
        }
        if (sql.includes('UPDATE refresh_tokens SET is_revoked = TRUE WHERE family_id = $1')) {
          entireFamilyRevoked = true;
          storedTokens.forEach((t) => (t.is_revoked = true));
          return { rowCount: storedTokens.length };
        }
        return { rowCount: 0, rows: [] };
      }),
    };

    // Attacker attempts to replay 'stolen_raw_token'
    await expect(rotateRefreshToken(mockDb, 'stolen_raw_token')).rejects.toThrow(
      'Stolen token detected: All sessions in family have been revoked. Please log in again.'
    );

    // Entire family must now be revoked
    expect(entireFamilyRevoked).toBe(true);
    expect(storedTokens.every((t) => t.is_revoked)).toBe(true);
  });

  // -------------------------------------------------------------
  // Test 6: Log Out of All Devices
  // -------------------------------------------------------------
  it('Req 3.6: Logout all devices must revoke all active refresh tokens for the user', async () => {
    const mockDb: any = {
      query: vi.fn(async (sql: string, params: any[]) => {
        expect(sql).toContain('UPDATE refresh_tokens SET is_revoked = TRUE WHERE user_id = $1');
        expect(params[0]).toBe('usr-multi-device');
        return { rowCount: 5 };
      }),
    };

    await logoutAllDevices(mockDb, 'usr-multi-device');
    expect(mockDb.query).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------
  // Test 7: Invite Flow with Deep Linking & Seat Limit Enforcement
  // -------------------------------------------------------------
  it('Req 3.7: Invite flow must generate deep link with optional prefill metadata and enforce seat limits', () => {
    // 1. Valid invite on Team plan with 10 of 40 seats used + prefilled colleague metadata
    const invite = createTeamInvite('team-cafe-1', 'barista@cafe.com', 'STAFF', 10, 'TEAM', {
      fullName: 'Ada Obi',
      skillArea: 'Head Barista',
      inviteCode: 'ROTA-CAFE01',
    });
    expect(invite.deepLink).toContain('rota://invite?token=');
    expect(invite.deepLink).toContain('teamId=team-cafe-1');
    expect(invite.deepLink).toContain('code=ROTA-CAFE01');
    expect(invite.email).toBe('barista@cafe.com');
    expect(invite.fullName).toBe('Ada Obi');
    expect(invite.skillArea).toBe('Head Barista');

    // 2. Hard limit rejection: Starter plan has fixed cap of 5 seats. Inviting 6th person must throw!
    expect(() => {
      createTeamInvite('team-starter-1', 'sixth.staff@clinic.com', 'STAFF', 5, 'STARTER');
    }).toThrow('Plan Starter has a hard limit of 5 seats.');
  });

  // -------------------------------------------------------------
  // Test 8: Password Reset with Single-Use Expiring Token
  // -------------------------------------------------------------
  it('Req 3.8: Password reset token must have 1-hour expiration and cryptographic hash', () => {
    const reset = createPasswordResetToken('usr-forgotten-pw');

    expect(reset.rawToken).toHaveLength(64);
    expect(reset.tokenHash).toHaveLength(64);

    const durationMinutes = (reset.expiresAt.getTime() - Date.now()) / (1000 * 60);
    expect(Math.round(durationMinutes)).toBe(60);
  });

  // -------------------------------------------------------------
  // Test 9: Google Sign-In (OAuth2 / OIDC Cryptographic Verification)
  // -------------------------------------------------------------
  it('Req 3.9: Google ID Token verification must validate claims and issue rotating session', async () => {
    // 1. Verify Google profile extraction
    const mockToken = 'mock_google_token_dr.tunde@hospital.org';
    const profile = await verifyGoogleIdToken(mockToken);

    expect(profile.email).toBe('dr.tunde@hospital.org');
    expect(profile.email_verified).toBe(true);
    expect(profile.sub).toContain('google_sub_');

    // 2. Mock DB to test handleGoogleSignIn account federation
    const mockDb: any = {
      query: vi.fn(async (sql: string, params: any[]) => {
        if (sql.includes('SELECT id, team_id, email, role FROM users')) {
          // New user
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes('INSERT INTO refresh_tokens')) {
          return { rowCount: 1 };
        }
        return { rowCount: 1, rows: [] };
      }),
    };

    const session = await handleGoogleSignIn(mockDb, profile);
    expect(session.accessToken).toBeDefined();
    expect(session.refreshToken).toBeDefined();
    expect(session.user.email).toBe('dr.tunde@hospital.org');
    expect(session.user.role).toBe('OWNER');
  });
});

