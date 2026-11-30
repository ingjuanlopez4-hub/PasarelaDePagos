import { q, one, tx, pool, type Db } from "@/lib/db";
import { hashPassword, verifyPassword, opaqueToken, sha256 } from "@/lib/crypto";
import { AppError, forbidden, notFound } from "@/lib/errors";
import { audit } from "@/lib/audit";
import { env } from "@/lib/env";

export type Role = "owner" | "seller";
export interface Actor {
  userId: string;
  email: string;
  name: string;
  merchantId: string;
  merchantName: string;
  timezone: string;
  role: Role;
}

const SESSION_DAYS = 14;
const DUMMY_HASH = "scrypt$AAAAAAAAAAAAAAAAAAAAAA$" + "A".repeat(86);

function normEmail(e: string) {
  const email = e.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new AppError("invalid_email", "Correo inválido");
  return email;
}
function checkPassword(pw: string) {
  if (pw.length < 10) throw new AppError("weak_password", "La contraseña debe tener al menos 10 caracteres");
}

export async function registerMerchant(input: { merchantName: string; name: string; email: string; password: string; timezone?: string }) {
  const email = normEmail(input.email);
  checkPassword(input.password);
  if (input.merchantName.trim().length < 2) throw new AppError("invalid_name", "Nombre del comercio requerido");
  if (input.name.trim().length < 2) throw new AppError("invalid_name", "Tu nombre es requerido");
  const hash = await hashPassword(input.password);
  return tx(async (c) => {
    if (await one(c, "SELECT 1 FROM users WHERE email=$1", [email])) throw new AppError("email_taken", "Ese correo ya está registrado");
    const m = await one<{ id: string }>(c, "INSERT INTO merchants (name, timezone) VALUES ($1,$2) RETURNING id", [
      input.merchantName.trim(),
      input.timezone ?? "America/Mexico_City",
    ]);
    const u = await one<{ id: string }>(c, "INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) RETURNING id", [
      email,
      input.name.trim(),
      hash,
    ]);
    await c.query("INSERT INTO memberships (user_id, merchant_id, role) VALUES ($1,$2,'owner')", [u!.id, m!.id]);
    await audit(c, { merchantId: m!.id, actorUserId: u!.id, action: "merchant.registered", entity: "merchant", entityId: m!.id });
    return { merchantId: m!.id, userId: u!.id };
  });
}

/** El propietario agrega un vendedor (o copropietario) a su comercio. */
export async function addMember(actor: Actor, input: { name: string; email: string; password: string; role: Role }) {
  requireRole(actor, "owner");
  const email = normEmail(input.email);
  checkPassword(input.password);
  if (input.role !== "owner" && input.role !== "seller") throw new AppError("invalid_role", "Rol inválido");
  const hash = await hashPassword(input.password);
  return tx(async (c) => {
    if (await one(c, "SELECT 1 FROM users WHERE email=$1", [email])) throw new AppError("email_taken", "Ese correo ya tiene cuenta");
    const u = await one<{ id: string }>(c, "INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) RETURNING id", [
      email,
      input.name.trim(),
      hash,
    ]);
    await c.query("INSERT INTO memberships (user_id, merchant_id, role) VALUES ($1,$2,$3)", [u!.id, actor.merchantId, input.role]);
    await audit(c, {
      merchantId: actor.merchantId,
      actorUserId: actor.userId,
      action: "member.added",
      entity: "user",
      entityId: u!.id,
      data: { role: input.role },
    });
    return u!.id;
  });
}

/** Límite de intentos fallidos por ventana: por correo (fuerza bruta dirigida) y por IP (rociado). */
export const LOGIN_WINDOW_MINUTES = 15;
export const MAX_FAILURES_PER_EMAIL = 5;
export const MAX_FAILURES_PER_IP = 30;

async function failuresSince(db: Db, key: string): Promise<number> {
  const r = await one<{ n: string }>(db, "SELECT count(*) n FROM login_failures WHERE key=$1 AND at > now() - $2::interval", [key, `${LOGIN_WINDOW_MINUTES} minutes`]);
  return Number(r?.n ?? 0);
}

