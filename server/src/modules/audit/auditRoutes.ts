import crypto from 'crypto';
import type { Express, Request, RequestHandler, Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { withTenantPgClient } from '../../config/db.js';
import {
  assertBranchAccess,
  authorizeActiveOrgMembership,
  canAccessBranch,
  normalizeBranchList,
  toAuthorizationHttpFailure,
  type WorkplaceScope,
} from '../auth/authorization.js';
import {
  AUDIT_OUTCOMES,
  AuditServiceError,
  listAdminAuditEvents,
  listMemberActivityHistoryForManager,
  listPersonalActivityHistory,
  recordAuditEvent,
  type AuditDatePreset,
  type AuditOutcome,
  type AuditQueryFilters,
} from './auditService.js';
import {
  createAuditExportJob,
  getAuditExportJob,
  listAuditExportJobs,
  readCompletedExportFile,
  type AuditExportFilters,
  type AuditExportScope,
} from './auditExportService.js';

export interface AuditRoutesDeps {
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

const DATE_PRESETS = new Set<AuditDatePreset>(['this_week', 'last_week', 'this_month', 'last_month']);

const scheduleAcknowledgeSchema = z.object({
  weekStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'weekStart must be YYYY-MM-DD'),
  scheduleVersion: z.string().min(1).max(120).optional(),
  workplaceId: z.string().min(1).max(36).optional(),
  workplaceName: z.string().min(1).max(120).optional(),
  note: z.string().max(500).optional(),
  idempotencyKey: z.string().min(1).max(120).optional(),
});

function parseAuditQueryFilters(req: Request): AuditQueryFilters {
  const from = typeof req.query.from === 'string' && req.query.from.trim() ? req.query.from.trim() : undefined;
  const to = typeof req.query.to === 'string' && req.query.to.trim() ? req.query.to.trim() : undefined;

  let preset: AuditDatePreset | undefined;
  if (typeof req.query.preset === 'string' && req.query.preset.trim()) {
    const raw = req.query.preset.trim().toLowerCase() as AuditDatePreset;
    if (!DATE_PRESETS.has(raw)) {
      throw new AuditServiceError(
        400,
        'INVALID_PRESET',
        'preset must be one of this_week, last_week, this_month, last_month.'
      );
    }
    preset = raw;
  }

  let types: string[] | undefined;
  if (Array.isArray(req.query.types)) {
    types = req.query.types.map((t) => String(t).trim()).filter(Boolean);
  } else if (typeof req.query.types === 'string' && req.query.types.trim()) {
    types = req.query.types
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
  }

  const workplaceId =
    typeof req.query.workplaceId === 'string' && req.query.workplaceId.trim()
      ? req.query.workplaceId.trim()
      : undefined;
  const workplaceName =
    typeof req.query.workplaceName === 'string' && req.query.workplaceName.trim()
      ? req.query.workplaceName.trim()
      : undefined;
  const shiftId =
    typeof req.query.shiftId === 'string' && req.query.shiftId.trim() ? req.query.shiftId.trim() : undefined;
  const cursor =
    typeof req.query.cursor === 'string' && req.query.cursor.trim() ? req.query.cursor.trim() : undefined;

  let outcome: AuditOutcome | undefined;
  if (typeof req.query.outcome === 'string' && req.query.outcome.trim()) {
    const raw = req.query.outcome.trim().toUpperCase() as AuditOutcome;
    if (!AUDIT_OUTCOMES.includes(raw)) {
      throw new AuditServiceError(400, 'INVALID_OUTCOME', 'Unsupported outcome filter.');
    }
    outcome = raw;
  }

  let limit: number | undefined;
  if (typeof req.query.limit === 'string' && req.query.limit.trim()) {
    const parsed = Number(req.query.limit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      throw new AuditServiceError(400, 'INVALID_LIMIT', 'limit must be an integer between 1 and 100.');
    }
    limit = parsed;
  }

  return { from, to, preset, types, workplaceId, workplaceName, shiftId, outcome, cursor, limit };
}

function handleAuditRouteError(res: Response, err: unknown): void {
  if (err instanceof AuditServiceError) {
    res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }
  const pgCode = typeof err === 'object' && err !== null ? (err as any).code : undefined;
  if (pgCode === '23503' || pgCode === '23514') {
    res.status(409).json({
      error: (err as Error)?.message || 'Audit integrity constraint rejected the request.',
      code: 'AUDIT_CONSTRAINT_VIOLATION',
    });
    return;
  }
  res.status(503).json({ error: 'Database unavailable.', code: 'DB_UNAVAILABLE' });
}

function buildScopedAckIdempotencyKey(userId: string, rawKey: string | undefined): string | null {
  const clean = rawKey?.trim();
  if (!clean) return null;
  const scoped = `schedule_ack:${userId}:${clean}`;
  if (scoped.length <= 120) return scoped;
  const hash = crypto.createHash('sha256').update(scoped, 'utf8').digest('hex');
  return `schedule_ack:${hash}`;
}

async function assertFiltersWithinScope(
  client: PoolClient,
  teamId: string,
  scope: WorkplaceScope,
  filters: AuditQueryFilters
): Promise<void> {
  if (scope.isOrgWide) return;
  if (filters.workplaceName) {
    const denial = assertBranchAccess(scope, filters.workplaceName, { resourceLabel: 'workplace filter' });
    if (denial) {
      throw new AuditServiceError(denial.status, denial.code, denial.error, denial.details);
    }
  }
  if (filters.workplaceId) {
    const wpRes = await client.query<{ name: string }>(
      `SELECT name FROM workplaces WHERE id = $1 AND team_id = $2 LIMIT 1`,
      [filters.workplaceId, teamId]
    );
    if ((wpRes.rowCount ?? 0) === 0 || !canAccessBranch(scope, wpRes.rows[0].name)) {
      throw new AuditServiceError(
        403,
        'WORKPLACE_FORBIDDEN',
        'You do not have workplace scope to filter by this workplace.'
      );
    }
  }
}

function isMemberVisibleToScope(
  actorScope: WorkplaceScope,
  targetAssignedBranch: string | null,
  targetAuthorizedBranches: string[] | null
): boolean {
  if (actorScope.isOrgWide) return true;
  const targetBranches = normalizeBranchList(targetAssignedBranch, targetAuthorizedBranches);
  if (targetBranches.length === 0) return false;
  return targetBranches.some((b) => canAccessBranch(actorScope, b));
}

/**
 * Mount Stage 3.3 immutable audit & personal/admin history routes (§13.4).
 */
export function registerAuditRoutes(app: Express, deps: AuditRoutesDeps): void {
  const { authenticate, enforceTenantIsolation, requireActiveWorkspace, requireOrgAccess, markUserWrite } = deps;

  // 1. GET /api/me/activity-history (scoped to active org from authenticated token)
  app.get('/api/me/activity-history', authenticate, async (req: Request, res: Response): Promise<void> => {
    const teamId = String(req.user?.team_id || '').trim();
    const userId = String(req.user?.id || '').trim();
    if (!teamId || !userId) {
      res.status(403).json({ error: 'Active organisation scope is required.', code: 'TENANT_MISMATCH' });
      return;
    }

    let filters: AuditQueryFilters;
    try {
      filters = parseAuditQueryFilters(req);
    } catch (err) {
      handleAuditRouteError(res, err);
      return;
    }

    try {
      const page = await withTenantPgClient(teamId, async (client) => {
        const authz = await authorizeActiveOrgMembership(client, teamId, userId, {
          allowedRoles: ['OWNER', 'MANAGER', 'STAFF'],
        });
        if (!authz.ok) {
          throw new AuditServiceError(authz.status, authz.code, authz.error, authz.details);
        }
        return listPersonalActivityHistory(client, teamId, userId, filters);
      });
      res.json(page);
    } catch (err) {
      handleAuditRouteError(res, err);
    }
  });

  // 2. GET /api/teams/:teamId/me/activity-history (org-explicit personal history)
  app.get(
    '/api/teams/:teamId/me/activity-history',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess({ allowedRoles: ['OWNER', 'MANAGER', 'STAFF'] }),
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const userId = req.user!.id;

      let filters: AuditQueryFilters;
      try {
        filters = parseAuditQueryFilters(req);
      } catch (err) {
        handleAuditRouteError(res, err);
        return;
      }

      try {
        const page = await withTenantPgClient(teamId, (client) =>
          listPersonalActivityHistory(client, teamId, userId, filters)
        );
        res.json(page);
      } catch (err) {
        handleAuditRouteError(res, err);
      }
    }
  );

  // 3. POST /api/teams/:teamId/schedules/acknowledge
  //    Deliberate explicit member acknowledgement only (§9.2 / §10.3; never auto-generated on view).
  app.post(
    '/api/teams/:teamId/schedules/acknowledge',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess({ allowedRoles: ['OWNER', 'MANAGER', 'STAFF'] }),
    requireActiveWorkspace,
    async (req: Request, res: Response): Promise<void> => {
      const parse = scheduleAcknowledgeSchema.safeParse(req.body);
      if (!parse.success) {
        res.status(400).json({ error: 'Invalid acknowledgement payload.', code: 'INVALID_INPUT', details: parse.error.issues });
        return;
      }

      const teamId = req.params.teamId;
      const userId = req.user!.id;
      const scope = (req as any).orgScope as WorkplaceScope | undefined;

      try {
        const result = await withTenantPgClient(teamId, async (client) => {
          const authz = await authorizeActiveOrgMembership(client, teamId, userId, {
            allowedRoles: ['OWNER', 'MANAGER', 'STAFF'],
          });
          if (!authz.ok) {
            throw new AuditServiceError(authz.status, authz.code, authz.error, authz.details);
          }

          let resolvedWorkplaceId: string | null = null;
          let resolvedWorkplaceName: string | null = parse.data.workplaceName?.trim() || authz.value.assignedBranch;
          if (parse.data.workplaceId) {
            const wp = await client.query<{ id: string; name: string }>(
              `SELECT id, name FROM workplaces WHERE id = $1 AND team_id = $2 LIMIT 1`,
              [parse.data.workplaceId, teamId]
            );
            if ((wp.rowCount ?? 0) === 0) {
              throw new AuditServiceError(404, 'WORKPLACE_NOT_FOUND', 'Workplace not found in this organisation.');
            }
            resolvedWorkplaceId = String(wp.rows[0].id);
            resolvedWorkplaceName = String(wp.rows[0].name);
          }

          if ((parse.data.workplaceId || parse.data.workplaceName) && !authz.value.isOrgWide) {
            const denial = assertBranchAccess(authz.value, resolvedWorkplaceName, { resourceLabel: 'schedule workplace' });
            if (denial) {
              throw new AuditServiceError(denial.status, denial.code, denial.error, denial.details);
            }
          }

          return recordAuditEvent(client, {
            teamId,
            eventType: 'SCHEDULE_ACKNOWLEDGED',
            visibility: 'PERSONAL_AND_ADMIN',
            actorUserId: userId,
            actorMembershipId: authz.value.membershipId ?? scope?.membershipId ?? null,
            actorRole: authz.value.role,
            subjectUserId: userId,
            subjectMembershipId: authz.value.membershipId ?? scope?.membershipId ?? null,
            workplaceId: resolvedWorkplaceId,
            workplaceName: resolvedWorkplaceName,
            resourceType: 'weekly_schedule',
            outcome: 'SUCCESS',
            requestId: (req as any).requestId ?? null,
            idempotencyKey: buildScopedAckIdempotencyKey(userId, parse.data.idempotencyKey),
            metadata: {
              weekStart: parse.data.weekStart,
              scheduleVersion: parse.data.scheduleVersion ?? null,
              note: parse.data.note?.trim() || null,
              explicitAction: true,
            },
          });
        });

        await markUserWrite(userId).catch(() => {});
        res.status(result.idempotentReplay ? 200 : 201).json({
          event: result.event,
          idempotentReplay: result.idempotentReplay,
        });
      } catch (err) {
        handleAuditRouteError(res, err);
      }
    }
  );

  // 4. GET /api/teams/:teamId/members/:userId/activity-history
  //    Manager/Owner dispute investigation over canonical member history (§10.2).
  //    Enforces workplace scope and atomically records MEMBER_ACTIVITY_HISTORY_RETRIEVED.
  app.get(
    '/api/teams/:teamId/members/:userId/activity-history',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess({
      allowedRoles: ['OWNER', 'MANAGER'],
      requiredAnyPermissions: ['ORG.MEMBERS.VIEW', 'DISPUTES.VIEW', 'REPORTS.VIEW'],
    }),
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const targetUserId = req.params.userId;
      const actorUserId = req.user!.id;

      let filters: AuditQueryFilters;
      try {
        filters = parseAuditQueryFilters(req);
      } catch (err) {
        handleAuditRouteError(res, err);
        return;
      }

      try {
        const result = await withTenantPgClient(teamId, async (client) => {
          const actorAuth = await authorizeActiveOrgMembership(client, teamId, actorUserId, {
            allowedRoles: ['OWNER', 'MANAGER'],
            requiredAnyPermissions: ['ORG.MEMBERS.VIEW', 'DISPUTES.VIEW', 'REPORTS.VIEW'],
          });
          if (!actorAuth.ok) {
            const failure = toAuthorizationHttpFailure(actorAuth);
            throw new AuditServiceError(actorAuth.status, failure.code, failure.error, failure.details);
          }

          const targetRes = await client.query<{
            id: string;
            assigned_branch: string | null;
            authorized_branches: string[] | null;
          }>(
            `SELECT id, assigned_branch, authorized_branches
             FROM team_memberships
             WHERE team_id = $1 AND user_id = $2
             LIMIT 1`,
            [teamId, targetUserId]
          );
          if ((targetRes.rowCount ?? 0) === 0) {
            throw new AuditServiceError(404, 'MEMBER_NOT_FOUND', 'Organisation member not found.');
          }
          const target = targetRes.rows[0];

          if (!isMemberVisibleToScope(actorAuth.value, target.assigned_branch, target.authorized_branches)) {
            throw new AuditServiceError(
              403,
              'WORKPLACE_FORBIDDEN',
              'You do not have workplace scope to retrieve this member activity history.'
            );
          }

          await assertFiltersWithinScope(client, teamId, actorAuth.value, filters);

          return listMemberActivityHistoryForManager(client, {
            teamId,
            actorUserId,
            actorMembershipId: actorAuth.value.membershipId,
            actorRole: actorAuth.value.role as 'OWNER' | 'MANAGER',
            targetUserId,
            targetMembershipId: String(target.id),
            targetWorkplaceName: target.assigned_branch ?? null,
            requestId: (req as any).requestId ?? null,
            filters: actorAuth.value.isOrgWide
              ? filters
              : { ...filters, allowedWorkplaceNames: actorAuth.value.authorizedBranches },
          });
        });

        await markUserWrite(actorUserId).catch(() => {});
        res.json(result);
      } catch (err) {
        handleAuditRouteError(res, err);
      }
    }
  );

  // 5. GET /api/teams/:teamId/audit-events
  //    Admin audit stream (Owner org-wide; Managers require REPORTS.VIEW and are workplace-scoped).
  app.get(
    '/api/teams/:teamId/audit-events',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess({
      allowedRoles: ['OWNER', 'MANAGER'],
      requiredPermissions: ['REPORTS.VIEW'],
    }),
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const actorUserId = req.user!.id;

      let filters: AuditQueryFilters;
      try {
        filters = parseAuditQueryFilters(req);
      } catch (err) {
        handleAuditRouteError(res, err);
        return;
      }

      if (typeof req.query.subjectUserId === 'string' && req.query.subjectUserId.trim()) {
        filters.subjectUserId = req.query.subjectUserId.trim();
      }
      if (typeof req.query.actorUserId === 'string' && req.query.actorUserId.trim()) {
        filters.actorUserId = req.query.actorUserId.trim();
      }

      try {
        const result = await withTenantPgClient(teamId, async (client) => {
          const actorAuth = await authorizeActiveOrgMembership(client, teamId, actorUserId, {
            allowedRoles: ['OWNER', 'MANAGER'],
            requiredPermissions: ['REPORTS.VIEW'],
          });
          if (!actorAuth.ok) {
            const failure = toAuthorizationHttpFailure(actorAuth);
            throw new AuditServiceError(actorAuth.status, failure.code, failure.error, failure.details);
          }

          await assertFiltersWithinScope(client, teamId, actorAuth.value, filters);

          return listAdminAuditEvents(
            client,
            teamId,
            actorAuth.value.isOrgWide
              ? filters
              : { ...filters, allowedWorkplaceNames: actorAuth.value.authorizedBranches }
          );
        });
        res.json(result);
      } catch (err) {
        handleAuditRouteError(res, err);
      }
    }
  );

  // 6. POST /api/teams/:teamId/history-exports
  //    Create an asynchronous audit history export job (CSV or PDF). Returns 202 Accepted.
  app.post(
    '/api/teams/:teamId/history-exports',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess({
      allowedRoles: ['OWNER', 'MANAGER'],
      requiredPermissions: ['REPORTS.EXPORT'],
    }),
    requireActiveWorkspace,
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const actorUserId = req.user!.id;
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;

      const format = typeof body.format === 'string' ? body.format : '';
      const exportScope = (
        typeof body.exportScope === 'string' && body.exportScope.trim()
          ? body.exportScope.trim().toUpperCase()
          : body.targetUserId
            ? 'MEMBER_HISTORY'
            : 'ADMIN_AUDIT'
      ) as AuditExportScope;
      const targetUserId =
        typeof body.targetUserId === 'string' && body.targetUserId.trim() ? body.targetUserId.trim() : null;
      const rawFilters =
        body.filters && typeof body.filters === 'object' && !Array.isArray(body.filters)
          ? (body.filters as AuditExportFilters)
          : ({
              from: body.from,
              to: body.to,
              preset: body.preset,
              types: body.types,
              workplaceId: body.workplaceId,
              workplaceName: body.workplaceName,
              shiftId: body.shiftId,
              outcome: body.outcome,
              subjectUserId: body.subjectUserId,
              actorUserId: body.actorUserId,
            } as AuditExportFilters);

      const idempotencyKey =
        typeof body.idempotencyKey === 'string'
          ? body.idempotencyKey
          : typeof req.headers['idempotency-key'] === 'string'
            ? req.headers['idempotency-key']
            : undefined;

      try {
        const result = await createAuditExportJob({
          teamId,
          actorUserId,
          exportScope,
          targetUserId,
          format,
          filters: rawFilters,
          idempotencyKey,
          correlationId: (req.headers['x-correlation-id'] as string) || null,
          requestId: (req as any).requestId ?? null,
        });
        await markUserWrite(actorUserId).catch(() => {});
        res.status(result.idempotentReplay ? 200 : 202).json({
          exportJob: result.job,
          idempotentReplay: result.idempotentReplay,
        });
      } catch (err) {
        handleAuditRouteError(res, err);
      }
    }
  );

  // 7. GET /api/teams/:teamId/history-exports
  //    List export history (Owner: all org exports; Manager: own requested exports only).
  app.get(
    '/api/teams/:teamId/history-exports',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess({
      allowedRoles: ['OWNER', 'MANAGER'],
      requiredPermissions: ['REPORTS.EXPORT'],
    }),
    async (req: Request, res: Response): Promise<void> => {
      const teamId = req.params.teamId;
      const actorUserId = req.user!.id;

      let limit: number | undefined;
      if (typeof req.query.limit === 'string' && req.query.limit.trim()) {
        const parsed = Number(req.query.limit);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
          res.status(400).json({ error: 'limit must be an integer between 1 and 100.', code: 'INVALID_LIMIT' });
          return;
        }
        limit = parsed;
      }

      try {
        const exportsList = await listAuditExportJobs(teamId, actorUserId, { limit });
        res.json({ exports: exportsList });
      } catch (err) {
        handleAuditRouteError(res, err);
      }
    }
  );

  // 8. GET /api/teams/:teamId/history-exports/:exportId
  //    Export job status and metadata (Owner or requesting Manager only).
  app.get(
    '/api/teams/:teamId/history-exports/:exportId',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess({
      allowedRoles: ['OWNER', 'MANAGER'],
      requiredPermissions: ['REPORTS.EXPORT'],
    }),
    async (req: Request, res: Response): Promise<void> => {
      const { teamId, exportId } = req.params;
      const actorUserId = req.user!.id;
      try {
        const exportJob = await getAuditExportJob(teamId, exportId, actorUserId);
        res.json({ exportJob });
      } catch (err) {
        handleAuditRouteError(res, err);
      }
    }
  );

  // 9. GET /api/teams/:teamId/history-exports/:exportId/download
  //    Authenticated download of completed export file (CSV or PDF).
  app.get(
    '/api/teams/:teamId/history-exports/:exportId/download',
    authenticate,
    enforceTenantIsolation,
    requireOrgAccess({
      allowedRoles: ['OWNER', 'MANAGER'],
      requiredPermissions: ['REPORTS.EXPORT'],
    }),
    async (req: Request, res: Response): Promise<void> => {
      const { teamId, exportId } = req.params;
      const actorUserId = req.user!.id;
      try {
        const artifact = await readCompletedExportFile(teamId, exportId, actorUserId);
        const safeFileName = artifact.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
        res.setHeader('Content-Type', artifact.contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Export-SHA256', artifact.fileSha256);
        res.status(200).send(artifact.buffer);
      } catch (err) {
        handleAuditRouteError(res, err);
      }
    }
  );
}
