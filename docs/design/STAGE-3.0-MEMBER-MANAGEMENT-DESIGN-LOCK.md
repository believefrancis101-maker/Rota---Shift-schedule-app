# Rota Stage 3.0 — Member Management & Access Control
## Product and Architecture Design Lock

**Status:** DESIGN LOCK — Documentation only.  
**Document path:** `docs/design/STAGE-3.0-MEMBER-MANAGEMENT-DESIGN-LOCK.md`  
**Date:** 2026-11-28  
**Baseline:** Stage 2A `d7e1736`, Stage 2B `9fa9af5` (preserved; no implementation changes in this task)  
**Scope:** Member Management & Access Control blueprint for Stage 3. This document is the authoritative Stage 3.0 design reference.

> **Boundary:** This is a design/documentation artifact only. No application source code, database schemas/migrations, API routes/permissions, authentication/authorization implementation, frontend screens, tests, or dependencies were modified by this task. Stage 3.1 implementation has **not** begun.

---

## Table of Contents

- [1. Purpose and Scope](#1-purpose-and-scope)
- [2. Product Decision Register](#2-product-decision-register)
- [3. Audit Findings Preserved (Stage 3 Read-Only Audit)](#3-audit-findings-preserved-stage-3-read-only-audit)
- [4. Current Implementation vs Proposed Design](#4-current-implementation-vs-proposed-design)
- [5. Membership Lifecycle State Diagram](#5-membership-lifecycle-state-diagram)
- [6. Workplace Entity and Membership Relationship Proposal](#6-workplace-entity-and-membership-relationship-proposal)
- [7. Existing Invitation Workflow Improvement Specification](#7-existing-invitation-workflow-improvement-specification)
- [8. Immutable Audit Architecture](#8-immutable-audit-architecture)
- [9. Event Taxonomy](#9-event-taxonomy)
- [10. Manager Dispute Investigation and History Retrieval](#10-manager-dispute-investigation-and-history-retrieval)
- [11. Suspension and Removal Consequences](#11-suspension-and-removal-consequences)
- [12. Authorization, RBAC, and Permission Matrix](#12-authorization-rbac-and-permission-matrix)
- [13. API Endpoint Proposal](#13-api-endpoint-proposal)
- [14. Database Migration Proposal](#14-database-migration-proposal)
- [15. Frontend Screen and Navigation Proposal](#15-frontend-screen-and-navigation-proposal)
- [16. Implementation Dependencies and Testing Strategy](#16-implementation-dependencies-and-testing-strategy)
- [17. Recommended Incremental Implementation Order](#17-recommended-incremental-implementation-order)
- [18. Unresolved Product and Architecture Decisions](#18-unresolved-product-and-architecture-decisions)
- [19. Documentation Control](#19-documentation-control)

---

## 1. Purpose and Scope

This document locks the Stage 3.0 product and architecture blueprint for **Member Management & Access Control**. It synthesizes the read-only Stage 3 audit and the approved future-shift handling decision.

### Objectives
- Establish a clear, product-approved implementation blueprint before Stage 3.1.
- Preserve existing invitation, membership, scheduling, and authorization behavior until intentionally changed in approved stages.
- Design for multi-org safety, workplace-scoped authorization, immutable auditability, and org-specific scheduling rules.
- Prevent rebuilding existing workflows where improvement is possible.

### Non-goals (this stage)
- No code implementation.
- No schema/migration changes.
- No route/permission/auth changes.
- No UI implementation.
- No test/package changes.
- No commit/push.

### Design Principles
- **Current vs proposed:** Every major section distinguishes observed current implementation from proposed design.
- **Org-specific membership authority:** `team_memberships` (org-scoped) is authoritative; `users.membership_status` is not.
- **Org-specific scheduling:** Organizations define their own staffing requirements, scheduling rules, working patterns, and operational constraints. Rota must not invent universal capacities, staffing limits, working-hour thresholds, fatigue rules, or employment policies.
- **Deny by default:** Sensitive operations require DB-authoritative membership, role, and workplace checks.
- **Immutable audit:** History is append-only, DB-protected, and correction-by-new-event.
- **No silent mutation:** Future shifts/pending activities are never silently deleted, unassigned, reassigned, or canceled.

---

## 2. Product Decision Register

| Decision ID | Decision | Status | Date | Owner/Scope | Notes |
|---|---|---|---|---|---|
| **PD-3.0-001** | **Future-shift handling on suspension/removal:** Manager reviews every relevant impact before suspension or removal. Manager may temporarily retain selected future assignments as explicit, documented, auditable exceptions. Every required future-shift and pending-activity decision must be resolved and confirmed before the operation completes. Stale impact previews must be detected and re-reviewed. Operations must be transactional where possible, idempotent, concurrency-safe, and fully audited. | **APPROVED — LOCKED** | 2026-11-28 | Product / Stage 3.4 | Binding for all Stage 3 implementation. No suspension/removal completion with unresolved required decisions. No frontend-only validation. |
| PD-3.0-002 | Canonical append-only audit event store with separate personal/admin read models/views is preferred over two independently written audit tables. | **APPROVED — LOCKED** | 2026-12-01 | Architecture / Stage 3.3 | Promoted from `PROPOSED — PENDING LOCK` at Stage 3.0 Final Design Lock. |
| PD-3.0-003 | Workplace model migrates from `assigned_branch/authorized_branches` arrays to first-class workplace entities with compatibility bridge. | **APPROVED — LOCKED (via PD-3.2-001..013)** | 2026-11-29 | Architecture / Stage 3.2 | Schema M1/M2a/M2b (`012`, `013`, `015`) applied and DB-verified (A4); app cutover pending in Stage 3.2. |
| PD-3.0-004 | Membership lifecycle adds explicit org-scoped states including `SUSPENDED` and `REMOVED` (and invitation interaction semantics) with history/audit. | **APPROVED — LOCKED** | 2026-12-01 | Product+Architecture / Stage 3.4 | Promoted from `PROPOSED — PENDING LOCK` at Stage 3.0 Final Design Lock. `users.membership_status` remains non-authoritative. |
| PD-3.0-005 | Invitation acceptance becomes token-bound and verified-identity bound; public lookup/unauth join trust paths hardened. | **APPROVED — LOCKED** | 2026-12-01 | Security / Stage 3.1/3.5 | Promoted from `PROPOSED — PENDING LOCK` at Stage 3.0 Final Design Lock. Preserves existing invite workflow where practical; reinforced by `PD-3.0-014`. |
| PD-3.0-006 | Audit retention/archive policy, export formats, and “schedule viewed/opened” privacy granularity. | **RESOLVED — LOCKED (see UD-3.0-01..03)** | 2026-12-01 | Product/Legal/Security | Resolved at Stage 3.0 Final Design Lock; retention & statutory data-access obligations remain subject to applicable legal requirements. |
| **PD-3.0-007** | **Organisation Owner controls individual Manager permissions.** Selecting the Manager role does not automatically grant unrestricted management access. The Organisation Owner configures the permissions of each Manager individually when adding them. Each Manager can have a different permission set within the same organisation. The Owner can subsequently modify or revoke a Manager's permissions. Manager permissions are specific to the organisation in which they are granted. Permissions must be checked together with the Manager's authorised workplace scope. A Manager cannot grant themselves additional permissions. A Manager cannot grant another user permissions beyond their own authority. Permission enforcement must be server-side; hiding interface elements is not authorization. Permission changes must be recorded in the immutable administrative audit history planned for Stage 3.3. The Owner retains organisation ownership authority; Manager is not equivalent to Owner. | **APPROVED ? LOCKED** | 2026-11-28 | Product / Stage 3.1 RBAC foundation | Binding for Stage 3.1+. No implicit unrestricted Manager permission set. No frontend-only permission enforcement. |
| **PD-3.0-008** | **RBAC v1 permission catalogue.** Approve the documented canonical permission catalogue as RBAC v1, subject to final validation of stable permission identifiers, descriptions, and API coverage. Do not invent permissions for non-existent functionality. | **APPROVED ? LOCKED** | 2026-11-28 | Product / Stage 3.1 RBAC foundation | Binding for Stage 3.1. Catalogue in ?12.3 is the v1 baseline; implementation may only add clarifying validation, not new non-existent capability permissions. |
| **PD-3.0-009** | **High-risk permission boundaries.** For RBAC v1: member suspension and removal are Owner-only; workplace administration is Owner-only; organisation settings administration is Owner-only; report exports may be delegated through a specific, explicit permission; ordinary operational permissions may be delegated individually; Owner-only permissions cannot be granted by Managers. | **APPROVED ? LOCKED** | 2026-11-28 | Product / Stage 3.1 RBAC foundation | Binding for Stage 3.1+. Overrides any ambiguous delegability in v1 catalogue; Owner-only permissions never Manager-delegable. |
| **PD-3.0-010** | **Permission profiles.** Defer reusable permission profiles for the initial RBAC v1 release. The Owner configures each Manager's permissions individually. Do not introduce mandatory or fixed permission presets. | **APPROVED ? LOCKED** | 2026-11-28 | Product / Stage 3.1 RBAC foundation | Binding for RBAC v1. No profile/preset feature in Stage 3.1. |
| **PD-3.0-011** | **Existing Manager transition.** Existing Managers must receive explicit Owner review and permission assignment. Until configured, existing Managers must be denied protected Manager operations. Do not automatically grant existing Managers unrestricted or default permissions. Preserve existing membership records and organisation relationships. Document any required Owner review workflow or operational restrictions. | **APPROVED ? LOCKED** | 2026-11-28 | Product / Stage 3.1 RBAC foundation | Binding for Stage 3.1 migration/rollout. Fail closed for unconfigured existing Managers. |
| **PD-3.0-012** | **Permission resolution and revocation.** Every protected request must resolve permissions against authoritative database state. Permission changes and revocations must take effect on subsequent protected server authorization checks, including requests made through existing sessions. If caching is introduced later, use an authorization version that changes whenever permissions change. Do not rely on stale JWT permission claims. | **APPROVED ? LOCKED** | 2026-11-28 | Product / Stage 3.1 RBAC foundation | Binding for Stage 3.1. DB-authoritative per-request resolution required; no stale JWT permission claims. |
| **PD-3.0-013** | **Employee-level request workplace authorization.** Managers reviewing employee-level availability/time-off requests must have the relevant review permission and workplace authority over EVERY relevant employee workplace during the relevant period; complete workplace scope must be reliably established or approval is Owner-only. Absence management is separate: linked shift branch is the actual resource workplace; no-shift absences are Owner-only for branch-scoped Managers. | **APPROVED — LOCKED** | 2026-11-29 | Product / Stage 3.1 | Binding for Stage 3.1+. See §2.1 for full decision. |
| **PD-3.0-014** | **Universal organisation invitation codes are join-request mechanisms only.** Universal codes create a `PENDING` join request only and never activate membership, consume personal invitations, grant workplace authorisation, expose schedules, or grant permissions. Activation requires explicit review and assignment of primary workplace, any additional authorised workplaces, and department/role/position. | **APPROVED — LOCKED ADDENDUM** | 2026-11-30 | Product / Stage 3.1+ | Binding addendum recorded in [STAGE-3.0-MEMBER-MANAGEMENT-LOCK-ADDENDUM-PD-3.0-014.md](STAGE-3.0-MEMBER-MANAGEMENT-LOCK-ADDENDUM-PD-3.0-014.md). |

### 2.1 PD-3.0-013 — Employee-Level Request Workplace Authorization (APPROVED — LOCKED)

Status: **APPROVED — LOCKED**  
Approval date: **2026-11-29**

The decision applies to both employee-level availability requests and time-off requests.

1. A Manager must have the relevant review permission.
2. A Manager may approve an employee-level availability or time-off request only if they have workplace authority over EVERY workplace where the employee is authorised to work during the relevant period.
3. If any relevant workplace is outside the Manager's authorised workplace scope, the Manager must not approve the request.
4. If the employee's complete relevant workplace scope cannot be established reliably, approval is Owner-only.
5. The absence of currently published or assigned shifts does not mean a request has no workplace impact.
6. Existing affected shifts must also be checked, but they do not replace the requirement to establish the employee's complete workplace eligibility.
7. Workplace authorization must use authoritative database state and be enforced server-side.
8. A Manager must never gain access merely because the employee also works at one of the Manager's workplaces.
9. Owner organisation-wide authority remains subject to the existing organisation membership and permission architecture.

#### Separate rule for absence management

Absence management is not governed by the employee-level request rule above.

- When an absence report has a linked `shift_id`, authorize using the actual linked shift's workplace (`shifts.branch`).
- Verify the linked shift belongs to the same organisation.
- If the shift is missing, cross-organisation, or has an unverifiable workplace, fail closed.
- If `shift_id` is NULL, branch-scoped Managers cannot manage the report. Owner handling is permitted under the organisation-wide authority model.

---

## 3. Audit Findings Preserved (Stage 3 Read-Only Audit)

The following important findings from the Stage 3 read-only audit are preserved and must inform implementation.

| ID | Area | Finding (Current) | Classification | Design implication |
|---|---|---|---|---|
| AF-01 | Invitation acceptance | Acceptance is not token-bound; signup/join can accept by email+code paths. | Confirmed security gap | PD-3.0-005; token-bound + verified identity. |
| AF-02 | Join endpoint | `POST /api/teams/join` can trust body-supplied identity when no valid bearer token is present. | Confirmed security gap | Stage 3.1 hardening; authenticated/verified identity or proof-of-possession. |
| AF-03 | Invite lookup | `GET /api/invites/lookup` exposes pending invite metadata publicly. | Confirmed security gap | Restrict/minimize/proof-of-possession; rate limit. |
| AF-04 | Invite lifecycle gaps | No resend endpoint, no invitee decline endpoint/UI, no frontend cancel, lazy expiry, duplicate pending email possible. | Confirmed gaps | Stage 3.5 invitation hardening. |
| AF-05 | Membership authority | `users.membership_status`/role can be confused with org-specific membership; client overwrites global status from selected membership. | Confirmed architectural risk | `team_memberships` authoritative; UI/authz use active org membership. |
| AF-06 | JWT authz | Access token lacks membershipStatus/workplace scope; `authenticate`/`requireRole`/tenant isolation do not DB-check active membership. | Confirmed gap | DB-authoritative checks for sensitive routes; session/authz version or equivalent invalidation on lifecycle/permission changes; role+permission+workplace checks (PD-3.0-007). |
| AF-07 | Workplace model | `assigned_branch/authorized_branches` are free-text arrays; no first-class workplace entity. | Confirmed limitation | Stage 3.2 workplace entity model + compatibility bridge. |
| AF-08 | Workplace enforcement | Same-org cross-workplace leakage possible through multiple routes (time entries, disputes, requests, schedule builder branch filter, overview fallback, peer swap checks, manager JWT-only paths). | Confirmed security gap | Central workplace authorization; deny by default. |
| AF-09 | Suspension/removal | No member suspension/removal/reinstatement implementation; review route only APPROVE/REJECT. | Confirmed gap | Stage 3.4 lifecycle with PD-3.0-001. |
| AF-10 | Future shifts on status change | Membership status changes do not revalidate future shift assignments; reject does not unassign future shifts. | Confirmed gap | Impact preview + explicit decisions + transactional audit. |
| AF-11 | Activity/audit immutability | `activity_feed` is not append-only/immutable at DB privilege level; broad table grants; no UPDATE/DELETE trigger protection observed. | Confirmed security/compliance gap | Stage 3.3 canonical append-only audit store. |
| AF-12 | Audit coverage | Many required events missing (assignment CRUD, failed claims, views/searches, swap request/reject/manager review, disputes, admin actions, history retrieval/export). | Confirmed gap | Event taxonomy + transactional/outbox writers. |
| AF-13 | History retrieval | No date-range/type/workplace/outcome/shift-filtered member history API; no audit export; retrieval/export not audited. | Confirmed gap | Stage 3.7 history APIs and audited exports. |
| AF-14 | Dispute workflow | Dispute create/review exist but no GET/list dispute API found; mobile dispute behavior partially local-only. | Confirmed gap | Server-backed dispute APIs and immutable dispute audit events. |
| AF-15 | Tests | No suspension/removal/workplace bypass/audit immutability/date-range history/export frontend coverage observed; security audit env-sensitive. | Confirmed gap | Stage 3.8 test matrix and env provisioning. |

---

## 4. Current Implementation vs Proposed Design

| Domain | Current implementation (observed) | Proposed design (Stage 3) |
|---|---|---|
| Org membership authority | `team_memberships` exists; `users.membership_status` also exists and can confuse clients | `team_memberships` sole authority for org access; `users.membership_status` legacy compatibility only |
| Membership states | PENDING/ACTIVE/REJECTED observed; no suspension/removal workflow | Explicit lifecycle including SUSPENDED/REMOVED with audited transitions and history |
| Workplace model | `assigned_branch`, `authorized_branches` string/array fields | First-class `workplaces` + membership-workplace relations; compatibility bridge |
| Authz | JWT role/team trusted in many routes; some DB-authoritative paths exist (schedule builder, claim) | Central DB-authoritative membership/role/permission/workplace/resource guard for all sensitive routes; role, permission, and workplace scope are separate authorization dimensions (PD-3.0-007) |
| Manager permissions | Manager role treated as broad/coarse role in current routes; no per-manager permission catalogue or assignment model | Owner configures each Manager's permissions individually; no implicit unrestricted Manager permission set; permissions org-specific, server-enforced, auditable (PD-3.0-007) |
| Invitations | Create/list/cancel/resolve/open/lookup/join/signup exist; token-bound acceptance missing | Preserve workflow; add token-bound verified acceptance, resend, decline, duplicate prevention, audit; Manager invite includes Configure Manager Access step (PD-3.0-007) |
| Activity history | `activity_feed` exists; mutable privileges; incomplete coverage | Canonical append-only audit event store + personal/admin read projections; legacy feed bridged |
| Dispute investigation | Dispute table/routes partial; no history timeline/export API | Server-backed dispute + member timeline + filters + audited exports |
| Suspension/removal future shifts | No workflow; no impact preview | PD-3.0-001 mandatory impact preview, per-shift decisions, stale-preview detection, transactional audited execution |

---

## 5. Membership Lifecycle State Diagram

### 5.1 Current implementation (observed)
- `team_memberships`: org-scoped membership row with role/status/branch/staff IDs/scheduling limits.
- Membership statuses observed: `PENDING`, `ACTIVE`, `REJECTED`.
- `POST /api/teams/:teamId/members/:userId/review` supports `APPROVE`/`REJECT` only.
- No member suspension, reinstatement, or removal endpoints.
- `users.membership_status` is global and not authoritative for multi-org membership.

### 5.2 Proposed state machine (org-specific)

```mermaid
stateDiagram-v2
    [*] --> INVITED: Owner/authorized Manager (with permission) creates invite
    INVITED --> PENDING: Invitee accepts via token-bound verified flow
    INVITED --> DECLINED_INVITE: Invitee declines
    INVITED --> CANCELLED_INVITE: Owner/authorized Manager (with permission) cancels
    INVITED --> EXPIRED_INVITE: Expiry/system sweep

    PENDING --> ACTIVE: Approved/activated by policy
    PENDING --> REJECTED: Owner/authorized Manager (with permission) rejects
    PENDING --> REMOVED: Owner/authorized Manager (with permission) removes pending member

    ACTIVE --> SUSPENDED: Owner/authorized Manager (with permission) suspends with impact workflow
    SUSPENDED --> ACTIVE: Owner/authorized Manager (with permission) reinstates
    ACTIVE --> REMOVED: Owner/authorized Manager (with permission) removes with impact workflow
    SUSPENDED --> REMOVED: Owner/authorized Manager (with permission) removes with impact workflow

    REJECTED --> INVITED: New invite issued (new invitation record)
    REMOVED --> INVITED: New invite issued (new invitation record)

    REJECTED --> [*]
    REMOVED --> [*]
```

> `DECLINED_INVITE`, `CANCELLED_INVITE`, `EXPIRED_INVITE` are invitation states. Membership terminal states are org-specific and do not delete global user identity.

### 5.3 State definitions

| State | Type | Description | Normal org operations |
|---|---|---|---|
| `INVITED` | Invitation/pre-membership | Personal invite issued, awaiting token-bound acceptance | No |
| `PENDING` | Membership | Pending approval/activation in org | No |
| `ACTIVE` | Membership | Active member in org | Yes, subject to role/workplace |
| `SUSPENDED` | Membership | Temporarily disabled in this org only | No; limited read-only self-history allowed by policy |
| `REJECTED` | Membership/request outcome | Rejected by org manager/owner | No |
| `REMOVED` | Membership terminal | Removed from org; global account/multi-org memberships preserved | No |

### 5.4 Transition rules

| Transition | Actor | Authorization | Required checks | Audit |
|---|---|---|---|---|
| `* -> INVITED` | OWNER / MANAGER with `ORG.MEMBERS.INVITE` (scoped) | `invite:create` | Active actor, required permission, workplace scope, seat/policy checks, Manager permission config preserved | `INVITATION_CREATED` |
| `INVITED -> PENDING/ACTIVE` | Invitee + system | token-bound verified identity | valid token hash, unexpired, identity match, no duplicate active membership conflict | `INVITATION_ACCEPTED`, membership event |
| `INVITED -> DECLINED_INVITE` | Invitee | token-bound | pending invite, token valid | `INVITATION_DECLINED` |
| `INVITED -> CANCELLED_INVITE` | OWNER / MANAGER with `ORG.MEMBERS.MANAGE_INVITES` | `invite:cancel` | invite pending in org/scope, required permission | `INVITATION_CANCELLED` |
| `PENDING -> ACTIVE` | OWNER / MANAGER with `ORG.MEMBERS.REVIEW_JOIN_REQUESTS` | `member:approve` | seat/policy, DB-authoritative actor, required permission | `REQUEST_APPROVED`/membership activation event |
| `PENDING -> REJECTED` | OWNER / MANAGER with `ORG.MEMBERS.REVIEW_JOIN_REQUESTS` | `member:reject` | DB-authoritative actor, required permission | `REQUEST_REJECTED`/membership rejection event |
| `ACTIVE -> SUSPENDED` | OWNER / MANAGER with explicit lifecycle permission (default Owner-only; see ?12.3) | `member:suspend` | PD-3.0-001 impact workflow complete, stale-preview check, required permission | suspension/impact events |
| `SUSPENDED -> ACTIVE` | OWNER / MANAGER with explicit lifecycle permission (default Owner-only; see ?12.3) | `member:reinstate` | target currently suspended in org, required permission | `MEMBER_REINSTATED` |
| `ACTIVE/PENDING/SUSPENDED -> REMOVED` | OWNER / MANAGER with explicit lifecycle permission (default Owner-only; see ?12.3) | `member:remove` | PD-3.0-001 impact workflow complete; last-owner protections; required permission | removal/impact events |

### 5.5 Historical state preservation
- Current membership row holds current state only.
- Every transition writes immutable audit event and/or `membership_state_history` record in same transaction.
- Prior states remain queryable for authorized admin/dispute purposes.

### 5.6 Global status rule
- **Do not use `users.membership_status` as authoritative org membership state.**  
- All authorization, routing, and UI must use active org `team_memberships` state.

---

## 6. Workplace Entity and Membership Relationship Proposal

### 6.1 Current implementation (observed)
- `team_memberships.assigned_branch` and `authorized_branches` exist.
- `team_invitations` has same fields.
- No first-class `workplaces` table observed.
- RLS tenant-only; workplace checks partial/inconsistent.
- `isBranchAllowedForScope` allows non-STAFF and blank/no-branch cases, causing over-permissive behavior.

### 6.2 Proposed model

| Entity | Proposed purpose | Key fields (conceptual) | Why needed |
|---|---|---|---|
| `workplaces` | Org-defined workplace/location/unit | id, team_id, name, code, status, timezone/metadata, created/archived timestamps | Stable IDs; avoids free-text branch drift |
| `membership_workplaces` | Member-workplace assignment | id, team_id, membership_id, workplace_id, assignment_type, is_primary, assigned_by, effective/revoked timestamps | Supports one/multiple workplaces, reassignment, history |
| `workplace_manager_scopes` (optional) | Workplace-scoped manager permissions | membership_id, workplace_id, permission scope/role, effective/revoked | Enables workplace-scoped managers without org-wide overreach |
| `shift.workplace_id` | Canonical shift workplace FK | nullable during migration, then enforced where appropriate | Server-side authorization/filtering/reporting |
| `invitation_workplaces` / equivalent | Invite-time workplace scope | invitation_id, workplace_id, is_primary | Replaces free-text invite branch assignment |

### 6.3 Relationship rules
- An org can have multiple workplaces.
- A member may be assigned to one or multiple workplaces by explicit membership-workplace records.
- Workplace names/IDs are org-defined; Rota does not impose universal workplace structures.
- Manager permissions (PD-3.0-007) are individually configured by Owner and are org-specific. A Manager may exercise granted permissions only within explicitly authorised workplace scope. There is no implicit org-wide Manager access.
- All workplace-scoped operations require server-side authorization: active membership + required permission + workplace scope + resource-level checks.

### 6.4 Migration/compatibility implications
- **Dual-write phase:** write arrays/branch and new workplace IDs/tables.
- **Backfill:** create workplaces from distinct normalized branch values per org; map memberships/shifts/invitations.
- **Read preference:** new model authoritative after backfill verification.
- **Deprecation:** remove array/branch dependence after all clients/routes migrated.
- **Risk:** branch name normalization collisions; requires deterministic mapping and audit.

---

## 7. Existing Invitation Workflow Improvement Specification

### 7.1 Current implementation (observed)
- Existing routes: create/list/cancel invites, open/resolve/lookup, signup/join acceptance.
- Token hash stored, 7-day expiry, mailer delivery, deep-link bounce.
- Gaps: token not bound at acceptance; unauth join body trust; public lookup metadata; no resend/decline; no frontend cancel; duplicate pending email possible; lazy expiry.
- No Manager permission configuration step exists in invitation flow. Manager role currently implies broad role access in many routes (PD-3.0-007 addresses this).

### 7.2 Proposed improvements (preserve, do not rebuild)

| Area | Proposed design | Security/behavior impact |
|---|---|---|
| Token-bound acceptance | Accept only with valid token hash/proof bound to invite; validate org, status, expiry, identity | Closes email+code takeover gap |
| Verified identity ownership | Require verified email/authenticated matching identity before activation | Prevents unauthorized acceptance |
| Duplicate pending prevention | One active pending invite per org+normalized email (constraint/transactional rule) | Deterministic acceptance, cleaner UX |
| Resend | Resend regenerates token/expiry and invalidates prior token; audited | Operational recovery without rebuilding |
| Cancellation | Preserve existing cancel; add UI and audit | Complete lifecycle |
| Decline | Token-bound decline endpoint/UI; status DECLINED | Invitee control and audit |
| Expiry handling | Lazy checks on all read/accept paths + scheduled sweeper | Consistent status |
| Inviter workplace authorization | Inviter can assign only workplaces within scope; validate workplace IDs exist | Prevent privilege escalation |
| Status transitions | Explicit state machine and idempotent transitions | Deterministic behavior |
| Audit events | Emit invitation lifecycle events in canonical audit store | Compliance and dispute evidence |

### 7.3 Manager invitation flow (PD-3.0-007, APPROVED ? LOCKED)

When Owner adds a Manager, invitation flow MUST include explicit permission configuration:

1. Owner selects **Add Team Member**.
2. Owner selects **Manager** role.
3. Rota presents **Configure Manager Access**.
4. Owner selects individual permissions (from canonical catalogue; no implicit unrestricted set).
5. Owner assigns authorised workplace scope.
6. Rota displays a **permission summary** for confirmation (permissions, workplaces, org, role, inviter, expiry/conditions).
7. Owner creates the invitation.

**Rules:**
- Invitation must preserve intended permission configuration securely (server-side, token-bound/invitation-record bound; not client-only).
- Inviter must have authority for the action; for Manager permission assignment, default authority is Owner (`ORG.PERMISSIONS.MANAGE` Owner-only by PD-3.0-007).
- Inviter cannot grant permissions/workplace scope beyond their own authority.
- Team Member/Staff invitation behaviour remains separate from Manager permission configuration. Staff invites do not present Manager Configure Manager Access unless a role requiring delegated permissions is selected.
- Permission summary must be visible before final create confirmation.

**Edge cases (must be documented/handled in implementation):**
| Scenario | Required behaviour |
|---|---|
| Invitation expires | Pending invitation and its permission configuration become non-activatable; resend creates new token/expiry and preserves or explicitly reconfirms permission configuration per audit trail. |
| Invitation cancelled | Invitation cannot be accepted; configured permissions never become active. Audit event recorded. |
| Recipient accepts invitation | Acceptance binds to verified identity/token; membership becomes active only with the stored permission/workplace configuration approved at invite/create time (or latest Owner-approved pre-acceptance update). |
| Owner changes permissions before acceptance | Update stored invitation permission configuration server-side; audit before/after; acceptance uses latest approved configuration; notify/invalidate stale summary as needed. |
| Owner revokes invitation | Same as cancel; no access granted. |
| Manager's permissions changed after joining | Existing membership permission records updated; subsequent server authorization checks enforce new set; existing sessions/tokens do not retain revoked permissions; audit event recorded. |

### 7.4 Compatibility
- Preserve existing routes/screens where practical.
- Add resend/decline endpoints and UI actions.
- Add Manager Configure Manager Access UI/endpoint contracts.
- Deprecate unsafe behavior in join/lookup by staged hardening.
- Current invitation implementation does **not** yet support Manager permission configuration; Stage 3.1/3.5/3.6 must add it.

---

## 8. Immutable Audit Architecture

### 8.1 Current implementation (observed)
- `activity_feed` stores some events; DB default timestamps.
- Not immutable at DB privilege level (broad grants, no update/delete trigger protection observed).
- Incomplete event coverage; some client-local only.
- `emitScopedNotification` can swallow DB errors after domain writes for some flows.
- No dedicated admin audit store; no retrieval/export audit.

### 8.2 Proposed architecture decision

**Recommended (PD-3.0-002, proposed pending lock):** Canonical append-only audit event store with separate personal/admin read models/views.

| Option | Assessment |
|---|---|
| Two independently written audit tables | Rejected as primary model: drift, duplicate writes, consistency risk |
| Canonical append-only event store + projections/views | Recommended: single source of truth, consistent envelope, immutable controls, easier transactional integrity |

### 8.3 Required properties
- **Append-only:** no normal application UPDATE/DELETE.
- **DB protections:** runtime role INSERT/SELECT only on audit table; BEFORE UPDATE/DELETE trigger raises exception; migration/admin role separate.
- **Corrections:** append new event with `corrects_event_id`/supersession metadata; never mutate original.
- **Server timestamps:** DB-generated `occurred_at`/`recorded_at`.
- **Context:** actor, subject, org, workplace, shift, request/invite/correlation IDs where applicable.
- **Before/after:** minimal necessary diff; redact secrets/sensitive raw data.
- **Transactional consistency:** important business actions write audit in same DB transaction.
- **Outbox:** for async external side effects/exports where same-transaction external delivery is impossible; outbox row written in same transaction.
- **RLS/tenant isolation:** fail-closed team_id scoping.
- **Read permissions:** separate employee personal history and manager/admin audit access.
- **Survival:** records survive suspension/removal; avoid destructive cascade for compliance audit.
- **Retention/archive:** defined by policy; no hard delete during retention; archive before tenant deletion.
- **No absolute tamper-proof claim:** privileged DB owners/operators can still affect infrastructure; design minimizes normal-path mutation.

---

## 9. Event Taxonomy

### 9.1 Envelope (proposed for all canonical events)

| Field | Description |
|---|---|
| `event_id` | Unique immutable ID (UUID/ULID) |
| `event_type` | Canonical type from taxonomy |
| `schema_version` | Event schema version |
| `occurred_at` / `recorded_at` | DB server timestamps |
| `team_id` | Organisation/tenant |
| `actor_user_id`, `actor_membership_id`, `actor_role` | Acting principal |
| `subject_user_id`, `subject_membership_id` | Affected member |
| `workplace_id`, `shift_id` | Context references where applicable |
| `outcome` | SUCCESS / FAILURE / DENIED / PARTIAL / INFO |
| `reason_code` / `reason_text` | Human/system reason, redacted as needed |
| `before_json` / `after_json` | Minimal diff/snapshot refs |
| `correlation_id`, `request_id`, `idempotency_key` | Traceability/dedupe |
| `corrects_event_id` | Correction/supersession link |

### 9.2 Member shift activity events (minimum)

| Event type | Actor | Subject | Outcome | Visibility | Notes |
|---|---|---|---|---|---|
| `SHIFT_ASSIGNED` | Manager/system | Assignee | SUCCESS/FAILURE | P+A |  |
| `SHIFT_ASSIGNMENT_CHANGED` | Manager/system | Old/new assignees | SUCCESS/FAILURE | P+A |  |
| `SHIFT_UNASSIGNED` | Manager/system | Previous assignee | SUCCESS/FAILURE | P+A |  |
| `SHIFT_REASSIGNED` | Manager/system | Old/new assignees | SUCCESS/FAILURE | P+A | Explicit type allowed even if modeled as change |
| `OPEN_SHIFT_VIEWED` | Member | Viewer | INFO | P | Privacy-aware granularity |
| `SHIFT_CLAIMED` | Member | Claimant | SUCCESS | P+A |  |
| `SHIFT_CLAIM_REJECTED` | System/manager | Claimant | DENIED | P+A |  |
| `SHIFT_CLAIM_FAILED` | System | Claimant | FAILURE | P+A |  |
| `SCHEDULE_OPENED` | Member | Viewer | INFO | P | **Not acknowledgement**. Records that a schedule/schedule view was opened; never implies read, understood, or acknowledged. Must never auto-generate `SCHEDULE_ACKNOWLEDGED`. |
| `SCHEDULE_ACKNOWLEDGED` | Member | Acknowledging member | SUCCESS | P+A | Deliberate, explicit member acknowledgement action only. Must never be auto-generated by opening/viewing a schedule. Record member, organisation, relevant schedule/schedule version (where available), timestamp, and relevant context. Included in immutable event history. Records explicit acknowledgement action only; does **not** prove the member understood every schedule detail. |
| `PREVIOUS_SHIFTS_ACCESSED` | Member/manager | Subject/self | INFO | P (+A when manager) |  |
| `PREVIOUS_SHIFTS_SEARCHED` | Member/manager | Subject/self | INFO | P (+A when manager) | Redact sensitive query text as needed |
| `SWAP_REQUESTED` | Member | Requester/target | SUCCESS/FAILURE | P+A |  |
| `SWAP_ACCEPTED` | Member/manager | Requester/target | SUCCESS | P+A |  |
| `SWAP_DECLINED` | Member/manager | Requester/target | DENIED | P+A |  |
| `AVAILABILITY_SUBMITTED` | Member | Member | SUCCESS | P+A |  |
| `TIME_OFF_REQUESTED` | Member | Member | SUCCESS | P+A |  |
| `REQUEST_APPROVED` | Manager | Requester | SUCCESS | P+A | Generic request approval |
| `REQUEST_REJECTED` | Manager | Requester | DENIED | P+A | Generic request rejection |
| `SCHEDULE_CHANGED` | Manager/system | Affected members | SUCCESS | P+A | Significant schedule change/publish delta |

### 9.3 Administrative audit events (minimum)

| Event type | Actor | Subject | Outcome | Visibility | Notes |
|---|---|---|---|---|---|
| `INVITATION_CREATED` | Manager/owner | Invitee | SUCCESS | A |  |
| `INVITATION_RESENT` | Manager/owner | Invitee | SUCCESS | A | Old token invalidated |
| `INVITATION_ACCEPTED` | Invitee/system | Invitee/member | SUCCESS | A/P |  |
| `INVITATION_DECLINED` | Invitee | Invitee | INFO/DENIED | A |  |
| `INVITATION_CANCELLED` | Manager/owner | Invitee | SUCCESS | A |  |
| `MEMBER_PROFILE_CHANGED` | Member/manager/system | Member | SUCCESS | A/P | Field diff redacted |
| `WORKPLACE_ACCESS_GRANTED` | Manager/owner | Member | SUCCESS | A/P |  |
| `WORKPLACE_ACCESS_REVOKED` | Manager/owner | Member | SUCCESS | A/P |  |
| `ROLE_CHANGED` | Owner/manager | Member | SUCCESS | A/P |  |
| `MEMBER_SUSPENDED` | Owner/manager | Member | SUCCESS | A/P |  |
| `MEMBER_REINSTATED` | Owner/manager | Member | SUCCESS | A/P |  |
| `MEMBER_REMOVED` | Owner/manager | Member | SUCCESS | A/P |  |
| `SHIFT_ASSIGNED/CHANGED/UNASSIGNED/REASSIGNED` | Manager/system | Affected members | SUCCESS/FAILURE | A/P | Admin-visible assignment actions |
| `REQUEST_APPROVED/REJECTED` | Manager | Member | SUCCESS/DENIED | A/P |  |
| `DISPUTE_REVIEWED` | Manager | Member(s) | SUCCESS | A/P |  |
| `MEMBER_ACTIVITY_HISTORY_RETRIEVED` | Manager | Subject member | INFO | A | Required on manager retrieval |
| `ACTIVITY_HISTORY_EXPORTED` | Manager | Subject/scope | SUCCESS/FAILURE | A | Required on export |

### 9.4 PD-3.0-001 required lifecycle/impact events

| Event type | When emitted | Minimum context |
|---|---|---|
| `MEMBER_SUSPENSION_INITIATED` | Manager starts suspension workflow | actor, org, member, reason, correlation |
| `MEMBER_REMOVAL_INITIATED` | Manager starts removal workflow | actor, org, member, reason, correlation |
| `MEMBER_IMPACT_PREVIEW_GENERATED` | Impact preview created | preview/snapshot version, affected counts/IDs refs |
| `FUTURE_SHIFT_DECISION_RECORDED` | Per-shift decision selected/updated | shift, decision, reason, before/after |
| `FUTURE_SHIFT_TEMPORARILY_RETAINED` | Keep temporarily selected | shift, exception reason, manager, expiry/review note if any |
| `FUTURE_SHIFT_UNASSIGNED` | Shift unassigned | shift, before/after assignee/status |
| `FUTURE_SHIFT_REASSIGNED` | Shift reassigned | shift, old/new assignee, rule checks outcome |
| `FUTURE_SHIFT_CANCELLED` | Shift cancelled | shift, before/after status, permission/rule checks |
| `MEMBER_SUSPENDED` | Suspension completes | member, before/after state, summary |
| `MEMBER_REMOVED` | Removal completes | member, before/after state, summary |
| `MEMBER_LIFECYCLE_OPERATION_FAILED` | Validation/transaction failure | failure reason code, no partial silent state |

---

## 10. Manager Dispute Investigation and History Retrieval

### 10.1 Current implementation (observed)
- `GET /api/teams/:teamId/activity` supports cursor/limit only.
- No date-range/type/workplace/outcome/shift member history API.
- No audit export endpoint; timesheets CSV export is client-side only.
- No manager retrieval/export audit logging.
- Dispute routes partial; no GET/list dispute API found.

### 10.2 Proposed design

| Capability | Design | Authorization/audit |
|---|---|---|
| Member selection | Authorized manager selects member within org/workplace scope | DB-authoritative membership/workplace checks |
| Same canonical records | Manager sees same personal shift activity records as employee, with permitted admin metadata | Personal/admin projection over canonical store |
| Date presets | This week, last week, this month, last month, custom range | Filters recorded in retrieval audit |
| Filters | Activity type, workplace, outcome, specific shift | Server-side enforced |
| Timeline/details | Chronological timeline; event detail with before/after, actor, subject, workplace, shift, correction lineage | Redact sensitive/internal fields as policy requires |
| Export | Authorized CSV/PDF report for filtered results | `ACTIVITY_HISTORY_EXPORTED` event |
| Retrieval logging | Every manager retrieval/export logged | `MEMBER_ACTIVITY_HISTORY_RETRIEVED` / `ACTIVITY_HISTORY_EXPORTED` |
| Scope enforcement | No access outside authorized org/workplace/member scope | Deny by default; server-side only |

### 10.3 Evidence semantics
- `SCHEDULE_OPENED` / `OPEN_SHIFT_VIEWED` prove the record/view was opened, **not** that the employee read, understood, or acknowledged it.
- `SCHEDULE_ACKNOWLEDGED` is a separate event representing a deliberate, explicit member acknowledgement action. Opening or viewing a schedule must never automatically generate `SCHEDULE_ACKNOWLEDGED`. An acknowledgement event should record the member, organisation, relevant schedule or schedule version where available, timestamp, and relevant context, and must be included in immutable event history. It records an explicit acknowledgement action only and does **not** prove the member understood every detail of the schedule.

---

## 11. Suspension and Removal Consequences

### 11.1 Current implementation (observed)
- No suspension/removal implementation.
- Reject does not unassign future shifts.
- Status changes do not revalidate future shift assignments.
- Claims require DB ACTIVE in some paths; many routes do not consistently enforce active membership.

### 11.2 Approved product decision (PD-3.0-001 — APPROVED — LOCKED)

**Manager reviews every impact before suspension or removal.**  
The manager may temporarily retain selected future assignments as explicit, documented, auditable exceptions. Every required future-shift and pending-activity decision must be resolved and confirmed before the operation completes.

### 11.3 Required manager workflow

1. Manager selects **Suspend** or **Remove Member**.
2. Rota retrieves member's current org-specific operational impact.
3. Rota generates an impact preview.
4. Preview identifies: all future assigned shifts; open-shift claims/pending claim-related operations; pending shift swaps; pending availability requests; pending time-off requests; other outstanding affected scheduling activities.
5. Manager reviews each affected item.
6. Manager selects action for each future assigned shift.
7. Manager resolves/explicitly handles other affected pending activities per permitted workflows.
8. Rota validates every required decision has been made.
9. Manager reviews and confirms complete resolution summary.
10. Rota executes transactionally where possible and records immutable audit events.

### 11.4 Permitted future-shift decisions

| Action | Expected behavior | Required audit |
|---|---|---|
| **Keep temporarily** | Retain existing assignment as explicit authorized exception | `FUTURE_SHIFT_TEMPORARILY_RETAINED` |
| **Unassign** | Remove member from shift; make open shift subject to existing scheduling rules | `FUTURE_SHIFT_UNASSIGNED` |
| **Reassign** | Assign to another eligible member subject to org-configured rules | `FUTURE_SHIFT_REASSIGNED` |
| **Cancel** | Cancel shift where permissions/rules allow | `FUTURE_SHIFT_CANCELLED` |

### 11.5 Temporary retained assignments (explicitly approved)

- Manager must deliberately select it.
- Manager must provide reason.
- Record actor, affected member, org, workplace, shift, timestamp, reason.
- Retained assignment must be identifiable as exception.
- Exception must remain visible to authorized managers for subsequent action.
- Rota must not auto-remove retained assignment merely because member is suspended/removed.
- System must not imply suspended/removed member can perform normal org work because assignment remains recorded.

### 11.6 Mandatory completion rules (non-negotiable)

- Suspension/removal must not complete while required future-shift decisions remain unresolved.
- Every affected future shift must have an explicit manager decision.
- Manager must confirm final impact summary before completion.
- Rota must never silently delete, unassign, reassign, or cancel future shifts.
- If a future shift changes after impact preview generation, Rota must detect stale preview and require manager to review updated impact.
- If operation fails, Rota must not leave membership suspended/removed while silently losing associated decisions or audit records.
- All consequential operations must generate immutable audit events.
- Existing historical shifts, time records, disputes, and member activity history must remain preserved.

### 11.7 Pending activities

- **Pending swaps:** explicitly resolve, cancel, or move to authorized review state; no silent discard.
- **Pending availability/time-off requests:** explicitly handled (resolve/cancel/reject per policy) with audit and notification.
- **New claims/operational actions:** blocked once relevant membership restriction takes effect.
- **Existing records:** retain historical context.

### 11.8 Concurrency and security requirements

- Associate impact preview with version/snapshot of affected records (row versions/timestamps/hash).
- Revalidate affected records before final confirmation.
- Detect newly assigned shifts or changed assignments since preview.
- Reject stale confirmations and regenerate impact preview.
- Ensure acting manager still has required org and workplace permissions at execution time.
- Execute membership transitions, shift decisions, and audit records with appropriate transactional guarantees.
- Prevent duplicate execution from repeated requests via idempotency keys/operation IDs.
- **No frontend-only validation.** Server is authoritative.

### 11.9 Multi-org and access consequences

| Area | Suspension | Removal |
|---|---|---|
| Global account / other orgs | No effect | No effect; no global account deletion |
| Normal org work | Blocked | Blocked |
| Read-only self history | Allowed by policy (restricted) | Limited by policy/legal; historical records preserved |
| Future shifts | Mandatory PD-3.0-001 workflow | Mandatory PD-3.0-001 workflow |
| Sessions/tokens | Revoke/bump org session version; DB checks on sensitive routes | Same; remove org access on refresh |
| Notifications | Send required notices; suppress normal ops | Same |

### 11.10 Org-specific scheduling principle

All shift decisions must respect existing org-configured rules and permissions. Rota must not introduce universal shift capacities, staffing limits, working-hour thresholds, fatigue rules, or employment policies. If a relevant rule has not been configured, Rota must not invent one.

---

## 12. Authorization, RBAC, and Permission Matrix

> **PD-3.0-007 (APPROVED ? LOCKED):** Organisation Owner controls individual Manager permissions. Manager role selection does not grant unrestricted management access. Permissions are individually configured by Owner, org-specific, server-enforced, auditable, and always evaluated together with workplace scope and resource-level authorization.

### 12.1 Three Separate Authorization Dimensions

These dimensions are distinct and MUST NOT be collapsed into a single role check.

| Dimension | Meaning | Current implementation (observed) | Stage 3 design |
|---|---|---|---|
| **Role** | Coarse membership class in an organisation: `OWNER`, `MANAGER`, `STAFF` | `team_memberships.role` exists; many routes use coarse role checks (`requireRole`, `requireOrgAccess({allowedRoles})`) | Role remains required but insufficient for Manager actions; Manager actions require explicit delegated permission(s) per PD-3.0-007 |
| **Permissions** | Specific actions a member is authorised to perform | No per-manager permission catalogue/storage/enforcement exists; Manager generally inherits broad route access by role | Owner configures individual Manager permissions; permissions stored/resolved org-specifically; server-side enforcement on every protected action |
| **Workplace scope** | Workplaces/resources where the member may exercise permissions | `assigned_branch`/`authorized_branches` interim model; partial enforcement; known cross-workplace gaps (AF-08) | Explicit workplace scope required; permission + workplace scope + resource checks evaluated together; missing/ambiguous scope fails closed |

**Authoritative decision rule:** An action is permitted only when ALL of the following are true:
1. Actor is authenticated and request is bound to trusted tenant/org context.
2. Actor has an **ACTIVE** DB-authoritative `team_memberships` record in the relevant organisation.
3. Actor has the required **role** for the operation class (where applicable).
4. Actor has the required **permission** for the specific action (mandatory for Manager-delegated actions; Owner authority is defined below).
5. Actor has **workplace scope** access to the relevant workplace/resource (or the operation is explicitly org-wide and permitted).
6. Any additional **resource-level authorization** passes (ownership, assignment, state, idempotency, concurrency, dispute eligibility, etc.).
7. The operation is not denied by lifecycle state, suspension/removal, stale preview, or policy constraint.

**Fail-closed rules:**
- Missing/unknown membership, role, permission record, workplace scope, or resource scope => deny (403) or unavailable (503) as appropriate; never grant.
- DB unavailable for an authorization check => fail closed (503), no permissive fallback.
- Frontend hiding/disabling controls is UX only; not authorization.

### 12.2 Owner Authority and Manager Delegation Boundary

- **OWNER** retains organisation ownership authority. Owner is not equivalent to Manager. Owner authority includes governance/ownership actions that are not automatically delegable.
- **MANAGER** has no implicit unrestricted management access. Each Manager receives only permissions explicitly configured by the Owner (PD-3.0-007).
- **STAFF** has no Manager permissions; only member/self-service actions explicitly allowed by policy and route design.
- A Manager cannot grant themselves additional permissions.
- A Manager cannot grant another user permissions beyond their own authority, and cannot bypass Owner-only governance boundaries.
- A Manager must not change Owner permissions or transfer ownership through ordinary Manager permissions.

### 12.3 Canonical Manager Permission Catalogue (RBAC v1 ? APPROVED LOCKED by PD-3.0-008; boundaries by PD-3.0-009)

> **Grounding:** Catalogue is based on capabilities observed in current Rota routes/UI and Stage 3 planned capabilities. Do not invent permissions for non-existent functionality. Items marked **Proposed/Stage 3+** require the underlying capability to exist before enforcement is meaningful. PD-3.0-008 approves this catalogue as RBAC v1 baseline, subject to final validation of stable permission identifiers, descriptions, and API coverage during implementation.

#### 12.3.1 Catalogue

| Permission ID | Name | Description | Read/Mutation | Workplace scope required | Owner-only / Delegable to Manager | Existing capability / Proposed | Primary API operations to enforce (current/proposed) |
|---|---|---|---|---|---|---|---|
| `ORG.MEMBERS.VIEW` | View team members | View organisation member roster and member profile summaries | Read | Yes for workplace-scoped managers; org-wide only if explicitly granted scope model allows | Delegable | Existing (`GET /api/teams/:teamId/members`, team UI) | `GET /api/teams/:teamId/members`, member detail endpoints |
| `ORG.MEMBERS.MANAGE_PROFILES` | Manage member profiles | Edit permitted member profile/work details (non-governance) | Mutation | Yes | Delegable (limited) | Partially existing/proposed; current profile edit surfaces limited | Future member profile management endpoints; any existing admin profile edits |
| `ORG.MEMBERS.INVITE` | Invite members | Create team/staff/manager invitations within allowed scope | Mutation | Yes (inviter can only assign allowed workplaces) | Delegable | Existing (`POST /api/teams/:teamId/invites`) | `POST /api/teams/:teamId/invites` |
| `ORG.MEMBERS.MANAGE_INVITES` | Manage invitations | Resend/cancel/review invitation status | Mutation | Yes for scoped managers | Delegable | Existing cancel/list; resend/decline proposed | `GET/POST cancel/resend /api/teams/:teamId/invites...` |
| `ORG.MEMBERS.REVIEW_JOIN_REQUESTS` | Review join requests | Approve/reject pending membership requests | Mutation | Yes (workplace/resource context where applicable) | Delegable | Existing (`review` route) | `POST /api/teams/:teamId/members/:userId/review` and future lifecycle endpoints |
| `ORG.MEMBERS.MANAGE_LIFECYCLE` | Manage member lifecycle | Suspend/reinstate/remove members per policy | Mutation | Yes | **Owner-only (PD-3.0-009, RBAC v1)** | Proposed Stage 3.4 | suspension/removal/reinstate endpoints |
| `ORG.WORKPLACES.VIEW` | View workplaces | View workplace/location records and assignments | Read | Yes / scoped | Delegable | Proposed Stage 3.2 (current branch fields interim) | workplace list/detail endpoints |
| `ORG.WORKPLACES.MANAGE` | Manage workplaces | Create/update/archive workplaces and assign workplace access | Mutation | Org/workplace governance as defined | **Owner-only (PD-3.0-009, RBAC v1)** | Proposed Stage 3.2 | workplace CRUD/assignment endpoints |
| `SCHED.SHIFTS.VIEW` | View schedules/shifts | View schedules, shift lists, schedule builder data | Read | Yes | Delegable | Existing | `GET /api/teams/:teamId/shifts`, schedule builder GET, calendar/feed schedule views as applicable |
| `SCHED.SHIFTS.CREATE` | Create shifts | Create draft/published/open shifts as permitted | Mutation | Yes | Delegable | Existing | `POST /api/teams/:teamId/shifts` |
| `SCHED.SHIFTS.EDIT` | Edit shifts | Edit shift details, timing, workplace, role requirements | Mutation | Yes | Delegable | Existing | `PATCH /api/teams/:teamId/shifts/:shiftId` |
| `SCHED.SHIFTS.ASSIGN` | Assign/unassign/reassign shifts | Assign/unassign/reassign members to shifts | Mutation | Yes; assignee/resource workplace checks required | Delegable | Existing | `PATCH /api/teams/:teamId/shifts/:shiftId`, assignment flows |
| `SCHED.SHIFTS.DELETE` | Delete/cancel shifts | Delete/cancel shifts where allowed | Mutation | Yes | Delegable (high impact; Owner may restrict) | Existing delete/cancel behavior | `DELETE /api/teams/:teamId/shifts/:shiftId`, cancel flows |
| `SCHED.PUBLISH` | Publish schedules | Publish schedule drafts / make schedules visible | Mutation | Yes | Delegable | Existing/proposed depending on route | schedule publish endpoints/actions |
| `REQ.AVAILABILITY.REVIEW` | Review availability requests | Approve/reject availability change requests | Mutation | Yes | Delegable | Existing | request review endpoints in `requestRoutes` |
| `REQ.TIMEOFF.REVIEW` | Review time-off requests | Approve/reject time-off requests | Mutation | Yes | Delegable | Existing | time-off review endpoints |
| `REQ.SWAP.REVIEW` | Review swap requests | Approve/reject/resolve shift swap requests | Mutation | Yes | Delegable | Existing/proposed depending on endpoint maturity | swap review endpoints |
| `ATTENDANCE.VIEW` | View attendance/time entries | View attendance/time-entry records | Read | Yes | Delegable | Existing | `GET /api/teams/:teamId/time-entries`, attendance views |
| `ATTENDANCE.MANAGE` | Manage attendance/time entries | Create/edit/review attendance records where supported | Mutation | Yes | Delegable (limited) | Partially existing/proposed | clock-in/out/admin time-entry endpoints |
| `DISPUTES.VIEW` | View disputes | View shift/time/attendance disputes | Read | Yes | Delegable | Existing create/review partial; list/get proposed | dispute list/detail endpoints |
| `DISPUTES.REVIEW` | Review disputes | Resolve/approve/reject disputes | Mutation | Yes | Delegable | Existing review partial | dispute review endpoints |
| `REPORTS.VIEW` | View reports | View operational reports/analytics | Read | Yes/org scope as designed | Delegable | Proposed/limited existing | reports endpoints |
| `REPORTS.EXPORT` | Export reports/history | Export reports or audited history | Mutation/Read-sensitive | Yes/org scope as designed | **Delegable by specific explicit permission (PD-3.0-009)**; sensitive | Proposed Stage 3.7+ | export endpoints |
| `ORG.SETTINGS.VIEW` | View organisation settings | View org operational settings | Read | Org-wide | Delegable | Partially existing | settings endpoints |
| `ORG.SETTINGS.MANAGE` | Manage organisation operational settings | Edit non-ownership operational settings | Mutation | Org-wide | **Owner-only (PD-3.0-009, RBAC v1)** | Partially existing/proposed | settings endpoints |
| `ORG.PERMISSIONS.MANAGE` | Manage manager permissions | Grant/revoke/change Manager permissions and workplace access assignments | Mutation | Org-wide governance action | **Owner-only (locked by PD-3.0-007)** | Proposed Stage 3.1/3.6 | manager permission/workplace assignment endpoints |
| `ORG.OWNERSHIP.MANAGE` | Manage ownership/billing/critical governance | Transfer ownership, billing/governance/critical controls | Mutation | Org-wide | **Owner-only, not delegable** | Existing/proposed governance | owner/billing/ownership endpoints |

#### 12.3.2 Catalogue rules
- **No invention:** If a capability does not exist, permission may be documented as proposed but must not be implied as currently enforceable.
- **No automatic delegation:** Every permission is Owner-only unless explicitly classified delegable.
- **Granularity:** Prefer stable, auditable, capability-based permissions over broad opaque roles. Avoid one giant `MANAGER.ALL`.
- **Grouping:** UI may group permissions, but enforcement uses canonical permission IDs.
- **Future capabilities:** New capabilities must define permission IDs, scope rules, and enforcement points before release.

### 12.4 Permission Assignment Behaviour (PD-3.0-007)

1. **Individual configuration:** When Owner selects Manager role, Rota presents Configure Manager Access. Owner configures that individual Manager's permissions.
2. **No implicit unrestricted set:** There is no default "all Manager permissions" bundle silently applied. Any template/profile, if later introduced, is an explicit Owner-selected starting point and remains editable per individual Manager.
3. **No-permission Manager:** A Manager with no explicitly granted permissions cannot perform Manager-only operations. They retain only baseline authenticated/member self-access allowed to their role/membership where applicable.
4. **Subset grants:** Owner may grant any allowed subset.
5. **Post-creation changes:** Permissions can be changed later without recreating membership.
6. **Immediate effective revocation (PD-3.0-012, APPROVED ? LOCKED):** Every protected request must resolve permissions against authoritative database state. Revoked/changed permissions must take effect on subsequent protected server authorization checks, including requests made through existing sessions. Do not rely on stale JWT permission claims. If caching is introduced later, use an authorization version that changes whenever permissions change.
7. **Org-specific:** Permission changes affect only the target organisation membership; other organisation memberships are unchanged.
8. **No self-escalation:** Manager cannot grant themselves permissions, modify their own permission set, or extend own workplace scope.
9. **Bounded delegation:** A Manager may perform a permission-management action only if the action is explicitly delegable, the Manager has that specific permission, and the target change is within the Manager's own granted permissions and workplace/org authority. By PD-3.0-007 default, `ORG.PERMISSIONS.MANAGE` is Owner-only.
10. **Owner protection:** Manager cannot change Owner permissions or transfer ownership through ordinary Manager permissions.
11. **Audit:** Permission grants/changes/revocations/denials (where security-relevant) are recorded in immutable administrative audit history (Stage 3.3). Events include actor, target member, organisation, before/after permission diff, workplace scope diff where relevant, reason/comment, timestamp, correlation/request IDs.

**Reusable permission profiles (PD-3.0-010, APPROVED ? LOCKED):** Deferred for initial RBAC v1 release. The Owner configures each Manager's permissions individually. Do not introduce mandatory or fixed permission presets/profiles in RBAC v1.

### 12.5 Workplace Scope Interaction

- The Owner must determine which workplaces each Manager can access, in addition to permissions.
- Permission grant does not imply workplace access. Workplace access does not imply permission grant.
- A Manager's `SCHED.SHIFTS.CREATE` permission, for example, allows shift creation only in authorised workplaces.
- **OWNER:** organisation-wide authority, subject to explicit restrictions and secure membership checks.
- **MANAGER:** only explicitly authorised workplace scope. Missing or ambiguous Manager workplace scope MUST NOT be treated as organisation-wide access. (Current interim schema limitation is documented in ?12.6.)
- **STAFF:** only their authorised workplace scope and permitted member actions.
- All workplace-scoped operations require server-side authorization: resolve actor membership, resolve permission, resolve workplace/resource scope, deny if any check fails.

### 12.6 Current Implementation, Interim Limitation, and Safe Resolution

**Current implementation (observed):**
- `team_memberships` stores `role`, `membership_status`, `assigned_branch`, `authorized_branches`.
- `server/src/modules/auth/authorization.ts` provides DB-authoritative active membership resolution and interim branch-scope normalization; no permission catalogue/storage.
- `requireOrgAccess` in `server/src/index.ts` enforces DB-active membership + allowed roles + attaches org scope; many routes still need retrofit/resource-level checks.
- No per-manager permission records or permission checks exist.

**Interim schema limitation (current):** Existing schema cannot reliably distinguish an intentionally organisation-wide Manager from a Manager whose scope is missing. Current Stage 3.1 interim behavior treats MANAGER as legacy org-wide only when both `assigned_branch` and `authorized_branches` are NULL/unconfigured, while explicit empty/ambiguous configured scope fails closed. This is a temporary compatibility behavior and is **not** the target PD-3.0-007 model.

**Safe target resolution (proposed, required before/with Stage 3.1 RBAC rollout):**
- Introduce explicit permission and workplace-scope records (see ?14). Do not infer unrestricted access from null/empty.
- For existing Managers, do not auto-grant unrestricted permissions. Migrate to an explicit "permissions unconfigured" state that fails closed for protected Manager operations until Owner review/configuration (see ?12.7).
- Add explicit scope representation (`ORG_WIDE` vs `WORKPLACE_SCOPED` vs `UNCONFIGURED`) when workplace model/RBAC schema is introduced; until then, any ambiguous scope remains fail-closed.

### 12.7 Existing Manager Migration and Transition (PD-3.0-011, APPROVED ? LOCKED ? No Silent Privilege Grant)

**Critical requirement:** Do not silently grant existing Managers unrestricted permissions just to preserve legacy behaviour.

| Scenario | Risk | Required handling |
|---|---|---|
| Existing Manager memberships with no explicit permission records | Legacy broad role access would become implicit unrestricted grant if migrated naively | Create explicit "unconfigured Manager permissions" state. Fail closed for protected Manager-only operations until Owner configures permissions. Do not synthesize full permission set. |
| Organisations with multiple Managers | Owners may not immediately review all Managers | Provide Owner review queue/report; allow phased per-Manager configuration; each Manager remains individually scoped/configured. |
| Existing Owners | Owner authority must remain intact | Preserve Owner governance authority; Owner does not require Manager permission rows for Owner-only actions. |
| Existing organisation/workplace authorization behaviour | Current routes may rely on coarse role checks | Stage 3.1 retrofit must map legacy behavior to explicit permissions; where mapping is ambiguous, default to fail-closed for Manager and require Owner configuration. |
| Owner review incomplete before migration cutover | Operational disruption possible | Temporary restriction: affected Manager accounts can authenticate but protected Manager operations are denied with clear "permissions require Owner configuration" response; Owner receives admin prompt/notification. Any temporary compatibility exception requires explicit time-bound approval and audit - **none approved by default**. |
| Manager invitations/memberships created during migration window | Inconsistent state | New Manager creation/invite flow must write explicit permission records before activation/use; block creation without configured permissions. |

**Migration execution rule (PD-3.0-011):** Existing Managers must receive explicit Owner review and permission assignment. Until configured, existing Managers must be denied protected Manager operations. Do not automatically grant existing Managers unrestricted or default permissions. Preserve existing membership records and organisation relationships. Implementation requires staged rollout, backup/rollback plan, audit logging, Owner review workflow/operational restrictions, and clear denial messaging.

### 12.8 Updated Authorization Matrix

**Legend:** ? allowed | ? denied | ?? conditional | ?? DB-authoritative membership + permission + workplace + resource check required

| Capability | OWNER | MANAGER (permission granted) | MANAGER (permission missing/unconfigured) | STAFF (ACTIVE) | SUSPENDED member | REMOVED member |
|---|---|---:|---:|---:|---:|---:|
| View own profile | ? ?? | ? ?? | ? ?? (self only) | ? ?? | ?? limited ?? | ? org; global account only |
| View org member roster | ? ?? | ?? `ORG.MEMBERS.VIEW` + scope ?? | ? | ?/policy | ? | ? |
| Invite create/resend/cancel/manage | ? ?? | ?? `ORG.MEMBERS.INVITE`/`MANAGE_INVITES` + scope ?? | ? | ? | ? | ? |
| Configure Manager permissions/workplace access | ? ?? (PD-3.0-007) | ? unless future explicit delegable governance decision; default ? | ? | ? | ? | ? |
| Workplace access assignment | ? ?? | ?? only if explicitly delegable permission granted + scope ??; cannot escalate | ? | ? | ? | ? |
| Shift view | ? ?? | ?? `SCHED.SHIFTS.VIEW` + scope ?? | ? | ?? self/eligible views per policy ?? | ? | ? |
| Shift create/edit/assign/delete/publish | ? ?? | ?? corresponding `SCHED.*` permission + scope ?? | ? | ? | ? | ? |
| Claim open shift | policy ?? | policy ?? | policy ?? | ? eligible workplace ?? | ? | ? |
| Review availability/time-off/swap/dispute | ? ?? | ?? corresponding `REQ.*`/`DISPUTES.REVIEW` + scope ?? | ? | ? | ? | ? |
| View attendance/time entries | ? ?? | ?? `ATTENDANCE.VIEW` + scope ?? | ? | ?? self/policy ?? | ? | ? |
| View member personal history | ? ?? | ?? `ORG.MEMBERS.VIEW` or audit permission as defined + scope ?? | ? | ? | ? | ? |
| View/export admin audit history | ? ?? | ?? explicit audit/report permission + scope ?? | ? | ?/self export only by policy | ? | ? |
| Suspend/reinstate/remove member | ? ?? | ?? only if explicit high-risk governance permission granted by policy; default Owner-only | ? | ? | ? | ? |
| Change Owner permissions / transfer ownership | ? ?? | ? | ? | ? | ? | ? |

**Mandatory DB-authoritative checks:** all org-scoped routes; all permission-protected actions; all workplace-scoped reads/writes; all lifecycle transitions; all history retrieval/export; all invite acceptance operations.

## 13. API Endpoint Proposal

> Proposed only. Preserve existing routes where practical.

### 13.1 Membership lifecycle (PD-3.0-001)

| Method | Endpoint | Purpose | Notes |
|---|---|---|---|
| POST | `/api/teams/:teamId/members/:membershipId/suspension-impact-preview` | Generate suspension impact preview | Returns snapshot/version, future shifts, pending activities |
| POST | `/api/teams/:teamId/members/:membershipId/removal-impact-preview` | Generate removal impact preview | Same shape as suspension |
| PUT | `/api/teams/:teamId/member-lifecycle-operations/:operationId/shift-decisions/:shiftId` | Record/update per-shift decision | Keep temporarily/Unassign/Reassign/Cancel; reason required for keep temporarily |
| PUT | `/api/teams/:teamId/member-lifecycle-operations/:operationId/pending-activities/:activityId` | Resolve pending activity | Explicit resolution; no silent discard |
| POST | `/api/teams/:teamId/member-lifecycle-operations/:operationId/confirm` | Confirm final summary and execute | Revalidates snapshot; rejects stale; idempotency key required |
| POST | `/api/teams/:teamId/members/:membershipId/reinstate` | Reinstate suspended member | Returns ACTIVE; audited |
| GET | `/api/teams/:teamId/member-lifecycle-operations/:operationId` | Get operation state/preview/decisions | For resume/review; scoped |

### 13.2 Invitations

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/teams/:teamId/invites` | Existing create (hardened) |
| GET | `/api/teams/:teamId/invites` | Existing list (filters/pagination) |
| POST | `/api/teams/:teamId/invites/:inviteId/cancel` | Existing cancel |
| POST | `/api/teams/:teamId/invites/:inviteId/resend` | New resend/regenerate token |
| POST | `/api/invites/accept` | New token-bound verified accept |
| POST | `/api/invites/decline` | New token-bound decline |
| GET | `/api/invites/resolve` | Existing resolve (minimized metadata) |
| GET | `/api/invites/lookup` | Harden/replace with proof-of-possession |

### 13.3 Workplaces

| Method | Endpoint | Purpose |
|---|---|---|
| GET/POST | `/api/teams/:teamId/workplaces` | List/create workplaces |
| PATCH | `/api/teams/:teamId/workplaces/:workplaceId` | Update/archive |
| PUT | `/api/teams/:teamId/members/:membershipId/workplaces` | Replace assignments transactionally |
| GET | `/api/teams/:teamId/members/:membershipId/workplace-history` | Authorized history |

### 13.4 History/audit

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/api/me/activity-history` | Self personal history |
| GET | `/api/teams/:teamId/members/:membershipId/activity-history` | Manager-scoped member personal history |
| GET | `/api/teams/:teamId/audit-events` | Admin audit history |
| POST | `/api/teams/:teamId/history-exports` | Create audited export |
| GET | `/api/teams/:teamId/history-exports/:exportId` | Export status/download |

**Query params (history):** `from,to,preset,types[],workplaceId,shiftId,outcome,cursor,limit`.

### 13.5 Manager permissions and workplace access (PD-3.0-007, proposed)

> Proposed only. Exact paths/names locked at implementation. All endpoints require DB-authoritative authz and audit.

| Method | Endpoint | Purpose | Notes |
|---|---|---|---|
| GET | `/api/teams/:teamId/permission-catalogue` | List canonical delegable/visible permissions | Owner/authorized admin use; filtered by capability/role context |
| GET | `/api/teams/:teamId/members/:membershipId/permissions` | Read Manager's effective permissions and workplace scope | Owner-only by default; Manager cannot read others' permission records outside explicit policy |
| PUT | `/api/teams/:teamId/members/:membershipId/permissions` | Replace/set Manager permission grants | Owner-only by default (`ORG.PERMISSIONS.MANAGE`); validates no escalation; audits before/after diff |
| PATCH | `/api/teams/:teamId/members/:membershipId/permissions/:permissionId` | Grant/revoke single permission | Optional convenience; same authz/audit rules |
| PUT | `/api/teams/:teamId/members/:membershipId/workplaces` | Assign/update authorised workplaces | Owner-only by default; validates scope; audits changes |
| GET | `/api/teams/:teamId/members/:membershipId/permission-history` | View permission/workplace-scope change history | Owner/authorized auditor; immutable audit-backed |
| POST | `/api/teams/:teamId/invites` (extended) | Create invite with Manager permission configuration | When role=MANAGER, require permission configuration + workplace scope + summary confirmation token/field |

**Enforcement notes:**
- Permission-management endpoints are high-risk governance actions. Default Owner-only.
- Server validates target is in same org, actor has authority, permission IDs are canonical, and workplace IDs are valid org workplaces.
- Revocation takes effect on subsequent authorization checks; implementation must invalidate/refresh session permission state as needed.


---

## 14. Database Migration Proposal

> Proposed only. No migrations created. Every migration requires backfill, rollback, RLS/privilege, and compatibility plan.

| Migration | Proposed change | Why needed | Existing functionality affected |
|---|---|---|---|
| M3.1-A | `workplaces`, `membership_workplaces`, optional manager scopes, nullable `workplace_id` FKs on shifts/invitations/related tables | Workplace entity model and scoped authz | Branch filters, invites, shifts, schedule builder, requests |
| M3.1-B | Backfill workplaces from normalized branch strings; dual-write compatibility | Preserve existing data | All branch-based paths |
| M3.2-A | Membership lifecycle fields/history: SUSPENDED/REMOVED support, reason/actor/timestamps/state history | Safe lifecycle transitions | Member review, authz, roster |
| M3.2-B | Invitation hardening: normalized email uniqueness for pending, resend/decline/token version fields | Duplicate prevention, resend/decline | Invite create/accept/list |
| M3.3-A | Canonical `audit_events` append-only table, indexes, fail-closed RLS, UPDATE/DELETE trigger, runtime SELECT/INSERT-only grants | Immutable audit | All audited actions |
| M3.3-B | `audit_outbox` and export job tables | Async delivery/exports with idempotency | Notifications, exports |
| M3.3-C | Best-effort backfill/provenance mapping from `activity_feed`/domain records | Continuity | Feed/history UI |
| M3.4-A | Member lifecycle operation tables: `member_lifecycle_operations`, `lifecycle_shift_decisions`, `lifecycle_pending_activity_decisions`, snapshot/version/idempotency fields | PD-3.0-001 workflow, concurrency, stale preview, idempotency | Suspension/removal flow (new) |
| M3.4-B | Temporary-retention exception markers on shift assignment/lifecycle decision records | Visible/auditable retained exceptions | Shift management/admin UI |
| M3.5-A | Deprecate/remove legacy branch arrays after dual-write window | Remove ambiguity | Branch-based code paths |
| M3.1-P1 | `permission_catalogue` (or static canonical registry) + `membership_permissions` / `membership_permission_grants` (team_id, membership_id, permission_id, granted_by, granted_at, revoked_at/revoked_by, reason, source) | Org-specific per-Manager permission storage and resolution (PD-3.0-007) | Manager authorization, invite creation, member management |
| M3.1-P2 | `invitation_permission_grants` / invitation permission snapshot fields | Preserve intended Manager permission configuration through invitation lifecycle | Invite create/accept/resend/cancel/expire |
| M3.1-P3 | Permission/scope version or session invalidation support (e.g., `membership_authz_version`, permission change timestamp) | Ensure revoked permissions take effect on subsequent requests/sessions | Auth middleware, session refresh, sensitive routes |
| M3.1-P4 | Existing Manager migration/backfill strategy records: explicit unconfigured state marker or equivalent safe default-deny representation | Prevent silent unrestricted permission grants to legacy Managers | Existing Manager memberships, admin review flow |

---

## 15. Frontend Screen and Navigation Proposal

> Proposed only. No UI implementation. Preserve existing screens where practical.

| Area | Existing (observed) | Proposed | Navigation |
|---|---|---|---|
| Invitations | `invite-staff.tsx`, `invite.tsx`, team tab invite section | Add resend/cancel/decline, status timeline, workplace picker, token-bound accept UX | Team > Invites; deep link `/invite` |
| Member roster | `(tabs)/team.tsx` | Filters by status/workplace/role; member detail entry | Team tab |
| Member detail | Staff ID modal only | New member detail screen: profile, memberships, workplaces, status, history, actions | Team > Member |
| Suspension/removal workflow | None | Multi-step flow: impact preview, per-shift decisions, pending activity resolution, stale-preview warning, final summary confirmation | Member detail > Suspend/Remove |
| Temporary exception visibility | None | Badge/indicator on retained shifts; manager action queue | Schedule/Member detail |
| Personal history | `(tabs)/feed.tsx` | Date-range/filterable timeline, event detail, correction lineage | Activity/Feed |
| Manager investigation | None | Member history screen with presets/filters/export | Team/Reports > Member Activity History |
| Disputes | `shift-dispute.tsx`, `swap-review.tsx` | Server-backed dispute list/detail linked to timeline | Shifts/Requests > Disputes |
| Workplaces | None | Workplace management screen | Settings > Workplaces |

---

## 16. Implementation Dependencies and Testing Strategy

### 16.1 Dependencies
- **3.0 lock decisions:** PD-3.0-001 locked; resolve PD-3.0-006 before 3.3/3.7.
- **3.1:** Central DB-authoritative authz/workplace guard before lifecycle endpoints.
- **3.2:** Workplace entity model before strict workplace-scoped manager enforcement.
- **3.3:** Immutable audit infrastructure before suspension/removal execution and history claims.
- **3.4:** Membership lifecycle depends on 3.1-3.3 and PD-3.0-001.

### 16.2 Testing strategy

| Category | Required tests | Minimum type |
|---|---|---|
| Authz matrix | Role/state/workplace matrix; multi-org suspension isolation; stale JWT sensitive-route denial | DB-backed integration |
| Workplace scope | Same-org cross-workplace direct API blocked for all scoped endpoints | DB-backed integration/security |
| Invitation hardening | Token-bound accept/decline/resend, duplicate prevention, expiry, lookup minimization, unauth join blocked | DB-backed integration/security |
| Lifecycle transitions | Valid/invalid transitions, reinstatement ACTIVE, removal no global deletion | DB-backed integration |
| PD-3.0-001 workflow | Impact preview required; per-shift decision required; temporary retain reason/audit/visibility; pending activities resolved; final confirmation required | DB-backed integration |
| Stale preview/concurrency | Shift changed after preview -> stale confirmation rejected; preview regenerated; concurrent managers; duplicate confirm idempotent | DB-backed integration/fault injection |
| Transactional integrity | Failure mid-operation leaves no partial suspended/removed state without decisions/audit; audit+state atomicity where required | DB-backed/fault injection |
| Audit immutability | Runtime role cannot UPDATE/DELETE audit_events; corrections append-only | DB-backed security |
| Audit completeness | All required taxonomy events emitted with required fields | Integration/contract |
| History/dispute | Date presets/custom range, filters, scoped access, retrieval/export audited | DB-backed integration |
| Frontend | Impact workflow UI, stale warning, history filters, invite actions, workplace scoping, Manager permission configuration summary | Component/E2E (Android or labeled Expo Web mobile viewport) |
| PD-3.0-007 RBAC | Owner grants Manager permission to create shifts; Manager can create shifts only within authorised workplaces; Manager without permission receives denial | DB-backed integration |
| PD-3.0-007 RBAC | Manager cannot publish schedules without publish permission; Manager cannot review requests/disputes without corresponding permission | DB-backed integration |
| PD-3.0-007 RBAC | Manager cannot grant themselves permissions; cannot modify own permission set; cannot grant another Manager more authority than they possess | DB-backed integration/security |
| PD-3.0-007 RBAC | Manager cannot access another organisation's permission records; multi-org isolation holds | DB-backed integration/security |
| PD-3.0-007 RBAC | Changing Manager permissions takes effect on subsequent requests; revoking permission denies next request even with existing session/token | DB-backed integration |
| PD-3.0-007 RBAC | Revoking workplace access prevents access even when Manager still has functional permission | DB-backed integration |
| PD-3.0-007 RBAC | Existing Managers without configured permissions fail closed for protected Manager operations until Owner configures | DB-backed integration/migration test |
| PD-3.0-007 RBAC | Owner retains appropriate ownership authority; Owner-only actions cannot be performed by Manager without explicit delegable authority | DB-backed integration |
| PD-3.0-007 RBAC | Staff cannot access Manager-only operations; frontend hiding not treated as authorization | DB-backed integration/security |

**Gate:** No completion claim without exact passed/failed/skipped counts and classification (DB-backed vs mocked/fault-injection).

---

## 17. Recommended Incremental Implementation Order

The approved Stage 3 implementation sequence is preserved. Stage 3.1 is expanded to include the PD-3.0-007?PD-3.0-013 RBAC/authorization foundation; it does **not** begin Stage 3.2, 3.3, or 3.4 implementation.

1. **3.1 Authorization and RBAC foundation** ? DB-authoritative membership, per-Manager permission model, delegation boundaries, workplace scope, central authorization enforcement, and sensitive-route retrofit.
   1. **DB-authoritative organisation membership established** ? `team_memberships` authoritative; ACTIVE membership required; stale JWT role claims not trusted; fail closed on DB unavailable.
   2. **Organisation-specific permission storage and resolution designed and implemented** ? canonical permission IDs, per-membership permission grants, org-specific resolution, no implicit unrestricted Manager permission set.
   3. **Owner authority and permission delegation boundaries enforced** ? Owner retains ownership authority; `ORG.PERMISSIONS.MANAGE` Owner-only by default; Manager cannot self-escalate or grant beyond own authority; Owner-only actions protected.
   4. **Workplace scope resolved securely** ? explicit workplace assignments; missing/ambiguous Manager scope fails closed; permission and workplace scope evaluated together.
   5. **Central authorization helpers enforce role, permission, workplace, and resource checks** ? single reusable decision path for sensitive actions; server-side enforcement; no frontend-only authorization.
   6. **Sensitive API routes retrofitted to use the new authorization model** ? prioritize highest-risk routes; each retrofit includes resource-level checks and regression tests.
   7. **Existing invitation and member management operations receive appropriate authorization** ? invite create/cancel/resend/review/member management protected by required permissions; Manager invitation flow captures permission config (UI delivery may span 3.5/3.6, but authorization contract/storage must be defined in 3.1).
   8. **Regression tests cover privilege escalation, multi-organisation isolation, workplace isolation, and permission revocation** ? include DB-backed tests; exact pass/fail/skip counts.

2. **3.2 Workplace entity model** ? workplaces/membership_workplaces, dual-write/backfill, scoped manager model.
3. **3.3 Immutable audit infrastructure** ? canonical append-only audit store, DB protections, outbox, event contracts; permission-change audit events.
4. **3.4 Membership lifecycle** ? SUSPENDED/REMOVED states, reinstatement/removal, PD-3.0-001 impact workflow, session revocation.
5. **3.5 Invitation improvements** ? resend/decline/cancel UI, duplicate prevention, expiry sweeper, audited lifecycle; Manager Configure Manager Access UI/flow completion.
6. **3.6 Member management UI** ? member detail, lifecycle actions, workplace assignment, permission management, roster filters.
7. **3.7 Activity history and dispute investigation** ? timeline APIs, filters, exports, retrieval/export audit, dispute UI.
8. **3.8 Security, QA and release readiness** ? security audit, RLS/privilege tests, migration runner target-env checks, functional+visual QA, rollout.

**Order constraints:**
- Do not move suspension/removal implementation ahead of authorization and audit foundations.
- Do not begin Stage 3.2 workplace entity migration, Stage 3.3 immutable audit infrastructure, or Stage 3.4 membership lifecycle implementation as part of Stage 3.1 RBAC design/initial foundation work unless explicitly approved.
- Stage 3.1 must not assume every Manager has identical authority (PD-3.0-007).

### 17.1 Stage 3.1 Implementation Decisions / Limitations (2026-11-29)

| ID | Status | Decision | Rationale / Limitation |
|---|---|---|---|
| IMPL-3.1-001 | **APPROVED FOR STAGE 3.1 CORRECTION** | Weekly staffing requirements (`PUT /api/teams/:teamId/schedule-builder/requirements`, `requirements` payload) are **Owner-only** in the current model. | Current `weekly_staffing_requirements` model is org-wide in effect: `branch` column exists but is not part of uniqueness, not read/filtered by GET, and not evaluated by branch in schedule builder logic. Allowing a branch-scoped Manager with `SCHED.SHIFTS.EDIT` to modify unscoped requirements can affect other workplaces. Delegation requires a separate explicit product decision and a data model that safely supports workplace-scoped requirements. Team defaults remain Owner-only; member limits remain `SCHED.SHIFTS.EDIT` subject to complete workplace authority. |
| IMPL-3.1-002 | **KNOWN LIMITATION** | Workplace scope completeness for `assigned_branch` / `authorized_branches` is model-limited. | DB shift-assignment trigger treats `authorized_branches` as authoritative when non-empty, else falls back to `assigned_branch`; app scope helpers union both. Union is fail-closed for manager escalation checks but not semantically identical in inconsistent legacy data. Where complete relevant workplace scope cannot be established reliably, authorization must fail closed. A future data cleanup/consistency decision may be needed. |

### 17.2 Stage 3.1 Step 1 Closeout — Authorization Foundation and Request-Review RBAC (2026-11-29)

**Status: COMPLETED (implementation + focused verification + final read-only diff review).** Documentation-only closeout; no application code, schema, migration, or Git state changes made as part of this closeout record.

#### Scope completed

- **RBAC v1 foundation (DB-authoritative, fail-closed):** `membership_permission_grants`, `team_memberships.manager_permissions_configured`/configured-at/by, central authorization helpers in `server/src/modules/auth/authorization.ts`, Owner manager-permission read/write endpoints, `requireOrgAccess`/org scope resolution in `server/src/index.ts`. No implicit Manager permissions; no self-escalation; unknown/Owner-only grants rejected; stale JWT role not trusted; ACTIVE membership required.
- **Availability/time-off review (PD-3.0-013):** employee-level review enforces required review permission and complete relevant employee workplace scope over the relevant period; affected-shift checks included; ambiguous/unverifiable complete scope fails closed/Owner-only per locked rule. Tx-consistent authoritative DB checks; no silent in-memory fallback after authoritative DB failure.
- **Absence management (PD-3.0-013):** linked `shift_id` absence actions authorize by actual `shifts.branch`, verify same org, fail closed on missing/cross-org/unverifiable workplace; `shift_id IS NULL` branch-scoped Managers denied, org-wide Owner permitted. Tx-aware row locks, transactional MANAGER `ATTENDANCE.MANAGE` revalidation, no in-memory mutation after authoritative DB failure.
- **Schedule Builder hardening:** GET enforces `SCHED.SHIFTS.VIEW` and workplace-filter constraints; team defaults Owner-only; member limits/staffing requirements gated by `SCHED.SHIFTS.EDIT` where delegated; publish requires `SCHED.PUBLISH`; copy-previous requires `SCHED.SHIFTS.CREATE`. Tx-aware authorization/revalidation, actual branch scope checks, no partial publish/copy, no client-supplied branch as authority.
- **Weekly staffing requirements correction (IMPL-3.1-001):** `PUT /schedule-builder/requirements` `requirements` payload Owner-only in current org-wide model; mixed Manager payloads containing requirements/team defaults rejected before mutation and rechecked inside transaction; Manager member-limit-only path preserved with `SCHED.SHIFTS.EDIT` + complete workplace authority.

#### Final permission boundaries (verified)

| Area | Owner | Manager | Notes |
|---|---|---|---|
| Team defaults (schedule builder) | Allowed | Denied (`OWNER_ONLY`) | Org-wide/default boundary |
| Weekly staffing requirements (current model) | Allowed | Denied (`OWNER_ONLY`) | IMPL-3.1-001; unsafe to delegate until workplace-scoped model/product decision |
| Member limits (schedule builder) | Allowed | Allowed only with `SCHED.SHIFTS.EDIT`, configured permissions, ACTIVE membership, and complete target workplace authority | Fail-closed on unknown/out-of-scope/missing membership |
| Schedule builder read | Allowed | Allowed only with `SCHED.SHIFTS.VIEW` and workplace scope constraints | No client branch authority escalation |
| Publish | Allowed | Allowed only with `SCHED.PUBLISH` and scope over affected shifts | No partial publish |
| Copy previous | Allowed | Allowed only with `SCHED.SHIFTS.CREATE` and scope over source/target workplaces | No partial copy |
| Availability/time-off review | Allowed per PD-3.0-013 | Allowed only with relevant review permission and complete relevant workplace authority over every relevant employee workplace for relevant period; ambiguity/DB failure fail closed | PD-3.0-013 locked |
| Absence management (linked shift) | Allowed | Allowed only with `ATTENDANCE.MANAGE` and authority over actual `shifts.branch` | Actual shift branch authoritative |
| Absence management (no shift) | Allowed (org-wide) | Denied for branch-scoped Manager; fail closed | PD-3.0-013 locked |

#### Preserved implementation limitations

- **IMPL-3.1-001 (ACTIVE):** Weekly staffing requirements remain Owner-only until a safe workplace-scoped data model and explicit product decision exist. Not resolved.
- **IMPL-3.1-002 (ACTIVE):** `assigned_branch` and `authorized_branches` have inconsistent semantics; DB trigger and app helpers differ in precedence/union behavior; current Manager scope checks remain conservative and fail closed. Not resolved.

#### Final verification evidence

- Focused server tests: **5 files passed, 49 tests passed, 0 failed**.
  - `server/tests/schedule-builder-authz.test.ts` — 12 passed
  - `server/tests/authorization-foundation.test.ts` — 20 passed
  - `server/tests/availability-timeoff-absences.test.ts` — 5 passed
  - `server/tests/shift-claim-reliability.test.ts` — 10 passed
  - `server/tests/weekly-schedule-builder.test.ts` — 2 passed
- Server `tsc --noEmit`: **PASS**.
- Server `npm run build`: **PASS**.
- Final read-only diff review: **no blocking issues**; minor evidence gap noted (owner requirements-success test could add DB readback) but no unsafe authorization path found.
- `git diff --check`: CRLF/LF warnings only on pre-existing modified working-tree files; no content/whitespace errors.

#### Explicit non-closure / boundaries

- Stage 3.1 is **not fully complete** beyond this Step 1 closeout; remaining Stage 3.1 RBAC retrofit/route-matrix work and PD-3.0-013 follow-up areas identified before closeout remain governed by Stage 3.1 rules.
- No Stage 3.2 workplace entity migration, Stage 3.3 immutable audit infrastructure, or Stage 3.4 membership lifecycle implementation started/completed by this closeout.
- Workplace-scope limitation is **not resolved**.


### 17.3 Stage 3.2 Workplace Entity Model — Approved Design Decisions (2026-11-29)

**Status: APPROVED FOR DESIGN. Implementation NOT started.** No migration created/applied; no application source code/authorization behavior changed.

| PD | Status | Approved decision | Required refinements / constraints |
|---|---|---|---|
| PD-3.2-001 | **APPROVED** | Workplace names unique within an organisation using trimmed, case-insensitive comparison. No two workplaces in same org may differ only by case or surrounding whitespace. | Workplace codes are a future enhancement, not required for v1. |
| PD-3.2-002 | **APPROVED** | Use one `membership_workplaces` relationship table with explicit relationship types. | **Refinement required:** preserve primary workplace semantics. Model must distinguish member primary/assigned workplace, additional authorised workplaces, and Manager management-authority workplaces. Example: Ikeja primary, Surulere/Lekki additional authorised — all preserved; additional authorised workplaces are not primary. Manager authority represented explicitly; never inferred from role or employee assignment. |
| PD-3.2-003 | **APPROVED** | Managers do not receive implicit organisation-wide authority. Manager access explicitly assigned to individual workplaces. Manager operates only within configured workplace scope and separately granted RBAC permissions. | Do not introduce implicit org-wide Manager flag in v1. |
| PD-3.2-004 | **APPROVED** | Deactivated workplace remains visible in relevant historical records. Not available for new operational use (new scheduling, assignment, publishing, copying, or shift claiming). | **Refinement required:** deactivation must not silently delete, unassign, reassign, or cancel existing future shifts. Design requires explicit Owner review and decisions for affected future shifts before deactivation workflow can complete, consistent with approved Stage 3 future-shift handling principles. No cascade deletion. |
| PD-3.2-005 | **APPROVED** | Legacy workplace strings may be mapped to workplace IDs only when mapping is unambiguous and belongs to the same organisation. Controlled compatibility period with dual-read/dual-write where appropriate. | No silent guessing; no cross-org name match. Document eventual deprecation path for legacy string fields. |
| PD-3.2-006 | **APPROVED** | Ambiguous, unmapped, stale, or inconsistent legacy workplace data quarantined for Owner-only remediation. Affected Manager actions fail closed until resolved. | Do not automatically broaden workplace access or convert uncertain data into organisation-wide authority. |
| PD-3.2-007 | **APPROVED** | Target model makes weekly staffing requirements genuinely workplace-scoped. Workplace ID must participate correctly in data model, uniqueness rules, reads, and scheduling evaluation. | Until model implemented and verified, weekly staffing requirements remain Owner-only. Any future Manager delegation requires separate explicit approval. Do not silently change existing permission boundary. |
| PD-3.2-008 | **APPROVED** | Workplace creation, editing, deactivation, and other workplace administration remain Owner-only in v1. | Do not introduce new RBAC permission IDs for workplace management. |
| PD-3.2-009 | **APPROVED** | Future-shift deactivation decision types approved: `KEEP_AS_HISTORICAL_FUTURE`, `REASSIGN_TO_WORKPLACE`, `CANCEL_SHIFT`, `UNASSIGN_AND_REOPEN`. | Every decision captures actor/timestamp, org/workplace, affected shift, original workplace, selected decision, destination workplace (if applicable), reason/context, resulting status. Explicit Owner confirmation required for every affected future shift before deactivation completes. No silent defaults/automatic decisions. `UNASSIGN_AND_REOPEN` only where current shift model can safely represent it. |
| PD-3.2-010 | **APPROVED** | `ON DELETE RESTRICT` for organisation/workplace relationships where appropriate. Workplace records not cascade-deleted. Deactivation is normal lifecycle operation. | Historical records, membership relationships, and audit evidence remain intact. Related FKs reviewed for historical preservation and tenant integrity. |
| PD-3.2-011 | **APPROVED** | Phased workplace ID rollout. Initial: `workplaces`, `membership_workplaces`, `shifts.workplace_id`, workplace-scoped weekly staffing requirements. Subsequent: employee requests/availability, absences, time entries, swaps/disputes, relevant activity/history records. | Do not add workplace IDs indiscriminately. For each resource, explain direct vs derived workplace context. Prefer stable historical reference where history must remain stable. |
| PD-3.2-012 | **APPROVED** | Composite foreign-key enforcement where necessary to guarantee same-organisation relationships. Additive unique constraints such as `(id, team_id)` where required. | Review all proposed relationships. Do not rely solely on application-level checks. Preserve existing RLS/FORCE RLS and org-scoped access controls. |
| PD-3.2-013 | **APPROVED** | Feature flags and migration-readiness gates rather than arbitrary fixed compatibility duration. Controlled dual-read/dual-write, mapping coverage tracking, block cutover on unresolved ambiguous/invalid mappings, verify app+DB paths use canonical workplace ID, controlled rollback path, remove legacy fields only in later separately reviewed migration after verified cutover. | No arbitrary dates/compatibility durations. |

**Design-only boundary:** These decisions authorize detailed Stage 3.2 schema/migration planning documentation only. They do not authorize migration creation/application, application code changes, authorization behavior changes, Stage 3.3/3.4 implementation, or Git commit/push.

## 18. Unresolved Product and Architecture Decisions — Final Lock Resolutions (2026-12-01)

All Stage 3.0 design-lock decisions (`UD-3.0-01` through `UD-3.0-07`) have approved resolutions recorded below. Statutory/legal retention periods and statutory data-access obligations remain explicitly subject to applicable legal requirements.

| ID | Decision Topic | Final Status (2026-12-01) | Approved Resolution & Scope |
|---|---|---|---|
| **UD-3.0-01** | Audit retention periods, legal hold, archive/deletion policy for tenant deletion | **RESOLVED — LOCKED** | Use soft-archive/anonymization for closed/deleted organisations rather than hard `CASCADE` deletion (preserving append-only `ledger` and `ON DELETE RESTRICT` integrity). Legal retention periods, legal-hold durations, and statutory deletion/erasure obligations remain subject to applicable legal requirements. |
| **UD-3.0-02** | Export formats, watermarking, PII redaction rules, export permission granularity | **RESOLVED — LOCKED** | Support structured JSON and CSV audit exports gated by explicit `REPORTS.EXPORT` permission (`PD-3.0-009`), with actor/timestamp/org metadata watermarking and explicit PII field redaction rules applied before Stage 3.7 release. |
| **UD-3.0-03** | “Viewed/opened” event granularity and privacy/cost tradeoff | **RESOLVED — LOCKED** | Defer high-volume passive schedule-view logging; log sensitive admin audit-history retrievals and all `REPORTS.EXPORT` actions in `audit_events` (Stage 3.3 / 3.7). |
| **UD-3.0-04** | Workplace-scoped manager permission model (role vs capability matrix) | **RESOLVED — LOCKED** | Capability-matrix model per `PD-3.0-007`, `PD-3.0-008`, and `PD-3.2-003`: individual capability-based RBAC permissions evaluated together with explicit per-workplace `MANAGER_SCOPE` assignments. No implicit org-wide Manager flag or mandatory role preset (`PD-3.0-010`). |
| **UD-3.0-05** | Suspension/removal permission boundaries (can org manager remove owner? last-owner rules?) | **RESOLVED — LOCKED** | Member suspension and removal (`ORG.MEMBERS.MANAGE_LIFECYCLE`) remain Owner-only in RBAC v1 (`PD-3.0-009`); Managers cannot suspend or remove an Owner; at least one `ACTIVE` `OWNER` must remain in the organisation (sole/last Owner cannot be suspended or removed without prior ownership transfer). |
| **UD-3.0-06** | Retained-assignment exception review SLA/expiry (if any) | **RESOLVED — LOCKED** | Require an explicit review-by date/flag and visible exception indicator in UI/audit when future shifts are temporarily retained under `PD-3.0-001`; never silently auto-unassign or auto-cancel on SLA expiry. |
| **UD-3.0-07** | Self-history access after removal (none / limited / export window) | **RESOLVED — LOCKED** | `REMOVED` members retain zero live organisation operational or roster history access; any statutory personal data-access or export request remains subject to applicable legal requirements. |

### 18.1 Current Implementation Status & Mandatory Stage Acceptance Criteria (Stage 3.0 Final Lock — 2026-12-01)

- **Applied & DB-Verified Migrations (A4.0–A4.5 Closed):** Migrations `002`–`018` are applied and verified via disposable PostgreSQL 16 replay (`011` RBAC, `012` `workplaces`, `013` `membership_workplaces`, `014` Flutterwave payment infrastructure, `015` legacy reconciliation/quarantine, `016` payment least privilege, `017` `processed_webhooks` immutability, `018` Paystack capability deactivation).
- **Mandatory Stage 3.1 Acceptance Criteria (Authorization and Invitation Hardening):**
  1. Enforce `ORG.MEMBERS.VIEW` + workplace-scope filtering on `GET /api/teams/:teamId/members` (`server/src/index.ts`).
  2. Enforce explicit permission/scope checks on `GET /api/teams/:teamId/activity` (`server/src/index.ts`).
  3. Enforce `PD-3.0-014` on `POST /api/teams/:teamId/members/:userId/review`: require primary workplace, any additional authorised workplaces, and role/department/position before transitioning `PENDING` -> `ACTIVE` (no optional/empty-workplace activation).
  4. Harden `GET /api/invites/lookup` (`AF-03`) against public enumeration and capture/persist Manager permission configuration when creating `role = 'MANAGER'` invitations (`PD-3.0-007`).
  5. Stop writing global `users.membership_status` as authoritative org state during `review` (`AF-05`).
- **Mandatory Stage 3.2 Acceptance Criteria (Workplace Implementation):**
  1. Revoke `DELETE` on `workplaces` from `rota_app` / `rota_app_user` in a forward-only hardening migration (`PD-3.2-004`, `PD-3.2-010`).
  2. Wire application dual-read/write to `workplaces` and `membership_workplaces`, Owner workplace CRUD and `workplace_deactivation_reviews` / `workplace_deactivation_shift_decisions` (`PD-3.2-009`), `shifts.workplace_id`, and workplace-scoped `weekly_staffing_requirements` (`PD-3.2-007` / resolving `IMPL-3.1-001` & `IMPL-3.1-002`).
  3. Execute legacy reconciliation/quarantine remediation (`015`) before switching authorization cutover.
- **Preserved Stage 3 Sequence:** `3.1` Authorization and invitation hardening -> `3.2` Workplace implementation -> `3.3` Immutable audit infrastructure -> `3.4` Member lifecycle -> `3.5` Invitation lifecycle -> `3.6` Member and workplace management UI -> `3.7` Activity history and dispute investigation -> `3.8` Final Stage 3 QA.
- **Stage 3.3 Immutable Audit & Async Exports Progress (verified 2026-12-05):**
  - **Stage 3.3.1 (`022_stage3_3_immutable_audit_events.sql`):** Canonical append-only `audit_events` table with `FORCE RLS`, `UPDATE`/`DELETE`/`TRUNCATE` DB triggers, least-privilege `SELECT`/`INSERT` grants, recursive secret sanitization, personal/admin/member-investigation history endpoints, deliberate `SCHEDULE_ACKNOWLEDGED`, and initial governance audit events.
  - **Security Migration `023_membership_permission_grants_force_rls.sql`:** Closed `membership_permission_grants` `FORCE RLS` gap and wrapped all runtime reads/writes in `withTenantPgClient`.
  - **Stage 3.3.2 (`024_stage3_3_audit_exports_and_outbox.sql`):** Extended transactional same-transaction `audit_events` recording to invitations (create/accept/cancel), shifts (create/edit/assign/reassign/unassign/delete/open-claim), availability & time-off (submit/withdraw/cancellation-request/review), swaps (create/peer-respond/review), and disputes (create/review). Added PostgreSQL-backed asynchronous CSV & PDF audit export jobs (`audit_export_jobs` with `FORCE RLS` + `audit_export_dispatch_queue` using `FOR UPDATE SKIP LOCKED`), worker DB permission/workplace-scope revalidation, retry/terminal-failure handling, authenticated SHA-256-verified downloads (`POST/GET /api/teams/:teamId/history-exports`, `GET .../download`), `ACTIVITY_HISTORY_EXPORT_REQUESTED` / `ACTIVITY_HISTORY_EXPORTED` events, and expired-artifact cleanup (`EXPIRED` + file purge).
  - **Remaining deferred scope:** Stage 3.2 `workplace_id` cutover, Stage 3.4 member lifecycle (`SUSPENDED`/`REMOVED`), `team_memberships` DB-level `FORCE RLS`, availability approval `markNeedsCoverage` consistency review, and Payments Phase B.

---

## 19. Documentation Control

- **Authoritative document:** This file is the Stage 3.0 design lock reference for Member Management & Access Control.
- **Change control:** Future changes must be recorded in the Product Decision Register with status/date/rationale. Locked decisions require explicit approval to change.
- **Implementation rule:** No Stage 3.1+ implementation may contradict `PD-3.0-001`, `PD-3.0-002`, `PD-3.0-004`, `PD-3.0-005`, `PD-3.0-007`, `PD-3.0-008`, `PD-3.0-009`, `PD-3.0-010`, `PD-3.0-011`, `PD-3.0-012`, `PD-3.0-013`, `PD-3.0-014`, `PD-3.2-001`–`PD-3.2-013`, or the approved sequence (`3.1`–`3.8`) without explicit product/architecture approval.
- **Auditability:** Updated at Stage 3.0 Final Design Lock (2026-12-01) by documentation-only action; no application code, schema, migrations, or runtime behavior changed.