export async function login(db: Db, emailIn: string, password: string, ip?: string | null): Promise<string> {
  const email = emailIn.trim().toLowerCase();
  const emailKey = `email:${email}`;
  const ipKey = ip ? `ip:${ip}` : null;
  // El bloqueo se evalúa antes de verificar la contraseña y no depende de que el correo exista.
  if ((await failuresSince(db, emailKey)) >= MAX_FAILURES_PER_EMAIL || (ipKey && (await failuresSince(db, ipKey)) >= MAX_FAILURES_PER_IP))
    throw new AppError("too_many_attempts", `Demasiados intentos fallidos. Espera ${LOGIN_WINDOW_MINUTES} minutos e intenta de nuevo.`, 429);
  const u = await one<{ id: string; password_hash: string | null }>(db, "SELECT id, password_hash FROM users WHERE email=$1", [email]);
  const ok = await verifyPassword(password, u?.password_hash ?? DUMMY_HASH);
  if (!u || !ok) {
    await db.query("INSERT INTO login_failures (key) VALUES ($1)" + (ipKey ? ", ($2)" : ""), ipKey ? [emailKey, ipKey] : [emailKey]);
    await db.query("DELETE FROM login_failures WHERE at < now() - interval '1 day'");
    throw new AppError("bad_credentials", "Correo o contraseña incorrectos", 401);
  }
  // Solo tras una contraseña correcta se informa que el acceso fue dado de baja.
  const active = await one(db, "SELECT 1 FROM memberships WHERE user_id=$1 AND disabled_at IS NULL", [u.id]);
  if (!active) throw new AppError("member_disabled", "Tu acceso fue dado de baja. Pide al propietario del comercio que lo reactive.", 403);
  await db.query("DELETE FROM login_failures WHERE key=$1", [emailKey]);
  const token = opaqueToken(32);
  await db.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1,$2, now() + $3::interval)", [
    sha256(token),
    u.id,
    `${SESSION_DAYS} days`,
  ]);
  return token;
}

export async function logout(db: Db, token: string) {
  await db.query("DELETE FROM sessions WHERE token_hash=$1", [sha256(token)]);
}

/** Resuelve el actor desde el token de sesión. En el piloto un usuario pertenece a un comercio. */
export async function actorFromToken(db: Db, token: string | undefined): Promise<Actor | null> {
  if (!token) return null;
  const r = await one<any>(
    db,
    `SELECT u.id user_id, u.email, u.name, m.merchant_id, m.role, me.name merchant_name, me.timezone
       FROM sessions s JOIN users u ON u.id=s.user_id
       JOIN memberships m ON m.user_id=u.id AND m.disabled_at IS NULL JOIN merchants me ON me.id=m.merchant_id
      WHERE s.token_hash=$1 AND s.expires_at > now()
      ORDER BY m.created_at LIMIT 1`,
    [sha256(token)],
  );
  if (!r) return null;
  return { userId: r.user_id, email: r.email, name: r.name, merchantId: r.merchant_id, merchantName: r.merchant_name, timezone: r.timezone, role: r.role };
}

/**
 * Baja o reactivación de un integrante (solo propietario). La baja cierra de inmediato todas sus sesiones.
 * El comercio nunca se queda sin un propietario activo; nadie se da de baja a sí mismo.
 */
export async function setMemberDisabled(actor: Actor, userId: string, disabled: boolean) {
  requireRole(actor, "owner");
  if (disabled && userId === actor.userId) throw new AppError("self_disable", "No puedes darte de baja a ti mismo", 409);
  if (!/^[0-9a-f-]{36}$/i.test(userId)) throw notFound("Usuario");
  return tx(async (c) => {
    // Serializa cambios de membresía del comercio para que dos bajas simultáneas no dejen cero propietarios.
    await c.query("SELECT id FROM merchants WHERE id=$1 FOR UPDATE", [actor.merchantId]);
    // Quien actúa debe seguir siendo propietario activo al momento de aplicar el cambio.
    const self = await one(c, "SELECT 1 FROM memberships WHERE user_id=$1 AND merchant_id=$2 AND role='owner' AND disabled_at IS NULL", [actor.userId, actor.merchantId]);
    if (!self) throw forbidden();
    const m = await one<{ role: Role; disabled_at: Date | null }>(c, "SELECT role, disabled_at FROM memberships WHERE user_id=$1 AND merchant_id=$2", [userId, actor.merchantId]);
    if (!m) throw notFound("Usuario");
    if (Boolean(m.disabled_at) === disabled) return;
    if (disabled && m.role === "owner") {
      const owners = await one<{ n: string }>(c, "SELECT count(*) n FROM memberships WHERE merchant_id=$1 AND role='owner' AND disabled_at IS NULL", [actor.merchantId]);
      if (Number(owners!.n) <= 1) throw new AppError("last_owner", "El comercio debe conservar al menos un propietario activo", 409);
    }
    await c.query("UPDATE memberships SET disabled_at=$3 WHERE user_id=$1 AND merchant_id=$2", [userId, actor.merchantId, disabled ? new Date() : null]);
    if (disabled) {
      await c.query("DELETE FROM sessions WHERE user_id=$1", [userId]);
      // Un enlace pendiente no debe revivir al reactivar: se invalida con la baja.
      await c.query("UPDATE access_links SET expires_at=LEAST(expires_at, now()) WHERE user_id=$1 AND used_at IS NULL", [userId]);
    }
    await audit(c, { merchantId: actor.merchantId, actorUserId: actor.userId, action: disabled ? "member.disabled" : "member.enabled", entity: "user", entityId: userId });
  });
}

