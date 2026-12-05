-- Migration 017: processed_webhooks immutability (forward-only, payment-owned).
-- 014 and 016 are untouched; 015 remains reserved for Agent 1.
-- The table stays global (no tenant column, no RLS): dedupe keys are provider
-- event identifiers, not organisation resources. rota_user keeps owner/admin
-- privileges; only application roles are hardened.
--
-- Application roles previously inherited SELECT, INSERT, UPDATE, DELETE from
-- migration 005's broad grants. Paystack only SELECTs and INSERTs, so the
-- extra privileges were unnecessary and allowed replay/audit tampering.

REVOKE ALL ON TABLE processed_webhooks FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE processed_webhooks FROM rota_app';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE processed_webhooks TO rota_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE processed_webhooks FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE processed_webhooks TO rota_app_user';
  END IF;
END $$;

-- Defence in depth: even the table owner cannot silently rewrite terminal
-- dedupe evidence. Corrections must be new compensating records, not edits.
CREATE OR REPLACE FUNCTION rota_processed_webhooks_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'processed_webhooks is append-only; use ON CONFLICT DO NOTHING for duplicate events'
    USING ERRCODE = 'P0001';
END;
$$;

DROP TRIGGER IF EXISTS trg_processed_webhooks_append_only ON processed_webhooks;
CREATE TRIGGER trg_processed_webhooks_append_only
  BEFORE UPDATE OR DELETE ON processed_webhooks
  FOR EACH ROW EXECUTE FUNCTION rota_processed_webhooks_append_only();

DROP TRIGGER IF EXISTS trg_processed_webhooks_append_only_truncate ON processed_webhooks;
CREATE TRIGGER trg_processed_webhooks_append_only_truncate
  BEFORE TRUNCATE ON processed_webhooks
  FOR EACH STATEMENT EXECUTE FUNCTION rota_processed_webhooks_append_only();
