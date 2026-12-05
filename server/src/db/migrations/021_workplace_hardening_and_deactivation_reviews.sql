-- Migration 021: Stage 3.2.1 - Workplace DELETE revocation and deactivation review schema
-- Forward-only, additive, and idempotent. Preserves migrations 002-020.
-- PD-3.2-004, PD-3.2-009, PD-3.2-010, PD-3.2-012.
-- Does NOT add shifts.workplace_id or weekly_staffing_requirements.workplace_id (deferred to 022+).

-- 1. Enforce PD-3.2-010 at role-privilege level: workplaces cannot be deleted by runtime app roles.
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

-- 2. Verify shifts composite unique (id, team_id) exists before adding composite FKs; create only if absent.
DO $$
DECLARE
  v_has_unique BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class tbl ON tbl.oid = c.conrelid
    JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
    WHERE ns.nspname = current_schema()
      AND tbl.relname = 'shifts'
      AND c.contype IN ('u', 'p')
      AND (
        SELECT ARRAY_AGG(a.attname::text ORDER BY u.ord)
        FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
      ) = ARRAY['id', 'team_id']
  ) INTO v_has_unique;

  IF NOT COALESCE(v_has_unique, FALSE) THEN
    ALTER TABLE shifts
      ADD CONSTRAINT uq_shifts_id_team_id UNIQUE (id, team_id);
  END IF;
END $$;

-- 3. Deactivation review header (PD-3.2-004 refinement: no deactivation completion with unresolved future shifts).
CREATE TABLE IF NOT EXISTS workplace_deactivation_reviews (
  id VARCHAR(36) PRIMARY KEY,
  team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  workplace_id VARCHAR(36) NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'PENDING_REVIEW',
  requested_by VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ NULL,
  applied_at TIMESTAMPTZ NULL,
  snapshot_hash VARCHAR(64) NOT NULL,
  idempotency_key VARCHAR(120) NULL,
  summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  decision_notes TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT chk_wdr_status
    CHECK (status IN ('PENDING_REVIEW', 'APPROVED_FOR_DEACTIVATION', 'APPLIED', 'CANCELLED')),
  CONSTRAINT uq_wdr_id_team_id UNIQUE (id, team_id),
  CONSTRAINT fk_wdr_workplace_same_org
    FOREIGN KEY (workplace_id, team_id)
    REFERENCES workplaces (id, team_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_wdr_team_workplace_status
  ON workplace_deactivation_reviews (team_id, workplace_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_wdr_idempotency
  ON workplace_deactivation_reviews (team_id, workplace_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- 4. Per-shift explicit Owner decisions required before workplace deactivation (PD-3.2-009).
CREATE TABLE IF NOT EXISTS workplace_deactivation_shift_decisions (
  id VARCHAR(36) PRIMARY KEY,
  team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  review_id VARCHAR(36) NOT NULL,
  shift_id VARCHAR(36) NOT NULL,
  original_workplace_id VARCHAR(36) NOT NULL,
  decision VARCHAR(30) NULL,
  target_workplace_id VARCHAR(36) NULL,
  reason TEXT NULL,
  resulting_status VARCHAR(50) NULL,
  decided_by VARCHAR(36) NULL REFERENCES users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ NULL,
  applied_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT chk_wdsd_decision
    CHECK (
      decision IS NULL
      OR decision IN (
        'KEEP_AS_HISTORICAL_FUTURE',
        'REASSIGN_TO_WORKPLACE',
        'CANCEL_SHIFT',
        'UNASSIGN_AND_REOPEN'
      )
    ),
  CONSTRAINT chk_wdsd_reassign_target
    CHECK (
      decision IS NULL
      OR decision <> 'REASSIGN_TO_WORKPLACE'
      OR (target_workplace_id IS NOT NULL AND target_workplace_id <> original_workplace_id)
    ),
  CONSTRAINT uq_wdsd_id_team_id UNIQUE (id, team_id),
  CONSTRAINT uq_wdsd_team_review_shift UNIQUE (team_id, review_id, shift_id),
  CONSTRAINT fk_wdsd_review_same_org
    FOREIGN KEY (review_id, team_id)
    REFERENCES workplace_deactivation_reviews (id, team_id) ON DELETE RESTRICT,
  CONSTRAINT fk_wdsd_shift_same_org
    FOREIGN KEY (shift_id, team_id)
    REFERENCES shifts (id, team_id) ON DELETE RESTRICT,
  CONSTRAINT fk_wdsd_orig_workplace_same_org
    FOREIGN KEY (original_workplace_id, team_id)
    REFERENCES workplaces (id, team_id) ON DELETE RESTRICT,
  CONSTRAINT fk_wdsd_target_workplace_same_org
    FOREIGN KEY (target_workplace_id, team_id)
    REFERENCES workplaces (id, team_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_wdsd_review
  ON workplace_deactivation_shift_decisions (review_id);
CREATE INDEX IF NOT EXISTS idx_wdsd_shift
  ON workplace_deactivation_shift_decisions (shift_id);

-- 5. Fail-closed FORCE ROW LEVEL SECURITY and least-privilege grants (no DELETE).
DO $$
DECLARE
  tbl TEXT;
  review_tables TEXT[] := ARRAY[
    'workplace_deactivation_reviews',
    'workplace_deactivation_shift_decisions'
  ];
BEGIN
  FOREACH tbl IN ARRAY review_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS rota_tenant_isolation ON %I', tbl);
    EXECUTE format(
      'CREATE POLICY rota_tenant_isolation ON %I USING ((team_id)::text = NULLIF(current_setting(''app.current_tenant_id'', true), '''')) WITH CHECK ((team_id)::text = NULLIF(current_setting(''app.current_tenant_id'', true), ''''))',
      tbl
    );
    EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC', tbl);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
      EXECUTE format('REVOKE DELETE, TRUNCATE ON TABLE %I FROM rota_app', tbl);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE %I TO rota_app', tbl);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
      EXECUTE format('REVOKE DELETE, TRUNCATE ON TABLE %I FROM rota_app_user', tbl);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE %I TO rota_app_user', tbl);
    END IF;
  END LOOP;
END $$;
