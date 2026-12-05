-- Migration 018: retire legacy Paystack capability availability.
-- Forward-only and idempotent. No records are deleted: Paystack capability
-- rows, historical payments, ledger entries, webhook records, customer
-- references and teams.paystack_* columns are all preserved.
-- Flutterwave rows are untouched; Flutterwave remains the sole active provider.
--
-- Schema source: 014_flutterwave_payment_infrastructure.sql defines
-- payment_provider_capabilities(provider, country_code, currency, active)
-- and seeds provider = 'paystack' with active DEFAULT TRUE.

UPDATE payment_provider_capabilities
SET active = FALSE
WHERE provider = 'paystack'
  AND active IS DISTINCT FROM FALSE;
