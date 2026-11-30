-- Esquema base. Dinero en centavos enteros (bigint), fechas en timestamptz (UTC), zona horaria por comercio.

CREATE TABLE merchants (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL CHECK (length(name) BETWEEN 2 AND 120),
  timezone      text NOT NULL DEFAULT 'America/Mexico_City',
  links_paused  boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email          text NOT NULL UNIQUE CHECK (email = lower(email)),
  name           text NOT NULL,
  password_hash  text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  user_id      uuid NOT NULL REFERENCES users(id),
  merchant_id  uuid NOT NULL REFERENCES merchants(id),
  role         text NOT NULL CHECK (role IN ('owner','seller')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, merchant_id)
);

CREATE TABLE sessions (
  token_hash   text PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES users(id),
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Cuenta del proveedor vinculada por alta alojada. Nunca guarda credenciales del comercio.
CREATE TABLE provider_accounts (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id          uuid NOT NULL UNIQUE REFERENCES merchants(id),
  provider             text NOT NULL,
  external_account_id  text NOT NULL,
  status               text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','enabled','restricted')),
  charges_enabled      boolean NOT NULL DEFAULT false,
  details_submitted    boolean NOT NULL DEFAULT false,
  requirements         jsonb NOT NULL DEFAULT '[]',
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, external_account_id)
);

CREATE TABLE sales (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id         uuid NOT NULL REFERENCES merchants(id),
  created_by          uuid NOT NULL REFERENCES users(id),
  folio               integer NOT NULL,
  concept             text NOT NULL CHECK (length(concept) BETWEEN 2 AND 200),
  original_total_cents bigint NOT NULL CHECK (original_total_cents > 0),
  currency            text NOT NULL DEFAULT 'MXN' CHECK (currency = 'MXN'),
  mode                text NOT NULL CHECK (mode IN ('full','layaway')),
  commercial_status   text NOT NULL DEFAULT 'open' CHECK (commercial_status IN ('open','expired','cancelled')),
  frozen_at           timestamptz,
  provider_customer_id text,
  cancelled_at        timestamptz,
  cancel_reason       text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, folio),
  UNIQUE (id, merchant_id)
);

CREATE TABLE layaway_terms (
  sale_id                uuid PRIMARY KEY,
  merchant_id            uuid NOT NULL,
  deposit_type           text NOT NULL CHECK (deposit_type IN ('amount','percent')),
  -- amount: centavos; percent: centésimas de punto (2500 = 25.00 %)
  deposit_value          bigint NOT NULL CHECK (deposit_value > 0),
  -- Redondeado una sola vez al centavo al guardar
  deposit_cents          bigint NOT NULL CHECK (deposit_cents > 0),
  min_installment_cents  bigint NOT NULL CHECK (min_installment_cents > 0),
  due_at                 timestamptz,
  FOREIGN KEY (sale_id, merchant_id) REFERENCES sales(id, merchant_id)
);

-- Ajustes comerciales: el total exigible vigente = original + suma(delta). Nunca se reescribe el original.
CREATE TABLE sale_adjustments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id       uuid NOT NULL,
  merchant_id   uuid NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('price_change','refund_reduction','terms_change','cancellation')),
  delta_cents   bigint NOT NULL DEFAULT 0,
  reason        text NOT NULL CHECK (length(reason) >= 3),
  actor_user_id uuid NOT NULL REFERENCES users(id),
  before        jsonb,
  after         jsonb,
  refund_id     uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (sale_id, merchant_id) REFERENCES sales(id, merchant_id)
);

CREATE TABLE payment_links (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id      uuid NOT NULL,
  merchant_id  uuid NOT NULL,
  token        text NOT NULL UNIQUE,
  revoked_at   timestamptz,
  revoked_by   uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (sale_id, merchant_id) REFERENCES sales(id, merchant_id)
);

