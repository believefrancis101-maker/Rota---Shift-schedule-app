-- Migration 023: Enable fail-closed FORCE ROW LEVEL SECURITY on membership_permission_grants
-- Closes SECURITY.md §3.3 RLS gap for membership_permission_grants.
-- Forward-only, additive, and idempotent. Does not alter applied migrations 002-022.
-- Does NOT alter team_memberships RLS (cross-org auth/login/me paths require a separate design).

ALTER TABLE membership_permission_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership_permission_grants FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rota_tenant_isolation ON membership_permission_grants;
CREATE POLICY rota_tenant_isolation ON membership_permission_grants
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

REVOKE ALL ON TABLE membership_permission_grants FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    EXECUTE 'REVOKE TRUNCATE ON TABLE membership_permission_grants FROM rota_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE membership_permission_grants TO rota_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'REVOKE TRUNCATE ON TABLE membership_permission_grants FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE membership_permission_grants TO rota_app_user';
  END IF;
END $$;
