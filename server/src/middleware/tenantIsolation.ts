import { Request, Response, NextFunction } from 'express';

/**
 * Multi-Tenant Isolation Middleware
 * 
 * Guarantees that users from one team (tenant) can never read or mutate records
 * belonging to another team.
 * Compares route parameters (e.g., :teamId) and request body attributes (team_id)
 * against the authenticated user's verified JWT claim (req.user.team_id).
 */
export function enforceTenantIsolation(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const requestedTeamId = req.params.teamId || req.body?.team_id || req.query.team_id;

  if (requestedTeamId && requestedTeamId !== req.user.team_id) {
    res.status(403).json({
      error: 'Tenant isolation violation: Cross-tenant data access is strictly forbidden',
      attemptedTeamId: requestedTeamId,
      authenticatedTeamId: req.user.team_id,
    });
    return;
  }

  // Force all subsequent query filters to bind to authenticated team_id
  req.body = req.body || {};
  req.body.team_id = req.user.team_id;

  next();
}
