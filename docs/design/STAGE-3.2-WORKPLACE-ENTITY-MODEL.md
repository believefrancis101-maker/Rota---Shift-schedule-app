# STAGE 3.2 — Workplace Entity Model

**Status:** DESIGN APPROVED — SCHEMA MIGRATIONS 012/013/015/021 APPLIED & DB-VERIFIED; OWNER-ONLY WORKPLACE CRUD, DEACTIVATION-REVIEW, AND LEGACY RECONCILIATION APIs IMPLEMENTED; ID-BASED AUTHORIZATION CUTOVER AND `workplace_id` BACKFILL STILL PENDING.  
**Date:** 2026-11-29 (design approved); status updated 2026-12-05 after verifying the Stage 3.2 implementation and disposable DB suites.  
**Scope:** Stage 3.2 design and additive migration specification.  
**Execution boundary:** Schema migrations `012_workplaces_core_entities.sql` (M1), `013_membership_workplaces.sql` (M2a), `015_workplace_legacy_reconciliation_m2b.sql` (M2b), and `021_workplace_hardening_and_deactivation_reviews.sql` are implemented and typed in `server/src/db/types.ts`. The Owner-only workplace CRUD, `membership_workplaces`, deactivation-review (`workplaceRoutes.ts` / `workplaceService.ts`), and legacy reconciliation/quarantine (`reconciliationRoutes.ts` / `reconciliationService.ts`) APIs are implemented in `server/src/modules/workplaces/` and covered by Stage 3.2 DB suites (`db-stage3-2` and `db-stage3-2-reconciliation`). Still deferred to Stage 3.2 cutover / migration `022+`: `shifts.workplace_id`, workplace-scoped `weekly_staffing_requirements.workplace_id`, replacing legacy branch-text authorization with `membership_workplaces`, and legacy field removal. Stage 3.3/3.4 not started.

---

## 1. Executive Summary

Rota currently represents workplaces as free-form branch strings (`team_memberships.assigned_branch`, `team_memberships.authorized_branches`, `shifts.branch`, `weekly_staffing_requirements.branch`) with no canonical workplace entity, no stable workplace ID, and inconsistent scope semantics (IMPL-3.1-002). Stage 3.2 defines an organisation-scoped workplace entity model with stable IDs, explicit membership-workplace relationships, ID-based authorization, and a fail-closed legacy compatibility/migration plan.

**Approved by user (2026-11-29):** PD-3.2-001 through PD-3.2-013, including two required refinements: (1) preserve primary/assigned vs additional authorised vs Manager-scope workplace semantics; (2) workplace deactivation must not silently alter existing future shifts and requires explicit Owner review/decisions before completion. PD-3.2-009..013 resolve the five §18 technical questions (deactivation decision types, RESTRICT delete behavior, phased rollout, composite same-org FKs, feature-flag/readiness-gated compatibility).

**Implemented in this worktree:** migration `021`, Owner-only workplace CRUD/deactivation-review routes (`workplaceRoutes.ts`), `membership_workplaces` management, Owner-only legacy reconciliation/quarantine routes (`reconciliationRoutes.ts`), and the associated DB tests. **Still not implemented:** ID-based authorization cutover, `shifts.workplace_id`, workplace-scoped weekly staffing requirements, and legacy-field removal. Stage 3.3/3.4 not started.

---

## 2. Approved Decisions (PD-3.2-001..PD-3.2-008)

| PD | Status | Approved decision | Required refinements / constraints |
|---|---|---|---|
| PD-3.2-001 | **APPROVED** | Workplace names unique within an organisation using trimmed, case-insensitive comparison. No two workplaces in same org may differ only by case or surrounding whitespace. | Workplace codes are a future enhancement, not required for v1. |
| PD-3.2-002 | **APPROVED** | Use one `membership_workplaces` relationship table with explicit relationship types. | **Refinement required:** preserve primary workplace semantics. Distinguish member primary/assigned workplace, additional authorised workplaces, and Manager management-authority workplaces. Example: Ikeja primary, Surulere/Lekki additional authorised — all preserved; additional authorised workplaces are not primary. Manager authority represented explicitly; never inferred from role or employee assignment. |
| PD-3.2-003 | **APPROVED** | Managers do not receive implicit organisation-wide authority. Manager access explicitly assigned to individual workplaces. Manager operates only within configured workplace scope and separately granted RBAC permissions. | No implicit org-wide Manager flag in v1. |
| PD-3.2-004 | **APPROVED** | Deactivated workplace remains visible in relevant historical records. Not available for new operational use (new scheduling, assignment, publishing, copying, or shift claiming). | **Refinement required:** deactivation must not silently delete, unassign, reassign, or cancel existing future shifts. Require explicit Owner review and decisions for affected future shifts before deactivation workflow can complete, consistent with approved Stage 3 future-shift handling principles. No cascade deletion. |
| PD-3.2-005 | **APPROVED** | Legacy workplace strings mapped to workplace IDs only when mapping is unambiguous and belongs to the same organisation. Controlled compatibility period with dual-read/dual-write where appropriate. | No silent guessing; no cross-org name match. Document eventual deprecation path for legacy string fields. |
| PD-3.2-006 | **APPROVED** | Ambiguous, unmapped, stale, or inconsistent legacy workplace data quarantined for Owner-only remediation. Affected Manager actions fail closed until resolved. | No automatic broadening of workplace access; no conversion of uncertain data into org-wide authority. |
| PD-3.2-007 | **APPROVED** | Target model makes weekly staffing requirements genuinely workplace-scoped. Workplace ID must participate correctly in data model, uniqueness rules, reads, and scheduling evaluation. | Until model implemented and verified, weekly staffing requirements remain Owner-only. Any future Manager delegation requires separate explicit approval. No silent change to existing permission boundary. |
| PD-3.2-008 | **APPROVED** | Workplace creation, editing, deactivation, and other workplace administration remain Owner-only in v1. | No new RBAC permission IDs for workplace management. |
| PD-3.2-009 | **APPROVED** | Future-shift deactivation decision types: `KEEP_AS_HISTORICAL_FUTURE`, `REASSIGN_TO_WORKPLACE`, `CANCEL_SHIFT`, `UNASSIGN_AND_REOPEN`. | Every decision captures actor/timestamp, org/workplace, affected shift, original workplace, selected decision, destination workplace (if applicable), reason/context, resulting status. Explicit Owner confirmation required for every affected future shift before deactivation completes. No silent defaults/automatic decisions. `UNASSIGN_AND_REOPEN` only where current shift model can safely represent it. |
| PD-3.2-010 | **APPROVED** | `ON DELETE RESTRICT` for organisation/workplace relationships where appropriate. Workplace records not cascade-deleted. Deactivation is normal lifecycle operation. | Historical records, membership relationships, and audit evidence remain intact. Review related FKs for historical preservation and tenant integrity. |
| PD-3.2-011 | **APPROVED** | Phased workplace ID rollout. Initial: `workplaces`, `membership_workplaces`, `shifts.workplace_id`, workplace-scoped weekly staffing requirements. Subsequent: employee requests/availability, absences, time entries, swaps/disputes, relevant activity/history records. | No indiscriminate workplace IDs. For each resource, explain direct vs derived context. Prefer stable historical reference where history must remain stable. |
| PD-3.2-012 | **APPROVED** | Composite FK enforcement where necessary for same-organisation relationships. Additive unique constraints such as `(id, team_id)` where required. | Review all proposed relationships. No app-only tenant integrity. Preserve existing RLS/FORCE RLS and org-scoped access controls. |
| PD-3.2-013 | **APPROVED** | Feature flags and migration-readiness gates, not arbitrary fixed compatibility duration. Controlled dual-read/dual-write; mapping coverage tracking; block cutover on unresolved ambiguous/invalid mappings; verify app+DB paths use canonical workplace ID; controlled rollback; remove legacy fields only in later separately reviewed migration after verified cutover. | No arbitrary dates/compatibility durations. |

