-- Migration 014: Flutterwave payment infrastructure (payment-owned; idempotent)
-- No ALTER TABLE teams; no shared-schema edits; no init.sql changes.
-- processed_webhooks remains intact and is COMPLEMENTED by webhook_events.

CREATE TABLE IF NOT EXISTS payment_intents (
  id VARCHAR(36) PRIMARY KEY,
  team_id VARCHAR(36) NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  kind VARCHAR(30) NOT NULL CHECK (kind IN ('activate','upgrade','seat_add','renewal')),
  plan VARCHAR(50) NOT NULL,
  seats INT NOT NULL CHECK (seats > 0),
  amount_cents INT NOT NULL CHECK (amount_cents >= 0),
  currency VARCHAR(10) NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','CHECKOUT_CREATED','PROCESSING','SUCCEEDED','FAILED','CANCELLED','EXPIRED')),
  tx_ref VARCHAR(255) NOT NULL UNIQUE CHECK (length(btrim(tx_ref)) > 0),
  idempotency_key VARCHAR(255) NOT NULL UNIQUE CHECK (length(btrim(idempotency_key)) > 0),
  -- Provider codes are validated by the application provider registry, not a
  -- single-provider CHECK. Paystack is preserved until deprecation is approved.
  provider VARCHAR(50) NOT NULL DEFAULT 'flutterwave' CHECK (length(btrim(provider)) > 0),
  -- Market/currency metadata is part of the server-owned intent; amounts are
  -- integer minor units and conversion uses minor_unit_digits exactly.
  country_code VARCHAR(2),
  minor_unit_digits INT NOT NULL DEFAULT 2 CHECK (minor_unit_digits BETWEEN 0 AND 4),
  provider_transaction_id VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_intents_provider_transaction_id
  ON payment_intents (provider_transaction_id)
  WHERE provider_transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payment_intents_team_created ON payment_intents (team_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payment_intents_status ON payment_intents (status);

-- Provider capabilities are data, not code: adding a provider/country/currency
-- must not require a new migration version. Provider codes match the application
-- provider registry; Paystack rows are preserved for the deprecation window.
CREATE TABLE IF NOT EXISTS payment_provider_capabilities (
  provider VARCHAR(50) NOT NULL,
  country_code VARCHAR(2) NOT NULL,
  currency VARCHAR(10) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (provider, country_code, currency)
);

INSERT INTO payment_provider_capabilities (provider, country_code, currency) VALUES
  ('flutterwave', 'US', 'USD'),
  ('flutterwave', 'NG', 'NGN'),
  ('paystack', 'US', 'USD'),
  ('paystack', 'NG', 'NGN')
ON CONFLICT DO NOTHING;

-- Market-aware price book. Provider-independent: the same plan/country/currency
-- price is used whichever provider the checkout adapter uses. All amounts are
-- integer minor units; minor_unit_digits is currency-dependent.
CREATE TABLE IF NOT EXISTS plan_prices (
  plan VARCHAR(50) NOT NULL,
  country_code VARCHAR(2) NOT NULL,
  currency VARCHAR(10) NOT NULL,
  minor_unit_digits INT NOT NULL DEFAULT 2 CHECK (minor_unit_digits BETWEEN 0 AND 4),
  base_amount_minor_units INT NOT NULL CHECK (base_amount_minor_units >= 0),
  extra_seat_amount_minor_units INT NOT NULL DEFAULT 0 CHECK (extra_seat_amount_minor_units >= 0),
  included_seats INT NOT NULL CHECK (included_seats > 0),
  max_seats_hard_cap INT,
  effective_from TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (plan, country_code, currency, effective_from)
);

-- USD baseline mirrors the committed PLANS configuration (no new pricing).
INSERT INTO plan_prices
  (plan, country_code, currency, minor_unit_digits, base_amount_minor_units, extra_seat_amount_minor_units, included_seats, max_seats_hard_cap)
VALUES
  ('STARTER', 'US', 'USD', 2, 2000, 0, 5, 5),
  ('TEAM', 'US', 'USD', 2, 5000, 300, 15, NULL),
  ('BUSINESS', 'US', 'USD', 2, 12000, 200, 40, NULL)
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION rota_payment_intent_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.team_id IS DISTINCT FROM OLD.team_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.plan IS DISTINCT FROM OLD.plan
     OR NEW.seats IS DISTINCT FROM OLD.seats
     OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.tx_ref IS DISTINCT FROM OLD.tx_ref
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'payment_intents immutable fields cannot be changed';
  END IF;
  IF OLD.provider_transaction_id IS NOT NULL
     AND NEW.provider_transaction_id IS DISTINCT FROM OLD.provider_transaction_id THEN
    RAISE EXCEPTION 'provider_transaction_id cannot be changed once set';
  END IF;
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION rota_payment_intent_status_forward()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  old_rank INT;
  new_rank INT;
BEGIN
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  IF OLD.status IN ('SUCCEEDED','FAILED','CANCELLED','EXPIRED') THEN
    RAISE EXCEPTION 'payment_intents terminal status cannot move backward: % -> %', OLD.status, NEW.status;
  END IF;

  old_rank := CASE OLD.status WHEN 'PENDING' THEN 0 WHEN 'CHECKOUT_CREATED' THEN 1 WHEN 'PROCESSING' THEN 2 ELSE 3 END;
  new_rank := CASE NEW.status WHEN 'PENDING' THEN 0 WHEN 'CHECKOUT_CREATED' THEN 1 WHEN 'PROCESSING' THEN 2 ELSE 3 END;
  IF new_rank < old_rank THEN
    RAISE EXCEPTION 'payment_intents status must move forward only: % -> %', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_payment_intent_immutable ON payment_intents;
CREATE TRIGGER trg_payment_intent_immutable
  BEFORE UPDATE ON payment_intents
  FOR EACH ROW EXECUTE FUNCTION rota_payment_intent_immutable();
DROP TRIGGER IF EXISTS trg_payment_intent_status_forward ON payment_intents;
CREATE TRIGGER trg_payment_intent_status_forward
  BEFORE UPDATE OF status ON payment_intents
  FOR EACH ROW EXECUTE FUNCTION rota_payment_intent_status_forward();

CREATE TABLE IF NOT EXISTS webhook_events (
  id VARCHAR(36) PRIMARY KEY,
  provider VARCHAR(50) NOT NULL,
  event_id VARCHAR(255) NOT NULL CHECK (length(btrim(event_id)) > 0),
  event_type VARCHAR(100),
  sanitized_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status VARCHAR(30) NOT NULL DEFAULT 'received' CHECK (status IN ('received','processing','processed','failed')),
  attempts INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  processed_at TIMESTAMPTZ,
  UNIQUE (provider, event_id)
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_status_received ON webhook_events (status, received_at);
CREATE INDEX IF NOT EXISTS idx_webhook_events_provider_event ON webhook_events (provider, event_id);

CREATE TABLE IF NOT EXISTS subscriptions (
  team_id VARCHAR(36) PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  plan VARCHAR(50) NOT NULL,
  seats INT NOT NULL CHECK (seats > 0),
  status VARCHAR(50) NOT NULL DEFAULT 'TRIALING'
    CHECK (status IN ('TRIALING','ACTIVE','EXPIRED','GRACE_PERIOD','SUSPENDED')),
  current_period_start TIMESTAMPTZ,
  current_period_end TIMESTAMPTZ,
  pending_plan VARCHAR(50),
  pending_seats INT CHECK (pending_seats IS NULL OR pending_seats > 0),
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
  grace_period_end TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Payment-owned projection of `ledger`. Shared `teams` is NOT altered here.
-- Fulfilment syncs teams(plan,seats_limit,extra_seats,subscription_status,grace_period_end)
-- in the SAME transaction as the ledger insert; it must NOT reset billing_cycle_anchor.
-- Rebuild is deterministic: the baseline always comes from the shared teams row
-- (never from the previous subscriptions projection), so repeated calls are safe.
CREATE OR REPLACE FUNCTION rebuild_subscription_state(p_team_id VARCHAR(36))
RETURNS subscriptions
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row subscriptions%ROWTYPE;
  v_team RECORD;
  rec RECORD;
  v_has_effective_charge BOOLEAN;
BEGIN
  SELECT plan, seats_limit, subscription_status, grace_period_end INTO v_team
  FROM teams WHERE id = p_team_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cannot rebuild subscription state: team % not found', p_team_id;
  END IF;

  v_row.team_id := p_team_id;
  v_row.plan := v_team.plan;
  v_row.seats := v_team.seats_limit;
  v_row.status := v_team.subscription_status;
  v_row.current_period_start := NULL;
  v_row.current_period_end := NULL;
  v_row.pending_plan := NULL;
  v_row.pending_seats := NULL;
  v_row.cancel_at_period_end := FALSE;
  v_row.grace_period_end := v_team.grace_period_end;

  -- Effective charges only: a charge reversed by a refund/credit is excluded.
  FOR rec IN
    SELECT l.*
    FROM ledger l
    WHERE l.team_id = p_team_id
      AND l.entry_type = 'charge'
      AND NOT EXISTS (
        SELECT 1 FROM ledger r
        WHERE r.team_id = p_team_id
          AND r.reverses_entry_id = l.id
          AND r.entry_type IN ('refund', 'credit', 'adjustment')
      )
    ORDER BY l.created_at ASC, l.id ASC
  LOOP
    v_row.plan := COALESCE(rec.plan, v_row.plan);
    v_row.seats := COALESCE(rec.seats, v_row.seats);
    v_row.current_period_start := COALESCE(rec.period_start, v_row.current_period_start);
    v_row.current_period_end := COALESCE(rec.period_end, v_row.current_period_end);
    v_row.status := 'ACTIVE';
    v_row.grace_period_end := NULL;
    v_row.pending_plan := NULL;
    v_row.pending_seats := NULL;
  END LOOP;

  FOR rec IN
    SELECT l.*
    FROM ledger l
    WHERE l.team_id = p_team_id
      AND l.entry_type IN ('adjustment', 'refund', 'credit')
    ORDER BY l.created_at ASC, l.id ASC
  LOOP
    IF rec.entry_type = 'adjustment' THEN
      IF rec.reference = 'pending_downgrade' THEN
        v_row.pending_plan := rec.plan;
        v_row.pending_seats := rec.seats;
      ELSIF rec.reference = 'pending_downgrade_cancelled' THEN
        v_row.pending_plan := NULL;
        v_row.pending_seats := NULL;
      ELSIF rec.reference = 'cancel_at_period_end' THEN
        v_row.cancel_at_period_end := TRUE;
      ELSIF rec.reference = 'cancel_reverted' THEN
        v_row.cancel_at_period_end := FALSE;
      ELSIF rec.reference = 'grace_period_end' THEN
        v_row.status := 'GRACE_PERIOD';
        v_row.grace_period_end := rec.period_end;
      ELSIF rec.reference = 'payment_failed' THEN
        v_row.status := 'GRACE_PERIOD';
        v_row.grace_period_end := rec.period_end;
      ELSIF rec.reference = 'suspended' THEN
        v_row.status := 'SUSPENDED';
      ELSIF rec.reference = 'expired' THEN
        v_row.status := 'EXPIRED';
      END IF;
    ELSIF rec.entry_type IN ('refund', 'credit') AND rec.reverses_entry_id IS NOT NULL THEN
      -- Reversals remove entitlement only when no effective charge remains.
      -- A plain credit (no reverses_entry_id) is financial only.
      SELECT EXISTS (
        SELECT 1 FROM ledger c
        WHERE c.team_id = p_team_id
          AND c.entry_type = 'charge'
          AND NOT EXISTS (
            SELECT 1 FROM ledger r2
            WHERE r2.team_id = p_team_id
              AND r2.reverses_entry_id = c.id
              AND r2.entry_type IN ('refund', 'credit', 'adjustment')
          )
      ) INTO v_has_effective_charge;
      IF NOT v_has_effective_charge THEN
        v_row.plan := v_team.plan;
        v_row.seats := v_team.seats_limit;
        v_row.current_period_start := NULL;
        v_row.current_period_end := NULL;
        v_row.status := 'EXPIRED';
        v_row.grace_period_end := NULL;
        v_row.pending_plan := NULL;
        v_row.pending_seats := NULL;
      END IF;
    END IF;
  END LOOP;

  INSERT INTO subscriptions (
    team_id, plan, seats, status, current_period_start, current_period_end,
    pending_plan, pending_seats, cancel_at_period_end, grace_period_end, updated_at
  ) VALUES (
    v_row.team_id, v_row.plan, v_row.seats, v_row.status, v_row.current_period_start, v_row.current_period_end,
    v_row.pending_plan, v_row.pending_seats, v_row.cancel_at_period_end, v_row.grace_period_end, NOW()
  )
  ON CONFLICT (team_id) DO UPDATE SET
    plan = EXCLUDED.plan,
    seats = EXCLUDED.seats,
    status = EXCLUDED.status,
    current_period_start = EXCLUDED.current_period_start,
    current_period_end = EXCLUDED.current_period_end,
    pending_plan = EXCLUDED.pending_plan,
    pending_seats = EXCLUDED.pending_seats,
    cancel_at_period_end = EXCLUDED.cancel_at_period_end,
    grace_period_end = EXCLUDED.grace_period_end,
    updated_at = NOW()
  RETURNING * INTO v_row;

  RETURN v_row;
END;
$$;

-- Payment-owned `ledger` nullable additions; existing rows remain valid.
ALTER TABLE ledger ADD COLUMN IF NOT EXISTS payment_intent_id VARCHAR(36);
ALTER TABLE ledger ADD COLUMN IF NOT EXISTS webhook_event_id VARCHAR(36);
-- Financial records stay uniform across providers; provider is provenance only
-- and never changes entitlement semantics.
ALTER TABLE ledger ADD COLUMN IF NOT EXISTS provider VARCHAR(50);
ALTER TABLE ledger ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(255);
ALTER TABLE ledger ADD COLUMN IF NOT EXISTS entry_type VARCHAR(30);
ALTER TABLE ledger ADD COLUMN IF NOT EXISTS plan VARCHAR(50);
ALTER TABLE ledger ADD COLUMN IF NOT EXISTS seats INT;
ALTER TABLE ledger ADD COLUMN IF NOT EXISTS period_start TIMESTAMPTZ;
ALTER TABLE ledger ADD COLUMN IF NOT EXISTS period_end TIMESTAMPTZ;
ALTER TABLE ledger ADD COLUMN IF NOT EXISTS reverses_entry_id VARCHAR(36);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ledger_payment_intent_id_fkey') THEN
    ALTER TABLE ledger ADD CONSTRAINT ledger_payment_intent_id_fkey
      FOREIGN KEY (payment_intent_id) REFERENCES payment_intents(id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ledger_webhook_event_id_fkey') THEN
    ALTER TABLE ledger ADD CONSTRAINT ledger_webhook_event_id_fkey
      FOREIGN KEY (webhook_event_id) REFERENCES webhook_events(id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ledger_reverses_entry_id_fkey') THEN
    ALTER TABLE ledger ADD CONSTRAINT ledger_reverses_entry_id_fkey
      FOREIGN KEY (reverses_entry_id) REFERENCES ledger(id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ledger_entry_type_check') THEN
    ALTER TABLE ledger ADD CONSTRAINT ledger_entry_type_check
      CHECK (entry_type IS NULL OR entry_type IN ('charge','credit','refund','adjustment'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_idempotency_key ON ledger (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ledger_payment_intent ON ledger (payment_intent_id);
CREATE INDEX IF NOT EXISTS idx_ledger_webhook_event ON ledger (webhook_event_id);
CREATE INDEX IF NOT EXISTS idx_ledger_entry_type_team ON ledger (team_id, entry_type, created_at);

CREATE OR REPLACE FUNCTION rota_ledger_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'ledger is append-only; use a new reversing/adjustment row' USING ERRCODE = 'P0001';
END;
$$;

DROP TRIGGER IF EXISTS trg_ledger_append_only ON ledger;
CREATE TRIGGER trg_ledger_append_only
  BEFORE UPDATE OR DELETE ON ledger
  FOR EACH ROW EXECUTE FUNCTION rota_ledger_append_only();
DROP TRIGGER IF EXISTS trg_ledger_append_only_truncate ON ledger;
CREATE TRIGGER trg_ledger_append_only_truncate
  BEFORE TRUNCATE ON ledger
  FOR EACH STATEMENT EXECUTE FUNCTION rota_ledger_append_only();

REVOKE UPDATE, DELETE, TRUNCATE ON TABLE ledger FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON TABLE ledger FROM rota_app';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE ledger TO rota_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE payment_intents TO rota_app';
    EXECUTE 'REVOKE ALL ON TABLE webhook_events FROM rota_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE subscriptions TO rota_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION rebuild_subscription_state(VARCHAR(36)) TO rota_app';
    EXECUTE 'GRANT SELECT ON TABLE payment_provider_capabilities TO rota_app';
    EXECUTE 'GRANT SELECT ON TABLE plan_prices TO rota_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON TABLE ledger FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE ledger TO rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE payment_intents TO rota_app_user';
    EXECUTE 'REVOKE ALL ON TABLE webhook_events FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE subscriptions TO rota_app_user';
    EXECUTE 'GRANT EXECUTE ON FUNCTION rebuild_subscription_state(VARCHAR(36)) TO rota_app_user';
    EXECUTE 'GRANT SELECT ON TABLE payment_provider_capabilities TO rota_app_user';
    EXECUTE 'GRANT SELECT ON TABLE plan_prices TO rota_app_user';
  END IF;
END $$;

-- webhook_events is global (no tenant column/RLS); minimum grant to base login role rota_app_user only; rota_app none.
REVOKE ALL ON TABLE webhook_events FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN EXECUTE 'REVOKE ALL ON TABLE webhook_events FROM rota_app'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN EXECUTE 'REVOKE ALL ON TABLE webhook_events FROM rota_app_user'; END IF;
END $$;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE webhook_events TO rota_app_user';
  END IF;
END $$;
-- no DELETE/TRUNCATE; no PUBLIC/rota_app; route/worker use base rota_app_user, no SET ROLE, until payment_intent loaded.

-- payment_jobs DB-backed queue (no Redis); payment-owned global no tenant column; minimum rota_app_user only.
CREATE TABLE IF NOT EXISTS payment_jobs (
  id VARCHAR(36) PRIMARY KEY,
  webhook_event_id VARCHAR(36) REFERENCES webhook_events(id) ON DELETE RESTRICT,
  provider VARCHAR(50) NOT NULL DEFAULT 'flutterwave',
  event_id VARCHAR(255),
  status VARCHAR(30) NOT NULL DEFAULT 'ready' CHECK (status IN ('ready','processing','processed','failed')),
  attempts INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INT NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  locked_at TIMESTAMPTZ,
  locked_by VARCHAR(100),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  processed_at TIMESTAMPTZ,
  UNIQUE (webhook_event_id)
);
CREATE INDEX IF NOT EXISTS idx_payment_jobs_ready ON payment_jobs (status, next_attempt_at, locked_at);
CREATE INDEX IF NOT EXISTS idx_payment_jobs_locked ON payment_jobs (status, locked_at);
REVOKE ALL ON TABLE payment_jobs FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app') THEN EXECUTE 'REVOKE ALL ON TABLE payment_jobs FROM rota_app'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rota_app_user') THEN
    EXECUTE 'REVOKE ALL ON TABLE payment_jobs FROM rota_app_user';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON TABLE payment_jobs TO rota_app_user';
  END IF;
END $$;

-- RLS: payment-owned tenant tables; webhook_events global; processed_webhooks unchanged.
ALTER TABLE payment_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_intents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rota_tenant_isolation ON payment_intents;
CREATE POLICY rota_tenant_isolation ON payment_intents
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscriptions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rota_tenant_isolation ON subscriptions;
CREATE POLICY rota_tenant_isolation ON subscriptions
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));

ALTER TABLE ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rota_tenant_isolation ON ledger;
CREATE POLICY rota_tenant_isolation ON ledger
  USING ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''))
  WITH CHECK ((team_id)::text = NULLIF(current_setting('app.current_tenant_id', true), ''));
