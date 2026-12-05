-- Migration 019: Stage 3.1 Authorization and Invitation Hardening
-- PD-3.0-007, PD-3.0-011, PD-3.0-014, AF-05.
-- Forward-only, additive, and idempotent. Does not alter applied migrations 002-018.

-- 1. Track explicit Owner permission configuration on Manager invitations.
ALTER TABLE team_invitations
  ADD COLUMN IF NOT EXISTS manager_permissions_configured BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS manager_permissions_configured_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS manager_permissions_configured_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS invitation_permission_grants (
  id VARCHAR(36) PRIMARY KEY,
  team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  invitation_id VARCHAR(36) NOT NULL REFERENCES team_invitations(id) ON DELETE CASCADE,
  permission_id VARCHAR(120) NOT NULL,
  granted_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_invitation_permission_grant UNIQUE (team_id, invitation_id, permission_id)
);

CREATE INDEX IF NOT EXISTS idx_invitation_permission_grants_team_invitation
  ON invitation_permission_grants (team_id, invitation_id);
CREATE INDEX IF NOT EXISTS idx_invitation_permission_grants_team_permission
  ON invitation_permission_grants (team_id, permission_id);

ALTER TABLE invitation_permission_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE invitation_permission_grants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rota_tenant_isolation ON invitation_permission_grants;
CREATE POLICY rota_tenant_isolation ON invitation_permission_grants
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

REVOKE ALL ON TABLE invitation_permission_grants FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE invitation_permission_grants TO rota_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE invitation_permission_grants TO rota_app_user';
  END IF;
END $$;

-- 2. Record org-scoped relationship confirmation, department, and position on approval (PD-3.0-014).
ALTER TABLE team_memberships
  ADD COLUMN IF NOT EXISTS department VARCHAR(120) NULL,
  ADD COLUMN IF NOT EXISTS position VARCHAR(120) NULL,
  ADD COLUMN IF NOT EXISTS relationship_verified BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS relationship_type VARCHAR(60) NULL,
  ADD COLUMN IF NOT EXISTS relationship_verified_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS relationship_verified_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS relationship_note TEXT NULL;

-- 3. Ensure narrow pre-login/verified-lookup invitation helpers work under FORCE ROW LEVEL SECURITY
-- even when migrations execute under a non-superuser NOSUPERUSER/NOBYPASSRLS role.
DROP POLICY IF EXISTS rota_invite_token_lookup ON team_invitations;
CREATE POLICY rota_invite_token_lookup ON team_invitations
  FOR SELECT
  USING (
    status = 'PENDING'
    AND expires_at > NOW()
    AND token_hash = NULLIF(current_setting('app.invite_token_hash', true), '')
  );

DROP POLICY IF EXISTS rota_invite_email_lookup ON team_invitations;
CREATE POLICY rota_invite_email_lookup ON team_invitations
  FOR SELECT
  USING (
    status = 'PENDING'
    AND expires_at > NOW()
    AND LOWER(email) = LOWER(NULLIF(current_setting('app.invite_lookup_email', true), ''))
  );

CREATE OR REPLACE FUNCTION resolve_pending_invite_by_token(p_token_hash TEXT)
RETURNS TABLE (
  id VARCHAR(36),
  team_id VARCHAR(36),
  team_name VARCHAR(255),
  invite_code VARCHAR(32),
  email VARCHAR(255),
  full_name VARCHAR(255),
  skill_area VARCHAR(150),
  mobile VARCHAR(50),
  role VARCHAR(50),
  status VARCHAR(30),
  assigned_branch VARCHAR(120),
  authorized_branches TEXT[],
  company_staff_id VARCHAR(64),
  expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.invite_token_hash', COALESCE(p_token_hash, ''), true);
  RETURN QUERY
    SELECT ti.id, ti.team_id, t.name AS team_name, ti.invite_code,
           ti.email, ti.full_name, ti.skill_area, ti.mobile,
           ti.role, ti.status, ti.assigned_branch, ti.authorized_branches,
           ti.company_staff_id, ti.expires_at
    FROM team_invitations ti
    JOIN teams t ON t.id = ti.team_id
    WHERE ti.token_hash = p_token_hash
      AND ti.status = 'PENDING'
      AND ti.expires_at > NOW()
    LIMIT 1;
  PERFORM set_config('app.invite_token_hash', '', true);
END;
$$;

CREATE OR REPLACE FUNCTION find_pending_invites_by_email(p_email TEXT)
RETURNS TABLE (
  id VARCHAR(36),
  team_id VARCHAR(36),
  team_name VARCHAR(255),
  invite_code VARCHAR(32),
  email VARCHAR(255),
  full_name VARCHAR(255),
  skill_area VARCHAR(150),
  mobile VARCHAR(50),
  role VARCHAR(50),
  assigned_branch VARCHAR(120),
  authorized_branches TEXT[],
  company_staff_id VARCHAR(64)
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.invite_lookup_email', LOWER(btrim(COALESCE(p_email, ''))), true);
  RETURN QUERY
    SELECT ti.id, ti.team_id, t.name AS team_name, ti.invite_code,
           ti.email, ti.full_name, ti.skill_area, ti.mobile,
           ti.role, ti.assigned_branch, ti.authorized_branches,
           ti.company_staff_id
    FROM team_invitations ti
    JOIN teams t ON t.id = ti.team_id
    WHERE LOWER(ti.email) = LOWER(btrim(p_email))
      AND ti.status = 'PENDING'
      AND ti.expires_at > NOW();
  PERFORM set_config('app.invite_lookup_email', '', true);
END;
$$;

REVOKE ALL ON FUNCTION resolve_pending_invite_by_token(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION find_pending_invites_by_email(TEXT) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION resolve_pending_invite_by_token(TEXT) TO rota_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION find_pending_invites_by_email(TEXT) TO rota_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION resolve_pending_invite_by_token(TEXT) TO rota_app_user';
    EXECUTE 'GRANT EXECUTE ON FUNCTION find_pending_invites_by_email(TEXT) TO rota_app_user';
  END IF;
END $$;

