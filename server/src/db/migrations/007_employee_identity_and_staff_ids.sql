-- Migration 007: Organization-Scoped Employee Identity (Rota Employee ID & Optional Company Staff ID)
-- Rollback strategy & limitations:
--   Columns/indexes/triggers can be dropped cleanly (`DROP TRIGGER ...`, `DROP FUNCTION ...`,
--   `DROP INDEX ...`, `ALTER TABLE team_memberships DROP COLUMN IF EXISTS rota_employee_id, DROP COLUMN IF EXISTS company_staff_id`,
--   `ALTER TABLE team_invitations DROP COLUMN IF EXISTS company_staff_id`, `DROP TABLE IF EXISTS team_employee_sequences`).
--   Rollback limitation: once human-readable Rota Employee IDs (`ROT-0001`, ...) have been issued and displayed
--   or exported in payroll/timesheets, rolling back permanently discards those issued human-readable numbers unless exported first.

-- 1. Organization-scoped employee sequence counters (one independent space per team_id)
CREATE TABLE IF NOT EXISTS team_employee_sequences (
  team_id VARCHAR(36) PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  next_number BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 2. Additive columns on team_memberships and team_invitations
ALTER TABLE team_memberships
  ADD COLUMN IF NOT EXISTS rota_employee_id VARCHAR(32),
  ADD COLUMN IF NOT EXISTS company_staff_id VARCHAR(64);

ALTER TABLE team_invitations
  ADD COLUMN IF NOT EXISTS company_staff_id VARCHAR(64);

-- 3. Normalize blank company_staff_id values to NULL cleanly
UPDATE team_memberships
SET company_staff_id = NULLIF(btrim(company_staff_id), '')
WHERE company_staff_id IS NOT NULL
  AND company_staff_id IS DISTINCT FROM NULLIF(btrim(company_staff_id), '');

UPDATE team_invitations
SET company_staff_id = NULLIF(btrim(company_staff_id), '')
WHERE company_staff_id IS NOT NULL
  AND company_staff_id IS DISTINCT FROM NULLIF(btrim(company_staff_id), '');

-- 4. Deterministic, idempotent backfill for legacy memberships lacking rota_employee_id.
--    Never alters existing rota_employee_id values, never merges rows, never alters branches/roles.
WITH max_existing AS (
  SELECT
    team_id,
    COALESCE(
      MAX(
        CASE
          WHEN rota_employee_id ~ '^ROT-[0-9]+$' THEN SUBSTRING(rota_employee_id FROM 5)::BIGINT
          ELSE 0
        END
      ),
      0
    ) AS max_num
  FROM team_memberships
  GROUP BY team_id
),
numbered_missing AS (
  SELECT
    tm.id,
    COALESCE(me.max_num, 0) + ROW_NUMBER() OVER (PARTITION BY tm.team_id ORDER BY tm.joined_at ASC, tm.id ASC) AS seq_num
  FROM team_memberships tm
  LEFT JOIN max_existing me ON me.team_id = tm.team_id
  WHERE tm.rota_employee_id IS NULL OR btrim(tm.rota_employee_id) = ''
)
UPDATE team_memberships tm
SET rota_employee_id = 'ROT-' || LPAD(nm.seq_num::TEXT, 4, '0')
FROM numbered_missing nm
WHERE tm.id = nm.id;

-- Synchronize per-organization sequence counters forward to MAX(existing numeric suffix) + 1
INSERT INTO team_employee_sequences (team_id, next_number, updated_at)
SELECT
  t.id,
  COALESCE(
    MAX(
      CASE
        WHEN tm.rota_employee_id ~ '^ROT-[0-9]+$' THEN SUBSTRING(tm.rota_employee_id FROM 5)::BIGINT
        ELSE 0
      END
    ),
    0
  ) + 1,
  NOW()
FROM teams t
LEFT JOIN team_memberships tm ON tm.team_id = t.id
GROUP BY t.id
ON CONFLICT (team_id) DO UPDATE
  SET next_number = GREATEST(team_employee_sequences.next_number, EXCLUDED.next_number),
      updated_at = NOW();

-- Guarantee every membership now has a non-null rota_employee_id
ALTER TABLE team_memberships
  ALTER COLUMN rota_employee_id SET NOT NULL;

-- 5. Organization-scoped uniqueness constraints & normalized partial indexes (NEVER global across orgs)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_team_memberships_rota_employee_id'
  ) THEN
    ALTER TABLE team_memberships
      ADD CONSTRAINT uq_team_memberships_rota_employee_id UNIQUE (team_id, rota_employee_id);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_team_memberships_company_staff_id
  ON team_memberships (team_id, UPPER(btrim(company_staff_id)))
  WHERE company_staff_id IS NOT NULL
    AND btrim(company_staff_id) <> ''
    AND membership_status <> 'REJECTED';

