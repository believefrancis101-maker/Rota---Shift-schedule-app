-- Migration 024: Stage 3.3.2 - Reliable Asynchronous Audit Export Jobs & Dispatch Queue
-- Stage 3.0 Design Lock sections 9.3, 10, 14 (M3.3-B).
-- Forward-only, additive, and idempotent. Does not alter applied migrations 002-023.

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

-- Protect export request identity columns from tampering and prevent history deletion/truncation.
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

-- Fail-closed tenant isolation with FORCE RLS
ALTER TABLE audit_export_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_export_jobs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rota_tenant_isolation ON audit_export_jobs;
CREATE POLICY rota_tenant_isolation ON audit_export_jobs
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

-- Thin global worker dispatch index (no PII, no filters, no file payloads).
-- Enables least-privilege worker claiming via FOR UPDATE SKIP LOCKED without RLS bypass,
-- while all tenant reads/writes execute strictly inside withTenantPgClient(team_id, ...).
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

-- Least-privilege runtime grants: SELECT, INSERT, UPDATE only (NO DELETE/TRUNCATE)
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