---

## 3. Current Architecture and Findings (Verified)

### 3.1 Tenant/organisation boundary

- `teams` is the tenant boundary (`server/src/db/init.sql`).
- `team_memberships` links `users` to `teams` with `UNIQUE(user_id, team_id)`; same global user can belong to multiple independent orgs.
- Tenant RLS/FORCE RLS pattern established by `005_security_hardening_and_workplaces.sql` (`app.current_tenant_id`).

### 3.2 Current workplace/branch model

| Entity | Field(s) | Verified notes |
|---|---|---|
| `team_memberships` | `assigned_branch VARCHAR(120) NULL`, `authorized_branches TEXT[] NULL` | Added 005; no consistency constraint; semantics inconsistent across app/trigger. |
| `team_invitations` | `assigned_branch VARCHAR(120) NULL`, `authorized_branches TEXT[] NULL` | Invite/create/accept/join carry strings. |
| `shifts` | `branch VARCHAR(120) NULL` | Primary scheduling workplace string; nullable. |
| `weekly_staffing_requirements` | `branch VARCHAR(120) NULL` | Not in unique key; not read/filtered/evaluated by branch in current schedule builder model (IMPL-3.1-001). |

### 3.3 Tables lacking workplace ID (verified)

`time_off_requests`, `staff_availability`, `availability_change_requests`, `absence_reports`, `shift_swaps`, `shift_disputes`, `time_entries`, `activity_feed` payloads have no canonical workplace ID. Some derive context through linked `shift_id`.

### 3.4 Current authorization semantics and inconsistency (IMPL-3.1-002, verified)

- `authorization.ts:normalizeBranchList` unions `assigned_branch` + `authorized_branches`.
- `authorization.ts:canAccessBranch/assertBranchAccess/constrainBranchFilter/filterRowsByBranch` fail closed on missing/empty scope for non-org-wide.
- `index.ts:isBranchAllowedForScope/getMemberWorkplaceScope` use union/fail-closed app semantics.
- DB trigger `006_mvp_hardening.sql:enforce_shift_assignment_integrity` for STAFF: if `authorized_branches` non-empty, branch must be in it; else if `assigned_branch` set and different reject; if both empty/null, trigger does not impose branch restriction. **This differs from app union/fail-closed behavior.**

### 3.5 Key usage locations (verified)

- `server/src/modules/auth/authorization.ts` — normalization/scope/assert/filter.
- `server/src/index.ts` — workplace assignment endpoint, invite/create/accept/join, shift CRUD/claim/publish-related checks, branch rename/delete cascading string updates, getMemberWorkplaceScope.
- `server/src/modules/schedules/scheduleBuilderRoutes.ts` — branch filter, scope filtering, member limits scope checks, publish/copy scope checks, requirements upsert.
- `server/src/modules/requests/requestRoutes.ts` — absence linked shift branch auth; time-off/availability review scope constraints.

---

## 4. Problems with the Current Model (Verified)

1. No stable workplace identity; rename requires string cascades.
2. No canonical org workplace registry; typos/variants fragment data.
3. `assigned_branch`/`authorized_branches` semantics inconsistent (IMPL-3.1-002).
4. Cannot prove complete multi-workplace eligibility in all legacy/inconsistent cases.
5. Time-off/availability lack workplace snapshot; PD-3.0-013 requires complete relevant scope/fail closed.
6. Weekly staffing requirements org-wide in effect; unsafe to delegate (IMPL-3.1-001).
7. Migration risk: auto-merge/broaden would escalate access.
8. Historical audit/activity may contain ad hoc branch strings.

---

## 5. Proposed Final Workplace Entity Schema (Proposed additive design)

> Additive only. Migrations `012`, `013`, `015`, and `021` implement this schema; `shifts.workplace_id` and workplace-scoped `weekly_staffing_requirements.workplace_id` remain deferred. Final SQL names/types are as implemented in those migrations.

### 5.1 `workplaces`

| Column | Proposed type | Null | Constraints / purpose |
|---|---|---:|---|
| `id` | `VARCHAR(36)` | NO | PK, stable workplace ID |
| `team_id` | `VARCHAR(36)` | NO | FK `teams(id)` ON DELETE RESTRICT (PD-3.2-010). Deactivation is normal lifecycle; no cascade delete of workplaces. |
| `name` | `VARCHAR(120)` | NO | Display name, trimmed non-empty |
| `name_normalized` | `VARCHAR(120)` | NO | `lower(btrim(name))` stored/generated for uniqueness/indexing; application must set consistently |
| `status` | `VARCHAR(20)` | NO | `ACTIVE` \| `INACTIVE` (CHECK) |
| `created_at` | `TIMESTAMPTZ` | NO | default now |
| `updated_at` | `TIMESTAMPTZ` | NO | default now |
| `created_by` | `VARCHAR(36)` | YES | FK `users(id)` ON DELETE SET NULL |
| `updated_by` | `VARCHAR(36)` | YES | FK `users(id)` ON DELETE SET NULL |
| `deactivated_at` | `TIMESTAMPTZ` | YES | set when inactive |
| `deactivated_by` | `VARCHAR(36)` | YES | FK `users(id)` ON DELETE SET NULL |

**Constraints/indexes (proposed):**
- `PRIMARY KEY (id)`
- `UNIQUE (id, team_id)` — supporting composite FK target for same-org integrity.
- `UNIQUE (team_id, name_normalized)` — enforces PD-3.2-001.
- `CHECK (status IN ('ACTIVE','INACTIVE'))`
- `CHECK (char_length(btrim(name)) > 0)`
- `CHECK (name_normalized = lower(btrim(name)))` if stored column (or use generated column where PostgreSQL/version/pattern allows; verify in implementation).
- Index `(team_id, status)`.
- Index `(team_id, created_at DESC)`.
- Optional partial index for active lookups: `(team_id, name_normalized) WHERE status='ACTIVE'` (unique already covers name; partial may be unnecessary).

### 5.2 `workplace_deactivation_reviews` (proposed additive workflow table)

Required by PD-3.2-004 refinement: deactivation cannot silently alter future shifts.

