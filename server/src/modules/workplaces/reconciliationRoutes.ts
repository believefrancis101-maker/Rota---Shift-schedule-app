import type { Express, Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import { withTenantPgClient } from '../../config/db.js';
import {
  assertOwnerAndBindActorInTx,
  listLegacyCandidates,
  listLegacyQuarantineItems,
  listLegacyRemediationAudit,
  listLegacyScanRuns,
  reviewOrAssignCandidate,
  reviewOrInvalidateQuarantineItem,
  runLegacyWorkplaceScan,
} from './reconciliationService.js';
import { WorkplaceServiceError } from './workplaceService.js';

export interface ReconciliationRoutesDeps {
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

const triggerScanSchema = z.object({
  force: z.boolean().optional(),
  notes: z.string().max(1000).optional(),
});

const patchCandidateSchema = z.object({
  action: z.string().min(1),
  workplaceId: z.string().min(1).max(36).optional(),
  reviewNote: z.string().max(1000).optional(),
  invalidationReason: z.string().max(1000).optional(),
  isBlocking: z.boolean().optional(),
  status: z.string().optional(),
});

const patchQuarantineSchema = z.object({
  action: z.string().min(1),
  reviewNote: z.string().max(1000).optional(),
  invalidationReason: z.string().max(1000).optional(),
  blocksCutover: z.boolean().optional(),
  blocksManagerAuthority: z.boolean().optional(),
  status: z.string().optional(),
});

function handleReconciliationError(res: Response, err: unknown): void {
  if (err instanceof WorkplaceServiceError) {
    res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }
  const pgCode = typeof err === 'object' && err !== null ? (err as any).code : undefined;
  if (pgCode === '23505') {
    res.status(409).json({
      error: (err as Error)?.message || 'Conflicting legacy reconciliation state.',
      code: 'RECONCILIATION_CONFLICT',
    });
    return;
  }
  if (pgCode === '23514' || pgCode === '23503') {
    res.status(409).json({
      error: (err as Error)?.message || 'Reconciliation constraint rejected the operation.',
      code: 'RECONCILIATION_CONSTRAINT_VIOLATION',
    });
    return;
  }
  res.status(503).json({ error: 'Database unavailable.', code: 'DB_UNAVAILABLE' });
}

/**
 * Mount the seven Owner-only Stage 3.2.2 legacy workplace reconciliation endpoints.
 * Pure migration 015 M2b evidence/review semantics: no final approval/cutover or legacy mutation.
 */
export function registerReconciliationRoutes(app: Express, deps: ReconciliationRoutesDeps): void {
  const { authenticate, enforceTenantIsolation, requireActiveWorkspace, requireOrgAccess, markUserWrite } = deps;
  const ownerGuard = requireOrgAccess({ allowedRoles: ['OWNER'] });
  const base = '/api/teams/:teamId/workplaces/legacy-reconciliation';

  // 1. Trigger legacy workplace scan run
  app.post(
    `${base}/scans`,
    authenticate,
    enforceTenantIsolation,
    ownerGuard,
    requireActiveWorkspace,
    async (req: Request, res: Response): Promise<void> => {
      const parse = triggerScanSchema.safeParse(req.body ?? {});
      if (!parse.success) {
        res.status(400).json({ error: 'Invalid scan request payload.', code: 'INVALID_INPUT' });
        return;
      }

      const teamId = req.params.teamId;
      const actorId = req.user!.id;

      try {
        const result = await runLegacyWorkplaceScan(teamId, actorId, {
          force: parse.data.force,
          notes: parse.data.notes,
        });
        await markUserWrite(actorId).catch(() => {});
        res.status(result.reused ? 200 : 201).json(result);
      } catch (err) {
        handleReconciliationError(res, err);
      }
    }
  );

  // 2. List scan runs & readiness summary
  app.get(
    `${base}/scans`,
    authenticate,
    enforceTenantIsolation,
    ownerGuard,
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      try {
        const result = await withTenantPgClient(teamId, (client) => listLegacyScanRuns(client, teamId));
        res.json(result);
      } catch (err) {
        handleReconciliationError(res, err);
      }
    }
  );

  // 3. List mapping candidates
  app.get(
    `${base}/candidates`,
    authenticate,
    enforceTenantIsolation,
    ownerGuard,
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const status = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : undefined;
      const sourceTable = typeof req.query.sourceTable === 'string' ? req.query.sourceTable.trim() : undefined;
      const confidence = typeof req.query.confidence === 'string' ? req.query.confidence.trim().toUpperCase() : undefined;
      const scanRunId = typeof req.query.scanRunId === 'string' ? req.query.scanRunId.trim() : undefined;

      try {
        const candidates = await withTenantPgClient(teamId, (client) =>
          listLegacyCandidates(client, teamId, { status, sourceTable, confidence, scanRunId })
        );
        res.json({ candidates });
      } catch (err) {
        handleReconciliationError(res, err);
      }
    }
  );

  // 4. Review or manually assign a mapping candidate (015 M2b states only)
  app.patch(
    `${base}/candidates/:candidateId`,
    authenticate,
    enforceTenantIsolation,
    ownerGuard,
    requireActiveWorkspace,
    async (req: Request, res: Response): Promise<void> => {
      const parse = patchCandidateSchema.safeParse(req.body);
      if (!parse.success) {
        res.status(400).json({ error: 'Invalid candidate update payload.', code: 'INVALID_INPUT' });
        return;
      }
      if (parse.data.isBlocking === false) {
        res.status(400).json({
          error: 'Clearing is_blocking is not supported in migration 015 M2b.',
          code: 'UNSUPPORTED_M2B_TRANSITION',
        });
        return;
      }
      if (parse.data.status !== undefined) {
        res.status(400).json({
          error: 'Use explicit action (REVIEW, PROPOSE_WORKPLACE, INVALIDATE) rather than direct status.',
          code: 'UNSUPPORTED_M2B_TRANSITION',
        });
        return;
      }
      const action = parse.data.action.trim().toUpperCase();
      if (action !== 'REVIEW' && action !== 'PROPOSE_WORKPLACE' && action !== 'INVALIDATE') {
        res.status(400).json({
          error: `Action "${action}" is not supported under migration 015 M2b.`,
          code: 'UNSUPPORTED_M2B_TRANSITION',
        });
        return;
      }

      const { teamId, candidateId } = req.params;
      const actorId = req.user!.id;

      try {
        const candidate = await withTenantPgClient(teamId, async (client) => {
          await assertOwnerAndBindActorInTx(client, teamId, actorId);
          return reviewOrAssignCandidate(client, teamId, candidateId, actorId, {
            action,
            workplaceId: parse.data.workplaceId,
            reviewNote: parse.data.reviewNote,
            invalidationReason: parse.data.invalidationReason,
          });
        });
        await markUserWrite(actorId).catch(() => {});
        res.json({ candidate });
      } catch (err) {
        handleReconciliationError(res, err);
      }
    }
  );

  // 5. List quarantine items
  app.get(
    `${base}/quarantine`,
    authenticate,
    enforceTenantIsolation,
    ownerGuard,
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const status = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : undefined;
      const reasonCode = typeof req.query.reasonCode === 'string' ? req.query.reasonCode.trim().toUpperCase() : undefined;
      const sourceTable = typeof req.query.sourceTable === 'string' ? req.query.sourceTable.trim() : undefined;

      try {
        const quarantineItems = await withTenantPgClient(teamId, (client) =>
          listLegacyQuarantineItems(client, teamId, { status, reasonCode, sourceTable })
        );
        res.json({ quarantineItems });
      } catch (err) {
        handleReconciliationError(res, err);
      }
    }
  );

  // 6. Review or invalidate a quarantine item (015 M2b states only)
  app.patch(
    `${base}/quarantine/:quarantineId`,
    authenticate,
    enforceTenantIsolation,
    ownerGuard,
    requireActiveWorkspace,
    async (req: Request, res: Response): Promise<void> => {
      const parse = patchQuarantineSchema.safeParse(req.body);
      if (!parse.success) {
        res.status(400).json({ error: 'Invalid quarantine update payload.', code: 'INVALID_INPUT' });
        return;
      }
      if (parse.data.blocksCutover === false || parse.data.blocksManagerAuthority === false) {
        res.status(400).json({
          error: 'Clearing blocking flags is not supported in migration 015 M2b.',
          code: 'UNSUPPORTED_M2B_TRANSITION',
        });
        return;
      }
      if (parse.data.status !== undefined) {
        res.status(400).json({
          error: 'Use explicit action (REVIEW, INVALIDATE) rather than direct status.',
          code: 'UNSUPPORTED_M2B_TRANSITION',
        });
        return;
      }
      const action = parse.data.action.trim().toUpperCase();
      if (action !== 'REVIEW' && action !== 'INVALIDATE') {
        res.status(400).json({
          error: `Action "${action}" is not supported under migration 015 M2b.`,
          code: 'UNSUPPORTED_M2B_TRANSITION',
        });
        return;
      }

      const { teamId, quarantineId } = req.params;
      const actorId = req.user!.id;

      try {
        const quarantineItem = await withTenantPgClient(teamId, async (client) => {
          await assertOwnerAndBindActorInTx(client, teamId, actorId);
          return reviewOrInvalidateQuarantineItem(client, teamId, quarantineId, actorId, {
            action,
            reviewNote: parse.data.reviewNote,
            invalidationReason: parse.data.invalidationReason,
          });
        });
        await markUserWrite(actorId).catch(() => {});
        res.json({ quarantineItem });
      } catch (err) {
        handleReconciliationError(res, err);
      }
    }
  );

  // 7. Read-only remediation audit listing
  app.get(
    `${base}/audit`,
    authenticate,
    enforceTenantIsolation,
    ownerGuard,
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const candidateId = typeof req.query.candidateId === 'string' ? req.query.candidateId.trim() : undefined;
      const quarantineId = typeof req.query.quarantineId === 'string' ? req.query.quarantineId.trim() : undefined;
      const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;

      try {
        const audit = await withTenantPgClient(teamId, (client) =>
          listLegacyRemediationAudit(client, teamId, {
            candidateId,
            quarantineId,
            limit: Number.isFinite(limit) ? limit : undefined,
          })
        );
        res.json({ audit });
      } catch (err) {
        handleReconciliationError(res, err);
      }
    }
  );
}
