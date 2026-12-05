-- Migration 011: Stage 3.1 RBAC v1 - manager permission grants and configuration state
-- PD-3.0-007..012. Org-specific, DB-authoritative, fail-closed.

ALTER TABLE team_memberships
  ADD COLUMN IF NOT EXISTS manager_permissions_configured BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS manager_permissions_configured_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS manager_permissions_configured_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL;

-- Existing MANAGER rows remain unconfigured (default false) per PD-3.0-011.
-- Owners/staff are not governed by manager permission configuration.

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

CREATE INDEX IF NOT EXISTS idx_membership_permission_grants_team_membership
  ON membership_permission_grants (team_id, membership_id);
CREATE INDEX IF NOT EXISTS idx_membership_permission_grants_team_permission
  ON membership_permission_grants (team_id, permission_id);

ALTER TABLE team_invitations
  ADD COLUMN IF NOT EXISTS requested_manager_permissions TEXT[] NOT NULL DEFAULT '{}'::text[];

-- Helpful index for permission lookups by membership
CREATE INDEX IF NOT EXISTS idx_team_memberships_manager_configured
  ON team_memberships (team_id, role, manager_permissions_configured);
