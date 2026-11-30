import { q, one, tx, type Db } from "@/lib/db";
import { hashPassword, verifyPassword, opaqueToken, sha256 } from "@/lib/crypto";
import { AppError, forbidden } from "@/lib/errors";
import { audit } from "@/lib/audit";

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

export async function login(db: Db, emailIn: string, password: string): Promise<string> {
  const email = emailIn.trim().toLowerCase();
  const u = await one<{ id: string; password_hash: string }>(db, "SELECT id, password_hash FROM users WHERE email=$1", [email]);
  const ok = await verifyPassword(password, u?.password_hash ?? DUMMY_HASH);
  if (!u || !ok) throw new AppError("bad_credentials", "Correo o contraseña incorrectos", 401);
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
       JOIN memberships m ON m.user_id=u.id JOIN merchants me ON me.id=m.merchant_id
      WHERE s.token_hash=$1 AND s.expires_at > now()
      ORDER BY m.created_at LIMIT 1`,
    [sha256(token)],
  );
  if (!r) return null;
  return { userId: r.user_id, email: r.email, name: r.name, merchantId: r.merchant_id, merchantName: r.merchant_name, timezone: r.timezone, role: r.role };
}

export function requireRole(actor: Actor, role: Role) {
  if (role === "owner" && actor.role !== "owner") throw forbidden();
}

export async function listMembers(db: Db, actor: Actor) {
  return q(
    db,
    "SELECT u.id, u.name, u.email, m.role FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.merchant_id=$1 ORDER BY m.created_at",
    [actor.merchantId],
  );
}
