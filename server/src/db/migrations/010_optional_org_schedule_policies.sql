-- Make organisation scheduling policy defaults optional.
-- Rota must not impose universal rest/overtime/working-hours policies.
-- Existing values are preserved; only defaults/NOT NULL constraints are removed.

ALTER TABLE teams
  ALTER COLUMN default_target_working_days DROP DEFAULT,
  ALTER COLUMN default_target_working_days DROP NOT NULL,
  ALTER COLUMN default_max_working_days DROP DEFAULT,
  ALTER COLUMN default_max_working_days DROP NOT NULL,
  ALTER COLUMN default_weekly_hours_limit DROP DEFAULT,
  ALTER COLUMN default_weekly_hours_limit DROP NOT NULL,
  ALTER COLUMN default_min_rest_hours DROP DEFAULT,
  ALTER COLUMN default_min_rest_hours DROP NOT NULL;