CREATE UNIQUE INDEX IF NOT EXISTS uq_team_invitations_pending_company_staff_id
  ON team_invitations (team_id, UPPER(btrim(company_staff_id)))
  WHERE company_staff_id IS NOT NULL
    AND btrim(company_staff_id) <> ''
    AND status = 'PENDING';

-- 6. Concurrency-safe allocator, immutability guard, and cross-table Company Staff ID uniqueness triggers
CREATE OR REPLACE FUNCTION allocate_rota_employee_id(p_team_id VARCHAR)
RETURNS VARCHAR(32)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_num BIGINT;
BEGIN
  INSERT INTO team_employee_sequences (team_id, next_number, updated_at)
  VALUES (p_team_id, 2, NOW())
  ON CONFLICT (team_id) DO UPDATE
    SET next_number = team_employee_sequences.next_number + 1,
        updated_at = NOW()
  RETURNING next_number - 1 INTO v_num;

  RETURN 'ROT-' || LPAD(v_num::TEXT, 4, '0');
END;
$$;

CREATE OR REPLACE FUNCTION enforce_team_membership_identity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_norm_staff_id TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.rota_employee_id IS NULL OR btrim(NEW.rota_employee_id) = '' THEN
      NEW.rota_employee_id := allocate_rota_employee_id(NEW.team_id);
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.rota_employee_id IS NOT NULL AND NEW.rota_employee_id IS DISTINCT FROM OLD.rota_employee_id THEN
      RAISE EXCEPTION 'Rota Employee ID (%) is immutable and cannot be modified or reassigned.', OLD.rota_employee_id
        USING ERRCODE = '23514';
    END IF;
  END IF;

  NEW.company_staff_id := NULLIF(btrim(COALESCE(NEW.company_staff_id, '')), '');
  v_norm_staff_id := UPPER(COALESCE(NEW.company_staff_id, ''));

  IF v_norm_staff_id <> '' AND COALESCE(NEW.membership_status, 'PENDING') <> 'REJECTED' THEN
    -- Check conflict against other non-rejected memberships in same team
    IF EXISTS (
      SELECT 1
      FROM team_memberships tm
      WHERE tm.team_id = NEW.team_id
        AND tm.id <> NEW.id
        AND tm.membership_status <> 'REJECTED'
        AND tm.company_staff_id IS NOT NULL
        AND UPPER(btrim(tm.company_staff_id)) = v_norm_staff_id
    ) THEN
      RAISE EXCEPTION 'Company Staff ID "%" is already assigned to another employee in this organization.', NEW.company_staff_id
        USING ERRCODE = '23505';
    END IF;

    -- Check conflict against active unexpired pending invitations in same team
    IF EXISTS (
      SELECT 1
      FROM team_invitations ti
      WHERE ti.team_id = NEW.team_id
        AND ti.status = 'PENDING'
        AND ti.expires_at > NOW()
        AND ti.company_staff_id IS NOT NULL
        AND UPPER(btrim(ti.company_staff_id)) = v_norm_staff_id
    ) THEN
      RAISE EXCEPTION 'Company Staff ID "%" is already reserved by a pending invitation in this organization.', NEW.company_staff_id
        USING ERRCODE = '23505';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_team_memberships_identity ON team_memberships;
CREATE TRIGGER trg_team_memberships_identity
  BEFORE INSERT OR UPDATE ON team_memberships
  FOR EACH ROW
  EXECUTE FUNCTION enforce_team_membership_identity();

