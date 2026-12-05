# Stage 3.0 Lock Addendum — PD-3.0-014

**Status:** APPROVED — LOCKED ADDENDUM  
**Decision ID:** PD-3.0-014  
**Date:** 2026-11-30  
**Parent document:** `docs/design/STAGE-3.0-MEMBER-MANAGEMENT-DESIGN-LOCK.md` (status: DESIGN LOCK)  
**Relationship to parent:** Binding addendum to the Stage 3.0 design lock. It adds a new product decision only. It does **not** amend, relabel, unlock, replace, or silently reinterpret any previously recorded decision, including PD-3.0-001 through PD-3.0-013 or the Stage 3.1 implementation decisions in §17.1/§17.2.  
**Scope:** Universal organisation invitation codes, join-request semantics, separation from personal invitations, and the boundary between membership status, workplace authorisation and scheduling eligibility.  
**Documentation boundary:** Documentation only. No application code, database schema/migration, API route, test, client flow, Agent2 billing/payment work, or migration 014 was changed.

---

## 1. Decision register entry

| ID | Status | Decision | Rationale / implementation implication |
|---|---|---|---|
| **PD-3.0-014** | **APPROVED — LOCKED ADDENDUM** | **Universal organisation invitation codes are join-request mechanisms only.** A universal organisation invitation code must create a `PENDING` join request only. It must never, by itself, prove employment or an existing relationship with the organisation, accept or consume a personal invitation, create an `ACTIVE` membership, grant workplace authorisation, expose employee or workplace schedules, enable open-shift viewing or claiming, or grant operational permissions. Approval requires an Owner or appropriately authorised Manager to review the join request and, before activation, establish the member's relationship with the organisation and assign a primary workplace, any additional authorised workplaces, and relevant department and role/position information. Only after successful approval may the membership become `ACTIVE`. | Preserves security boundaries in PD-3.0-005/007/012/013 and Stage 3.1, prevents universal codes from becoming an alternative invitation-acceptance or privilege path, and keeps membership status, workplace authorisation and scheduling eligibility as separate dimensions. Binding for Stage 3.1+ invitation acceptance, member lifecycle, workplace assignment, and scheduling authorization work. |

---

## 2. Approved decision statement

The following wording is the approved product decision recorded by this addendum:

> A universal organisation invitation code must create a `PENDING` join request only.
>
> It must never, by itself:
>
> - Prove employment or an existing relationship with the organisation.
> - Accept or consume a personal invitation.
> - Create an `ACTIVE` membership.
> - Grant workplace authorisation.
> - Expose employee or workplace schedules.
> - Enable open-shift viewing or claiming.
> - Grant operational permissions.
>
> An Owner or appropriately authorised Manager must review the join request. Before activation, the organisation must establish the member's relationship with the organisation and assign:
>
> - Primary workplace.
> - Any additional authorised workplaces.
> - Relevant department and role/position information.
>
> Only after successful approval may the membership become `ACTIVE`.
>
> Pending members may access limited onboarding information, including their join-request status and basic organisation identity. They must not access operational employee or workplace information, schedules, open shifts, shift swaps, or other organisation operations.
>
> `ACTIVE` membership does not automatically imply unrestricted operational access. Schedule visibility, open-shift eligibility, shift claiming, workplace access and other capabilities remain governed by their respective permissions, workplace authorisation and organisation-configured rules.
>
> Personal invitations remain distinct from universal organisation codes. Personal invitations target an intended individual, require identity-bound personal token proof, and must satisfy the approved token, organisation, status, expiry and verified-identity checks under the secure acceptance process implemented in Stage 3.1 Batch E1. A universal code must never serve as a substitute for personal invitation proof.

---

## 3. Relationship to existing Stage 3.0 and Stage 3.1 decisions

This addendum is additive. Existing decisions retain their recorded status and wording.

| Existing decision / record | Relationship |
|---|---|
| **PD-3.0-005** — invitation acceptance becomes token-bound and verified-identity bound; public lookup/unauth join trust paths hardened | This decision reinforces PD-3.0-005’s security direction. It does not change PD-3.0-005’s recorded `PROPOSED — PENDING LOCK` status in the parent register. Stage 3.1 Batch E1-S implements the server-side personal-token acceptance requirements; this addendum records that a universal code is not part of that proof. |
| **PD-3.0-007 / PD-3.0-008 / PD-3.0-009** — RBAC v1, individually configured Manager permissions, permission boundaries | Universal codes create no permissions. Any approving Manager must already hold the relevant authority; no Manager authority is expanded by this decision. |
| **PD-3.0-011 / PD-3.0-012** — existing Manager transition and DB-authoritative permission resolution/revocation | Approval eligibility and subsequent access must be resolved server-side from authoritative DB state. No client state or universal code may substitute for authorization checks. |
| **PD-3.0-013** — employee-level request workplace authorization | Workplace authority remains separate from membership status. Pending join requests provide no workplace authority for request review or other operations. |
| **PD-3.0-001** — future-shift handling on suspension/removal and lifecycle review discipline | This decision does not open an alternate lifecycle path. Later activation, suspension, removal or future-shift decisions remain subject to their existing approved lifecycle rules. |
| **Stage 3.1 §17.1 / §17.2** — implementation decisions and limitations, including `IMPL-3.1-001` and `IMPL-3.1-002` | Consistent with the existing fail-closed approach. Until the workplace model is fully migrated, any interim workplace assignment must remain explicit and fail closed where ambiguous; this decision does not resolve `IMPL-3.1-002`. |
| **Stage 3.1 Batch E1-S** — server-side invitation acceptance hardening | This addendum records the product boundary that E1-S code-only join requests are `PENDING`-only and that personal invitations require identity-bound token proof. No E1-S implementation is changed by this documentation task. |
| **Stage 3.2 PD-3.2-002 / PD-3.2-003 / PD-3.2-005 / PD-3.2-006** — workplace relationships, no implicit Manager org-wide authority, controlled legacy mapping, quarantine | Activation-time workplace assignments must follow the approved workplace model and fail-closed legacy rules. Universal codes do not create or infer workplace scope. |

