-- Migration 025: Stage 3.2 Workplace ID Cutover - Phase 1 Schema Prerequisites
-- PD-3.2-002, PD-3.2-003, PD-3.2-007, PD-3.2-010, PD-3.2-011, PD-3.2-012, PD-3.2-013.
-- Strictly additive, forward-only, and idempotent. Does not alter applied migrations 002-024.
-- Does NOT activate ID-based authorization, backfill workplace_id values, or alter legacy branch data.

-- ============================================================================
-- A. Shifts: nullable workplace_id + same-organisation FK (ON DELETE RESTRICT)
-- ============================================================================
ALTER TABLE shifts
  ADD COLUMN IF NOT EXISTS workplace_id VARCHAR(36) NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'shifts'::regclass AND conname = 'fk_shifts_workplace_same_org'
  ) THEN
    ALTER TABLE shifts
      ADD CONSTRAINT fk_shifts_workplace_same_org
      FOREIGN KEY (workplace_id, team_id)
      REFERENCES workplaces (id, team_id) ON DELETE RESTRICT;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_shifts_team_workplace_start
  ON shifts (team_id, workplace_id, start_time);

CREATE INDEX IF NOT EXISTS idx_shifts_team_workplace_status
  ON shifts (team_id, workplace_id, status)
  WHERE workplace_id IS NOT NULL;

-- ============================================================================
-- B. Weekly Staffing Requirements: nullable workplace_id + scoped uniqueness
-- ============================================================================
ALTER TABLE weekly_staffing_requirements
  ADD COLUMN IF NOT EXISTS workplace_id VARCHAR(36) NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'weekly_staffing_requirements'::regclass
      AND conname = 'fk_wsr_workplace_same_org'
  ) THEN
    ALTER TABLE weekly_staffing_requirements
      ADD CONSTRAINT fk_wsr_workplace_same_org
      FOREIGN KEY (workplace_id, team_id)
      REFERENCES workplaces (id, team_id) ON DELETE RESTRICT;
  END IF;
END $$;

-- Replace legacy 5-column unique constraint with two partial unique indexes:
--   1) Organisation-level defaults where workplace_id IS NULL (preserves all existing rows safely)
--   2) Workplace-specific rows where workplace_id IS NOT NULL
ALTER TABLE weekly_staffing_requirements
  DROP CONSTRAINT IF EXISTS uq_wsr_team_week_day_win_dept;

CREATE UNIQUE INDEX IF NOT EXISTS uq_wsr_team_week_day_win_dept_org_default
  ON weekly_staffing_requirements (team_id, week_start, day_of_week, shift_window, department)
  WHERE workplace_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_wsr_team_wp_week_day_win_dept
  ON weekly_staffing_requirements (team_id, workplace_id, week_start, day_of_week, shift_window, department)
  WHERE workplace_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wsr_team_workplace_week
  ON weekly_staffing_requirements (team_id, workplace_id, week_start, day_of_week)
  WHERE workplace_id IS NOT NULL;