CREATE TABLE payment_attempts (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id              uuid NOT NULL,
  merchant_id          uuid NOT NULL,
  link_id              uuid REFERENCES payment_links(id),
  method               text NOT NULL CHECK (method IN ('card','spei')),
  amount_cents         bigint NOT NULL CHECK (amount_cents > 0),
  status               text NOT NULL DEFAULT 'created' CHECK (status IN ('created','pending','confirmed','failed','expired')),
  idempotency_key      text NOT NULL UNIQUE,
  provider             text NOT NULL,
  provider_account_id  text NOT NULL,
  provider_session_id  text,
  provider_payment_id  text,
  checkout_url         text,
  bank_instructions    jsonb,
  failure_reason       text,
  expires_at           timestamptz NOT NULL,
  confirmed_at         timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (sale_id, merchant_id) REFERENCES sales(id, merchant_id),
  UNIQUE (provider, provider_session_id),
  UNIQUE (provider, provider_payment_id)
);
-- Un solo intento activo por venta: dos pestañas o un enlace compartido llegan al mismo intento.
CREATE UNIQUE INDEX one_active_attempt_per_sale ON payment_attempts (sale_id) WHERE status IN ('created','pending');

-- Eventos recibidos del proveedor. Se persisten antes del acuse; deduplicados por id del evento.
CREATE TABLE provider_events (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider           text NOT NULL,
  provider_event_id  text NOT NULL,
  type               text NOT NULL,
  account_id         text,
  payload            jsonb NOT NULL,
  received_at        timestamptz NOT NULL DEFAULT now(),
  processed_at       timestamptz,
  process_attempts   integer NOT NULL DEFAULT 0,
  last_error         text,
  UNIQUE (provider, provider_event_id)
);

-- Movimientos monetarios reales. La operación económica se deduplica por objeto del proveedor.
CREATE TABLE money_movements (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id         uuid NOT NULL REFERENCES merchants(id),
  sale_id             uuid,
  attempt_id          uuid REFERENCES payment_attempts(id),
  kind                text NOT NULL CHECK (kind IN ('payment','refund','dispute_loss','dispute_reversal')),
  method              text CHECK (method IN ('card','spei')),
  card_funding        text,
  gross_cents         bigint NOT NULL CHECK (gross_cents > 0),
  fee_cents           bigint,
  provider            text NOT NULL,
  provider_object_id  text NOT NULL,
  provider_charge_id  text,
  -- Para refund / dispute_loss: movimiento que revierte y cuánto de lo APLICADO a la venta revierte.
  reverses_movement_id uuid REFERENCES money_movements(id),
  applied_reversal_cents bigint NOT NULL DEFAULT 0 CHECK (applied_reversal_cents >= 0),
  refund_id           uuid,
  receipt_number      text,
  occurred_at         timestamptz NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, kind, provider_object_id),
  UNIQUE (merchant_id, receipt_number)
);

-- Aplicación de fondos a una venta (hasta el saldo elegible).
CREATE TABLE fund_applications (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  movement_id  uuid NOT NULL REFERENCES money_movements(id),
  sale_id      uuid NOT NULL,
  merchant_id  uuid NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (sale_id, merchant_id) REFERENCES sales(id, merchant_id),
  UNIQUE (movement_id, sale_id)
);

CREATE TABLE refunds (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id        uuid NOT NULL REFERENCES merchants(id),
  sale_id            uuid,
  movement_id        uuid NOT NULL REFERENCES money_movements(id),
  amount_cents       bigint NOT NULL CHECK (amount_cents > 0),
  -- Parte que devuelve importe APLICADO a la venta y parte que devuelve EXCEDENTE no aplicado.
  applied_part_cents bigint NOT NULL CHECK (applied_part_cents >= 0),
  excess_part_cents  bigint NOT NULL CHECK (excess_part_cents >= 0),
  reduces_price      boolean NOT NULL DEFAULT false,
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','succeeded','failed')),
  reason             text NOT NULL,
  idempotency_key    text NOT NULL UNIQUE,
  provider_refund_id text,
  requested_by       uuid NOT NULL REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  completed_at       timestamptz,
  failure_reason     text,
  UNIQUE (merchant_id, provider_refund_id),
  CHECK (applied_part_cents + excess_part_cents = amount_cents)
);

