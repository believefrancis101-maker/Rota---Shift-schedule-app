-- Migration 009: Weekly Schedule Builder Staffing Requirements, Working-Day & Weekly-Hour Targets

-- 1. Organization-level default weekly scheduling targets
ALTER TABLE teams
  ADD COLUMN IF NOT EXISTS default_target_working_days INT NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS default_max_working_days INT NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS default_weekly_hours_limit NUMERIC(5,2) NOT NULL DEFAULT 40.00,
  ADD COLUMN IF NOT EXISTS default_min_rest_hours NUMERIC(4,2) NOT NULL DEFAULT 11.00;

-- 2. Optional per-employee working-day and weekly-hour limits on organization memberships
ALTER TABLE team_memberships
  ADD COLUMN IF NOT EXISTS target_working_days INT,
  ADD COLUMN IF NOT EXISTS max_working_days INT,
  ADD COLUMN IF NOT EXISTS target_weekly_hours NUMERIC(5,2),
  ADD COLUMN IF NOT EXISTS max_weekly_hours NUMERIC(5,2);

-- 3. Weekly staffing requirements per day (0=Mon..6=Sun) and shift window (MORNING/EVENING/NIGHT)
CREATE TABLE IF NOT EXISTS weekly_staffing_requirements (
  id VARCHAR(36) PRIMARY KEY,
  team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  week_start DATE NOT NULL,
  day_of_week INT NOT NULL, -- 0=Mon..6=Sun
  shift_window VARCHAR(20) NOT NULL, -- 'MORNING', 'EVENING', 'NIGHT'
  required_count INT NOT NULL DEFAULT 1,
  department VARCHAR(100) NOT NULL DEFAULT 'ALL',
  branch VARCHAR(120),
  updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT chk_wsr_day_range CHECK (day_of_week >= 0 AND day_of_week <= 6),
  CONSTRAINT chk_wsr_req_count CHECK (required_count >= 0 AND required_count <= 500),
  CONSTRAINT uq_wsr_team_week_day_win_dept UNIQUE (team_id, week_start, day_of_week, shift_window, department)
);

CREATE INDEX IF NOT EXISTS idx_wsr_team_week
  ON weekly_staffing_requirements (team_id, week_start, day_of_week);

-- 4. Fail-Closed Tenant Row-Level Security
ALTER TABLE weekly_staffing_requirements ENABLE ROW LEVEL SECURITY;
ALTER TABLE weekly_staffing_requirements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rota_tenant_isolation ON weekly_staffing_requirements;
CREATE POLICY rota_tenant_isolation ON weekly_staffing_requirements
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

-- 5. Least-privilege runtime role permissions
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE weekly_staffing_requirements TO rota_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE weekly_staffing_requirements TO rota_app_user;
  END IF;
END $$;
