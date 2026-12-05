import type { Express, Request, RequestHandler, Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { withTenantPgClient } from '../../config/db.js';
import { authorizeActiveOrgMembership, toAuthorizationHttpFailure } from '../auth/authorization.js';
import {
  DEACTIVATION_SHIFT_DECISIONS,
  WorkplaceServiceError,
  activateTeamWorkplace,
  applyWorkplaceDeactivationReview,
  createTeamWorkplace,
  createWorkplaceDeactivationReview,
  getMemberWorkplaceRelationships,
  listScopedWorkplacesForActor,
  recordWorkplaceDeactivationShiftDecisions,
  renameTeamWorkplace,
  setMemberWorkplaceRelationships,
  type DeactivationShiftDecision,
  type WorkplaceStatus,
} from './workplaceService.js';

export interface WorkplaceRoutesDeps {
  authenticate: RequestHandler;
  enforceTenantIsolation: RequestHandler;
  requireActiveWorkspace: RequestHandler;
  requireOrgAccess: (opts?: {
    allowedRoles?: Array<'OWNER' | 'MANAGER' | 'STAFF'>;
    requiredPermissions?: string[];
    requiredAnyPermissions?: string[];
    requireManagerConfigured?: boolean;
  }) => RequestHandler;
  markUserWrite: (userId: string) => Promise<void>;
}

const createWorkplaceSchema = z.object({
  name: z.string(),
});

const patchWorkplaceSchema = z.object({
  name: z.string().optional(),
  status: z.string().optional(),
});

const createDeactivationReviewSchema = z.object({
  decisionNotes: z.string().max(2000).optional(),
});

const recordDecisionsSchema = z.object({
  decisions: z
    .array(
      z.object({
        shiftId: z.string().min(1).max(36),
        decision: z.enum(DEACTIVATION_SHIFT_DECISIONS as [DeactivationShiftDecision, ...DeactivationShiftDecision[]]),
        targetWorkplaceId: z.string().min(1).max(36).nullable().optional(),
        reason: z.string().max(1000).nullable().optional(),
      })
    )
    .min(1),
});

const applyReviewSchema = z.object({
  idempotencyKey: z.string().min(1).max(120),
});

const setMemberWorkplacesSchema = z.object({
  primaryWorkplaceId: z.string().min(1).max(36).nullable().optional(),
  additionalWorkplaceIds: z.array(z.string().min(1).max(36)).optional(),
  managerScopeWorkplaceIds: z.array(z.string().min(1).max(36)).optional(),
});

async function assertOwnerMutationInTx(client: PoolClient, teamId: string, userId: string): Promise<void> {
  // Lock caller's membership row inside transaction before mutating org workplaces.
  await client.query(`SELECT id FROM team_memberships WHERE team_id = $1 AND user_id = $2 FOR UPDATE`, [
    teamId,
    userId,
  ]);
  const authz = await authorizeActiveOrgMembership(client, teamId, userId, {
    allowedRoles: ['OWNER'],
  });
  if (!authz.ok) {
    const failure = toAuthorizationHttpFailure(authz);
    throw new WorkplaceServiceError(
      authz.status,
      String(failure.code || 'ROLE_FORBIDDEN'),
      String(failure.error || 'Owner access required.'),
      failure.details
    );
  }
}

function handleWorkplaceRouteError(res: Response, err: unknown): void {
  if (err instanceof WorkplaceServiceError) {
    res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }
  const pgCode = typeof err === 'object' && err !== null ? (err as any).code : undefined;
  if (pgCode === '23514' || pgCode === '23503') {
    res.status(409).json({
      error: (err as Error)?.message || 'Workplace integrity constraint rejected the change.',
      code: 'WORKPLACE_CONSTRAINT_VIOLATION',
    });
    return;
  }
  res.status(503).json({ error: 'Database unavailable.', code: 'DB_UNAVAILABLE' });
}

/**
 * Mount Owner-only Stage 3.2.1 workplace and membership_workplaces routes.
 * No DELETE route is exposed (PD-3.2-010); legacy branch fields remain preserved.
 */
export function registerWorkplaceRoutes(app: Express, deps: WorkplaceRoutesDeps): void {
  const { authenticate, enforceTenantIsolation, requireActiveWorkspace, requireOrgAccess, markUserWrite } = deps;
  const ownerGuard = requireOrgAccess({ allowedRoles: ['OWNER'] });

  const memberReadGuard = requireOrgAccess({ allowedRoles: ['OWNER', 'MANAGER', 'STAFF'] });

  app.get(
    '/api/teams/:teamId/workplaces',
    authenticate,
    enforceTenantIsolation,
    memberReadGuard,
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const orgScope = (req as any).orgScope;
      if (!orgScope) {
        res.status(403).json({ error: 'Organisation scope is required.', code: 'MEMBERSHIP_NOT_FOUND' });
        return;
      }
      const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : '';
      let statusFilter: WorkplaceStatus | undefined;
      if (rawStatus) {
        if (rawStatus !== 'ACTIVE' && rawStatus !== 'INACTIVE') {
          res.status(400).json({ error: 'Invalid status filter.', code: 'INVALID_STATUS_FILTER' });
          return;
        }
        statusFilter = rawStatus;
      }

      try {
        const result = await withTenantPgClient(teamId, (client) =>
          listScopedWorkplacesForActor(client, teamId, orgScope, { status: statusFilter })
        );
        res.json(result);
      } catch (err) {
        handleWorkplaceRouteError(res, err);
      }
    }
  );

  app.post(
    '/api/teams/:teamId/workplaces',
    authenticate,
    enforceTenantIsolation,
    ownerGuard,
    requireActiveWorkspace,
    async (req: Request, res: Response): Promise<void> => {
      const parse = createWorkplaceSchema.safeParse(req.body);
      if (!parse.success) {
        res.status(400).json({ error: 'Workplace name is required.', code: 'INVALID_INPUT' });
        return;
      }
      const teamId = req.params.teamId;
      const actorId = req.user!.id;

      try {
        const workplace = await withTenantPgClient(teamId, async (client) => {
          await assertOwnerMutationInTx(client, teamId, actorId);
          return createTeamWorkplace(client, teamId, actorId, parse.data.name);
        });
        await markUserWrite(actorId).catch(() => {});
        res.status(201).json({ workplace });
      } catch (err) {
        handleWorkplaceRouteError(res, err);
      }
    }
  );

  app.patch(
    '/api/teams/:teamId/workplaces/:workplaceId',
    authenticate,
    enforceTenantIsolation,
    ownerGuard,
    requireActiveWorkspace,
    async (req: Request, res: Response): Promise<void> => {
      const parse = patchWorkplaceSchema.safeParse(req.body);
      if (!parse.success) {
        res.status(400).json({ error: 'Invalid workplace update payload.', code: 'INVALID_INPUT' });
        return;
      }
      if (parse.data.status !== undefined) {
        const requestedStatus = parse.data.status.trim().toUpperCase();
        if (requestedStatus === 'INACTIVE') {
          res.status(400).json({
            error:
              'Workplace deactivation must use the deactivation review workflow so affected future shifts are explicitly reviewed.',
            code: 'DEACTIVATION_REVIEW_REQUIRED',
          });
          return;
        }
        res.status(400).json({
          error: 'Use the explicit /activate endpoint to reactivate a workplace.',
          code: 'USE_ACTIVATE_ENDPOINT',
        });
        return;
      }
      if (parse.data.name === undefined) {
        res.status(400).json({ error: 'Provide a workplace name to update.', code: 'INVALID_INPUT' });
        return;
      }

      const { teamId, workplaceId } = req.params;
      const actorId = req.user!.id;

      try {
        const workplace = await withTenantPgClient(teamId, async (client) => {
          await assertOwnerMutationInTx(client, teamId, actorId);
          return renameTeamWorkplace(client, teamId, workplaceId, actorId, parse.data.name);
        });
        await markUserWrite(actorId).catch(() => {});
        res.json({ workplace });
      } catch (err) {
        handleWorkplaceRouteError(res, err);
      }
    }
  );

  app.post(
    '/api/teams/:teamId/workplaces/:workplaceId/activate',
    authenticate,
    enforceTenantIsolation,
    ownerGuard,
    requireActiveWorkspace,
    async (req: Request, res: Response): Promise<void> => {
      const { teamId, workplaceId } = req.params;
      const actorId = req.user!.id;

      try {
        const outcome = await withTenantPgClient(teamId, async (client) => {
          await assertOwnerMutationInTx(client, teamId, actorId);
          return activateTeamWorkplace(client, teamId, workplaceId, actorId);
        });
        await markUserWrite(actorId).catch(() => {});
        res.json(outcome);
      } catch (err) {
        handleWorkplaceRouteError(res, err);
      }
    }
  );

  app.post(
    '/api/teams/:teamId/workplaces/:workplaceId/deactivation-reviews',
    authenticate,
    enforceTenantIsolation,
    ownerGuard,
    requireActiveWorkspace,
    async (req: Request, res: Response): Promise<void> => {
      const parse = createDeactivationReviewSchema.safeParse(req.body ?? {});
      if (!parse.success) {
        res.status(400).json({ error: 'Invalid deactivation review payload.', code: 'INVALID_INPUT' });
        return;
      }

      const { teamId, workplaceId } = req.params;
      const actorId = req.user!.id;

      try {
        const result = await withTenantPgClient(teamId, async (client) => {
          await assertOwnerMutationInTx(client, teamId, actorId);
          return createWorkplaceDeactivationReview(client, teamId, workplaceId, actorId, {
            decisionNotes: parse.data.decisionNotes,
          });
        });
        await markUserWrite(actorId).catch(() => {});
        res.status(201).json(result);
      } catch (err) {
        handleWorkplaceRouteError(res, err);
      }
    }
  );

  app.put(
    '/api/teams/:teamId/workplaces/:workplaceId/deactivation-reviews/:reviewId/decisions',
    authenticate,
    enforceTenantIsolation,
    ownerGuard,
    requireActiveWorkspace,
    async (req: Request, res: Response): Promise<void> => {
      const parse = recordDecisionsSchema.safeParse(req.body);
      if (!parse.success) {
        res.status(400).json({
          error: 'Valid per-shift deactivation decisions are required.',
          code: 'INVALID_INPUT',
        });
        return;
      }

      const { teamId, workplaceId, reviewId } = req.params;
      const actorId = req.user!.id;

      try {
        const result = await withTenantPgClient(teamId, async (client) => {
          await assertOwnerMutationInTx(client, teamId, actorId);
          return recordWorkplaceDeactivationShiftDecisions(
            client,
            teamId,
            workplaceId,
            reviewId,
            actorId,
            parse.data.decisions
          );
        });
        await markUserWrite(actorId).catch(() => {});
        res.json(result);
      } catch (err) {
        handleWorkplaceRouteError(res, err);
      }
    }
  );

  app.post(
    '/api/teams/:teamId/workplaces/:workplaceId/deactivation-reviews/:reviewId/apply',
    authenticate,
    enforceTenantIsolation,
    ownerGuard,
    requireActiveWorkspace,
    async (req: Request, res: Response): Promise<void> => {
      const parse = applyReviewSchema.safeParse(req.body);
      if (!parse.success) {
        res.status(400).json({ error: 'idempotencyKey is required to apply deactivation.', code: 'INVALID_INPUT' });
        return;
      }

      const { teamId, workplaceId, reviewId } = req.params;
      const actorId = req.user!.id;

      try {
        const result = await withTenantPgClient(teamId, async (client) => {
          await assertOwnerMutationInTx(client, teamId, actorId);
          return applyWorkplaceDeactivationReview(
            client,
            teamId,
            workplaceId,
            reviewId,
            actorId,
            parse.data.idempotencyKey
          );
        });
        await markUserWrite(actorId).catch(() => {});
        res.json(result);
      } catch (err) {
        handleWorkplaceRouteError(res, err);
      }
    }
  );

  app.get(
    '/api/teams/:teamId/members/:userId/workplaces',
    authenticate,
    enforceTenantIsolation,
    ownerGuard,
    async (req: Request, res: Response): Promise<void> => {
      const { teamId, userId } = req.params;
      try {
        const summary = await withTenantPgClient(teamId, (client) =>
          getMemberWorkplaceRelationships(client, teamId, userId)
        );
        res.json(summary);
      } catch (err) {
        handleWorkplaceRouteError(res, err);
      }
    }
  );

  app.put(
    '/api/teams/:teamId/members/:userId/workplaces',
    authenticate,
    enforceTenantIsolation,
    ownerGuard,
    requireActiveWorkspace,
    async (req: Request, res: Response): Promise<void> => {
      const parse = setMemberWorkplacesSchema.safeParse(req.body);
      if (!parse.success) {
        res.status(400).json({ error: 'Invalid member workplace assignment payload.', code: 'INVALID_INPUT' });
        return;
      }

      const { teamId, userId } = req.params;
      const actorId = req.user!.id;

      try {
        const summary = await withTenantPgClient(teamId, async (client) => {
          await assertOwnerMutationInTx(client, teamId, actorId);
          return setMemberWorkplaceRelationships(client, teamId, userId, actorId, parse.data);
        });
        await markUserWrite(actorId).catch(() => {});
        res.json(summary);
      } catch (err) {
        handleWorkplaceRouteError(res, err);
      }
    }
  );
}