| Column | Proposed type | Null | Purpose |
|---|---|---:|---|
| `id` | `VARCHAR(36)` | NO | PK |
| `team_id` | `VARCHAR(36)` | NO | tenant scope |
| `workplace_id` | `VARCHAR(36)` | NO | target workplace |
| `status` | `VARCHAR(30)` | NO | `PENDING_REVIEW` \| `APPROVED_FOR_DEACTIVATION` \| `APPLIED` \| `CANCELLED` |
| `requested_by` | `VARCHAR(36)` | NO | Owner user |
| `requested_at` | `TIMESTAMPTZ` | NO | |
| `reviewed_by` | `VARCHAR(36)` | YES | Owner user |
| `reviewed_at` | `TIMESTAMPTZ` | YES | |
| `applied_at` | `TIMESTAMPTZ` | YES | |
| `summary` | `JSONB` | NO | counts/snapshot of affected future shifts/requirements/assignments at review time |
| `decision_notes` | `TEXT` | YES | |
| `created_at`, `updated_at` | `TIMESTAMPTZ` | NO | |

**Child table `workplace_deactivation_shift_decisions` (proposed):**

| Column | Proposed type | Null | Purpose |
|---|---|---:|---|
| `id` | `VARCHAR(36)` | NO | PK |
| `team_id` | `VARCHAR(36)` | NO | tenant scope |
| `review_id` | `VARCHAR(36)` | NO | FK review |
| `shift_id` | `VARCHAR(36)` | NO | FK shifts |
| `decision` | `VARCHAR(30)` | NO | `KEEP_AS_HISTORICAL_FUTURE` \| `REASSIGN_TO_WORKPLACE` \| `CANCEL_SHIFT` \| `UNASSIGN_AND_REOPEN` (PD-3.2-009 approved). `UNASSIGN_AND_REOPEN` only where current shift model can safely represent it. |
| `target_workplace_id` | `VARCHAR(36)` | YES | required for reassignment; same team FK |
| `decided_by` | `VARCHAR(36)` | YES | |
| `decided_at` | `TIMESTAMPTZ` | YES | |
| `applied_at` | `TIMESTAMPTZ` | YES | |
| `note` | `TEXT` | YES | |

**Rule:** No deactivation applied unless all affected future shifts have explicit Owner decisions recorded; application transaction verifies decisions still match current shift state.

---

## 6. Membership/Workplace Relationship Schema and Semantics (PD-3.2-002 refinement)

### 6.1 `membership_workplaces`

| Column | Proposed type | Null | Constraints / purpose |
|---|---|---:|---|
| `id` | `VARCHAR(36)` | NO | PK |
| `team_id` | `VARCHAR(36)` | NO | tenant scope, FK `teams(id)` |
| `membership_id` | `VARCHAR(36)` | NO | FK `team_memberships(id)` ON DELETE CASCADE |
| `workplace_id` | `VARCHAR(36)` | NO | FK `workplaces(id)` ON DELETE RESTRICT |
| `relationship_type` | `VARCHAR(30)` | NO | CHECK in (`STAFF_PRIMARY`, `STAFF_AUTHORIZED`, `MANAGER_SCOPE`) |
| `status` | `VARCHAR(20)` | NO | `ACTIVE` \| `INACTIVE` (CHECK) |
| `created_at` | `TIMESTAMPTZ` | NO | |
| `updated_at` | `TIMESTAMPTZ` | NO | |
| `created_by` | `VARCHAR(36)` | YES | FK users |
| `updated_by` | `VARCHAR(36)` | YES | FK users |
| `revoked_at` | `TIMESTAMPTZ` | YES | |
| `revoked_by` | `VARCHAR(36)` | YES | FK users |

### 6.2 Relationship semantics (approved)

| Type | Meaning | Who it applies to | Notes |
|---|---|---|---|
| `STAFF_PRIMARY` | Member's primary/assigned workplace | Staff/member workplace assignment | Preserves legacy primary/assigned semantics. A member may have at most one ACTIVE `STAFF_PRIMARY` per team membership (enforced by partial unique index). |
| `STAFF_AUTHORIZED` | Additional workplace where member is authorised to work | Staff/member | Not primary. Can coexist with primary and other authorized workplaces. |
| `MANAGER_SCOPE` | Workplace within Manager's management authority | Manager membership only | Explicit; never inferred from role or staff assignments. Requires Manager role/configured RBAC rules at authorization time. |

**Example (required):** Ikeja primary, Surulere and Lekki additional authorized => three rows: `STAFF_PRIMARY(Ikeja)`, `STAFF_AUTHORIZED(Surulere)`, `STAFF_AUTHORIZED(Lekki)`. Surulere/Lekki are not primary.

### 6.3 Constraints/indexes (proposed)

- `PRIMARY KEY (id)`
- `UNIQUE (id, team_id)`
- `UNIQUE (membership_id, workplace_id, relationship_type)` — prevents duplicates.
- Partial unique index: `UNIQUE (membership_id) WHERE relationship_type='STAFF_PRIMARY' AND status='ACTIVE'`.
- Index `(team_id, membership_id, status)`.
- Index `(team_id, workplace_id, relationship_type, status)`.
- Index `(membership_id, relationship_type, status)`.
- CHECK `relationship_type IN ('STAFF_PRIMARY','STAFF_AUTHORIZED','MANAGER_SCOPE')`.
- CHECK `status IN ('ACTIVE','INACTIVE')`.

### 6.4 Same-org integrity (critical)

Enforce at DB level where feasible:

- `membership_workplaces.team_id = team_memberships.team_id`
- `membership_workplaces.team_id = workplaces.team_id`
- Recommended: composite FKs using `UNIQUE(id,team_id)` on `team_memberships` and `workplaces`:
  - `FOREIGN KEY (membership_id, team_id) REFERENCES team_memberships(id, team_id) ON DELETE CASCADE`
  - `FOREIGN KEY (workplace_id, team_id) REFERENCES workplaces(id, team_id) ON DELETE RESTRICT`
- If composite FK on `team_memberships(id,team_id)` requires adding `UNIQUE(id,team_id)` to existing table, do as additive migration step. Verify existing PK/constraints first.

**Do not rely on app-only checks for cross-org integrity.**

---

## 7. Workplace Name Uniqueness and Normalization (PD-3.2-001)

- Normalize for uniqueness as `lower(btrim(name))`.
- DB unique: `UNIQUE(team_id, name_normalized)`.
- App validation: reject empty/whitespace-only names; trim; compare case-insensitively.
- Renames update `name`, `name_normalized`, `updated_at/by`; historical records retain workplace ID and name snapshot, not mutable name only.
- Workplace codes: future enhancement, not v1.

---

## 8. Workplace Lifecycle and Deactivation Workflow (PD-3.2-004)

### 8.1 States

- `ACTIVE`: usable for new operational actions.
- `INACTIVE`: visible in historical records; not available for new scheduling, assignment, publishing, copying, or shift claiming.

### 8.2 Deactivation workflow (required)

1. Owner requests deactivation.
2. System creates `workplace_deactivation_reviews` row (`PENDING_REVIEW`) and computes affected future shifts/resources.
3. System identifies affected future shifts (draft/published/open/future-dated/claimed as applicable) and requires explicit Owner decision per shift.
4. **No deactivation completion while unresolved future-shift decisions exist.**
5. Owner records explicit decisions (no silent delete/unassign/reassign/cancel). Any destructive/operational action is explicit and audited.
6. Apply in transaction: verify review still current, apply approved decisions, set workplace `INACTIVE`, set `deactivated_at/by`.
7. Post-deactivation: new actions targeting workplace denied; historical reads allowed.

### 8.3 Future-shift impact review (required)

