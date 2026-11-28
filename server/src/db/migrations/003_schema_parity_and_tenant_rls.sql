-- Migration 003: Schema Parity (email_verified, shift branch/location) & PgBouncer-Safe Tenant RLS
-- Idempotent and backward-compatible across both fresh and existing databases.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE shifts
  ADD COLUMN IF NOT EXISTS branch VARCHAR(120),
  ADD COLUMN IF NOT EXISTS location VARCHAR(150);

CREATE INDEX IF NOT EXISTS idx_departments_team_cat_sort
  ON departments (team_id, category, sort_order, name);

DO $$
DECLARE
  tbl TEXT;
  tenant_tables TEXT[] := ARRAY[
    'departments',
    'shifts',
    'time_entries',
    'staff_availability',
    'time_off_requests',
    'shift_swaps',
    'shift_disputes',
    'activity_feed',
    'ledger'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS rota_tenant_isolation ON %I', tbl);
    EXECUTE format(
      'CREATE POLICY rota_tenant_isolation ON %I USING (NULLIF(current_setting(''app.current_tenant_id'', true), '''') IS NULL OR team_id = current_setting(''app.current_tenant_id'', true)) WITH CHECK (NULLIF(current_setting(''app.current_tenant_id'', true), '''') IS NULL OR team_id = current_setting(''app.current_tenant_id'', true))',
      tbl
    );
  END LOOP;
END $$;