-- ============================================================================
-- C. Invitation Workplace Relationships (invitation_workplaces)
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'team_invitations'::regclass AND conname = 'uq_team_invitations_id_team_id'
  ) THEN
    ALTER TABLE team_invitations
      ADD CONSTRAINT uq_team_invitations_id_team_id UNIQUE (id, team_id);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS invitation_workplaces (
  id VARCHAR(36) PRIMARY KEY,
  team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  invitation_id VARCHAR(36) NOT NULL,
  workplace_id VARCHAR(36) NOT NULL,
  relationship_type VARCHAR(30) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT chk_invitation_workplaces_relationship_type
    CHECK (relationship_type IN ('STAFF_PRIMARY', 'STAFF_AUTHORIZED', 'MANAGER_SCOPE')),
  CONSTRAINT chk_invitation_workplaces_status
    CHECK (status IN ('ACTIVE', 'INACTIVE')),
  CONSTRAINT uq_invitation_workplaces_id_team_id
    UNIQUE (id, team_id),
  CONSTRAINT uq_invitation_workplaces_inv_wp_type
    UNIQUE (invitation_id, workplace_id, relationship_type),
  CONSTRAINT fk_invitation_workplaces_invitation_same_org
    FOREIGN KEY (invitation_id, team_id)
    REFERENCES team_invitations (id, team_id) ON DELETE RESTRICT,
  CONSTRAINT fk_invitation_workplaces_workplace_same_org
    FOREIGN KEY (workplace_id, team_id)
    REFERENCES workplaces (id, team_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_invitation_workplaces_one_active_primary
  ON invitation_workplaces (invitation_id)
  WHERE relationship_type = 'STAFF_PRIMARY' AND status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_invitation_workplaces_team_inv_status
  ON invitation_workplaces (team_id, invitation_id, status);

CREATE INDEX IF NOT EXISTS idx_invitation_workplaces_team_wp_type_status
  ON invitation_workplaces (team_id, workplace_id, relationship_type, status);

CREATE OR REPLACE FUNCTION enforce_invitation_workplaces_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_role VARCHAR(50);
  v_opposite_type VARCHAR(30);
BEGIN
  IF NEW.status <> 'ACTIVE' THEN
    RETURN NEW;
  END IF;

  IF NEW.relationship_type IN ('STAFF_PRIMARY', 'STAFF_AUTHORIZED') THEN
    v_opposite_type := CASE
      WHEN NEW.relationship_type = 'STAFF_PRIMARY' THEN 'STAFF_AUTHORIZED'
      ELSE 'STAFF_PRIMARY'
    END;
    IF EXISTS (
      SELECT 1
      FROM invitation_workplaces iw
      WHERE iw.team_id = NEW.team_id
        AND iw.invitation_id = NEW.invitation_id
        AND iw.workplace_id = NEW.workplace_id
        AND iw.relationship_type = v_opposite_type
        AND iw.status = 'ACTIVE'
        AND iw.id <> NEW.id
    ) THEN
      RAISE EXCEPTION 'Invitation % cannot hold both active STAFF_PRIMARY and STAFF_AUTHORIZED for workplace %',
        NEW.invitation_id, NEW.workplace_id
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.relationship_type = 'MANAGER_SCOPE' THEN
    SELECT ti.role
      INTO v_role
    FROM team_invitations ti
    WHERE ti.id = NEW.invitation_id
      AND ti.team_id = NEW.team_id
    LIMIT 1;

    IF NOT FOUND OR UPPER(COALESCE(v_role, '')) <> 'MANAGER' THEN
      RAISE EXCEPTION 'MANAGER_SCOPE invitation workplace requires MANAGER invitation role (found %)',
        COALESCE(v_role, 'NONE')
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_invitation_workplaces_integrity ON invitation_workplaces;
CREATE TRIGGER trg_invitation_workplaces_integrity
  BEFORE INSERT OR UPDATE ON invitation_workplaces
  FOR EACH ROW
  EXECUTE FUNCTION enforce_invitation_workplaces_integrity();

ALTER TABLE invitation_workplaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE invitation_workplaces FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rota_tenant_isolation ON invitation_workplaces;
CREATE POLICY rota_tenant_isolation ON invitation_workplaces
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

REVOKE ALL ON TABLE invitation_workplaces FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    EXECUTE 'REVOKE DELETE, TRUNCATE ON TABLE invitation_workplaces FROM rota_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE invitation_workplaces TO rota_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'REVOKE DELETE, TRUNCATE ON TABLE invitation_workplaces FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE invitation_workplaces TO rota_app_user';
  END IF;
END $$;

-- ============================================================================
-- D. Organisation Cutover Controls (teams)
-- ============================================================================
ALTER TABLE teams
  ADD COLUMN IF NOT EXISTS workplace_authz_mode VARCHAR(20) NOT NULL DEFAULT 'LEGACY_BRANCH',
  ADD COLUMN IF NOT EXISTS workplace_cutover_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS workplace_cutover_by VARCHAR(36) NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'teams'::regclass AND conname = 'chk_teams_workplace_authz_mode'
  ) THEN
    ALTER TABLE teams
      ADD CONSTRAINT chk_teams_workplace_authz_mode
      CHECK (workplace_authz_mode IN ('LEGACY_BRANCH', 'DUAL_READ_VERIFY', 'WORKPLACE_ID'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'teams'::regclass AND conname = 'fk_teams_workplace_cutover_by'
  ) THEN
    ALTER TABLE teams
      ADD CONSTRAINT fk_teams_workplace_cutover_by
      FOREIGN KEY (workplace_cutover_by)
      REFERENCES users (id) ON DELETE SET NULL;
  END IF;
END $$;

-- ============================================================================
-- E. Harden membership_workplaces Integrity & Least-Privilege Grants
-- ============================================================================
CREATE OR REPLACE FUNCTION enforce_membership_workplaces_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_role VARCHAR(50);
  v_opposite_type VARCHAR(30);
BEGIN
  IF NEW.status <> 'ACTIVE' THEN
    RETURN NEW;
  END IF;

  IF NEW.relationship_type IN ('STAFF_PRIMARY', 'STAFF_AUTHORIZED') THEN
    v_opposite_type := CASE
      WHEN NEW.relationship_type = 'STAFF_PRIMARY' THEN 'STAFF_AUTHORIZED'
      ELSE 'STAFF_PRIMARY'
    END;
    IF EXISTS (
      SELECT 1
      FROM membership_workplaces mw
      WHERE mw.team_id = NEW.team_id
        AND mw.membership_id = NEW.membership_id
        AND mw.workplace_id = NEW.workplace_id
        AND mw.relationship_type = v_opposite_type
        AND mw.status = 'ACTIVE'
        AND mw.id <> NEW.id
    ) THEN
      RAISE EXCEPTION 'Membership % cannot hold both active STAFF_PRIMARY and STAFF_AUTHORIZED for workplace %',
        NEW.membership_id, NEW.workplace_id
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.relationship_type = 'MANAGER_SCOPE' THEN
    SELECT tm.role
      INTO v_role
    FROM team_memberships tm
    WHERE tm.id = NEW.membership_id
      AND tm.team_id = NEW.team_id
    LIMIT 1;

    IF NOT FOUND OR UPPER(COALESCE(v_role, '')) <> 'MANAGER' THEN
      RAISE EXCEPTION 'MANAGER_SCOPE membership workplace requires MANAGER role (found %)',
        COALESCE(v_role, 'NONE')
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_membership_workplaces_integrity ON membership_workplaces;
CREATE TRIGGER trg_membership_workplaces_integrity
  BEFORE INSERT OR UPDATE ON membership_workplaces
  FOR EACH ROW
  EXECUTE FUNCTION enforce_membership_workplaces_integrity();

REVOKE ALL ON TABLE membership_workplaces FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    EXECUTE 'REVOKE DELETE, TRUNCATE ON TABLE membership_workplaces FROM rota_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE membership_workplaces TO rota_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'REVOKE DELETE, TRUNCATE ON TABLE membership_workplaces FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE membership_workplaces TO rota_app_user';
  END IF;
END $$;