Minimum review set before completion:
- Future shifts with `workplace_id = X` or legacy-mapped equivalent.
- Open/unassigned shifts at workplace.
- Published shifts in future.
- Draft shifts in future.
- Staffing requirements rows for workplace (target model).
- Active member primary/authorized/manager-scope relationships.

**No cascade deletion.** Existing future shifts remain unless Owner explicitly chooses an approved action.

---

## 9. Legacy String-to-ID Mapping and Compatibility Strategy (PD-3.2-005, PD-3.2-006)

### 9.1 Compatibility principles

- Additive, dual-read/dual-write during controlled period.
- Legacy string may map to workplace ID only when mapping is unambiguous and belongs to same org.
- No silent guessing; no cross-org name match.
- Ambiguous/unmapped/stale/inconsistent data quarantined for Owner-only remediation.
- Affected Manager actions fail closed until resolved.

### 9.2 Proposed mapping artifacts (additive)

- `workplace_legacy_branch_mappings` (proposed): `id, team_id, legacy_source_table, legacy_source_field, legacy_value_raw, legacy_value_normalized, workplace_id NULLABLE, mapping_status (PROPOSED|APPROVED|QUARANTINED|REJECTED), ambiguity_reason, reviewed_by, reviewed_at, created_at, updated_at`.
- `workplace_legacy_quarantine_items` (proposed): per resource/membership/invite row needing remediation, with reason and Owner action status.

### 9.3 Mapping rules

| Case | Handling |
|---|---|
| Exact/normalized unambiguous same-org name match to one ACTIVE/known workplace | Can be proposed as auto-mappable candidate, but only applied by controlled migration job with audit; safer to require Owner confirmation for initial cutover. |
| Multiple candidate workplaces | QUARANTINED. No auto-pick. |
| No match | QUARANTINED. Owner may create workplace or map explicitly. |
| Null/empty legacy scope | No access broadened. Manager scope remains unconfigured/fail closed until explicit assignment. |
| Inconsistent `assigned_branch` vs `authorized_branches` | QUARANTINED. Do not union into broader grant. |
| Cross-org same name | Ignore; never map. |

### 9.4 Dual-read/dual-write

- **Phase A:** write both `branch` and `workplace_id` (where available) on new/updated records; read `workplace_id` first, fallback to legacy only if unambiguously mapped.
- **Phase B:** after backfill verification, reject ambiguous legacy string inputs; accept ID only (or mapped string only behind strict compatibility flag).
- **Phase C:** deprecate legacy fields; remove only in later approved migration after stability window.

### 9.5 Legacy field deprecation path

1. Add ID columns/tables additive.
2. Backfill + quarantine resolution.
3. Dual-write.
4. Read-ID-first / strict legacy mapping.
5. Stop writing legacy strings.
6. Deprecate API inputs.
7. Remove legacy columns only after explicit approval and backup/rollback window.

---

## 10. Ambiguous-Data Quarantine and Owner Remediation Workflow (PD-3.2-006)

### 10.1 Quarantine triggers

- Inconsistent assigned/authorized legacy fields.
- Unmapped branch string.
- Duplicate normalized names in legacy data requiring disambiguation.
- Membership with no verifiable workplace scope where scope required.
- Shift/resource referencing workplace not resolvable in same org.

### 10.2 Owner-only remediation

- Owner sees quarantine queue/report by org.
- Actions: create workplace, map to existing workplace, mark invalid/retire, assign explicit member workplace relationships.
- All remediation actions audited (future Stage 3.3 compatible; interim activity/audit log as available).
- No Manager can self-remediate into broader scope.

### 10.3 Fail-closed behavior

Until resolved:
- Manager actions requiring verified workplace scope are denied.
- Resource actions with ambiguous workplace mapping are denied.
- No silent fallback to org-wide, no in-memory success fallback after authoritative DB failure.

---

## 11. Workplace-Scoped Weekly Staffing Requirements Design (PD-3.2-007)

### 11.1 Target model (approved)

`weekly_staffing_requirements` becomes genuinely workplace-scoped.

**Proposed additive shape:**
- Add `workplace_id VARCHAR(36) NULL` initially (additive), then backfill/quarantine, then make required for active new model.
- Same-org FK `(workplace_id, team_id) -> workplaces(id, team_id)`.
- New uniqueness target: `UNIQUE(team_id, workplace_id, week_start, day_of_week, shift_window, department)` (replaces current 5-column unique key once migrated).
- Read/filter/evaluation must include `workplace_id`.
- Schedule builder evaluation aggregates coverage/requirements by workplace + day + window (+ department rules as defined).

### 11.2 Compatibility/rollout

- Existing rows with legacy `branch` only: quarantine or map unambiguously.
- No automatic mapping of uncertain rows.
- Until workplace-scoped model implemented and verified, weekly staffing requirements remain **Owner-only** (IMPL-3.1-001 remains active).
- Future Manager delegation only for explicitly authorized workplaces and only after separate explicit approval. No silent permission boundary change.

### 11.3 Data model note

Current `branch` column is not part of unique key/read/eval; this is why IMPL-3.1-001 exists. Migration must change key/read/eval together atomically in rollout design.

---

## 12. Tenant Isolation and RLS/FORCE RLS Requirements

- All new tables: `workplaces`, `membership_workplaces`, `workplace_deactivation_reviews`, `workplace_deactivation_shift_decisions`, mapping/quarantine tables include `team_id`.
- Apply RLS and FORCE RLS with `rota_tenant_isolation` policy pattern (`USING/WITH CHECK team_id::text = current_setting('app.current_tenant_id', true)`), consistent with 005.
- Grants/select/insert/update/delete only as needed for app role; no broadening.
- Composite FKs enforce same-org relationships.
- Every query path must filter by `team_id` and use tenant DB context (`withTenantPgClient`/equivalent).
- No cross-org lookup by name, normalized name, or workplace ID without team scope.

---

## 13. Authorization Helper Changes Required for ID-Based Transition

### 13.1 Current helpers to transition (verified)

- `authorization.ts`: `normalizeBranchList`, `isOrgWideWorkplaceScope`, `toWorkplaceScope`, `canAccessBranch`, `assertBranchAccess`, `constrainBranchFilter`, `filterRowsByBranch`.
- `index.ts`: `normalizeAuthorizedBranches`, `isBranchAllowedForScope`, `getMemberWorkplaceScope`, branch-aware route checks.
- Route modules: schedule builder and request routes use branch string checks.

### 13.2 Target resolver design (proposed)

Introduce canonical ID-based helpers (names illustrative):
- `resolveMembershipWorkplaceScope(teamId, userId, client?)` -> returns active `STAFF_PRIMARY`, `STAFF_AUTHORIZED`, `MANAGER_SCOPE` workplace IDs, status, completeness flags.
- `assertWorkplaceAccess(scope, workplaceId, {mode, resourceLabel})` -> fail closed.
- `filterRowsByWorkplaceId(scope, rows, getWorkplaceId)`.
- `resolveResourceWorkplace({teamId, shiftId/workplaceId/legacyBranch})` -> authoritative same-org workplace ID or ambiguous/unresolved.

**Rules:**
- DB-authoritative, ACTIVE-only, org-scoped.
- Manager scope uses `MANAGER_SCOPE` relationships only; never inferred from staff relationships or role.
- Owner org-wide remains org-scoped (all ACTIVE workplaces in team) unless explicit restriction later approved.
- Legacy branch string accepted only through strict unambiguous same-org mapping during compatibility period.
- Ambiguous/unmapped => fail closed.

