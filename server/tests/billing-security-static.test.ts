import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/** Static, database-free verification of B1.3 billing authorization hardening. */
describe('billing route authorization (static)', () => {
  const source = fs.readFileSync(path.resolve(process.cwd(), 'src/index.ts'), 'utf8');
  const lines = source.split('\n');

  const billingRoutes = [
    "app.get('/api/teams/:teamId/billing/summary'",
    "app.post('/api/teams/:teamId/billing/activate'",
    "app.post('/api/teams/:teamId/billing/proration-preview'",
  ];

  it('all billing routes use DB-authoritative Owner authorization', () => {
    for (const route of billingRoutes) {
      const line = lines.find((l) => l.includes(route));
      expect(line, `missing route ${route}`).toBeDefined();
      expect(line).toContain("requireOrgAccess({ allowedRoles: ['OWNER'], requiredPermissions: ['ORG.OWNERSHIP.MANAGE'] })");
      expect(line).not.toContain('requireRole(');
    }
  });

  it('legacy activation endpoint fails closed without mutating billing state', () => {
    const start = source.indexOf("app.post('/api/teams/:teamId/billing/activate'");
    expect(start).toBeGreaterThan(-1);
    const handler = source.slice(start, start + 1200);
    expect(handler).toContain('res.status(410).json');
    expect(handler).toContain("code: 'BILLING_CHANGE_REQUIRES_SCHEDULED_FLOW'");
    expect(handler).not.toMatch(/UPDATE\s+teams/i);
    expect(handler).not.toMatch(/billing_cycle_anchor/i);
    expect(handler).not.toMatch(/INSERT\s+INTO\s+team_memberships/i);
  });

  it('Paystack active webhook route has not been reintroduced', () => {
    expect(source).not.toContain("app.post('/api/webhooks/paystack'");
    expect(source).not.toContain('verifyPaystackSignature');
    expect(source).not.toContain('processPaystackWebhook');
  });
});
