-- Control de acceso para el piloto: baja de integrantes y límite de intentos de inicio de sesión.

-- Una membresía dada de baja conserva su historia (ventas, bitácora) pero ya no da acceso.
ALTER TABLE memberships ADD COLUMN disabled_at timestamptz;

-- Intentos fallidos de inicio de sesión. key = 'email:<correo>' o 'ip:<dirección>'.
CREATE TABLE login_failures (
  id   bigserial PRIMARY KEY,
  key  text NOT NULL,
  at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX login_failures_key_at ON login_failures (key, at);

CREATE INDEX audit_log_merchant_at ON audit_log (merchant_id, at DESC);