### 13.3 Transition behavior

- Dual-read: prefer `workplace_id`, fallback to mapped legacy string only if unambiguous.
- Dual-write: write `workplace_id` and legacy `branch` during compatibility.
- Remove union-of-assigned/authorized string semantics after cutover; keep quarantine/fail-closed for unresolved legacy records.

---

## 14. Read/Write Compatibility and Eventual Legacy Field Removal Plan

| Field | Current | Compatibility | Removal prerequisite |
|---|---|---|---|
| `team_memberships.assigned_branch` | legacy primary string | read for migration/quarantine only; no authority broadening | all memberships mapped/quarantined/resolved; ID-based resolver live; approval |
| `team_memberships.authorized_branches` | legacy authorized strings | same | same |
| `team_invitations.assigned_branch/authorized_branches` | legacy invite scope | dual-write mapped IDs; accept legacy only unambiguous | invite flow ID-based; old invites expired/migrated |
| `shifts.branch` | legacy workplace string | dual-write with `workplace_id`; read ID first | all shifts mapped; APIs/UI ID-based; approval |
| `weekly_staffing_requirements.branch` | legacy string, unsafe model | map to `workplace_id`, quarantine ambiguous; keep Owner-only until scoped model verified | new unique/read/eval live; approval |

**No field removal in this design-only task.**

---

## 15. Additive Migration Specification (Design Only — Do Not Create/Apply)

### 15.1 Migration principles

- Additive first, destructive never in this phase.
- No data loss; no silent broadening; no cross-org mapping.
- Preserve legacy columns/data during compatibility.
- All new tables RLS/FORCE RLS + same-org integrity.
- Existing Managers remain unconfigured for new workplace scope until Owner explicitly configures workplace scope and permissions.

### 15.2 Proposed sequence

1. **M1 - Add workplace tables (additive):** create `workplaces`, `membership_workplaces`, review/decision tables, mapping/quarantine tables; RLS/FORCE RLS; indexes/constraints; grants consistent with existing app roles.
2. **M2 - Add nullable resource workplace IDs (additive):** add `workplace_id` nullable to `shifts`, `weekly_staffing_requirements`, optionally later to requests/absence/time entries/activity as approved; add same-org FKs/indexes; keep legacy string columns.
3. **M3 - Backfill tooling/mapping (controlled, no guessing):** generate mapping candidates; quarantine ambiguous; Owner remediation; write approved mappings. No uncertain backfill.
4. **M4 - Dual-write app rollout:** write IDs + legacy strings; read ID-first. (application change, separate approved implementation).
5. **M5 - Authorization cutover:** ID-based resolver; legacy strict-map only; fail closed on ambiguity. (separate approved implementation).
6. **M6 - Requirements scope cutover:** change staffing requirements uniqueness/read/eval to workplace_id; Owner-only until verified; separate approval for any Manager delegation.
7. **M7 - Legacy deprecation/removal:** only after stability and explicit approval.

### 15.3 Pre-cutover validation checks (must pass before eventual cutover)

```sql
-- Example validation queries (adjust names/types during implementation)
-- 1. No cross-org membership_workplace links
SELECT mw.id
FROM membership_workplaces mw
JOIN team_memberships tm ON tm.id = mw.membership_id
JOIN workplaces w ON w.id = mw.workplace_id
WHERE mw.team_id <> tm.team_id OR mw.team_id <> w.team_id OR tm.team_id <> w.team_id;

-- 2. No duplicate active primary workplaces per membership
SELECT membership_id, COUNT(*)
FROM membership_workplaces
WHERE relationship_type='STAFF_PRIMARY' AND status='ACTIVE'
GROUP BY membership_id HAVING COUNT(*) > 1;

-- 3. Workplace name uniqueness violations (should be impossible with constraint)
SELECT team_id, name_normalized, COUNT(*)
FROM workplaces
GROUP BY team_id, name_normalized HAVING COUNT(*) > 1;

-- 4. Unmapped/quarantined legacy rows blocking cutover
SELECT mapping_status, COUNT(*) FROM workplace_legacy_branch_mappings GROUP BY mapping_status;

-- 5. Shifts missing workplace_id after backfill window
SELECT COUNT(*) FROM shifts WHERE workplace_id IS NULL AND branch IS NOT NULL AND btrim(branch) <> '';

-- 6. Staffing requirements missing workplace_id or using legacy-only rows
SELECT COUNT(*) FROM weekly_staffing_requirements WHERE workplace_id IS NULL;
```

Additional checks: RLS enabled/forced on new tables; FK integrity; no Manager with implicit org-wide scope; all active manager scopes explicitly configured.

### 15.4 Rollback considerations

- M1/M2 additive: rollback by stopping rollout; tables/columns can remain unused. Do not drop in haste if data written.
- Backfill mappings: reversible only with audit trail; do not delete quarantine evidence.
- Behavior cutover: feature flag/config rollback to legacy read path **only if it preserves fail-closed behavior for ambiguous cases**. No rollback may broaden access. PD-3.2-013: readiness gates control cutover; no arbitrary compatibility duration.
- Staffing requirement key change: high-risk; requires backup/snapshot and staged rollout.

---

## 16. Security and Failure Scenarios

| Scenario | Required behavior |
|---|---|
| DB failure resolving scope | Fail closed (503/deny), no in-memory success fallback for authoritative checks |
| Cross-org workplace/membership reference | DB constraint rejection; app denies |
| Ambiguous legacy mapping | Quarantine + deny affected Manager action |
| Inactive workplace targeted for new action | Deny |
| Deactivation requested with future shifts | Block completion until explicit Owner decisions recorded |
| Manager with no explicit workplace scope | Fail closed |
| Legacy string maps to another org name | Deny; never cross-org map |
| Duplicate normalized name insert | DB unique violation; Owner must choose different name/code strategy later |

---

## 17. Testing Strategy (Proposed)

### 17.1 Schema/integrity

- RLS/FORCE RLS on all new tables.
- Same-org composite FK rejection.
- Name normalization uniqueness (case/whitespace).
- One ACTIVE primary workplace per membership.
- Relationship type/status checks.

### 17.2 Authorization

- Manager scope only from `MANAGER_SCOPE` rows.
- Staff primary/additional authorized semantics preserved.
- Same user in multiple orgs: no cross-org workplace authority.
- Inactive workplace denied for new scheduling/assignment/publish/copy/claim.
- Ambiguous/unmapped legacy => fail closed.

### 17.3 Migration/backfill

- Inconsistent assigned/authorized quarantined, not broadened.
- Unmapped branch quarantined.
- No cross-org name mapping.
- Dual-read/dual-write consistency.
- Requirements uniqueness/read/eval include workplace_id after cutover.

### 17.4 Deactivation workflow

- Cannot complete with unresolved future shifts.
- No silent delete/unassign/reassign/cancel.
- Historical records remain visible.

### 17.5 Regression

- Stage 3.1 Step 1 focused suite remains green.
- Schedule builder, requests, absence, shift claim, publish/copy, member scope.

---

## 18. Outstanding Technical Questions Status

