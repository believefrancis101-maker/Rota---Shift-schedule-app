-- Migration 013: Stage 3.2 Migration 2a - Membership workplace relationships (additive)
-- PD-3.2-002, PD-3.2-003, PD-3.2-010, PD-3.2-012.
-- No backfill, no legacy mapping, no authority expansion, no app behavior changes.
-- M2b (mapping/quarantine tables) deferred.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'team_memberships'::regclass AND conname = 'uq_team_memberships_id_team_id'
  ) THEN
    ALTER TABLE team_memberships
      ADD CONSTRAINT uq_team_memberships_id_team_id UNIQUE (id, team_id);
  END IF;
END $$;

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
  CONSTRAINT chk_membership_workplaces_relationship_type
    CHECK (relationship_type IN ('STAFF_PRIMARY','STAFF_AUTHORIZED','MANAGER_SCOPE')),
  CONSTRAINT chk_membership_workplaces_status
    CHECK (status IN ('ACTIVE','INACTIVE')),
  CONSTRAINT uq_membership_workplaces_id_team_id
    UNIQUE (id, team_id),
  CONSTRAINT uq_membership_workplaces_membership_workplace_type
    UNIQUE (membership_id, workplace_id, relationship_type),
  CONSTRAINT fk_membership_workplaces_membership_same_org
    FOREIGN KEY (membership_id, team_id)
    REFERENCES team_memberships (id, team_id) ON DELETE RESTRICT,
  CONSTRAINT fk_membership_workplaces_workplace_same_org
    FOREIGN KEY (workplace_id, team_id)
    REFERENCES workplaces (id, team_id) ON DELETE RESTRICT
);

-- PD-3.2-002: at most one active primary workplace per membership (exactly-one enforced later at lifecycle/cutover gates)
CREATE UNIQUE INDEX IF NOT EXISTS uq_membership_workplaces_one_active_primary
  ON membership_workplaces (membership_id)
  WHERE relationship_type = 'STAFF_PRIMARY' AND status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_membership_workplaces_team_membership_status
  ON membership_workplaces (team_id, membership_id, status);
CREATE INDEX IF NOT EXISTS idx_membership_workplaces_team_workplace_type_status
  ON membership_workplaces (team_id, workplace_id, relationship_type, status);
CREATE INDEX IF NOT EXISTS idx_membership_workplaces_membership_type_status
  ON membership_workplaces (membership_id, relationship_type, status);

ALTER TABLE membership_workplaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership_workplaces FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rota_tenant_isolation ON membership_workplaces;
CREATE POLICY rota_tenant_isolation ON membership_workplaces
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    EXECUTE 'REVOKE DELETE ON TABLE membership_workplaces FROM rota_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE membership_workplaces TO rota_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'REVOKE DELETE ON TABLE membership_workplaces FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE membership_workplaces TO rota_app_user';
  END IF;
END $$;
