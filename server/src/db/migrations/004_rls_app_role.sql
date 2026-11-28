-- Migration 004: Non-superuser application role for strict PostgreSQL Row-Level Security
-- PostgreSQL SUPERUSER roles bypass RLS even under FORCE ROW LEVEL SECURITY;
-- withTenantTransaction switches transaction-locally via `SET LOCAL ROLE rota_app`.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    CREATE ROLE rota_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO rota_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO rota_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO rota_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rota_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO rota_app;
