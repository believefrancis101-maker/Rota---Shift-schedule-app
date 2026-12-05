-- Rota Database Schema
-- Multi-tenant schema with 14-day trial, fixed/extra seat tiers, clock-ins, leave, availability, and custom departments

CREATE TABLE IF NOT EXISTS teams (
    id VARCHAR(36) PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    plan VARCHAR(50) NOT NULL DEFAULT 'BUSINESS', -- 'STARTER' (5 fixed), 'TEAM' (15 + $3/extra), 'BUSINESS' (40 + $2/extra)
    seats_limit INT NOT NULL DEFAULT 40,
    extra_seats INT NOT NULL DEFAULT 0,
    invite_code VARCHAR(32) UNIQUE,
    country_code VARCHAR(2), -- ISO 3166-1 alpha-2 country of operation
    country_name VARCHAR(120),
    industry VARCHAR(40),
    custom_industry VARCHAR(80),
    billing_cycle_anchor TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    trial_starts_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    trial_ends_at TIMESTAMPTZ NOT NULL DEFAULT (CURRENT_TIMESTAMP + INTERVAL '14 days'),
    subscription_status VARCHAR(50) NOT NULL DEFAULT 'TRIALING', -- 'TRIALING', 'ACTIVE', 'EXPIRED', 'GRACE_PERIOD', 'SUSPENDED'
    grace_period_end TIMESTAMPTZ,
    paystack_subscription_code VARCHAR(255),
    paystack_customer_code VARCHAR(255),
    default_target_working_days INT,
    default_max_working_days INT,
    default_weekly_hours_limit NUMERIC(5,2),
    default_min_rest_hours NUMERIC(4,2),
    workplace_authz_mode VARCHAR(20) NOT NULL DEFAULT 'LEGACY_BRANCH',
    workplace_cutover_at TIMESTAMPTZ NULL,
    workplace_cutover_by VARCHAR(36) NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_teams_workplace_authz_mode
      CHECK (workplace_authz_mode IN ('LEGACY_BRANCH', 'DUAL_READ_VERIFY', 'WORKPLACE_ID'))
);

CREATE INDEX IF NOT EXISTS idx_teams_country_code ON teams (country_code);

CREATE TABLE IF NOT EXISTS departments (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    name VARCHAR(120) NOT NULL,
    category VARCHAR(40) NOT NULL DEFAULT 'Departments',
    sort_order INT NOT NULL DEFAULT 0,
    location_label VARCHAR(150),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_departments_team ON departments (team_id);

CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) REFERENCES teams(id) ON DELETE SET NULL,
    email VARCHAR(255) NOT NULL UNIQUE,
    email_verified BOOLEAN NOT NULL DEFAULT FALSE,
    password_hash VARCHAR(255) NOT NULL,
    name VARCHAR(255) NOT NULL,
    role VARCHAR(50) NOT NULL DEFAULT 'STAFF', -- 'OWNER', 'MANAGER', 'STAFF'
    membership_status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE', -- 'PENDING', 'ACTIVE', 'REJECTED'
    mobile VARCHAR(50),
    location VARCHAR(150),
    language VARCHAR(50) DEFAULT 'English',
    gender VARCHAR(30),
    skill_area VARCHAR(150),
    date_of_birth VARCHAR(30),
    avatar_url TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_users_team_id ON users (team_id);
CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);
CREATE INDEX IF NOT EXISTS idx_users_team_status ON users (team_id, membership_status);

DO $$
BEGIN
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

CREATE TABLE IF NOT EXISTS workplaces (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
    name VARCHAR(120) NOT NULL,
    name_normalized VARCHAR(120) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL,
    updated_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL,
    deactivated_at TIMESTAMPTZ NULL,
    deactivated_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT chk_workplaces_status CHECK (status IN ('ACTIVE', 'INACTIVE')),
    CONSTRAINT chk_workplaces_name_nonempty CHECK (char_length(btrim(name)) > 0),
    CONSTRAINT chk_workplaces_name_normalized CHECK (name_normalized = lower(btrim(name))),
    CONSTRAINT uq_workplaces_team_name_normalized UNIQUE (team_id, name_normalized),
    CONSTRAINT uq_workplaces_id_team_id UNIQUE (id, team_id)
);

CREATE INDEX IF NOT EXISTS idx_workplaces_team_status ON workplaces (team_id, status);
CREATE INDEX IF NOT EXISTS idx_workplaces_team_created_at ON workplaces (team_id, created_at DESC);

ALTER TABLE workplaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplaces FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rota_tenant_isolation ON workplaces;
CREATE POLICY rota_tenant_isolation ON workplaces
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

REVOKE ALL ON TABLE workplaces FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    EXECUTE 'REVOKE DELETE, TRUNCATE ON TABLE workplaces FROM rota_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE workplaces TO rota_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'REVOKE DELETE, TRUNCATE ON TABLE workplaces FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE workplaces TO rota_app_user';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS team_employee_sequences (
    team_id VARCHAR(36) PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
    next_number BIGINT NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS team_memberships (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    role VARCHAR(50) NOT NULL DEFAULT 'STAFF', -- 'OWNER', 'MANAGER', 'STAFF'
    membership_status VARCHAR(30) NOT NULL DEFAULT 'PENDING', -- 'PENDING', 'ACTIVE', 'REJECTED'
    assigned_branch VARCHAR(120),
    authorized_branches TEXT[],
    rota_employee_id VARCHAR(32),
    company_staff_id VARCHAR(64),
    target_working_days INT,
    max_working_days INT,
    target_weekly_hours NUMERIC(5,2),
    max_weekly_hours NUMERIC(5,2),
    manager_permissions_configured BOOLEAN NOT NULL DEFAULT FALSE,
    manager_permissions_configured_at TIMESTAMPTZ NULL,
    manager_permissions_configured_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_user_team_membership UNIQUE(user_id, team_id),
    CONSTRAINT uq_team_memberships_id_team_id UNIQUE (id, team_id)
);

CREATE INDEX IF NOT EXISTS idx_team_memberships_user ON team_memberships (user_id, membership_status);
CREATE INDEX IF NOT EXISTS idx_team_memberships_team ON team_memberships (team_id, membership_status);
CREATE INDEX IF NOT EXISTS idx_team_memberships_manager_configured ON team_memberships (team_id, role, manager_permissions_configured);

