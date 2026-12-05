-- Migration 012: Stage 3.2 Migration 1 - Core workplace entities (additive)
-- PD-3.2-001, PD-3.2-004, PD-3.2-008, PD-3.2-010, PD-3.2-012, PD-3.2-013.
-- Creates the canonical org-scoped workplaces entity only.
-- No backfill, no legacy mapping, no membership relationships, no deactivation review tables,
-- no changes to existing branch fields/triggers/membership records/scheduling behavior.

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

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE workplaces TO rota_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE workplaces TO rota_app_user';
  END IF;
END $$;