PD-3.2-009 through PD-3.2-013 resolve the previously open §18 questions:

| Former §18 item | Resolution | Status |
|---|---|---|
| Deactivation future-shift decision enum | PD-3.2-009 approves `KEEP_AS_HISTORICAL_FUTURE`, `REASSIGN_TO_WORKPLACE`, `CANCEL_SHIFT`, `UNASSIGN_AND_REOPEN`; required decision metadata; explicit Owner confirmation; no silent defaults; `UNASSIGN_AND_REOPEN` only where safely representable | **RESOLVED (approved)** |
| `workplaces.team_id` FK RESTRICT/CASCADE | PD-3.2-010 approves `ON DELETE RESTRICT` where appropriate; no cascade delete; deactivation normal lifecycle | **RESOLVED (approved)** |
| Workplace ID rollout scope/timing | PD-3.2-011 approves phased rollout: initial `workplaces`, `membership_workplaces`, `shifts.workplace_id`, workplace-scoped weekly staffing requirements; subsequent requests/availability, absences, time entries, swaps/disputes, relevant activity/history | **RESOLVED (approved)** |
| Composite FK prerequisite | PD-3.2-012 approves composite same-org FK enforcement and additive unique constraints like `(id, team_id)` where required; review all proposed relationships | **RESOLVED (approved)** |
| Compatibility window/feature-flag mechanism | PD-3.2-013 approves feature flags/readiness gates, mapping coverage tracking, block cutover on unresolved mappings, verified canonical ID paths, controlled rollback, later separately reviewed legacy removal; no arbitrary dates | **RESOLVED (approved)** |

### Remaining genuine decisions requiring approval before implementation

1. **`UNASSIGN_AND_REOPEN` representability check:** confirm per shift-status/model whether reopen is safe in current scheduling model; if not safely representable for a given shift, UI/API must not offer it for that shift.
2. **`teams -> workplaces` and related FK delete behavior details:** PD-3.2-010 sets RESTRICT principle; implementation must confirm exact behavior for every related FK (membership_workplaces, shifts.workplace_id, staffing requirements, deactivation review tables) against existing schema and historical preservation.
3. **Activity/history stable reference shape:** PD-3.2-011 prefers stable historical reference; approve exact snapshot fields (`workplace_id`, `workplace_name_snapshot`, `workplace_code_snapshot` future) for activity/audit payloads during Stage 3.3-compatible design.
4. **Staffing requirements migration key swap transaction strategy:** changing unique key/read/eval is high-risk; approve online/offline window, backfill lock strategy, and rollback snapshot procedure during implementation planning.
5. **Feature flag names/gates and owner remediation UX scope:** PD-3.2-013 approves gates; exact flags, admin surfaces, and operational runbooks need implementation approval.

No approval invented. Do not implement without separate explicit instruction.

---

## 19. Detailed Migration Implementation Plan (Historical planning baseline; partially implemented)

**Historical status:** This section records the original planning baseline. Migrations `012`/`013`/`015`/`021` and the Owner-only workplace API are now implemented; `shifts.workplace_id`, workplace-scoped staffing requirements, authorization cutover, and legacy removal remain deferred. See the execution boundary at the top for current status.

### Global preconditions (all migrations)

- Preserve all existing data; additive-first.
- Preserve RLS/FORCE RLS and tenant isolation (`app.current_tenant_id` pattern).
- No silent broadening of Manager/Staff workplace access.
- Existing Managers remain unconfigured for workplace scope until Owner explicitly configures scope and permissions.
- Weekly staffing requirements remain Owner-only until workplace-scoped implementation is verified and separately approved for any delegation (PD-3.2-007).
- Feature flags/readiness gates required (PD-3.2-013); no arbitrary compatibility dates.
- No cascade deletion of workplaces (PD-3.2-010).

### Global readiness gates (PD-3.2-013)

| Gate | Required before | Pass criteria |
|---|---|---|
| G1 Schema gate | Any backfill/cutover | Additive tables/columns/constraints/RLS present; migration checksums applied in target env |
| G2 Mapping gate | ID-based auth cutover | 100% required resources mapped or explicitly quarantined; zero unresolved ambiguous/invalid mappings for cutover scope |
| G3 Dual-write gate | Read-ID-first cutover | App writes `workplace_id` and legacy string where applicable; parity checks pass |
| G4 AuthZ gate | Manager/staff workplace auth cutover | ID-based resolver verified; fail-closed on ambiguous/unmapped; no in-memory success fallback; cross-org tests pass |
| G5 Evaluation gate | Staffing requirements delegation consideration | Workplace ID included in uniqueness/read/eval; regression + parity tests pass; Owner-only boundary still enforced unless separately approved |
| G6 Legacy removal gate | Any legacy field removal | Separate reviewed migration; verified no reads/writes; rollback plan; backup/snapshot |

---

### Migration 1 — Core workplace entities

**Purpose:** Establish canonical org-scoped workplace entity.

**Tables/columns affected:**
- Create `workplaces`.
- Additive unique constraint on `workplaces(id, team_id)` for composite FKs.
- Optional additive `UNIQUE(id, team_id)` on `teams` not needed (teams PK is id); composite FK from workplaces to teams uses `team_id -> teams(id)`.

**Proposed schema details:**
- `workplaces`: `id PK`, `team_id NOT NULL FK teams(id) ON DELETE RESTRICT`, `name VARCHAR(120) NOT NULL`, `name_normalized VARCHAR(120) NOT NULL`, `status VARCHAR(20) NOT NULL CHECK ACTIVE/INACTIVE`, `created_at/updated_at`, `created_by/updated_by/deactivated_at/deactivated_by`.
- Constraints: `UNIQUE(team_id, name_normalized)` (PD-3.2-001), `UNIQUE(id, team_id)`, `CHECK(name_normalized = lower(btrim(name)))`, `CHECK(char_length(btrim(name))>0)`.

**Indexes:** `(team_id, status)`, `(team_id, created_at DESC)`; unique covers normalized lookup.

**RLS/FORCE RLS:** Enable + force RLS; `rota_tenant_isolation` USING/WITH CHECK `team_id::text = current_setting('app.current_tenant_id', true)`.

**Backfill:** None (new table). Optional seed/import from approved legacy mapping is a later controlled data task, not automatic schema backfill.

**Validation queries:**
```sql
SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname='workplaces';
SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='workplaces'::regclass;
SELECT team_id, name_normalized, COUNT(*) FROM workplaces GROUP BY 1,2 HAVING COUNT(*)>1;
```

**Application dependencies:** Owner-only workplace admin endpoints (future implementation); no behavior change until app uses table.

**Tests required:** RLS isolation, same-org insert/read, case/whitespace duplicate rejection, RESTRICT behavior, deactivated status visibility.

**Rollback:** Additive table; if unused, can remain. If used, rollback requires data export and dependent-feature disablement. No cascade delete.

**Precondition for next phase:** M1 applied, RLS/constraints verified.

---

### Migration 2 — Membership workplace relationships

**Purpose:** Represent primary/authorized/manager-scope relationships explicitly (PD-3.2-002/003).

**Tables/columns affected:**
- Create `membership_workplaces`.
- Add additive `UNIQUE(id, team_id)` to `team_memberships` if required for composite FK `(membership_id, team_id) -> team_memberships(id, team_id)`. Verify existing constraints first.

