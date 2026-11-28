-- Migration 005: Least-Privilege Application Login Role, Fail-Closed Tenant RLS,
-- Workplace Access Columns, and Database-Level Shift Assignment Integrity

-- 1. Dedicated least-privilege login role (NOSUPERUSER, NOBYPASSRLS)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    CREATE ROLE rota_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    CREATE ROLE rota_app_user LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT PASSWORD 'rota_app_password';
  ELSE
    ALTER ROLE rota_app_user NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS INHERIT;
  END IF;
END $$;

GRANT rota_app TO rota_app_user;
GRANT USAGE ON SCHEMA public TO rota_app, rota_app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO rota_app, rota_app_user;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO rota_app, rota_app_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rota_app, rota_app_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO rota_app, rota_app_user;

-- Runtime app account cannot modify migration tracking
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE schema_migrations FROM rota_app, rota_app_user;
GRANT SELECT ON TABLE schema_migrations TO rota_app, rota_app_user;

-- 2. Workplace / Branch assignment columns on existing membership & invitation structures
ALTER TABLE team_memberships
  ADD COLUMN IF NOT EXISTS assigned_branch VARCHAR(120),
  ADD COLUMN IF NOT EXISTS authorized_branches TEXT[];

ALTER TABLE team_invitations
  ADD COLUMN IF NOT EXISTS assigned_branch VARCHAR(120),
  ADD COLUMN IF NOT EXISTS authorized_branches TEXT[];

-- 3. Strict Fail-Closed RLS across all tenant-scoped operational tables (10 tables)
-- Missing, empty, or mismatched app.current_tenant_id evaluates to FALSE -> 0 rows / rejected write.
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
    'ledger',
    'team_invitations'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS rota_tenant_isolation ON %I', tbl);
    EXECUTE format(
      'CREATE POLICY rota_tenant_isolation ON %I USING ((team_id)::text = NULLIF(current_setting(''app.current_tenant_id'', true), '''')) WITH CHECK ((team_id)::text = NULLIF(current_setting(''app.current_tenant_id'', true), ''''))',
      tbl
    );
  END LOOP;
END $$;

-- Narrow SECURITY DEFINER helpers for pre-login invite resolution without disabling RLS on team_invitations
CREATE OR REPLACE FUNCTION resolve_pending_invite_by_token(p_token_hash TEXT)
RETURNS TABLE (
  id VARCHAR(36),
  team_id VARCHAR(36),
  team_name VARCHAR(255),
  invite_code VARCHAR(32),
  email VARCHAR(255),
  full_name VARCHAR(255),
  skill_area VARCHAR(150),
  mobile VARCHAR(50),
  role VARCHAR(50),
  status VARCHAR(30),
  assigned_branch VARCHAR(120),
  authorized_branches TEXT[],
  expires_at TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT ti.id, ti.team_id, t.name AS team_name, ti.invite_code,
         ti.email, ti.full_name, ti.skill_area, ti.mobile,
         ti.role, ti.status, ti.assigned_branch, ti.authorized_branches, ti.expires_at
  FROM team_invitations ti
  JOIN teams t ON t.id = ti.team_id
  WHERE ti.token_hash = p_token_hash
    AND ti.status = 'PENDING'
    AND ti.expires_at > NOW()
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION find_pending_invites_by_email(p_email TEXT)
RETURNS TABLE (
  id VARCHAR(36),
  team_id VARCHAR(36),
  team_name VARCHAR(255),
  invite_code VARCHAR(32),
  email VARCHAR(255),
  full_name VARCHAR(255),
  skill_area VARCHAR(150),
  mobile VARCHAR(50),
  role VARCHAR(50),
  assigned_branch VARCHAR(120),
  authorized_branches TEXT[]
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT ti.id, ti.team_id, t.name AS team_name, ti.invite_code,
         ti.email, ti.full_name, ti.skill_area, ti.mobile,
         ti.role, ti.assigned_branch, ti.authorized_branches
  FROM team_invitations ti
  JOIN teams t ON t.id = ti.team_id
  WHERE LOWER(ti.email) = LOWER(p_email)
    AND ti.status = 'PENDING'
    AND ti.expires_at > NOW();
$$;

REVOKE ALL ON FUNCTION resolve_pending_invite_by_token(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION find_pending_invites_by_email(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_pending_invite_by_token(TEXT) TO rota_app, rota_app_user;
GRANT EXECUTE ON FUNCTION find_pending_invites_by_email(TEXT) TO rota_app, rota_app_user;

-- 4. Database-level shift assignment integrity trigger:
-- Prevents connecting employees and shifts across different organizations or unauthorized workplaces.
CREATE OR REPLACE FUNCTION enforce_shift_assignment_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_role VARCHAR(50);
  v_status VARCHAR(30);
  v_assigned_branch VARCHAR(120);
  v_authorized_branches TEXT[];
BEGIN
  IF NEW.user_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT tm.role, tm.membership_status, tm.assigned_branch, tm.authorized_branches
    INTO v_role, v_status, v_assigned_branch, v_authorized_branches
  FROM team_memberships tm
  WHERE tm.user_id = NEW.user_id
    AND tm.team_id = NEW.team_id
  LIMIT 1;

  IF NOT FOUND OR v_status = 'REJECTED' THEN
    RAISE EXCEPTION 'Employee % does not hold an active membership in organization %', NEW.user_id, NEW.team_id
      USING ERRCODE = '23514';
  END IF;

  IF NEW.branch IS NOT NULL AND v_role = 'STAFF' THEN
    IF (v_authorized_branches IS NOT NULL AND cardinality(v_authorized_branches) > 0) THEN
      IF NOT (NEW.branch = ANY(v_authorized_branches)) THEN
        RAISE EXCEPTION 'Employee % is not authorized for workplace %', NEW.user_id, NEW.branch
          USING ERRCODE = '23514';
      END IF;
    ELSIF (v_assigned_branch IS NOT NULL AND btrim(v_assigned_branch) <> '' AND v_assigned_branch <> NEW.branch) THEN
      RAISE EXCEPTION 'Employee % is assigned to % and not authorized for workplace %', NEW.user_id, v_assigned_branch, NEW.branch
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_shift_assignment_integrity ON shifts;
CREATE TRIGGER trg_enforce_shift_assignment_integrity
  BEFORE INSERT OR UPDATE OF user_id, team_id, branch ON shifts
  FOR EACH ROW
  EXECUTE FUNCTION enforce_shift_assignment_integrity();
