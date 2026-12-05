-- Migration 016: payment-owned least-privilege hardening (forward-only).
-- Does not modify 014 or its checksum. 015 remains reserved for Agent 1.
-- Version ordering (014 < 015 < 016) keeps this safe for the eventual merged chain.
--
-- Inherited from 005: ALTER DEFAULT PRIVILEGES granted SELECT, INSERT, UPDATE,
-- DELETE on ALL TABLES to rota_app and rota_app_user. That over-granted the
-- later payment-owned tables created by 014. This migration restores the
-- intended application privileges without touching RLS, ledger append-only
-- protections, webhook_events/payment_jobs global permissions, or owner/admin
-- (rota_user) privileges.
--
-- Every statement is idempotent (REVOKE / GRANT are repeatable) and the
-- migrator wraps this file in one transaction.

-- PUBLIC must never hold privileges on payment-owned tables.
REVOKE ALL ON TABLE payment_intents, subscriptions, plan_prices, payment_provider_capabilities FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    -- Intended: SELECT, INSERT, UPDATE only.
    EXECUTE 'REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE payment_intents FROM rota_app';
    EXECUTE 'REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE subscriptions FROM rota_app';
    -- Intended: SELECT only on market/provider configuration data.
    EXECUTE 'REVOKE ALL ON TABLE plan_prices FROM rota_app';
    EXECUTE 'GRANT SELECT ON TABLE plan_prices TO rota_app';
    EXECUTE 'REVOKE ALL ON TABLE payment_provider_capabilities FROM rota_app';
    EXECUTE 'GRANT SELECT ON TABLE payment_provider_capabilities TO rota_app';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    -- Intended: SELECT, INSERT, UPDATE only.
    EXECUTE 'REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE payment_intents FROM rota_app_user';
    EXECUTE 'REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE subscriptions FROM rota_app_user';
    -- Intended: SELECT only on market/provider configuration data.
    EXECUTE 'REVOKE ALL ON TABLE plan_prices FROM rota_app_user';
    EXECUTE 'GRANT SELECT ON TABLE plan_prices TO rota_app_user';
    EXECUTE 'REVOKE ALL ON TABLE payment_provider_capabilities FROM rota_app_user';
    EXECUTE 'GRANT SELECT ON TABLE payment_provider_capabilities TO rota_app_user';
  END IF;
END $$;