**Proposed schema details:**
- `membership_workplaces`: `id PK`, `team_id NOT NULL`, `membership_id NOT NULL`, `workplace_id NOT NULL`, `relationship_type VARCHAR(30) NOT NULL CHECK IN ('STAFF_PRIMARY','STAFF_AUTHORIZED','MANAGER_SCOPE')`, `status VARCHAR(20) NOT NULL CHECK IN ('ACTIVE','INACTIVE')`, timestamps/actor fields.
- Same-org composite FKs: `(membership_id, team_id) -> team_memberships(id, team_id) ON DELETE CASCADE`; `(workplace_id, team_id) -> workplaces(id, team_id) ON DELETE RESTRICT` (PD-3.2-010).
- Uniqueness: `UNIQUE(membership_id, workplace_id, relationship_type)`, `UNIQUE(id, team_id)`, partial unique `UNIQUE(membership_id) WHERE relationship_type='STAFF_PRIMARY' AND status='ACTIVE'`.

**Indexes:** `(team_id, membership_id, status)`, `(team_id, workplace_id, relationship_type, status)`, `(membership_id, relationship_type, status)`.

**RLS/FORCE RLS:** Enable + force RLS, tenant policy on `team_id`.

**Backfill:** No automatic backfill from legacy strings without Owner-approved unambiguous mapping (PD-3.2-006). Mapping/quarantine tooling produces candidates; Owner remediation required.

**Validation queries:**
```sql
-- cross-org integrity
SELECT mw.id FROM membership_workplaces mw
JOIN team_memberships tm ON tm.id=mw.membership_id AND tm.team_id=mw.team_id
JOIN workplaces w ON w.id=mw.workplace_id AND w.team_id=mw.team_id
WHERE mw.team_id<>tm.team_id OR mw.team_id<>w.team_id;
-- one active primary
SELECT membership_id, COUNT(*) FROM membership_workplaces
WHERE relationship_type='STAFF_PRIMARY' AND status='ACTIVE' GROUP BY 1 HAVING COUNT(*)>1;
```

**Application dependencies:** ID-based resolver, Owner workplace assignment UI/endpoints, Manager scope configuration.

**Tests required:** primary uniqueness, multiple additional authorized workplaces, manager scope isolation, cross-org FK rejection, RLS, fail-closed unresolved scope.

**Rollback:** Additive. Disable feature flags; do not broaden access.

**Precondition for next phase:** M2 applied; mapping/quarantine process defined; G1 pass.

---

### Migration 3 — Shift workplace IDs and compatibility

**Purpose:** Add canonical workplace ID to shifts while preserving legacy `branch` (PD-3.2-011 initial phase).

**Tables/columns affected:**
- `shifts`: add `workplace_id VARCHAR(36) NULL`.
- Additive `UNIQUE(id, team_id)` on `shifts` if needed for composite FK targets (review/decision tables and future same-org references).
- FK `(workplace_id, team_id) -> workplaces(id, team_id) ON DELETE RESTRICT`.
- Preserve `shifts.branch`.

**Indexes:** `(team_id, workplace_id)`, optionally `(team_id, workplace_id, start_time)` for schedule queries.

**RLS/FORCE RLS:** Existing shifts RLS remains; no weakening.

**Backfill requirements:**
- Only unambiguous same-org mapped legacy `branch` values.
- Ambiguous/unmapped rows quarantined (PD-3.2-006).
- Backfill job idempotent, audited, batched.

**Dual-read/dual-write (PD-3.2-005/013):**
- Dual-write: when app sets workplace, write `workplace_id` and legacy `branch` display/compat value.
- Dual-read: prefer `workplace_id`; fallback to legacy only if strictly unambiguously mapped to same-org workplace.
- Feature flag: `workplace_id_read_first`, `workplace_id_write`, `legacy_branch_compat_read` (names illustrative).
- Block cutover on unresolved ambiguous/invalid mappings in shift scope.

**Validation queries:**
```sql
SELECT COUNT(*) AS unmapped_shifts FROM shifts
WHERE workplace_id IS NULL AND branch IS NOT NULL AND btrim(branch) <> '';
SELECT s.id FROM shifts s LEFT JOIN workplaces w ON w.id=s.workplace_id AND w.team_id=s.team_id
WHERE s.workplace_id IS NOT NULL AND w.id IS NULL;
```

**Application dependencies:** shift create/update/publish/copy/claim/authZ paths, schedule builder, absence linked-shift checks, deactivation review.

**Tests required:** backfill correctness, ambiguous branch quarantine, dual-read/write parity, cross-org FK rejection, no silent mapping, historical shift preservation.

**Rollback:** Disable read-first/cutover flags; keep additive column; preserve legacy branch.

**Precondition for next phase:** G2/G3 for shift scope, shift authZ parity tests pass.

---

### Migration 4 — Workplace-scoped weekly staffing requirements

**Purpose:** Make staffing requirements genuinely workplace-scoped (PD-3.2-007).

**Tables/columns affected:**
- `weekly_staffing_requirements`: add `workplace_id VARCHAR(36) NULL` additive; later required for scoped model.
- FK `(workplace_id, team_id) -> workplaces(id, team_id) ON DELETE RESTRICT`.
- Replace unique key: from `(team_id, week_start, day_of_week, shift_window, department)` to `(team_id, workplace_id, week_start, day_of_week, shift_window, department)` after backfill/verification.
- Keep legacy `branch` during compatibility.

**Indexes:** `(team_id, workplace_id, week_start)`, `(team_id, week_start, day_of_week)` as needed by reads.

**RLS/FORCE RLS:** Existing RLS preserved.

**Backfill requirements:**
- Map legacy branch only when unambiguous same-org.
- Unmapped/ambiguous rows quarantined; Owner remediation required.
- Existing org-wide rows cannot be safely split without Owner decision; quarantine/report.

**Application dependencies:** schedule builder GET/PUT, conflicts/evaluation logic, permission boundary (Owner-only until verified; PD-3.2-007/IMPL-3.1-001).

**Validation queries:**
```sql
SELECT COUNT(*) FROM weekly_staffing_requirements WHERE workplace_id IS NULL;
SELECT team_id, workplace_id, week_start, day_of_week, shift_window, department, COUNT(*)
FROM weekly_staffing_requirements
GROUP BY 1,2,3,4,5,6 HAVING COUNT(*)>1;
```

**Tests required:** workplace-scoped uniqueness, evaluation by workplace, no cross-workplace overwrite, Owner-only enforcement until separate approval, backfill/quarantine.

**Rollback:** High-risk key change; snapshot/backup before key swap; feature flag to disable scoped eval path; do not broaden Manager access.

**Precondition for next phase:** G5 pass for scoped model; Owner-only boundary preserved.

---

### Migration 5 — Deactivation review and decisions

**Purpose:** Enforce PD-3.2-004/009 deactivation workflow with explicit future-shift decisions.

**Tables/columns affected:**
- Create `workplace_deactivation_reviews`.
- Create `workplace_deactivation_shift_decisions`.
- Optional additive columns on `workplaces` already included (`deactivated_at/by`).