CREATE OR REPLACE FUNCTION enforce_team_invitation_staff_id()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_norm_staff_id TEXT;
BEGIN
  NEW.company_staff_id := NULLIF(btrim(COALESCE(NEW.company_staff_id, '')), '');
  v_norm_staff_id := UPPER(COALESCE(NEW.company_staff_id, ''));

  IF v_norm_staff_id <> ''
     AND COALESCE(NEW.status, 'PENDING') = 'PENDING'
     AND NEW.expires_at > NOW() THEN
    -- Expire any already-past-due pending invitations holding this staff ID in this org first
    UPDATE team_invitations
    SET status = 'EXPIRED'
    WHERE team_id = NEW.team_id
      AND id <> NEW.id
      AND status = 'PENDING'
      AND expires_at <= NOW();

    IF EXISTS (
      SELECT 1
      FROM team_memberships tm
      WHERE tm.team_id = NEW.team_id
        AND tm.membership_status <> 'REJECTED'
        AND tm.company_staff_id IS NOT NULL
        AND UPPER(btrim(tm.company_staff_id)) = v_norm_staff_id
    ) THEN
      RAISE EXCEPTION 'Company Staff ID "%" is already assigned to an employee in this organization.', NEW.company_staff_id
        USING ERRCODE = '23505';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM team_invitations ti
      WHERE ti.team_id = NEW.team_id
        AND ti.id <> NEW.id
        AND ti.status = 'PENDING'
        AND ti.expires_at > NOW()
        AND ti.company_staff_id IS NOT NULL
        AND UPPER(btrim(ti.company_staff_id)) = v_norm_staff_id
    ) THEN
      RAISE EXCEPTION 'Company Staff ID "%" is already reserved by another pending invitation in this organization.', NEW.company_staff_id
        USING ERRCODE = '23505';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_team_invitations_staff_id ON team_invitations;
CREATE TRIGGER trg_team_invitations_staff_id
  BEFORE INSERT OR UPDATE OF company_staff_id, status, expires_at ON team_invitations
  FOR EACH ROW
  EXECUTE FUNCTION enforce_team_invitation_staff_id();

-- 7. Update pre-login SECURITY DEFINER invite resolution helpers to expose company_staff_id
DROP FUNCTION IF EXISTS resolve_pending_invite_by_token(TEXT);
CREATE FUNCTION resolve_pending_invite_by_token(p_token_hash TEXT)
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
  company_staff_id VARCHAR(64),
  expires_at TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT ti.id, ti.team_id, t.name AS team_name, ti.invite_code,
         ti.email, ti.full_name, ti.skill_area, ti.mobile,
         ti.role, ti.status, ti.assigned_branch, ti.authorized_branches,
         ti.company_staff_id, ti.expires_at
  FROM team_invitations ti
  JOIN teams t ON t.id = ti.team_id
  WHERE ti.token_hash = p_token_hash
    AND ti.status = 'PENDING'
    AND ti.expires_at > NOW()
  LIMIT 1;
$$;

DROP FUNCTION IF EXISTS find_pending_invites_by_email(TEXT);
CREATE FUNCTION find_pending_invites_by_email(p_email TEXT)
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
  authorized_branches TEXT[],
  company_staff_id VARCHAR(64)
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT ti.id, ti.team_id, t.name AS team_name, ti.invite_code,
         ti.email, ti.full_name, ti.skill_area, ti.mobile,
         ti.role, ti.assigned_branch, ti.authorized_branches,
         ti.company_staff_id
  FROM team_invitations ti
  JOIN teams t ON t.id = ti.team_id
  WHERE LOWER(ti.email) = LOWER(p_email)
    AND ti.status = 'PENDING'
    AND ti.expires_at > NOW();
$$;

-- 8. Privileges for least-privilege runtime role (rota_app / rota_app_user)
GRANT SELECT, INSERT, UPDATE ON TABLE team_employee_sequences TO rota_app, rota_app_user;
REVOKE ALL ON FUNCTION resolve_pending_invite_by_token(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION find_pending_invites_by_email(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_pending_invite_by_token(TEXT) TO rota_app, rota_app_user;
GRANT EXECUTE ON FUNCTION find_pending_invites_by_email(TEXT) TO rota_app, rota_app_user;
GRANT EXECUTE ON FUNCTION allocate_rota_employee_id(VARCHAR) TO rota_app, rota_app_user;
GRANT EXECUTE ON FUNCTION enforce_team_membership_identity() TO rota_app, rota_app_user;
GRANT EXECUTE ON FUNCTION enforce_team_invitation_staff_id() TO rota_app, rota_app_user;
