-- Migration 002: Organization Country of Operation & Department Category Parity
-- Backward-compatible, idempotent migration safe for existing organizations.

ALTER TABLE teams
  ADD COLUMN IF NOT EXISTS country_code VARCHAR(2),
  ADD COLUMN IF NOT EXISTS country_name VARCHAR(120),
  ADD COLUMN IF NOT EXISTS industry VARCHAR(40),
  ADD COLUMN IF NOT EXISTS custom_industry VARCHAR(80);

CREATE INDEX IF NOT EXISTS idx_teams_country_code ON teams (country_code);

ALTER TABLE departments
  ADD COLUMN IF NOT EXISTS category VARCHAR(40) NOT NULL DEFAULT 'Departments',
  ADD COLUMN IF NOT EXISTS sort_order INT NOT NULL DEFAULT 0;