CREATE TABLE IF NOT EXISTS membership_workplaces (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
    membership_id VARCHAR(36) NOT NULL,
    workplace_id VARCHAR(36) NOT NULL,
    relationship_type VARCHAR(30) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL,
    updated_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT chk_membership_workplaces_relationship_type CHECK (relationship_type IN ('STAFF_PRIMARY','STAFF_AUTHORIZED','MANAGER_SCOPE')),
    CONSTRAINT chk_membership_workplaces_status CHECK (status IN ('ACTIVE','INACTIVE')),
    CONSTRAINT uq_membership_workplaces_id_team_id UNIQUE (id, team_id),
    CONSTRAINT uq_membership_workplaces_membership_workplace_type UNIQUE (membership_id, workplace_id, relationship_type),
    CONSTRAINT fk_membership_workplaces_membership_same_org FOREIGN KEY (membership_id, team_id) REFERENCES team_memberships (id, team_id) ON DELETE RESTRICT,
    CONSTRAINT fk_membership_workplaces_workplace_same_org FOREIGN KEY (workplace_id, team_id) REFERENCES workplaces (id, team_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_membership_workplaces_one_active_primary
  ON membership_workplaces (membership_id)
  WHERE relationship_type = 'STAFF_PRIMARY' AND status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_membership_workplaces_team_membership_status
  ON membership_workplaces (team_id, membership_id, status);
CREATE INDEX IF NOT EXISTS idx_membership_workplaces_team_workplace_type_status
  ON membership_workplaces (team_id, workplace_id, relationship_type, status);
CREATE INDEX IF NOT EXISTS idx_membership_workplaces_membership_type_status
  ON membership_workplaces (membership_id, relationship_type, status);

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

ALTER TABLE membership_workplaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership_workplaces FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rota_tenant_isolation ON membership_workplaces;
CREATE POLICY rota_tenant_isolation ON membership_workplaces
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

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



CREATE TABLE IF NOT EXISTS team_invitations (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    email VARCHAR(255),
    full_name VARCHAR(255),
    skill_area VARCHAR(150),
    mobile VARCHAR(50),
    invite_code VARCHAR(64) NOT NULL,
    role VARCHAR(50) NOT NULL DEFAULT 'STAFF',
    assigned_branch VARCHAR(120),
    authorized_branches TEXT[],
    company_staff_id VARCHAR(64),
    requested_manager_permissions TEXT[] NOT NULL DEFAULT '{}'::text[],
    token_hash VARCHAR(255) NOT NULL UNIQUE,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
    invited_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_team_invitations_id_team_id UNIQUE (id, team_id)
);

CREATE INDEX IF NOT EXISTS idx_invitations_team ON team_invitations (team_id, status);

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
    CONSTRAINT uq_invitation_workplaces_id_team_id UNIQUE (id, team_id),
    CONSTRAINT uq_invitation_workplaces_inv_wp_type UNIQUE (invitation_id, workplace_id, relationship_type),
    CONSTRAINT fk_invitation_workplaces_invitation_same_org
      FOREIGN KEY (invitation_id, team_id) REFERENCES team_invitations (id, team_id) ON DELETE RESTRICT,
    CONSTRAINT fk_invitation_workplaces_workplace_same_org
      FOREIGN KEY (workplace_id, team_id) REFERENCES workplaces (id, team_id) ON DELETE RESTRICT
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

CREATE TABLE IF NOT EXISTS membership_permission_grants (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    membership_id VARCHAR(36) NOT NULL REFERENCES team_memberships(id) ON DELETE CASCADE,
    permission_id VARCHAR(120) NOT NULL,
    granted_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_membership_permission_grant UNIQUE (team_id, membership_id, permission_id)
);

CREATE INDEX IF NOT EXISTS idx_membership_permission_grants_team_membership ON membership_permission_grants (team_id, membership_id);
CREATE INDEX IF NOT EXISTS idx_membership_permission_grants_team_permission ON membership_permission_grants (team_id, permission_id);

ALTER TABLE membership_permission_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership_permission_grants FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rota_tenant_isolation ON membership_permission_grants;
CREATE POLICY rota_tenant_isolation ON membership_permission_grants
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

REVOKE ALL ON TABLE membership_permission_grants FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    EXECUTE 'REVOKE TRUNCATE ON TABLE membership_permission_grants FROM rota_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE membership_permission_grants TO rota_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'REVOKE TRUNCATE ON TABLE membership_permission_grants FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE membership_permission_grants TO rota_app_user';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS refresh_tokens (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    family_id VARCHAR(36) NOT NULL,
    token_hash VARCHAR(255) NOT NULL UNIQUE,
    is_revoked BOOLEAN NOT NULL DEFAULT FALSE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_family ON refresh_tokens (family_id);

CREATE TABLE IF NOT EXISTS magic_links (
    id VARCHAR(36) PRIMARY KEY,
    email VARCHAR(255) NOT NULL,
    token_hash VARCHAR(255) NOT NULL UNIQUE,
    otp_hash VARCHAR(255) NOT NULL,
    attempts INT NOT NULL DEFAULT 0,
    is_used BOOLEAN NOT NULL DEFAULT FALSE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_magic_links_email ON magic_links (email, created_at DESC);

CREATE TABLE IF NOT EXISTS shifts (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    invited_email VARCHAR(255),
    role_required VARCHAR(100) NOT NULL,
    department VARCHAR(100) NOT NULL DEFAULT 'General',
    branch VARCHAR(120),
    workplace_id VARCHAR(36) NULL,
    location VARCHAR(150),
    rotation_pattern VARCHAR(100) NOT NULL DEFAULT '4-On 4-Off Rotation',
    notes TEXT,
    start_time TIMESTAMPTZ NOT NULL,
    end_time TIMESTAMPTZ NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'PUBLISHED',
    needs_coverage BOOLEAN NOT NULL DEFAULT FALSE,
    conflict_flag BOOLEAN NOT NULL DEFAULT FALSE,
    conflict_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_shifts_id_team_id UNIQUE (id, team_id),
    CONSTRAINT fk_shifts_workplace_same_org
      FOREIGN KEY (workplace_id, team_id) REFERENCES workplaces (id, team_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_shifts_team_start ON shifts (team_id, start_time);
CREATE INDEX IF NOT EXISTS idx_shifts_user_start ON shifts (user_id, start_time);
CREATE INDEX IF NOT EXISTS idx_shifts_team_workplace_start ON shifts (team_id, workplace_id, start_time);
CREATE INDEX IF NOT EXISTS idx_shifts_team_workplace_status ON shifts (team_id, workplace_id, status) WHERE workplace_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS time_entries (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    shift_id VARCHAR(36) REFERENCES shifts(id) ON DELETE SET NULL,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    clock_in_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    break_start_at TIMESTAMPTZ,
    break_minutes INT NOT NULL DEFAULT 0,
    clock_out_at TIMESTAMPTZ,
    status VARCHAR(30) NOT NULL DEFAULT 'CLOCKED_IN', -- 'CLOCKED_IN', 'ON_BREAK', 'CLOCKED_OUT'
    is_approved BOOLEAN NOT NULL DEFAULT FALSE,
    approved_by VARCHAR(36) REFERENCES users(id),
    location_note VARCHAR(255),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_time_entries_team ON time_entries (team_id, clock_in_at DESC);

CREATE TABLE IF NOT EXISTS staff_availability (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    day_of_week INT NOT NULL, -- 0=Mon..6=Sun
    is_available BOOLEAN NOT NULL DEFAULT TRUE,
    preferred_window VARCHAR(20) NOT NULL DEFAULT 'ALL', -- 'ALL', 'MORNING', 'AFTERNOON', 'EVENING', 'NIGHT', 'CUSTOM'
    start_time VARCHAR(5),
    end_time VARCHAR(5),
    effective_from DATE,
    effective_to DATE,
    source_request_id VARCHAR(36),
    approved_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    approved_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_team_user_day_avail UNIQUE(team_id, user_id, day_of_week)
);

CREATE TABLE IF NOT EXISTS staff_availability_history (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    effective_from DATE,
    effective_to DATE,
    snapshot JSONB NOT NULL,
    source_request_id VARCHAR(36),
    approved_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    approved_at TIMESTAMPTZ,
    archived_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS availability_change_requests (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    membership_id VARCHAR(36) REFERENCES team_memberships(id) ON DELETE SET NULL,
    effective_from DATE NOT NULL,
    effective_to DATE,
    requested_days JSONB NOT NULL,
    previous_snapshot JSONB,
    reason TEXT NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
    manager_comment TEXT,
    clarification_prompt TEXT,
    reviewed_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    decision_at TIMESTAMPTZ,
    idempotency_key VARCHAR(128),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS time_off_requests (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    membership_id VARCHAR(36) REFERENCES team_memberships(id) ON DELETE SET NULL,
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    is_partial_day BOOLEAN NOT NULL DEFAULT FALSE,
    start_time VARCHAR(5),
    end_time VARCHAR(5),
    leave_type VARCHAR(30) NOT NULL DEFAULT 'ANNUAL', -- 'ANNUAL', 'SICK', 'UNPAID'
    reason TEXT,
    explanation TEXT,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING', -- 'PENDING', 'APPROVED', 'REJECTED', 'CLARIFICATION_REQUESTED', 'WITHDRAWN', 'CANCELLED'
    manager_comment TEXT,
    clarification_prompt TEXT,
    reviewed_by VARCHAR(36) REFERENCES users(id),
    decision_at TIMESTAMPTZ,
    withdrawn_at TIMESTAMPTZ,
    cancellation_status VARCHAR(30),
    cancellation_reason TEXT,
    cancellation_reviewed_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    cancellation_decision_at TIMESTAMPTZ,
    idempotency_key VARCHAR(128),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS absence_reports (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    membership_id VARCHAR(36) REFERENCES team_memberships(id) ON DELETE SET NULL,
    shift_id VARCHAR(36) REFERENCES shifts(id) ON DELETE SET NULL,
    absence_date DATE NOT NULL,
    absence_time VARCHAR(5),
    category VARCHAR(50) NOT NULL DEFAULT 'SICKNESS',
    explanation TEXT NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'REPORTED',
    flagged_for_coverage BOOLEAN NOT NULL DEFAULT TRUE,
    acknowledged_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    acknowledged_at TIMESTAMPTZ,
    manager_notes TEXT,
    resolved_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMPTZ,
    idempotency_key VARCHAR(128),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_time_off_team ON time_off_requests (team_id, status);

CREATE TABLE IF NOT EXISTS shift_swaps (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    shift_id VARCHAR(36) NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
    requester_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_user_id VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    peer_status VARCHAR(30) NOT NULL DEFAULT 'PENDING_PEER',
    auto_approved BOOLEAN NOT NULL DEFAULT FALSE,
    requires_admin BOOLEAN NOT NULL DEFAULT FALSE,
    status VARCHAR(50) NOT NULL DEFAULT 'PENDING',
    reviewed_by VARCHAR(36) REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_swaps_team ON shift_swaps (team_id);

CREATE TABLE IF NOT EXISTS shift_disputes (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    shift_id VARCHAR(36) NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category VARCHAR(50) NOT NULL DEFAULT 'SCHEDULE_DISPUTE',
    reason TEXT NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
    admin_notes TEXT,
    reviewed_by VARCHAR(36) REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_disputes_team ON shift_disputes (team_id, status);

CREATE TABLE IF NOT EXISTS activity_feed (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    actor_id VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    type VARCHAR(100) NOT NULL,
    details JSONB NOT NULL DEFAULT '{}',
    visibility VARCHAR(30) NOT NULL DEFAULT 'ALL',
    target_user_id VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    idempotency_key VARCHAR(128),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_activity_feed_cursor ON activity_feed (team_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS audit_events (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
    event_type VARCHAR(80) NOT NULL,
    schema_version SMALLINT NOT NULL DEFAULT 1,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    visibility VARCHAR(30) NOT NULL DEFAULT 'ADMIN_ONLY',
    actor_user_id VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL,
    actor_membership_id VARCHAR(36) NULL,
    actor_role VARCHAR(30) NULL,
    subject_user_id VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL,
    subject_membership_id VARCHAR(36) NULL,
    workplace_id VARCHAR(36) NULL,
    workplace_name VARCHAR(120) NULL,
    shift_id VARCHAR(36) NULL,
    resource_type VARCHAR(60) NULL,
    resource_id VARCHAR(36) NULL,
    outcome VARCHAR(20) NOT NULL DEFAULT 'SUCCESS',
    reason_code VARCHAR(80) NULL,
    reason_text TEXT NULL,
    before_json JSONB NULL,
    after_json JSONB NULL,
    metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    correlation_id VARCHAR(120) NULL,
    request_id VARCHAR(120) NULL,
    idempotency_key VARCHAR(120) NULL,
    corrects_event_id VARCHAR(36) NULL,
    CONSTRAINT chk_audit_events_event_type_nonempty CHECK (char_length(btrim(event_type)) > 0),
    CONSTRAINT chk_audit_events_schema_version CHECK (schema_version >= 1),
    CONSTRAINT chk_audit_events_visibility
      CHECK (visibility IN ('PERSONAL_AND_ADMIN', 'PERSONAL_ONLY', 'ADMIN_ONLY')),
    CONSTRAINT chk_audit_events_outcome
      CHECK (outcome IN ('SUCCESS', 'FAILURE', 'DENIED', 'PARTIAL', 'INFO')),
    CONSTRAINT chk_audit_events_no_self_correction
      CHECK (corrects_event_id IS NULL OR corrects_event_id <> id),
    CONSTRAINT uq_audit_events_id_team_id UNIQUE (id, team_id),
    CONSTRAINT fk_audit_events_workplace_same_org
      FOREIGN KEY (workplace_id, team_id)
      REFERENCES workplaces (id, team_id) ON DELETE RESTRICT,
    CONSTRAINT fk_audit_events_corrects_same_org
      FOREIGN KEY (corrects_event_id, team_id)
      REFERENCES audit_events (id, team_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_audit_events_team_occurred
  ON audit_events (team_id, occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_team_subject_occurred
  ON audit_events (team_id, subject_user_id, occurred_at DESC, id DESC)
  WHERE subject_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_events_team_actor_occurred
  ON audit_events (team_id, actor_user_id, occurred_at DESC, id DESC)
  WHERE actor_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_events_team_type_occurred
  ON audit_events (team_id, event_type, occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_team_workplace_occurred
  ON audit_events (team_id, workplace_id, occurred_at DESC, id DESC)
  WHERE workplace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_events_team_shift_occurred
  ON audit_events (team_id, shift_id, occurred_at DESC, id DESC)
  WHERE shift_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_audit_events_team_idempotency
  ON audit_events (team_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE OR REPLACE FUNCTION prevent_audit_events_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only; % is forbidden (append a correction event with corrects_event_id instead)', TG_OP
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_events_no_update_delete ON audit_events;
CREATE TRIGGER trg_audit_events_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_events_mutation();

DROP TRIGGER IF EXISTS trg_audit_events_no_truncate ON audit_events;
CREATE TRIGGER trg_audit_events_no_truncate
  BEFORE TRUNCATE ON audit_events
  FOR EACH STATEMENT
  EXECUTE FUNCTION prevent_audit_events_mutation();

ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rota_tenant_isolation ON audit_events;
CREATE POLICY rota_tenant_isolation ON audit_events
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

REVOKE ALL ON TABLE audit_events FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_events FROM rota_app';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE audit_events TO rota_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_events FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE audit_events TO rota_app_user';
  END IF;
END $$;

-- Stage 3.3.2: Reliable Asynchronous Audit Export Jobs & Dispatch Queue (aligned with migration 024)
CREATE TABLE IF NOT EXISTS audit_export_jobs (
  id VARCHAR(36) PRIMARY KEY,
  team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  requested_by_user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  requested_by_membership_id VARCHAR(36) NULL,
  requested_by_role VARCHAR(30) NOT NULL,
  export_scope VARCHAR(30) NOT NULL,
  target_user_id VARCHAR(36) NULL REFERENCES users(id) ON DELETE RESTRICT,
  format VARCHAR(10) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  filters_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  authorized_branches TEXT[] NULL,
  is_org_wide BOOLEAN NOT NULL DEFAULT FALSE,
  correlation_id VARCHAR(120) NULL,
  request_id VARCHAR(120) NULL,
  idempotency_key VARCHAR(120) NULL,
  attempts SMALLINT NOT NULL DEFAULT 0,
  max_attempts SMALLINT NOT NULL DEFAULT 3,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  locked_at TIMESTAMPTZ NULL,
  locked_by VARCHAR(120) NULL,
  started_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  failed_at TIMESTAMPTZ NULL,
  expires_at TIMESTAMPTZ NULL,
  purged_at TIMESTAMPTZ NULL,
  row_count INT NULL,
  file_name VARCHAR(255) NULL,
  content_type VARCHAR(100) NULL,
  file_size_bytes INT NULL,
  file_sha256 VARCHAR(64) NULL,
  storage_path TEXT NULL,
  error_code VARCHAR(80) NULL,
  error_message TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_audit_export_jobs_id_team_id UNIQUE (id, team_id),
  CONSTRAINT chk_audit_export_jobs_scope
    CHECK (export_scope IN ('ADMIN_AUDIT', 'MEMBER_HISTORY')),
  CONSTRAINT chk_audit_export_jobs_target
    CHECK (
      (export_scope = 'MEMBER_HISTORY' AND target_user_id IS NOT NULL)
      OR (export_scope = 'ADMIN_AUDIT' AND target_user_id IS NULL)
    ),
  CONSTRAINT chk_audit_export_jobs_format
    CHECK (format IN ('CSV', 'PDF')),
  CONSTRAINT chk_audit_export_jobs_status
    CHECK (status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'EXPIRED')),
  CONSTRAINT chk_audit_export_jobs_attempts
    CHECK (attempts >= 0 AND max_attempts >= 1 AND max_attempts <= 10),
  CONSTRAINT chk_audit_export_jobs_file_size
    CHECK (file_size_bytes IS NULL OR file_size_bytes >= 0),
  CONSTRAINT chk_audit_export_jobs_row_count
    CHECK (row_count IS NULL OR row_count >= 0)
);

CREATE INDEX IF NOT EXISTS idx_audit_export_jobs_team_created
  ON audit_export_jobs (team_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_export_jobs_team_requester_created
  ON audit_export_jobs (team_id, requested_by_user_id, created_at DESC, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_audit_export_jobs_team_idempotency
  ON audit_export_jobs (team_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE OR REPLACE FUNCTION protect_audit_export_jobs_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'audit_export_jobs history cannot be %d; mark expired with purged_at instead', lower(TG_OP)
      USING ERRCODE = '42501';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.team_id IS DISTINCT FROM OLD.team_id
     OR NEW.requested_by_user_id IS DISTINCT FROM OLD.requested_by_user_id
     OR NEW.export_scope IS DISTINCT FROM OLD.export_scope
     OR NEW.target_user_id IS DISTINCT FROM OLD.target_user_id
     OR NEW.format IS DISTINCT FROM OLD.format
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'Immutable audit_export_jobs request identity columns cannot be modified'
      USING ERRCODE = '42501';
  END IF;

  NEW.updated_at := CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_export_jobs_integrity ON audit_export_jobs;
CREATE TRIGGER trg_audit_export_jobs_integrity
  BEFORE UPDATE OR DELETE ON audit_export_jobs
  FOR EACH ROW
  EXECUTE FUNCTION protect_audit_export_jobs_integrity();

DROP TRIGGER IF EXISTS trg_audit_export_jobs_no_truncate ON audit_export_jobs;
CREATE TRIGGER trg_audit_export_jobs_no_truncate
  BEFORE TRUNCATE ON audit_export_jobs
  FOR EACH STATEMENT
  EXECUTE FUNCTION protect_audit_export_jobs_integrity();

ALTER TABLE audit_export_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_export_jobs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rota_tenant_isolation ON audit_export_jobs;
CREATE POLICY rota_tenant_isolation ON audit_export_jobs
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

CREATE TABLE IF NOT EXISTS audit_export_dispatch_queue (
  id VARCHAR(36) PRIMARY KEY,
  job_id VARCHAR(36) NOT NULL,
  team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  attempts SMALLINT NOT NULL DEFAULT 0,
  max_attempts SMALLINT NOT NULL DEFAULT 3,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  locked_at TIMESTAMPTZ NULL,
  locked_by VARCHAR(120) NULL,
  expires_at TIMESTAMPTZ NULL,
  purged_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_audit_export_dispatch_job UNIQUE (job_id),
  CONSTRAINT fk_audit_export_dispatch_job_same_org
    FOREIGN KEY (job_id, team_id)
    REFERENCES audit_export_jobs (id, team_id) ON DELETE RESTRICT,
  CONSTRAINT chk_audit_export_dispatch_status
    CHECK (status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'EXPIRED')),
  CONSTRAINT chk_audit_export_dispatch_attempts
    CHECK (attempts >= 0 AND max_attempts >= 1 AND max_attempts <= 10)
);

CREATE INDEX IF NOT EXISTS idx_audit_export_dispatch_claim
  ON audit_export_dispatch_queue (status, next_attempt_at ASC, created_at ASC)
  WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_audit_export_dispatch_expiry
  ON audit_export_dispatch_queue (expires_at ASC)
  WHERE status = 'COMPLETED' AND purged_at IS NULL AND expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_audit_export_dispatch_stale_lock
  ON audit_export_dispatch_queue (locked_at ASC)
  WHERE status = 'PROCESSING';

REVOKE ALL ON TABLE audit_export_jobs FROM PUBLIC;
REVOKE ALL ON TABLE audit_export_dispatch_queue FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    EXECUTE 'REVOKE DELETE, TRUNCATE ON TABLE audit_export_jobs FROM rota_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE audit_export_jobs TO rota_app';
    EXECUTE 'REVOKE DELETE, TRUNCATE ON TABLE audit_export_dispatch_queue FROM rota_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE audit_export_dispatch_queue TO rota_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'REVOKE DELETE, TRUNCATE ON TABLE audit_export_jobs FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE audit_export_jobs TO rota_app_user';
    EXECUTE 'REVOKE DELETE, TRUNCATE ON TABLE audit_export_dispatch_queue FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE audit_export_dispatch_queue TO rota_app_user';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS user_settings (
    user_id VARCHAR(36) PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    quiet_hours_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    quiet_hours_start VARCHAR(10) NOT NULL DEFAULT '22:00',
    quiet_hours_end VARCHAR(10) NOT NULL DEFAULT '06:00',
    timezone VARCHAR(100) NOT NULL DEFAULT 'UTC',
    language VARCHAR(10) NOT NULL DEFAULT 'en',
    theme VARCHAR(20) NOT NULL DEFAULT 'system',
    notify_shift_changes BOOLEAN NOT NULL DEFAULT TRUE,
    notify_swap_requests BOOLEAN NOT NULL DEFAULT TRUE,
    notify_billing BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS push_tokens (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id VARCHAR(255) NOT NULL,
    push_token VARCHAR(255) NOT NULL,
    platform VARCHAR(20) NOT NULL,
    is_valid BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_user_device UNIQUE(user_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_push_tokens_user ON push_tokens (user_id);

CREATE TABLE IF NOT EXISTS ledger (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    amount_cents INT NOT NULL,
    currency VARCHAR(10) NOT NULL DEFAULT 'USD',
    type VARCHAR(50) NOT NULL,
    description TEXT NOT NULL,
    reference VARCHAR(255) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_ledger_team ON ledger (team_id, created_at DESC);

CREATE TABLE IF NOT EXISTS processed_webhooks (
    event_id VARCHAR(255) PRIMARY KEY,
    provider VARCHAR(50) NOT NULL DEFAULT 'paystack',
    event_type VARCHAR(100) NOT NULL,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS weekly_staffing_requirements (
    id VARCHAR(36) PRIMARY KEY,
    team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    week_start DATE NOT NULL,
    day_of_week INT NOT NULL,
    shift_window VARCHAR(20) NOT NULL,
    required_count INT NOT NULL DEFAULT 1,
    department VARCHAR(100) NOT NULL DEFAULT 'ALL',
    branch VARCHAR(120),
    workplace_id VARCHAR(36) NULL,
    updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_wsr_day_range CHECK (day_of_week >= 0 AND day_of_week <= 6),
    CONSTRAINT chk_wsr_req_count CHECK (required_count >= 0 AND required_count <= 500),
    CONSTRAINT uq_wsr_id_team_id UNIQUE (id, team_id),
    CONSTRAINT fk_wsr_workplace_same_org
      FOREIGN KEY (workplace_id, team_id) REFERENCES workplaces (id, team_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_wsr_team_week ON weekly_staffing_requirements (team_id, week_start, day_of_week);
CREATE UNIQUE INDEX IF NOT EXISTS uq_wsr_team_week_day_win_dept_org_default
  ON weekly_staffing_requirements (team_id, week_start, day_of_week, shift_window, department)
  WHERE workplace_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_wsr_team_wp_week_day_win_dept
  ON weekly_staffing_requirements (team_id, workplace_id, week_start, day_of_week, shift_window, department)
  WHERE workplace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_wsr_team_workplace_week
  ON weekly_staffing_requirements (team_id, workplace_id, week_start, day_of_week)
  WHERE workplace_id IS NOT NULL;

-- 2) Scan-run snapshot mechanism (Correction 3): verifiable completeness before readiness can be declared.
-- Readiness cannot be declared from incomplete/inconsistent live-source comparison.
CREATE TABLE IF NOT EXISTS workplace_legacy_scan_runs (
  id VARCHAR(36) PRIMARY KEY,
  team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  status VARCHAR(20) NOT NULL DEFAULT 'RUNNING', -- RUNNING | COMPLETED | FAILED | SUPERSEDED
  started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at TIMESTAMPTZ NULL,
  started_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE RESTRICT,
  completed_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE RESTRICT,
  -- source_inventory: per-source/field counts including individual eligible values and authorized_branches element counts.
  -- Example shape: {"sources":[{"table":"team_memberships","field":"authorized_branches","row_count":10,"eligible_value_count":23}], "total_eligible_values":N}
  source_inventory JSONB NOT NULL DEFAULT '{}'::jsonb,
  inventory_hash VARCHAR(128) NOT NULL, -- deterministic hash of canonical inventory payload for verifiability
  total_eligible_values INT NOT NULL DEFAULT 0,
  candidate_count INT NOT NULL DEFAULT 0,
  quarantine_count INT NOT NULL DEFAULT 0,
  blocking_quarantine_count INT NOT NULL DEFAULT 0,
  notes TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_wlsr_id_team_id UNIQUE (id, team_id),
  CONSTRAINT chk_wlsr_status CHECK (status IN ('RUNNING','COMPLETED','FAILED','SUPERSEDED')),
  CONSTRAINT chk_wlsr_counts_nonneg CHECK (total_eligible_values>=0 AND candidate_count>=0 AND quarantine_count>=0 AND blocking_quarantine_count>=0),
  CONSTRAINT chk_wlsr_completed CHECK ((status='COMPLETED' AND completed_at IS NOT NULL) OR (status<>'COMPLETED'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_wlsr_one_running_per_team
  ON workplace_legacy_scan_runs (team_id) WHERE status='RUNNING';

-- 3) Mapping candidates (evidence only, no authority)
CREATE TABLE IF NOT EXISTS workplace_legacy_mapping_candidates (
  id VARCHAR(36) PRIMARY KEY,
  team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,

  source_table VARCHAR(64) NOT NULL,
  source_field VARCHAR(64) NOT NULL,
  source_membership_id VARCHAR(36) NULL,
  source_invitation_id VARCHAR(36) NULL,
  source_shift_id VARCHAR(36) NULL,
  source_requirement_id VARCHAR(36) NULL,

  legacy_value_raw TEXT NULL,
  legacy_value_normalized VARCHAR(120) NULL,
  source_value_index INT NULL, -- zero-based; authorized_branches elements use ordinality-1
  source_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,

  candidate_workplace_id VARCHAR(36) NULL,
  candidate_match_type VARCHAR(30) NOT NULL DEFAULT 'NONE', -- NONE | NORMALIZED_NAME_EXACT | OWNER_MANUAL
  confidence VARCHAR(20) NOT NULL DEFAULT 'NONE',           -- HIGH_UNAMBIGUOUS | LOW_AMBIGUOUS | NONE
  ambiguity_reason_code VARCHAR(64) NULL,

  status VARCHAR(30) NOT NULL DEFAULT 'DETECTED',
  -- M2b allowed: DETECTED | PROPOSED | QUARANTINED | IN_REVIEW | SUPERSEDED | INVALIDATED
  -- Blocked/deferred: OWNER_APPROVED | APPLIED | RESOLVED
  is_blocking BOOLEAN NOT NULL DEFAULT TRUE,

  scan_run_id VARCHAR(36) NULL,
  reviewed_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE RESTRICT,
  reviewed_at TIMESTAMPTZ NULL,
  review_note TEXT NULL,
  invalidated_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE RESTRICT,
  invalidated_at TIMESTAMPTZ NULL,
  invalidation_reason TEXT NULL,

  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT uq_wlmc_id_team_id UNIQUE (id, team_id),
  CONSTRAINT chk_wlmc_source_table CHECK (source_table IN ('team_memberships','team_invitations','shifts','weekly_staffing_requirements')),
  CONSTRAINT chk_wlmc_source_field CHECK (source_field IN ('assigned_branch','authorized_branches','branch')),
  CONSTRAINT chk_wlmc_source_field_table_combo CHECK (
    (source_table IN ('team_memberships','team_invitations') AND source_field IN ('assigned_branch','authorized_branches'))
    OR (source_table IN ('shifts','weekly_staffing_requirements') AND source_field = 'branch')
  ),
  CONSTRAINT chk_wlmc_source_ref_exactly_one CHECK (
    (CASE WHEN source_membership_id IS NOT NULL THEN 1 ELSE 0 END +
     CASE WHEN source_invitation_id IS NOT NULL THEN 1 ELSE 0 END +
     CASE WHEN source_shift_id IS NOT NULL THEN 1 ELSE 0 END +
     CASE WHEN source_requirement_id IS NOT NULL THEN 1 ELSE 0 END) = 1),
  CONSTRAINT chk_wlmc_source_ref_matches_table CHECK (
    (source_table='team_memberships' AND source_membership_id IS NOT NULL) OR
    (source_table='team_invitations' AND source_invitation_id IS NOT NULL) OR
    (source_table='shifts' AND source_shift_id IS NOT NULL) OR
    (source_table='weekly_staffing_requirements' AND source_requirement_id IS NOT NULL)),
  CONSTRAINT chk_wlmc_authorized_index CHECK (
    (source_field = 'authorized_branches' AND source_value_index IS NOT NULL AND source_value_index >= 0)
    OR (source_field <> 'authorized_branches' AND source_value_index IS NULL)
  ),
  CONSTRAINT chk_wlmc_normalized CHECK (legacy_value_normalized IS NULL OR legacy_value_normalized = lower(btrim(legacy_value_normalized))),
  CONSTRAINT chk_wlmc_confidence CHECK (confidence IN ('HIGH_UNAMBIGUOUS','LOW_AMBIGUOUS','NONE')),
  CONSTRAINT chk_wlmc_match_type CHECK (candidate_match_type IN ('NONE','NORMALIZED_NAME_EXACT','OWNER_MANUAL')),
  CONSTRAINT chk_wlmc_status_m2b CHECK (status IN ('DETECTED','PROPOSED','QUARANTINED','IN_REVIEW','SUPERSEDED','INVALIDATED')),
  CONSTRAINT chk_wlmc_blocking_only_m2b CHECK (is_blocking = TRUE),

  CONSTRAINT fk_wlmc_scan_run_same_org FOREIGN KEY (scan_run_id, team_id) REFERENCES workplace_legacy_scan_runs(id, team_id) ON DELETE RESTRICT,
  CONSTRAINT fk_wlmc_membership_same_org FOREIGN KEY (source_membership_id, team_id) REFERENCES team_memberships(id, team_id) ON DELETE RESTRICT,
  CONSTRAINT fk_wlmc_invitation_same_org FOREIGN KEY (source_invitation_id, team_id) REFERENCES team_invitations(id, team_id) ON DELETE RESTRICT,
  CONSTRAINT fk_wlmc_shift_same_org FOREIGN KEY (source_shift_id, team_id) REFERENCES shifts(id, team_id) ON DELETE RESTRICT,
  CONSTRAINT fk_wlmc_requirement_same_org FOREIGN KEY (source_requirement_id, team_id) REFERENCES weekly_staffing_requirements(id, team_id) ON DELETE RESTRICT,
  CONSTRAINT fk_wlmc_workplace_same_org FOREIGN KEY (candidate_workplace_id, team_id) REFERENCES workplaces(id, team_id) ON DELETE RESTRICT
);

-- Correction 2 (revised): one active candidate per source evidence location, regardless of legacy value.
-- Superseded/invalidated historical candidates preserved. Separate indexes per source-ref type for clarity/enforcement.
CREATE UNIQUE INDEX IF NOT EXISTS uq_wlmc_active_membership_loc
  ON workplace_legacy_mapping_candidates (team_id, source_table, source_field, source_membership_id, COALESCE(source_value_index, -1))
  WHERE status NOT IN ('SUPERSEDED','INVALIDATED') AND source_membership_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_wlmc_active_invitation_loc
  ON workplace_legacy_mapping_candidates (team_id, source_table, source_field, source_invitation_id, COALESCE(source_value_index, -1))
  WHERE status NOT IN ('SUPERSEDED','INVALIDATED') AND source_invitation_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_wlmc_active_shift_loc
  ON workplace_legacy_mapping_candidates (team_id, source_table, source_field, source_shift_id, COALESCE(source_value_index, -1))
  WHERE status NOT IN ('SUPERSEDED','INVALIDATED') AND source_shift_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_wlmc_active_requirement_loc
  ON workplace_legacy_mapping_candidates (team_id, source_table, source_field, source_requirement_id, COALESCE(source_value_index, -1))
  WHERE status NOT IN ('SUPERSEDED','INVALIDATED') AND source_requirement_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wlmc_team_status_blocking ON workplace_legacy_mapping_candidates (team_id, status, is_blocking);
CREATE INDEX IF NOT EXISTS idx_wlmc_team_source ON workplace_legacy_mapping_candidates (team_id, source_table, source_field);
CREATE INDEX IF NOT EXISTS idx_wlmc_team_normalized ON workplace_legacy_mapping_candidates (team_id, legacy_value_normalized);
CREATE INDEX IF NOT EXISTS idx_wlmc_scan_run ON workplace_legacy_mapping_candidates (team_id, scan_run_id);

-- 4) Quarantine items (BLOCKING-only in M2b; resolution deferred to future Owner-authorized workflow)
CREATE TABLE IF NOT EXISTS workplace_legacy_quarantine_items (
  id VARCHAR(36) PRIMARY KEY,
  team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  candidate_id VARCHAR(36) NOT NULL,

  source_table VARCHAR(64) NOT NULL,
  source_field VARCHAR(64) NOT NULL,
  source_membership_id VARCHAR(36) NULL,
  source_invitation_id VARCHAR(36) NULL,
  source_shift_id VARCHAR(36) NULL,
  source_requirement_id VARCHAR(36) NULL,

  legacy_value_raw TEXT NULL,
  legacy_value_normalized VARCHAR(120) NULL,
  source_value_index INT NULL, -- zero-based
  source_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,

  quarantine_reason_code VARCHAR(64) NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'OPEN',
  -- M2b allowed: OPEN | IN_REVIEW | SUPERSEDED | INVALIDATED
  -- Blocked/deferred: RESOLVED | DISMISSED_INVALID
  blocks_cutover BOOLEAN NOT NULL DEFAULT TRUE,
  blocks_manager_authority BOOLEAN NOT NULL DEFAULT TRUE,

  scan_run_id VARCHAR(36) NULL,
  reviewed_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE RESTRICT,
  reviewed_at TIMESTAMPTZ NULL,
  review_note TEXT NULL,
  invalidated_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE RESTRICT,
  invalidated_at TIMESTAMPTZ NULL,
  invalidation_reason TEXT NULL,

  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT uq_wlqi_id_team_id UNIQUE (id, team_id),
  CONSTRAINT chk_wlqi_source_table CHECK (source_table IN ('team_memberships','team_invitations','shifts','weekly_staffing_requirements')),
  CONSTRAINT chk_wlqi_source_field CHECK (source_field IN ('assigned_branch','authorized_branches','branch')),
  CONSTRAINT chk_wlqi_source_field_table_combo CHECK (
    (source_table IN ('team_memberships','team_invitations') AND source_field IN ('assigned_branch','authorized_branches'))
    OR (source_table IN ('shifts','weekly_staffing_requirements') AND source_field = 'branch')
  ),
  CONSTRAINT chk_wlqi_source_ref_exactly_one CHECK (
    (CASE WHEN source_membership_id IS NOT NULL THEN 1 ELSE 0 END +
     CASE WHEN source_invitation_id IS NOT NULL THEN 1 ELSE 0 END +
     CASE WHEN source_shift_id IS NOT NULL THEN 1 ELSE 0 END +
     CASE WHEN source_requirement_id IS NOT NULL THEN 1 ELSE 0 END) = 1),
  CONSTRAINT chk_wlqi_source_ref_matches_table CHECK (
    (source_table='team_memberships' AND source_membership_id IS NOT NULL) OR
    (source_table='team_invitations' AND source_invitation_id IS NOT NULL) OR
    (source_table='shifts' AND source_shift_id IS NOT NULL) OR
    (source_table='weekly_staffing_requirements' AND source_requirement_id IS NOT NULL)),
  CONSTRAINT chk_wlqi_authorized_index CHECK (
    (source_field = 'authorized_branches' AND source_value_index IS NOT NULL AND source_value_index >= 0)
    OR (source_field <> 'authorized_branches' AND source_value_index IS NULL)
  ),
  CONSTRAINT chk_wlqi_normalized CHECK (legacy_value_normalized IS NULL OR legacy_value_normalized = lower(btrim(legacy_value_normalized))),
  CONSTRAINT chk_wlqi_reason CHECK (quarantine_reason_code IN (
    'UNMAPPED','AMBIGUOUS_MATCH','CROSS_FIELD_CONFLICT','INCONSISTENT_ASSIGNED_AUTHORIZED',
    'STALE_INACTIVE_TARGET','CROSS_ORG_REFERENCE_DETECTED','MISSING_REQUIRED_SCOPE',
    'INVALID_LEGACY_VALUE','SOURCE_ROW_MISSING','DUPLICATE_NORMALIZED_CONFLICT'
  )),
  CONSTRAINT chk_wlqi_status_m2b CHECK (status IN ('OPEN','IN_REVIEW','SUPERSEDED','INVALIDATED')),
  CONSTRAINT chk_wlqi_blocking_only CHECK (blocks_cutover = TRUE AND blocks_manager_authority = TRUE),

  CONSTRAINT fk_wlqi_candidate_same_org FOREIGN KEY (candidate_id, team_id) REFERENCES workplace_legacy_mapping_candidates(id, team_id) ON DELETE RESTRICT,
  CONSTRAINT fk_wlqi_scan_run_same_org FOREIGN KEY (scan_run_id, team_id) REFERENCES workplace_legacy_scan_runs(id, team_id) ON DELETE RESTRICT,
  CONSTRAINT fk_wlqi_membership_same_org FOREIGN KEY (source_membership_id, team_id) REFERENCES team_memberships(id, team_id) ON DELETE RESTRICT,
  CONSTRAINT fk_wlqi_invitation_same_org FOREIGN KEY (source_invitation_id, team_id) REFERENCES team_invitations(id, team_id) ON DELETE RESTRICT,
  CONSTRAINT fk_wlqi_shift_same_org FOREIGN KEY (source_shift_id, team_id) REFERENCES shifts(id, team_id) ON DELETE RESTRICT,
  CONSTRAINT fk_wlqi_requirement_same_org FOREIGN KEY (source_requirement_id, team_id) REFERENCES weekly_staffing_requirements(id, team_id) ON DELETE RESTRICT
);

-- Correction 6: only one non-superseded quarantine item per candidate
CREATE UNIQUE INDEX IF NOT EXISTS uq_wlqi_one_active_per_candidate
  ON workplace_legacy_quarantine_items (candidate_id)
  WHERE status <> 'SUPERSEDED';

CREATE INDEX IF NOT EXISTS idx_wlqi_team_status_blocking ON workplace_legacy_quarantine_items (team_id, status, blocks_cutover);
CREATE INDEX IF NOT EXISTS idx_wlqi_team_reason_status ON workplace_legacy_quarantine_items (team_id, quarantine_reason_code, status);
CREATE INDEX IF NOT EXISTS idx_wlqi_scan_run ON workplace_legacy_quarantine_items (team_id, scan_run_id);

-- 5) Append-only remediation audit (evidence only)
CREATE TABLE IF NOT EXISTS workplace_legacy_remediation_audit (
  id VARCHAR(36) PRIMARY KEY,
  team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  candidate_id VARCHAR(36) NOT NULL,
  quarantine_id VARCHAR(36) NULL,
  actor_user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  action_type VARCHAR(50) NOT NULL,
  -- M2b allowed: DETECTED | CANDIDATE_PROPOSED | QUARANTINED | REVIEWED | SUPERSEDED | INVALIDATED | SCAN_COMPLETED
  before_snapshot JSONB NULL, -- NULL for INSERT/creation events
  after_snapshot JSONB NOT NULL,
  reason TEXT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  txid BIGINT NOT NULL DEFAULT txid_current(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT chk_wlra_action_m2b CHECK (action_type IN ('DETECTED','CANDIDATE_PROPOSED','QUARANTINED','REVIEWED','SUPERSEDED','INVALIDATED','SCAN_COMPLETED')),
  CONSTRAINT fk_wlra_candidate_same_org FOREIGN KEY (candidate_id, team_id) REFERENCES workplace_legacy_mapping_candidates(id, team_id) ON DELETE RESTRICT,
  CONSTRAINT fk_wlra_quarantine_same_org FOREIGN KEY (quarantine_id, team_id) REFERENCES workplace_legacy_quarantine_items(id, team_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_wlra_team_created ON workplace_legacy_remediation_audit (team_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wlra_candidate ON workplace_legacy_remediation_audit (candidate_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wlra_quarantine ON workplace_legacy_remediation_audit (quarantine_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wlra_txid ON workplace_legacy_remediation_audit (txid);

-- 6) Immutability / controlled-lifecycle triggers

CREATE OR REPLACE FUNCTION wl_legacy_prevent_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'workplace_legacy_remediation_audit is append-only';
END;
$$;
DROP TRIGGER IF EXISTS trg_wlra_no_update ON workplace_legacy_remediation_audit;
CREATE TRIGGER trg_wlra_no_update BEFORE UPDATE ON workplace_legacy_remediation_audit
FOR EACH ROW EXECUTE FUNCTION wl_legacy_prevent_audit_mutation();
DROP TRIGGER IF EXISTS trg_wlra_no_delete ON workplace_legacy_remediation_audit;
CREATE TRIGGER trg_wlra_no_delete BEFORE DELETE ON workplace_legacy_remediation_audit
FOR EACH ROW EXECUTE FUNCTION wl_legacy_prevent_audit_mutation();

CREATE OR REPLACE FUNCTION wl_scan_run_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.team_id IS DISTINCT FROM OLD.team_id OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.started_at IS DISTINCT FROM OLD.started_at OR NEW.started_by IS DISTINCT FROM OLD.started_by
     OR NEW.source_inventory IS DISTINCT FROM OLD.source_inventory OR NEW.inventory_hash IS DISTINCT FROM OLD.inventory_hash
     OR NEW.total_eligible_values IS DISTINCT FROM OLD.total_eligible_values
  THEN
    RAISE EXCEPTION 'Immutable scan-run evidence fields cannot be modified';
  END IF;
  NEW.updated_at := CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_wlsr_immutable ON workplace_legacy_scan_runs;
CREATE TRIGGER trg_wlsr_immutable BEFORE UPDATE ON workplace_legacy_scan_runs
FOR EACH ROW EXECUTE FUNCTION wl_scan_run_immutable();

CREATE OR REPLACE FUNCTION wlmc_immutable_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.team_id IS DISTINCT FROM OLD.team_id OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.source_table IS DISTINCT FROM OLD.source_table OR NEW.source_field IS DISTINCT FROM OLD.source_field
     OR NEW.source_membership_id IS DISTINCT FROM OLD.source_membership_id OR NEW.source_invitation_id IS DISTINCT FROM OLD.source_invitation_id
     OR NEW.source_shift_id IS DISTINCT FROM OLD.source_shift_id OR NEW.source_requirement_id IS DISTINCT FROM OLD.source_requirement_id
     OR NEW.legacy_value_raw IS DISTINCT FROM OLD.legacy_value_raw OR NEW.legacy_value_normalized IS DISTINCT FROM OLD.legacy_value_normalized
     OR NEW.source_value_index IS DISTINCT FROM OLD.source_value_index OR NEW.source_snapshot IS DISTINCT FROM OLD.source_snapshot
     OR NEW.scan_run_id IS DISTINCT FROM OLD.scan_run_id
  THEN
    RAISE EXCEPTION 'Immutable workplace legacy candidate evidence columns cannot be modified';
  END IF;
  NEW.updated_at := CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_wlmc_immutable ON workplace_legacy_mapping_candidates;
CREATE TRIGGER trg_wlmc_immutable BEFORE UPDATE ON workplace_legacy_mapping_candidates
FOR EACH ROW EXECUTE FUNCTION wlmc_immutable_evidence();

CREATE OR REPLACE FUNCTION wlqi_immutable_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.team_id IS DISTINCT FROM OLD.team_id OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.candidate_id IS DISTINCT FROM OLD.candidate_id
     OR NEW.source_table IS DISTINCT FROM OLD.source_table OR NEW.source_field IS DISTINCT FROM OLD.source_field
     OR NEW.source_membership_id IS DISTINCT FROM OLD.source_membership_id OR NEW.source_invitation_id IS DISTINCT FROM OLD.source_invitation_id
     OR NEW.source_shift_id IS DISTINCT FROM OLD.source_shift_id OR NEW.source_requirement_id IS DISTINCT FROM OLD.source_requirement_id
     OR NEW.legacy_value_raw IS DISTINCT FROM OLD.legacy_value_raw OR NEW.legacy_value_normalized IS DISTINCT FROM OLD.legacy_value_normalized
     OR NEW.source_value_index IS DISTINCT FROM OLD.source_value_index OR NEW.source_snapshot IS DISTINCT FROM OLD.source_snapshot
     OR NEW.quarantine_reason_code IS DISTINCT FROM OLD.quarantine_reason_code OR NEW.scan_run_id IS DISTINCT FROM OLD.scan_run_id
  THEN
    RAISE EXCEPTION 'Immutable workplace legacy quarantine evidence columns cannot be modified';
  END IF;
  NEW.updated_at := CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_wlqi_immutable ON workplace_legacy_quarantine_items;
CREATE TRIGGER trg_wlqi_immutable BEFORE UPDATE ON workplace_legacy_quarantine_items
FOR EACH ROW EXECUTE FUNCTION wlqi_immutable_evidence();

-- Correction 1 issue 3: quarantine evidence must exactly match linked candidate
CREATE OR REPLACE FUNCTION wlqi_matches_candidate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c RECORD;
BEGIN
  SELECT id, team_id, source_table, source_field, source_membership_id, source_invitation_id, source_shift_id, source_requirement_id,
         legacy_value_raw, legacy_value_normalized, source_value_index, source_snapshot
  INTO c
  FROM workplace_legacy_mapping_candidates
  WHERE id = NEW.candidate_id AND team_id = NEW.team_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quarantine candidate not found in same org';
  END IF;
  IF NEW.source_table IS DISTINCT FROM c.source_table
     OR NEW.source_field IS DISTINCT FROM c.source_field
     OR NEW.source_membership_id IS DISTINCT FROM c.source_membership_id
     OR NEW.source_invitation_id IS DISTINCT FROM c.source_invitation_id
     OR NEW.source_shift_id IS DISTINCT FROM c.source_shift_id
     OR NEW.source_requirement_id IS DISTINCT FROM c.source_requirement_id
     OR NEW.legacy_value_raw IS DISTINCT FROM c.legacy_value_raw
     OR NEW.legacy_value_normalized IS DISTINCT FROM c.legacy_value_normalized
     OR NEW.source_value_index IS DISTINCT FROM c.source_value_index
     OR NEW.source_snapshot IS DISTINCT FROM c.source_snapshot
  THEN
    RAISE EXCEPTION 'Quarantine evidence must exactly match linked candidate source identity/value/index/snapshot';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_wlqi_matches_candidate ON workplace_legacy_quarantine_items;
CREATE TRIGGER trg_wlqi_matches_candidate BEFORE INSERT OR UPDATE ON workplace_legacy_quarantine_items
FOR EACH ROW EXECUTE FUNCTION wlqi_matches_candidate();

-- 7) Atomic audit enforcement (Issues 1,2)
-- Trusted actor identity: DB enforces app.current_actor_id GUC match + same-org ACTIVE OWNER membership.
-- DB cannot prove GUC authenticity; trusted server workflow must set it from authenticated identity.
-- Until such workflow is authorized, lifecycle transitions requiring actor are effectively blocked.

CREATE OR REPLACE FUNCTION wl_legacy_assert_actor(p_team_id VARCHAR, p_actor VARCHAR) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE v_guc TEXT;
BEGIN
  v_guc := NULLIF(current_setting('app.current_actor_id', true), '');
  IF v_guc IS NULL THEN
    RAISE EXCEPTION 'Trusted actor identity required: app.current_actor_id must be set by trusted server workflow';
  END IF;
  IF p_actor IS NULL OR btrim(p_actor) = '' THEN
    RAISE EXCEPTION 'Actor is required for workplace legacy lifecycle transition';
  END IF;
  IF v_guc IS DISTINCT FROM p_actor THEN
    RAISE EXCEPTION 'Actor does not match trusted session identity';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM team_memberships tm
    WHERE tm.user_id = p_actor AND tm.team_id = p_team_id
      AND tm.role = 'OWNER' AND tm.membership_status = 'ACTIVE'
  ) THEN
    RAISE EXCEPTION 'Actor must be same-org active OWNER';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION wlmc_action_for_status(p_status TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_status
    WHEN 'DETECTED' THEN 'DETECTED'
    WHEN 'CANDIDATE_PROPOSED' THEN 'CANDIDATE_PROPOSED'
    WHEN 'PROPOSED' THEN 'CANDIDATE_PROPOSED'
    WHEN 'QUARANTINED' THEN 'QUARANTINED'
    WHEN 'IN_REVIEW' THEN 'REVIEWED'
    WHEN 'SUPERSEDED' THEN 'SUPERSEDED'
    WHEN 'INVALIDATED' THEN 'INVALIDATED'
    ELSE NULL
  END;
$$;

CREATE OR REPLACE FUNCTION wlqi_action_for_status(p_status TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_status
    WHEN 'OPEN' THEN 'QUARANTINED'
    WHEN 'IN_REVIEW' THEN 'REVIEWED'
    WHEN 'SUPERSEDED' THEN 'SUPERSEDED'
    WHEN 'INVALIDATED' THEN 'INVALIDATED'
    ELSE NULL
  END;
$$;

CREATE OR REPLACE FUNCTION wlmc_enforce_atomic_audit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_action TEXT;
  v_actor VARCHAR(36);
  v_before JSONB;
  v_after JSONB;
  v_ok BOOLEAN;
BEGIN
  v_after := to_jsonb(NEW);
  IF TG_OP = 'INSERT' THEN
    v_before := NULL;
    v_action := wlmc_action_for_status(NEW.status);
    v_actor := COALESCE(NEW.invalidated_by, NEW.reviewed_by, NULLIF(current_setting('app.current_actor_id', true), ''));
  ELSE
    -- UPDATE: require lifecycle change
    IF NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
       AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at
       AND NEW.review_note IS NOT DISTINCT FROM OLD.review_note
       AND NEW.invalidated_by IS NOT DISTINCT FROM OLD.invalidated_by
       AND NEW.invalidated_at IS NOT DISTINCT FROM OLD.invalidated_at
       AND NEW.invalidation_reason IS NOT DISTINCT FROM OLD.invalidation_reason
       AND NEW.candidate_workplace_id IS NOT DISTINCT FROM OLD.candidate_workplace_id
       AND NEW.candidate_match_type IS NOT DISTINCT FROM OLD.candidate_match_type
       AND NEW.confidence IS NOT DISTINCT FROM OLD.confidence
       AND NEW.ambiguity_reason_code IS NOT DISTINCT FROM OLD.ambiguity_reason_code
    THEN
      RETURN NEW;
    END IF;
    v_before := to_jsonb(OLD);
    v_action := wlmc_action_for_status(NEW.status);
    v_actor := COALESCE(NEW.invalidated_by, NEW.reviewed_by);
  END IF;

  IF v_action IS NULL THEN
    RAISE EXCEPTION 'Unsupported/blocked workplace legacy candidate transition in M2b';
  END IF;
  PERFORM wl_legacy_assert_actor(NEW.team_id, v_actor);

  SELECT EXISTS (
    SELECT 1 FROM workplace_legacy_remediation_audit a
    WHERE a.team_id = NEW.team_id
      AND a.candidate_id = NEW.id
      AND a.quarantine_id IS NULL
      AND a.action_type = v_action
      AND a.actor_user_id = v_actor
      AND a.txid = txid_current()
      AND a.before_snapshot IS NOT DISTINCT FROM v_before
      AND a.after_snapshot = v_after
  ) INTO v_ok;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'Workplace legacy candidate change requires matching same-tx audit evidence';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_wlmc_atomic_audit ON workplace_legacy_mapping_candidates;
CREATE CONSTRAINT TRIGGER trg_wlmc_atomic_audit
AFTER INSERT OR UPDATE ON workplace_legacy_mapping_candidates
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wlmc_enforce_atomic_audit();

CREATE OR REPLACE FUNCTION wlqi_enforce_atomic_audit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_action TEXT;
  v_actor VARCHAR(36);
  v_before JSONB;
  v_after JSONB;
  v_ok BOOLEAN;
BEGIN
  v_after := to_jsonb(NEW);
  IF TG_OP = 'INSERT' THEN
    v_before := NULL;
    v_action := wlqi_action_for_status(NEW.status);
    v_actor := COALESCE(NEW.invalidated_by, NEW.reviewed_by, NULLIF(current_setting('app.current_actor_id', true), ''));
  ELSE
    IF NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
       AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at
       AND NEW.review_note IS NOT DISTINCT FROM OLD.review_note
       AND NEW.invalidated_by IS NOT DISTINCT FROM OLD.invalidated_by
       AND NEW.invalidated_at IS NOT DISTINCT FROM OLD.invalidated_at
       AND NEW.invalidation_reason IS NOT DISTINCT FROM OLD.invalidation_reason
    THEN
      RETURN NEW;
    END IF;
    v_before := to_jsonb(OLD);
    v_action := wlqi_action_for_status(NEW.status);
    v_actor := COALESCE(NEW.invalidated_by, NEW.reviewed_by);
  END IF;

  IF v_action IS NULL THEN
    RAISE EXCEPTION 'Unsupported/blocked workplace legacy quarantine transition in M2b';
  END IF;
  PERFORM wl_legacy_assert_actor(NEW.team_id, v_actor);

  SELECT EXISTS (
    SELECT 1 FROM workplace_legacy_remediation_audit a
    WHERE a.team_id = NEW.team_id
      AND a.candidate_id = NEW.candidate_id
      AND a.quarantine_id = NEW.id
      AND a.action_type = v_action
      AND a.actor_user_id = v_actor
      AND a.txid = txid_current()
      AND a.before_snapshot IS NOT DISTINCT FROM v_before
      AND a.after_snapshot = v_after
  ) INTO v_ok;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'Workplace legacy quarantine change requires matching same-tx audit evidence';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_wlqi_atomic_audit ON workplace_legacy_quarantine_items;
CREATE CONSTRAINT TRIGGER trg_wlqi_atomic_audit
AFTER INSERT OR UPDATE ON workplace_legacy_quarantine_items
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wlqi_enforce_atomic_audit();

-- Prevent standalone/unrelated/misleading audit rows (Issue 2)
CREATE OR REPLACE FUNCTION wlra_validate_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_candidate RECORD;
  v_quarantine RECORD;
  v_expected_action TEXT;
  v_actor TEXT;
BEGIN
  v_actor := NULLIF(current_setting('app.current_actor_id', true), '');
  IF v_actor IS NULL OR NEW.actor_user_id IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'Audit actor must match trusted session identity';
  END IF;
  IF NEW.txid IS DISTINCT FROM txid_current() THEN
    RAISE EXCEPTION 'Audit txid must match current transaction';
  END IF;

  SELECT id, team_id, status, reviewed_by, invalidated_by, to_jsonb(c.*) AS snap
  INTO v_candidate
  FROM workplace_legacy_mapping_candidates c
  WHERE c.id = NEW.candidate_id AND c.team_id = NEW.team_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Audit candidate reference is invalid or cross-org';
  END IF;

  IF NEW.quarantine_id IS NOT NULL THEN
    SELECT id, team_id, candidate_id, status, reviewed_by, invalidated_by, to_jsonb(q.*) AS snap
    INTO v_quarantine
    FROM workplace_legacy_quarantine_items q
    WHERE q.id = NEW.quarantine_id AND q.team_id = NEW.team_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Audit quarantine reference is invalid or cross-org';
    END IF;
    IF v_quarantine.candidate_id IS DISTINCT FROM NEW.candidate_id THEN
      RAISE EXCEPTION 'Audit quarantine does not belong to candidate';
    END IF;
    v_expected_action := wlqi_action_for_status(v_quarantine.status);
    IF NEW.action_type IS DISTINCT FROM v_expected_action THEN
      RAISE EXCEPTION 'Audit action does not match quarantine state';
    END IF;
    IF NEW.after_snapshot IS DISTINCT FROM v_quarantine.snap THEN
      RAISE EXCEPTION 'Audit after_snapshot does not match quarantine state';
    END IF;
    -- before_snapshot may be NULL for insert; for update must match a prior state is hard to fully prove here,
    -- but candidate/quarantine transition triggers enforce exact match. We ensure after_snapshot corresponds to real row.
  ELSE
    v_expected_action := wlmc_action_for_status(v_candidate.status);
    IF NEW.action_type IS DISTINCT FROM v_expected_action THEN
      RAISE EXCEPTION 'Audit action does not match candidate state';
    END IF;
    IF NEW.after_snapshot IS DISTINCT FROM v_candidate.snap THEN
      RAISE EXCEPTION 'Audit after_snapshot does not match candidate state';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_wlra_validate_insert ON workplace_legacy_remediation_audit;
CREATE CONSTRAINT TRIGGER trg_wlra_validate_insert
AFTER INSERT ON workplace_legacy_remediation_audit
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wlra_validate_insert();

-- 8) RLS / FORCE RLS / policies
ALTER TABLE workplace_legacy_scan_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_legacy_scan_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rota_tenant_isolation ON workplace_legacy_scan_runs;
CREATE POLICY rota_tenant_isolation ON workplace_legacy_scan_runs
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE workplace_legacy_mapping_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_legacy_mapping_candidates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rota_tenant_isolation ON workplace_legacy_mapping_candidates;
CREATE POLICY rota_tenant_isolation ON workplace_legacy_mapping_candidates
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE workplace_legacy_quarantine_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_legacy_quarantine_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rota_tenant_isolation ON workplace_legacy_quarantine_items;
CREATE POLICY rota_tenant_isolation ON workplace_legacy_quarantine_items
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE workplace_legacy_remediation_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE workplace_legacy_remediation_audit FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rota_tenant_isolation ON workplace_legacy_remediation_audit;
CREATE POLICY rota_tenant_isolation ON workplace_legacy_remediation_audit
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

-- 9) Grants (least privilege)
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    EXECUTE 'REVOKE DELETE ON TABLE workplace_legacy_scan_runs FROM rota_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE workplace_legacy_scan_runs TO rota_app';
    EXECUTE 'REVOKE DELETE ON TABLE workplace_legacy_mapping_candidates FROM rota_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE workplace_legacy_mapping_candidates TO rota_app';
    EXECUTE 'REVOKE DELETE ON TABLE workplace_legacy_quarantine_items FROM rota_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE workplace_legacy_quarantine_items TO rota_app';
    EXECUTE 'REVOKE UPDATE, DELETE ON TABLE workplace_legacy_remediation_audit FROM rota_app';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE workplace_legacy_remediation_audit TO rota_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'REVOKE DELETE ON TABLE workplace_legacy_scan_runs FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE workplace_legacy_scan_runs TO rota_app_user';
    EXECUTE 'REVOKE DELETE ON TABLE workplace_legacy_mapping_candidates FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE workplace_legacy_mapping_candidates TO rota_app_user';
    EXECUTE 'REVOKE DELETE ON TABLE workplace_legacy_quarantine_items FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE workplace_legacy_quarantine_items TO rota_app_user';
    EXECUTE 'REVOKE UPDATE, DELETE ON TABLE workplace_legacy_remediation_audit FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE workplace_legacy_remediation_audit TO rota_app_user';
  END IF;
END $$;
