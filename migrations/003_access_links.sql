-- Enlaces de acceso de un solo uso: invitación (el integrante define su contraseña) y restablecimiento.

-- Un integrante invitado aún no tiene contraseña; no puede iniciar sesión hasta canjear su enlace.
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;

CREATE TABLE access_links (
  token_hash   text PRIMARY KEY,               -- sha256 del token; el token solo existe en la URL
  user_id      uuid NOT NULL REFERENCES users(id),
  merchant_id  uuid NOT NULL REFERENCES merchants(id),
  purpose      text NOT NULL CHECK (purpose IN ('invite','reset')),
  created_by   uuid REFERENCES users(id),      -- NULL = emitido por el operador
  expires_at   timestamptz NOT NULL,
  used_at      timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
-- A lo sumo un enlace vigente sin usar por usuario: emitir uno nuevo invalida el anterior.
CREATE INDEX access_links_user ON access_links (user_id) WHERE used_at IS NULL;