---

## 4. Required semantics

### 4.1 Universal organisation code path

1. A universal organisation invitation code may be used only to submit a join request.
2. The resulting membership/join-request state must be `PENDING`.
3. The code must not consume, alter, resolve, or stand in for any personal invitation.
4. The code must not create a shift binding, preassign a workplace, assign permissions, or expose operational data.
5. The code must not be treated as evidence that the requester is an employee, contractor, manager, or otherwise relationship-verified member of the organisation.

### 4.2 Approval and activation gate

Before a `PENDING` join request may become `ACTIVE`, an Owner or Manager with the existing, explicitly granted join-request review authority must:

1. Review the join request.
2. Establish the member's relationship with the organisation.
3. Assign a primary workplace.
4. Assign any additional authorised workplaces.
5. Record relevant department and role/position information.
6. Use the normal DB-authoritative, audited lifecycle path.

Activation without these steps is not approved. A Manager may perform this approval only where existing RBAC and workplace authority already permit it; this decision does not delegate or expand Manager authority.

### 4.3 Pending-member access

A pending member may receive only limited onboarding access:

- Join-request status.
- Basic organisation identity needed to understand which organisation the request targets.

A pending member must not receive access to:

- Employee or workplace rosters beyond approved onboarding identity information.
- Schedules or roster views.
- Open shifts or shift claiming.
- Shift swaps.
- Availability, time-off, absence or other request operations.
- Operational reports or history.
- Manager, governance or permission-management functions.

### 4.4 Post-approval access

`ACTIVE` membership is a prerequisite for many operations but is not sufficient by itself. Every capability remains subject to its own checks:

| Dimension | Meaning | Rule |
|---|---|---|
| **Membership status** | Whether the person is an active member of the organisation | Universal code yields `PENDING` only; `ACTIVE` requires approved activation. `ACTIVE` is not unrestricted access. |
| **Workplace authorisation** | Which workplaces the member may interact with | Must be explicitly assigned during approval and thereafter governed by the approved workplace model. Missing, ambiguous or out-of-scope workplace data fails closed. |
| **Scheduling eligibility** | Whether the member may view, publish, claim, swap or otherwise act on shifts | Governed by the relevant permissions, workplace scope, resource-level state and organisation-configured rules. Rota must not invent universal capacity, staffing, working-hour or eligibility rules. |

### 4.5 Personal invitations remain separate

Personal invitations are a distinct mechanism:

- They target an intended individual.
- They require identity-bound personal token proof.
- They must satisfy the approved SHA-256 token hash match, organisation match, `PENDING` status, expiry check and verified authenticated identity/recipient match.
- Acceptance must consume the invitation atomically with membership creation and any approved shift binding.
- They follow the secure acceptance process implemented in Stage 3.1 Batch E1-S.

A universal organisation code must never be accepted as a substitute for any of these checks.

---

## 5. Implementation dependencies and acceptance criteria

The following are implementation implications for current or later stages. They are recorded here as dependencies, not as code changes made by this documentation task.

1. **Join acceptance path:** Code-only universal-code requests must remain `PENDING`-only. They must not consume an invitation, create `ACTIVE` membership, bind shifts, assign workplaces, or grant permissions.
2. **Personal invitation path:** Token-bound acceptance must continue to require the personal raw token and all identity, organisation, status and expiry checks. Universal-code state must not bypass or weaken this path.
3. **Approval workflow:** Member approval must collect or verify relationship evidence, primary workplace, additional authorised workplaces, and department/role/position before activation.
4. **Authorisation gates:** All pending-member routes must be allowlisted to onboarding data. All operational routes must enforce ACTIVE membership plus applicable permissions, workplace scope and resource rules.
5. **Workplace model:** Activation-time workplace assignment must use the approved Stage 3.2 model where available, or the fail-closed interim rules where not yet migrated. Ambiguous legacy scope must not be broadened into authorisation.
6. **Audit:** Join-request review, relationship confirmation, workplace/department/role assignment, and activation must be recorded in the organisation's authoritative audit history as that infrastructure becomes available.
7. **Testing:** Future implementation tests must prove that universal codes cannot create ACTIVE membership, cannot consume personal invitations, cannot expose schedules/open shifts/swaps, and cannot grant operational permissions; and that a properly authorised approval can activate only after required assignment data is present.

---

## 6. Non-change statement

The Stage 3.0 DESIGN LOCK and Stage 3.2 approved design remain unchanged. This file is a separate, clearly identified approved addendum. No existing decision was rewritten, superseded silently, or opened for reinterpretation by this addendum.
