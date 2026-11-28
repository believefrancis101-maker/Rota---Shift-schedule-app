import { Request, Response, NextFunction } from 'express';

export type UserRole = 'OWNER' | 'MANAGER' | 'STAFF';

export interface AuthenticatedUser {
  id: string;
  team_id: string;
  email: string;
  role: UserRole;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

/**
 * Role-Based Access Control (RBAC) Guard Middleware
 * 
 * Enforces that only authorized roles can invoke specific API endpoints.
 * Example: Staff members attempting to delete shifts or invite users are rejected with 403.
 */
export function requireRole(allowedRoles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      res.status(403).json({
        error: 'Forbidden: Insufficient permissions for this action',
        requiredRoles: allowedRoles,
        userRole: req.user.role,
      });
      return;
    }

    next();
  };
}