**Schema details:**
- Reviews: `team_id`, `workplace_id`, `status`, requester/reviewer/applied metadata, JSONB summary, notes.
- Decisions: `review_id`, `shift_id`, `decision` CHECK in approved enum, `target_workplace_id` nullable, decision/applied metadata, note.
- Same-org composite FKs: review->workplace; decision->review; decision->shift `(shift_id, team_id)`; decision->target workplace if present.
- Unique: one decision per `(review_id, shift_id)`.

**Indexes:** review `(team_id, workplace_id, status)`, decisions `(review_id)`, `(shift_id)`.

**RLS/FORCE RLS:** Enable + force RLS on both tables.

**Atomicity/stale-preview/idempotency/auditability:**
- Transactional apply: lock review + affected shifts; verify shift state still matches review snapshot/version; verify every affected future shift has explicit decision; apply decisions; mark workplace inactive; mark review applied.
- Stale preview protection: store snapshot hash/version or compare current shift set/status/workplace/assignment before apply.
- Idempotency: `apply` endpoint/operation requires idempotency key; repeated same key returns same result; conflicting key/payload rejected.
- Auditability: record actor, timestamp, reason, before/after, original/destination workplace IDs, resulting status. Compatible with future Stage 3.3 immutable audit.

**Validation queries:**
```sql
SELECT r.id FROM workplace_deactivation_reviews r
JOIN workplace_deactivation_shift_decisions d ON d.review_id=r.id AND d.team_id=r.team_id
LEFT JOIN shifts s ON s.id=d.shift_id AND s.team_id=r.team_id
WHERE s.id IS NULL;
SELECT review_id, COUNT(*) FILTER (WHERE decided_at IS NULL) AS undecided
FROM workplace_deactivation_shift_decisions GROUP BY 1 HAVING COUNT(*) FILTER (WHERE decided_at IS NULL)>0;
```

**Application dependencies:** Owner-only deactivation workflow UI/API; shift reassignment/cancel/reopen logic with existing model safety checks.

**Tests required:** no completion with undecided shifts, no silent changes, stale preview rejection, idempotent replay, cross-org FK rejection, `UNASSIGN_AND_REOPEN` only when safely representable.

**Rollback:** Additive tables; disable workflow feature flag; no workplace deactivation applied without complete review.

**Precondition for next phase:** M1-M3 in place; Owner workflow implemented and audited.

---

### Later resource migration phases (PD-3.2-011 subsequent)

| Resource | Direct `workplace_id`? | Rationale / treatment | Phase notes |
|---|---|---|---|
| Employee requests / availability (`time_off_requests`, `staff_availability`, `availability_change_requests`) | **Prefer direct historical/snapshot reference when request is workplace-relevant; otherwise derive carefully.** | PD-3.0-013 requires complete relevant workplace scope; request-time context must remain stable. Add nullable `workplace_scope_snapshot`/`workplace_id` fields as approved; derive only when reliably provable. | After core workplace ID + resolver stable. |
| Absences (`absence_reports`) | **Derive from linked shift when `shift_id` present; direct workplace snapshot for no-shift cases if approved.** | Linked shift already authoritative by PD-3.0-013; no-shift cases need explicit snapshot to avoid ambiguity. | After shift workplace_id cutover. |
| Time entries (`time_entries`) | **Prefer direct `workplace_id` snapshot at clock-in/shift association time.** | Historical payroll/attendance must remain stable if shift/workplace changes later. | After shifts/workplace resolver stable. |
| Shift swaps (`shift_swaps`) | **Derive from shift; optionally snapshot original/destination workplace IDs in history.** | Swap is shift-bound; stable historical snapshot useful for audit. | After shift workplace_id cutover. |
| Disputes (`shift_disputes`) | **Derive from shift plus historical snapshot.** | Dispute investigation needs stable context. | After shift workplace_id cutover. |
| Activity/history records (`activity_feed`/future audit tables) | **Direct stable snapshot fields in payload/event record.** | History must not become misleading on rename/deactivation (PD-3.2-011/3.3 direction). Store `workplaceId` + `workplaceNameSnapshot`. | With Stage 3.3-compatible audit design; interim structured payloads possible. |

**Rule:** No indiscriminate IDs. Each addition requires same-org FK/RLS/index/test plan and backfill/quarantine rules.

---

## 20. Authorization and Security Requirements (Planning invariants)

- Owner authority organisation-wide, org-scoped.
- Manager authority explicit workplace-scoped via `MANAGER_SCOPE`, never inferred from role or staff assignment.
- Manager permissions separately configured and DB-authoritative.
- STAFF access restricted to actual membership/workplace relationships.
- Missing/ambiguous/cross-org/unresolved scope fails closed.
- No automatic expansion to org-wide authority.
- Existing Manager grants not silently backfilled.
- Weekly staffing requirements Owner-only until workplace-scoped implementation verified and separately approved for delegation.
- Tenant relationships enforced by DB constraints and RLS/FORCE RLS, not app-only checks.

---

## 21. Testing Strategy (Implementation plan)

| Area | Required tests |
|---|---|
| Name uniqueness | case/whitespace variants rejected same org; different org allowed; rename normalization |
| Cross-org FKs | membership_workplaces, shifts.workplace_id, staffing requirements, review decisions reject cross-org references |
| RLS/FORCE RLS | all new tables isolated by `app.current_tenant_id`; no cross-tenant read/write |
| Primary workplace | one ACTIVE STAFF_PRIMARY per membership; multiple STAFF_AUTHORIZED allowed |
| Manager scope | MANAGER_SCOPE only; no inference from STAFF_PRIMARY/AUTHORIZED; no implicit org-wide |
| Inactive workplace | blocked for new scheduling/assignment/publish/copy/claim; history visible |
| Future-shift decisions | completeness required; no silent defaults; explicit Owner confirmation; every decision metadata captured |
| Stale deactivation preview | snapshot/state changed => reject apply |
| Idempotent replay | same idempotency key/payload same result; conflicting payload rejected |
| Legacy ambiguity | unmapped/ambiguous/cross-org/inconsistent quarantined; fail closed; no broadening |
| Backfill correctness | only unambiguous same-org mappings applied; idempotent; audited |
| Staffing requirements | workplace in uniqueness/read/eval; no cross-workplace overwrite; Owner-only until verified |
| Historical preservation | rename/deactivate does not mislead history; snapshots retained |
| Rollback safety | feature flag rollback preserves fail-closed; no access broadening; additive schema safe |

---

## 22. Recommended Implementation Order (after explicit approval)

1. Confirm remaining §18 implementation-detail approvals.
2. Migration 1 (workplaces) + tests/RLS/FK verification.
3. Migration 2 (membership_workplaces) + additive unique constraints as needed.
4. Mapping/quarantine tooling + Owner remediation workflow (design/impl approval).
5. Migration 3 (shifts.workplace_id) + dual-write/read-first flags + backfill.
6. ID-based resolver cutover for shift/schedule/request critical paths (G2-G4).
7. Migration 4 (workplace-scoped staffing requirements) + G5; keep Owner-only.
8. Migration 5 (deactivation review/decisions).
9. Subsequent resource phases per §19 table.
10. Legacy removal only after G6 and separate reviewed migration.

**Historical stop condition:** This planning baseline ended before implementation. Current status is tracked at the top of this document; do not read this section as evidence that the remaining migrations or authorization cutover are complete.

