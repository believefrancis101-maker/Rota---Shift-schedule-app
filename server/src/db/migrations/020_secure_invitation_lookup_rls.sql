-- Migration 020: Secure invitation lookup SECURITY DEFINER ownership and RLS boundary
-- Forward-only, additive, and idempotent. Does not alter applied migrations 002-019.
--
-- Fixes two database-level boundary issues from migration 019:
-- 1. Prevents rota_app / rota_app_user from setting app.invite_token_hash or
--    app.invite_lookup_email directly and querying team_invitations via SELECT policies.
-- 2. Moves SECURITY DEFINER ownership of resolve_pending_invite_by_token(TEXT) and
--    find_pending_invites_by_email(TEXT) off the migration/bootstrap owner role
--    (which is a SUPERUSER in docker-compose) onto a dedicated NOLOGIN NOBYPASSRLS role.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_invite_lookup_definer') THEN
    CREATE ROLE rota_invite_lookup_definer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSE
    ALTER ROLE rota_invite_lookup_definer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END $$;

-- Ensure non-superuser CREATEROLE migration runners (e.g. PostgreSQL 16 disposable test role)
-- hold SET option on the newly created definer role and temporary CREATE privilege on schema public
-- only for ALTER FUNCTION ... OWNER TO (CREATE on public is revoked immediately afterward).
DO $$
DECLARE
  v_is_super BOOLEAN;
BEGIN
  SELECT rolsuper INTO v_is_super FROM pg_roles WHERE rolname = current_user;
  IF NOT COALESCE(v_is_super, FALSE) THEN
    EXECUTE format('GRANT rota_invite_lookup_definer TO %I WITH SET TRUE', current_user);
    EXECUTE 'GRANT CREATE ON SCHEMA public TO rota_invite_lookup_definer';
  END IF;
END $$;

-- Strictly minimal privileges for rota_invite_lookup_definer:
-- USAGE on schema public + SELECT only on team_invitations and teams.
GRANT USAGE ON SCHEMA public TO rota_invite_lookup_definer;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM rota_invite_lookup_definer;
GRANT SELECT ON TABLE team_invitations, teams TO rota_invite_lookup_definer;

-- Bind invitation lookup RLS policies strictly to current_user = 'rota_invite_lookup_definer'
-- so rota_app / rota_app_user cannot trigger these policies by setting app.* GUCs directly.
DROP POLICY IF EXISTS rota_invite_token_lookup ON team_invitations;
CREATE POLICY rota_invite_token_lookup ON team_invitations
  FOR SELECT
  USING (
    current_user = 'rota_invite_lookup_definer'
    AND status = 'PENDING'
    AND expires_at > NOW()
    AND token_hash = NULLIF(current_setting('app.invite_token_hash', true), '')
  );

DROP POLICY IF EXISTS rota_invite_email_lookup ON team_invitations;
CREATE POLICY rota_invite_email_lookup ON team_invitations
  FOR SELECT
  USING (
    current_user = 'rota_invite_lookup_definer'
    AND status = 'PENDING'
    AND expires_at > NOW()
    AND LOWER(email) = LOWER(NULLIF(current_setting('app.invite_lookup_email', true), ''))
  );

-- Re-assert SECURITY DEFINER, safe search_path, and strict EXECUTE grants before ownership transfer.
ALTER FUNCTION resolve_pending_invite_by_token(TEXT) SECURITY DEFINER SET search_path = public, pg_temp;
ALTER FUNCTION find_pending_invites_by_email(TEXT) SECURITY DEFINER SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION resolve_pending_invite_by_token(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION find_pending_invites_by_email(TEXT) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION resolve_pending_invite_by_token(TEXT) TO rota_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION find_pending_invites_by_email(TEXT) TO rota_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION resolve_pending_invite_by_token(TEXT) TO rota_app_user';
    EXECUTE 'GRANT EXECUTE ON FUNCTION find_pending_invites_by_email(TEXT) TO rota_app_user';
  END IF;
END $$;

-- Transfer ownership to rota_invite_lookup_definer and revoke temporary schema CREATE privilege.
ALTER FUNCTION resolve_pending_invite_by_token(TEXT) OWNER TO rota_invite_lookup_definer;
ALTER FUNCTION find_pending_invites_by_email(TEXT) OWNER TO rota_invite_lookup_definer;

REVOKE CREATE ON SCHEMA public FROM rota_invite_lookup_definer;
GRANT USAGE ON SCHEMA public TO rota_invite_lookup_definer;
