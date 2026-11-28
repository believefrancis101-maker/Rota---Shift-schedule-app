-- Migration 006: Phase 1 Targeted MVP Hardening
-- 1. Scope staff_availability uniqueness to (team_id, user_id, day_of_week) for multi-organization accounts.
-- 2. Normalize branch comparisons case-insensitively with trimming inside enforce_shift_assignment_integrity()
--    while preserving original display casing.

-- Preserve existing records; deduplicate only exact same (team_id, user_id, day_of_week) collisions if present.
DELETE FROM staff_availability a
USING staff_availability b
WHERE a.ctid < b.ctid
  AND a.team_id = b.team_id
  AND a.user_id = b.user_id
  AND a.day_of_week = b.day_of_week;

ALTER TABLE staff_availability
  DROP CONSTRAINT IF EXISTS uq_user_day_avail;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_team_user_day_avail'
  ) THEN
    ALTER TABLE staff_availability
      ADD CONSTRAINT uq_team_user_day_avail UNIQUE (team_id, user_id, day_of_week);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_staff_availability_team_user
  ON staff_availability (team_id, user_id);

-- Update shift assignment integrity trigger: case-insensitive + trimmed workplace comparison
CREATE OR REPLACE FUNCTION enforce_shift_assignment_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_role VARCHAR(50);
  v_status VARCHAR(30);
  v_assigned_branch VARCHAR(120);
  v_authorized_branches TEXT[];
  v_norm_branch TEXT;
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

  v_norm_branch := NULLIF(LOWER(btrim(COALESCE(NEW.branch, ''))), '');

  IF v_norm_branch IS NOT NULL AND v_role = 'STAFF' THEN
    IF (v_authorized_branches IS NOT NULL AND cardinality(v_authorized_branches) > 0) THEN
      IF NOT EXISTS (
        SELECT 1
        FROM unnest(v_authorized_branches) AS b
        WHERE LOWER(btrim(b)) = v_norm_branch
      ) THEN
        RAISE EXCEPTION 'Employee % is not authorized for workplace %', NEW.user_id, NEW.branch
          USING ERRCODE = '23514';
      END IF;
    ELSIF (NULLIF(btrim(COALESCE(v_assigned_branch, '')), '') IS NOT NULL
           AND LOWER(btrim(v_assigned_branch)) <> v_norm_branch) THEN
      RAISE EXCEPTION 'Employee % is assigned to % and not authorized for workplace %', NEW.user_id, v_assigned_branch, NEW.branch
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