/** Cambio de contraseña propia. Cierra todas las demás sesiones del usuario y conserva la actual. */
export async function changePassword(actor: Actor, currentToken: string, current: string, next: string) {
  checkPassword(next);
  if (current === next) throw new AppError("same_password", "La nueva contraseña debe ser distinta a la actual");
  const u = await one<{ password_hash: string | null }>(pool(), "SELECT password_hash FROM users WHERE id=$1", [actor.userId]);
  if (!u?.password_hash || !(await verifyPassword(current, u.password_hash))) throw new AppError("bad_current_password", "La contraseña actual no es correcta", 401);
  const hash = await hashPassword(next);
  await tx(async (c) => {
    await c.query("UPDATE users SET password_hash=$2 WHERE id=$1", [actor.userId, hash]);
    const closed = await c.query("DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2", [actor.userId, sha256(currentToken)]);
    await audit(c, { merchantId: actor.merchantId, actorUserId: actor.userId, action: "user.password_changed", entity: "user", entityId: actor.userId, data: { sessionsClosed: closed.rowCount } });
  });
}

export function requireRole(actor: Actor, role: Role) {
  if (role === "owner" && actor.role !== "owner") throw forbidden();
}

export async function listMembers(db: Db, actor: Actor) {
  return q(
    db,
    "SELECT u.id, u.name, u.email, m.role, m.disabled_at, (u.password_hash IS NULL) invite_pending FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.merchant_id=$1 ORDER BY m.disabled_at IS NOT NULL, m.created_at",
    [actor.merchantId],
  );
}

// ── Enlaces de acceso de un solo uso ────────────────────────────────────────────────────────────

export const INVITE_HOURS = 72;
export const RESET_HOURS = 24;
export type AccessPurpose = "invite" | "reset";

const accessUrl = (token: string) => `${env.appUrl}/acceso/${token}`;

/** Emite un enlace nuevo e invalida cualquier otro sin usar del mismo usuario. Devuelve la URL (el token no se guarda). */
async function issueLink(c: Db, x: { userId: string; merchantId: string; purpose: AccessPurpose; createdBy: string | null }) {
  await c.query("UPDATE access_links SET expires_at=LEAST(expires_at, now()) WHERE user_id=$1 AND used_at IS NULL", [x.userId]);
  const token = opaqueToken(32);
  const hours = x.purpose === "invite" ? INVITE_HOURS : RESET_HOURS;
  await c.query("INSERT INTO access_links (token_hash, user_id, merchant_id, purpose, created_by, expires_at) VALUES ($1,$2,$3,$4,$5, now() + $6::interval)", [
    sha256(token),
    x.userId,
    x.merchantId,
    x.purpose,
    x.createdBy,
    `${hours} hours`,
  ]);
  return accessUrl(token);
}

/** El propietario invita a un integrante: se crea sin contraseña y recibe un enlace para definirla. */
export async function inviteMember(actor: Actor, input: { name: string; email: string; role: Role }) {
  requireRole(actor, "owner");
  const email = normEmail(input.email);
  if (input.name.trim().length < 2) throw new AppError("invalid_name", "Escribe el nombre del integrante");
  if (input.role !== "owner" && input.role !== "seller") throw new AppError("invalid_role", "Rol inválido");
  return tx(async (c) => {
    if (await one(c, "SELECT 1 FROM users WHERE email=$1", [email])) throw new AppError("email_taken", "Ese correo ya tiene cuenta");
    const u = await one<{ id: string }>(c, "INSERT INTO users (email, name, password_hash) VALUES ($1,$2,NULL) RETURNING id", [email, input.name.trim()]);
    await c.query("INSERT INTO memberships (user_id, merchant_id, role) VALUES ($1,$2,$3)", [u!.id, actor.merchantId, input.role]);
    const url = await issueLink(c, { userId: u!.id, merchantId: actor.merchantId, purpose: "invite", createdBy: actor.userId });
    await audit(c, { merchantId: actor.merchantId, actorUserId: actor.userId, action: "member.invited", entity: "user", entityId: u!.id, data: { role: input.role } });
    return { userId: u!.id, url };
  });
}

/**
 * El propietario genera un enlace para que otro integrante activo defina una contraseña nueva
 * (olvido o sospecha). Si el integrante aún no canjeó su invitación, se reemite como invitación.
 */
