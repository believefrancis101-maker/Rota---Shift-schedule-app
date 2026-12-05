-- Migration 015: Stage 3.2 M2b - Legacy workplace reconciliation/quarantine infrastructure (additive)
-- PD-3.2-005/006/011/013; approved M2b decisions. No backfill, no mapping execution, no dual-read/write,
-- no resolver cutover, no authority expansion, no app remediation routes.
-- 014 reserved for Agent 2 Flutterwave - DO NOT USE/MODIFY.

-- 1) Additive prerequisites for composite same-org source FKs
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='shifts'::regclass AND conname='uq_shifts_id_team_id') THEN
    ALTER TABLE shifts ADD CONSTRAINT uq_shifts_id_team_id UNIQUE (id, team_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='team_invitations'::regclass AND conname='uq_team_invitations_id_team_id') THEN
    ALTER TABLE team_invitations ADD CONSTRAINT uq_team_invitations_id_team_id UNIQUE (id, team_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='weekly_staffing_requirements'::regclass AND conname='uq_wsr_id_team_id') THEN
    ALTER TABLE weekly_staffing_requirements ADD CONSTRAINT uq_wsr_id_team_id UNIQUE (id, team_id);
  END IF;
END $$;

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
