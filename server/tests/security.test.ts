import { describe, it, expect, vi } from 'vitest';
import { requireRole } from '../src/middleware/rbac';
import { enforceTenantIsolation } from '../src/middleware/tenantIsolation';
import { verifyPaystackSignature } from '../src/modules/billing/paystack';
import crypto from 'crypto';

// Helper to create mock Express req, res, next objects
function createMockContext(overrides: { user?: any; params?: any; body?: any; query?: any } = {}) {
  const req: any = {
    user: overrides.user,
    params: overrides.params || {},
    body: overrides.body || {},
    query: overrides.query || {},
  };

  const res: any = {
    statusCode: 200,
    body: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
  };

  const next = vi.fn();

  return { req, res, next };
}

describe('Task A Security & Access Control Unit Tests', () => {
  // -------------------------------------------------------------
  // Test 1: Staff user attempting to delete a shift
  // -------------------------------------------------------------
  it('Requirement 4.1: Must reject Staff user calling delete shift endpoint with 403 Forbidden', () => {
    const rbacGuard = requireRole(['OWNER', 'MANAGER']);
    const { req, res, next } = createMockContext({
      user: {
        id: 'staff-user-1',
        team_id: 'team-alpha',
        email: 'staff@example.com',
        role: 'STAFF',
      },
    });

    rbacGuard(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body.error).toContain('Forbidden: Insufficient permissions');
    expect(res.body.userRole).toBe('STAFF');
    expect(res.body.requiredRoles).toEqual(['OWNER', 'MANAGER']);
  });

  // -------------------------------------------------------------
  // Test 2: Manager/Owner user authorized to delete a shift
  // -------------------------------------------------------------
  it('Requirement 4.1b: Manager or Owner can successfully pass role check', () => {
    const rbacGuard = requireRole(['OWNER', 'MANAGER']);
    const { req, res, next } = createMockContext({
      user: {
        id: 'manager-user-1',
        team_id: 'team-alpha',
        email: 'manager@example.com',
        role: 'MANAGER',
      },
    });

    rbacGuard(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
  });

  // -------------------------------------------------------------
  // Test 3: Multi-tenant isolation violation
  // -------------------------------------------------------------
  it('Requirement 4.2: Must prevent one team from accessing another team data (Cross-tenant violation)', () => {
    const { req, res, next } = createMockContext({
      user: {
        id: 'owner-beta',
        team_id: 'team-beta',
        email: 'owner@beta.com',
        role: 'OWNER',
      },
      params: { teamId: 'team-alpha' }, // Attempting to access team-alpha!
    });

    enforceTenantIsolation(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body.error).toContain('Tenant isolation violation');
    expect(res.body.attemptedTeamId).toBe('team-alpha');
    expect(res.body.authenticatedTeamId).toBe('team-beta');
  });

  // -------------------------------------------------------------
  // Test 4: Paystack Webhook HMAC SHA512 Signature Verification
  // -------------------------------------------------------------
  it('Requirement 5: Should strictly verify Paystack webhook signature and reject tampered requests', () => {
    const secretKey = 'sk_test_mock_paystack_secret_key_12345';
    const payload = JSON.stringify({
      event: 'charge.success',
      data: { id: 1001, reference: 'REF_9999', amount: 5000 },
    });

    // Valid signature
    const validSignature = crypto.createHmac('sha512', secretKey).update(payload).digest('hex');
    expect(verifyPaystackSignature(payload, validSignature, secretKey)).toBe(true);

    // Tampered payload
    const tamperedPayload = JSON.stringify({
      event: 'charge.success',
      data: { id: 1001, reference: 'REF_9999', amount: 2000 }, // Changed amount!
    });
    expect(verifyPaystackSignature(tamperedPayload, validSignature, secretKey)).toBe(false);

    // Completely fake signature
    expect(verifyPaystackSignature(payload, 'deadbeef12345678', secretKey)).toBe(false);
  });
});
