-- Migration 022: Stage 3.3 - Canonical append-only immutable audit event store
-- PD-3.0-002, Stage 3.0 Design Lock sections 8, 9, 10, 14 (M3.3-A).
-- Forward-only, additive, and idempotent. Does not alter applied migrations 002-021.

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

-- Append-only immutability protection: forbid UPDATE, DELETE, and TRUNCATE at DB level.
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

-- Fail-closed tenant isolation via FORCE ROW LEVEL SECURITY.
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rota_tenant_isolation ON audit_events;
CREATE POLICY rota_tenant_isolation ON audit_events
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

-- Strict least-privilege runtime grants: SELECT and INSERT only (no UPDATE, DELETE, TRUNCATE).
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