export async function issueAccessLink(actor: Actor, userId: string) {
  requireRole(actor, "owner");
  if (!/^[0-9a-f-]{36}$/i.test(userId)) throw notFound("Usuario");
  if (userId === actor.userId) throw new AppError("self_link", "Para tu propia cuenta usa «Mi contraseña»", 409);
  return tx(async (c) => {
    const m = await one<{ disabled_at: Date | null; password_hash: string | null }>(
      c,
      "SELECT m.disabled_at, u.password_hash FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.user_id=$1 AND m.merchant_id=$2 FOR UPDATE OF m",
      [userId, actor.merchantId],
    );
    if (!m) throw notFound("Usuario");
    if (m.disabled_at) throw new AppError("member_disabled", "Reactiva al integrante antes de generar su enlace", 409);
    const purpose: AccessPurpose = m.password_hash ? "reset" : "invite";
    const url = await issueLink(c, { userId, merchantId: actor.merchantId, purpose, createdBy: actor.userId });
    await audit(c, { merchantId: actor.merchantId, actorUserId: actor.userId, action: "access_link.issued", entity: "user", entityId: userId, data: { purpose } });
    return { url, purpose };
  });
}

/** Procedimiento del operador (propietario único que olvidó su contraseña). */
export async function operatorResetLink(emailIn: string) {
  const email = normEmail(emailIn);
  return tx(async (c) => {
    const u = await one<{ id: string; merchant_id: string; disabled_at: Date | null; password_hash: string | null }>(
      c,
      "SELECT u.id, m.merchant_id, m.disabled_at, u.password_hash FROM users u JOIN memberships m ON m.user_id=u.id WHERE u.email=$1 ORDER BY m.created_at LIMIT 1",
      [email],
    );
    if (!u) throw notFound("Usuario");
    if (u.disabled_at) throw new AppError("member_disabled", "El usuario está dado de baja en su comercio", 409);
    const purpose: AccessPurpose = u.password_hash ? "reset" : "invite";
    const url = await issueLink(c, { userId: u.id, merchantId: u.merchant_id, purpose, createdBy: null });
    await audit(c, { merchantId: u.merchant_id, actor: "system", action: "access_link.issued", entity: "user", entityId: u.id, data: { purpose, by: "operator" } });
    return url;
  });
}

const LINK_SELECT = `
  SELECT l.token_hash, l.user_id, l.merchant_id, l.purpose, l.expires_at, l.used_at,
         u.name, u.email, me.name merchant_name, m.disabled_at
    FROM access_links l JOIN users u ON u.id=l.user_id
    JOIN memberships m ON m.user_id=l.user_id AND m.merchant_id=l.merchant_id
    JOIN merchants me ON me.id=l.merchant_id
   WHERE l.token_hash=$1`;

function linkUsable(l: { expires_at: Date; used_at: Date | null; disabled_at: Date | null } | undefined) {
  return !!l && !l.used_at && !l.disabled_at && new Date(l.expires_at).getTime() > Date.now();
}

/** Datos públicos mínimos para la página del enlace; null si no es válido (mismo resultado para cualquier causa). */
export async function accessLinkInfo(db: Db, token: string) {
  if (!token || token.length > 100) return null;
  const l = await one<any>(db, LINK_SELECT, [sha256(token)]);
  if (!linkUsable(l)) return null;
  return { purpose: l.purpose as AccessPurpose, name: l.name as string, email: l.email as string, merchantName: l.merchant_name as string };
}

/**
 * Canje del enlace: define la contraseña, marca el enlace como usado, cierra sesiones previas,
 * limpia el bloqueo por intentos e inicia sesión. Dos canjes simultáneos: solo uno gana.
 */
export async function redeemAccessLink(token: string, password: string): Promise<string> {
  checkPassword(password);
  const hash = await hashPassword(password);
  return tx(async (c) => {
    const l = await one<any>(c, LINK_SELECT + " FOR UPDATE OF l", [sha256(token ?? "")]);
    if (!linkUsable(l)) throw new AppError("link_invalid", "Este enlace ya no es válido. Pide uno nuevo al propietario del comercio.", 410);
    await c.query("UPDATE access_links SET used_at=now() WHERE token_hash=$1", [l.token_hash]);
    await c.query("UPDATE users SET password_hash=$2 WHERE id=$1", [l.user_id, hash]);
    await c.query("DELETE FROM sessions WHERE user_id=$1", [l.user_id]);
    await c.query("DELETE FROM login_failures WHERE key=$1", [`email:${l.email}`]);
    await audit(c, { merchantId: l.merchant_id, actorUserId: l.user_id, action: "access_link.redeemed", entity: "user", entityId: l.user_id, data: { purpose: l.purpose } });
    const session = opaqueToken(32);
    await c.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1,$2, now() + $3::interval)", [sha256(session), l.user_id, `${SESSION_DAYS} days`]);
    return session;
  });
}