-- Incidencias: excedentes, entradas sin correspondencia, disputas, transferencias inferiores, ambigüedades.
CREATE TABLE incidents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id   uuid REFERENCES merchants(id),
  sale_id       uuid,
  movement_id   uuid REFERENCES money_movements(id),
  attempt_id    uuid REFERENCES payment_attempts(id),
  kind          text NOT NULL CHECK (kind IN ('excess','unmatched','dispute','underpaid','late_payment','ambiguous','cancelled_with_funds')),
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  amount_cents  bigint,
  dedupe_key    text NOT NULL UNIQUE,
  details       jsonb NOT NULL DEFAULT '{}',
  resolution    text,
  resolved_by   uuid REFERENCES users(id),
  resolved_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_log (
  id            bigserial PRIMARY KEY,
  merchant_id   uuid,
  actor_user_id uuid,
  actor         text NOT NULL DEFAULT 'user',
  action        text NOT NULL,
  entity        text NOT NULL,
  entity_id     text,
  data          jsonb NOT NULL DEFAULT '{}',
  at            timestamptz NOT NULL DEFAULT now()
);

-- Cola persistente para el proceso de fondo.
CREATE TABLE jobs (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL,
  payload     jsonb NOT NULL DEFAULT '{}',
  dedupe_key  text UNIQUE,
  run_at      timestamptz NOT NULL DEFAULT now(),
  attempts    integer NOT NULL DEFAULT 0,
  locked_at   timestamptz,
  locked_by   text,
  done_at     timestamptz,
  last_error  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_ready ON jobs (run_at) WHERE done_at IS NULL;

CREATE INDEX sales_merchant ON sales (merchant_id, created_at DESC);
CREATE INDEX attempts_status ON payment_attempts (status, expires_at);
CREATE INDEX movements_sale ON money_movements (sale_id);
CREATE INDEX applications_sale ON fund_applications (sale_id);
CREATE INDEX incidents_merchant ON incidents (merchant_id, status);

-- Estado del simulador local del proveedor (solo PAYMENT_PROVIDER=simulator). Esquema separado.
CREATE SCHEMA sim;
CREATE TABLE sim.objects (
  id          text PRIMARY KEY,
  type        text NOT NULL,
  account     text,
  data        jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sim.idempotency (
  key         text PRIMARY KEY,
  object_id   text NOT NULL
);
CREATE TABLE sim.outbox (
  id          bigserial PRIMARY KEY,
  event       jsonb NOT NULL,
  delivered   boolean NOT NULL DEFAULT false,
  suppressed  boolean NOT NULL DEFAULT false,
  attempts    integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Única fuente del cálculo de saldo:
-- saldo = total exigible vigente − aplicado + reversiones definitivas de importes aplicados.
CREATE VIEW sale_balances AS
SELECT s.id AS sale_id, s.merchant_id,
  s.original_total_cents,
  COALESCE(adj.total, 0) AS adjustments_cents,
  s.original_total_cents + COALESCE(adj.total, 0) AS current_total_cents,
  COALESCE(app.total, 0) AS applied_cents,
  COALESCE(rev.total, 0) AS reversed_applied_cents,
  COALESCE(app.total, 0) - COALESCE(rev.total, 0) AS collected_cents,
  s.original_total_cents + COALESCE(adj.total, 0) - COALESCE(app.total, 0) + COALESCE(rev.total, 0) AS balance_cents,
  COALESCE(ver.total, 0) AS in_verification_cents
FROM sales s
LEFT JOIN (SELECT sale_id, SUM(delta_cents) total FROM sale_adjustments GROUP BY sale_id) adj ON adj.sale_id = s.id
LEFT JOIN (SELECT sale_id, SUM(amount_cents) total FROM fund_applications GROUP BY sale_id) app ON app.sale_id = s.id
LEFT JOIN (SELECT sale_id, SUM(CASE WHEN kind = 'dispute_reversal' THEN -applied_reversal_cents ELSE applied_reversal_cents END) total
             FROM money_movements WHERE kind IN ('refund','dispute_loss','dispute_reversal') GROUP BY sale_id) rev ON rev.sale_id = s.id
LEFT JOIN (SELECT sale_id, SUM(amount_cents) total FROM payment_attempts WHERE status = 'pending' AND method = 'spei' GROUP BY sale_id) ver ON ver.sale_id = s.id;
