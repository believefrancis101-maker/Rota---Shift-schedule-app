-- Migration 008: Availability Change Requests, Time-Off Partial Days & Approvals,
-- Absence Reporting, Availability History, Shift Coverage/Conflict Flags, and Private Feed Scoping

-- 1. Extend staff_availability with time-specific ranges, effective dates & approval audit
ALTER TABLE staff_availability
  ADD COLUMN IF NOT EXISTS start_time VARCHAR(5),
  ADD COLUMN IF NOT EXISTS end_time VARCHAR(5),
  ADD COLUMN IF NOT EXISTS effective_from DATE,
  ADD COLUMN IF NOT EXISTS effective_to DATE,
  ADD COLUMN IF NOT EXISTS source_request_id VARCHAR(36),
  ADD COLUMN IF NOT EXISTS approved_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- 2. Historical snapshot log of approved recurring availability arrangements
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

CREATE INDEX IF NOT EXISTS idx_staff_avail_history_team_user
  ON staff_availability_history (team_id, user_id, archived_at DESC);

-- 3. Recurring availability change requests (awaiting manager approval)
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
  status VARCHAR(30) NOT NULL DEFAULT 'PENDING', -- 'PENDING', 'APPROVED', 'REJECTED', 'CLARIFICATION_REQUESTED', 'WITHDRAWN'
  manager_comment TEXT,
  clarification_prompt TEXT,
  reviewed_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  decision_at TIMESTAMPTZ,
  idempotency_key VARCHAR(128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT chk_avail_req_dates CHECK (effective_to IS NULL OR effective_to >= effective_from)
);

CREATE INDEX IF NOT EXISTS idx_avail_req_team_status
  ON availability_change_requests (team_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_avail_req_user
  ON availability_change_requests (team_id, user_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_avail_req_idempotency
  ON availability_change_requests (team_id, user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- 4. Extend time_off_requests with partial-day support, audit timestamps, comments & cancellation requests
ALTER TABLE time_off_requests
  ADD COLUMN IF NOT EXISTS membership_id VARCHAR(36) REFERENCES team_memberships(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS is_partial_day BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS start_time VARCHAR(5),
  ADD COLUMN IF NOT EXISTS end_time VARCHAR(5),
  ADD COLUMN IF NOT EXISTS explanation TEXT,
  ADD COLUMN IF NOT EXISTS manager_comment TEXT,
  ADD COLUMN IF NOT EXISTS clarification_prompt TEXT,
  ADD COLUMN IF NOT EXISTS decision_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS withdrawn_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancellation_status VARCHAR(30),
  ADD COLUMN IF NOT EXISTS cancellation_reason TEXT,
  ADD COLUMN IF NOT EXISTS cancellation_reviewed_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS cancellation_decision_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(128),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX IF NOT EXISTS idx_time_off_user
  ON time_off_requests (team_id, user_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_time_off_idempotency
  ON time_off_requests (team_id, user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- 5. Urgent emergency absence reports (linked to optional assigned shift without auto-unassigning)
CREATE TABLE IF NOT EXISTS absence_reports (
  id VARCHAR(36) PRIMARY KEY,
  team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  membership_id VARCHAR(36) REFERENCES team_memberships(id) ON DELETE SET NULL,
  shift_id VARCHAR(36) REFERENCES shifts(id) ON DELETE SET NULL,
  absence_date DATE NOT NULL,
  absence_time VARCHAR(5),
  category VARCHAR(50) NOT NULL DEFAULT 'SICKNESS', -- 'SICKNESS', 'FAMILY_EMERGENCY', 'TRANSPORT', 'BEREAVEMENT', 'OTHER'
  explanation TEXT NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'REPORTED', -- 'REPORTED', 'ACKNOWLEDGED', 'COVERAGE_NEEDED', 'RESOLVED'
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

CREATE INDEX IF NOT EXISTS idx_absence_team_status
  ON absence_reports (team_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_absence_shift
  ON absence_reports (team_id, shift_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_absence_idempotency
  ON absence_reports (team_id, user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- 6. Additive manager attention flags on shifts (preserves assignments while surfacing conflicts/coverage)
ALTER TABLE shifts
  ADD COLUMN IF NOT EXISTS needs_coverage BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS conflict_flag BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS conflict_reason TEXT;

-- 7. Privacy & deduplication metadata on activity_feed
ALTER TABLE activity_feed
  ADD COLUMN IF NOT EXISTS visibility VARCHAR(30) NOT NULL DEFAULT 'ALL', -- 'ALL', 'MANAGERS', 'MANAGERS_AND_TARGET', 'USER_ONLY'
  ADD COLUMN IF NOT EXISTS target_user_id VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(128);

CREATE UNIQUE INDEX IF NOT EXISTS uq_activity_feed_idempotency
  ON activity_feed (team_id, type, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- 8. Fail-Closed Tenant Row-Level Security on all new tenant tables
DO $$
DECLARE
  tbl TEXT;
  new_tenant_tables TEXT[] := ARRAY[
    'staff_availability_history',
    'availability_change_requests',
    'absence_reports'
  ];
BEGIN
  FOREACH tbl IN ARRAY new_tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS rota_tenant_isolation ON %I', tbl);
    EXECUTE format(
      'CREATE POLICY rota_tenant_isolation ON %I USING ((team_id)::text = NULLIF(current_setting(''app.current_tenant_id'', true), '''')) WITH CHECK ((team_id)::text = NULLIF(current_setting(''app.current_tenant_id'', true), ''''))',
      tbl
    );
  END LOOP;
END $$;

-- 9. Least-privilege runtime role permissions
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE staff_availability_history TO rota_app, rota_app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE availability_change_requests TO rota_app, rota_app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE absence_reports TO rota_app, rota_app_user;
