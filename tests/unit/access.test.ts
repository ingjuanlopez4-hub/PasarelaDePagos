import { makeMerchant } from "../helpers";
import { describe, it, expect, afterAll } from "vitest";
import { pool, one, closePool } from "@/lib/db";
import {
  login,
  actorFromToken,
  addMember,
  setMemberDisabled,
  changePassword,
  listMembers,
  MAX_FAILURES_PER_EMAIL,
  MAX_FAILURES_PER_IP,
} from "@/domain/auth";
import { createSale } from "@/domain/sales";
import { merchantAuditLog } from "@/domain/reports";

afterAll(async () => {
  await closePool();
});

let n = 0;
const email = (p: string) => `${p}-${Date.now().toString(36)}${n++}@test.local`;
const PW = "contraseña-segura-9";

describe("Control de acceso · límite de intentos de inicio de sesión", () => {
  it(`bloquea el correo tras ${MAX_FAILURES_PER_EMAIL} fallos, aun con la contraseña correcta, y no revela si el correo existe`, async () => {
    const m = await makeMerchant("Acceso Bloqueo");
    const e = email("vend");
    await addMember(m.owner, { name: "Vend", email: e, password: PW, role: "seller" });
    for (let i = 0; i < MAX_FAILURES_PER_EMAIL; i++) await expect(login(pool(), e, "incorrecta-123")).rejects.toMatchObject({ code: "bad_credentials" });
    await expect(login(pool(), e, PW)).rejects.toMatchObject({ code: "too_many_attempts", status: 429 });
    // Un correo inexistente se comporta igual: mismo error y mismo bloqueo.
    const ghost = email("nadie");
    for (let i = 0; i < MAX_FAILURES_PER_EMAIL; i++) await expect(login(pool(), ghost, "x-123456789")).rejects.toMatchObject({ code: "bad_credentials" });
    await expect(login(pool(), ghost, "x-123456789")).rejects.toMatchObject({ code: "too_many_attempts" });
    // Pasada la ventana, vuelve a entrar.
    await pool().query("UPDATE login_failures SET at = now() - interval '16 minutes' WHERE key=$1", [`email:${e}`]);
    expect(await actorFromToken(pool(), await login(pool(), e, PW))).toMatchObject({ email: e });
  });

  it("un acceso correcto limpia los fallos previos del correo", async () => {
    const m = await makeMerchant("Acceso Limpia");
    const e = email("vend");
    await addMember(m.owner, { name: "Vend", email: e, password: PW, role: "seller" });
    for (let i = 0; i < MAX_FAILURES_PER_EMAIL - 1; i++) await login(pool(), e, "mala-clave-1").catch(() => {});
    await login(pool(), e, PW);
    const r = await one<{ n: string }>(pool(), "SELECT count(*) n FROM login_failures WHERE key=$1", [`email:${e}`]);
    expect(Number(r!.n)).toBe(0);
    await login(pool(), e, "mala-clave-1").catch(() => {});
    await login(pool(), e, PW); // un fallo aislado no bloquea
  });

  it(`bloquea una IP que rocía contraseñas sobre muchos correos (${MAX_FAILURES_PER_IP} fallos)`, async () => {
    const ip = `203.0.113.${(Date.now() % 250) + 1}`;
    await pool().query("DELETE FROM login_failures WHERE key=$1", [`ip:${ip}`]);
    for (let i = 0; i < MAX_FAILURES_PER_IP; i++) await expect(login(pool(), email("rocio"), "clave-123456", ip)).rejects.toMatchObject({ code: "bad_credentials" });
    const m = await makeMerchant("Acceso IP");
    await expect(login(pool(), m.owner.email, "contraseña-segura-1", ip)).rejects.toMatchObject({ code: "too_many_attempts" });
    // Desde otra IP el mismo usuario entra.
    await expect(login(pool(), m.owner.email, "contraseña-segura-1", "198.51.100.7")).resolves.toBeTypeOf("string");
  });
});

describe("Control de acceso · baja de integrantes", () => {
  it("la baja cierra de inmediato las sesiones del vendedor, impide volver a entrar y conserva sus ventas; la reactivación devuelve el acceso", async () => {
    const m = await makeMerchant("Acceso Baja");
    const e = email("vend");
    const uid = await addMember(m.owner, { name: "Vendedor Saliente", email: e, password: PW, role: "seller" });
    const token = await login(pool(), e, PW);
    const seller = (await actorFromToken(pool(), token))!;
    const sale = await createSale(seller, { concept: "Mesa de centro", totalCents: 150000, mode: "full" });

    await setMemberDisabled(m.owner, uid, true);
    expect(await actorFromToken(pool(), token)).toBeNull();
    await expect(login(pool(), e, PW)).rejects.toMatchObject({ code: "member_disabled", status: 403 });
    // Contraseña incorrecta de un usuario dado de baja: mismo error genérico (no revela la baja).
    await expect(login(pool(), e, "incorrecta-123")).rejects.toMatchObject({ code: "bad_credentials" });
    const kept = await one(pool(), "SELECT id FROM sales WHERE id=$1 AND created_by=$2", [sale.id, uid]);
    expect(kept).toBeTruthy();
    const members = await listMembers(pool(), m.owner);
    expect(members.find((x: any) => x.id === uid)?.disabled_at).toBeTruthy();

    await setMemberDisabled(m.owner, uid, false);
    expect(await actorFromToken(pool(), await login(pool(), e, PW))).toMatchObject({ userId: uid, role: "seller" });

    const log = await merchantAuditLog(m.owner);
    const actions = log.rows.map((r) => r.action);
    expect(actions).toContain("member.disabled");
    expect(actions).toContain("member.enabled");
  });

  it("solo el propietario da de baja; nadie se da de baja a sí mismo; siempre queda un propietario activo; no alcanza usuarios de otro comercio", async () => {
    const m = await makeMerchant("Acceso Reglas");
    const other = await makeMerchant("Acceso Ajeno");
    await expect(setMemberDisabled(m.seller, m.owner.userId, true)).rejects.toMatchObject({ code: "forbidden" });
    await expect(setMemberDisabled(m.owner, m.owner.userId, true)).rejects.toMatchObject({ code: "self_disable" });
    await expect(setMemberDisabled(m.owner, other.seller.userId, true)).rejects.toMatchObject({ code: "not_found" });
    await expect(setMemberDisabled(m.owner, "no-es-un-uuid", true)).rejects.toMatchObject({ code: "not_found" });
    expect(await actorFromToken(pool(), await login(pool(), other.seller.email, "contraseña-segura-2"))).not.toBeNull();

    // Copropietaria: se puede dar de baja a una, pero no a la última.
    const e2 = email("copro");
    const co = await addMember(m.owner, { name: "Copropietaria", email: e2, password: PW, role: "owner" });
    const coActor = (await actorFromToken(pool(), await login(pool(), e2, PW)))!;
    await setMemberDisabled(coActor, m.owner.userId, true);
    await expect(setMemberDisabled(coActor, co, true)).rejects.toMatchObject({ code: "self_disable" });
    await setMemberDisabled(coActor, m.owner.userId, false);
  });

  it("dos propietarios que se dan de baja mutuamente al mismo tiempo: queda al menos uno activo", async () => {
    const m = await makeMerchant("Acceso Carrera");
    const e2 = email("copro");
    const co = await addMember(m.owner, { name: "Copropietario", email: e2, password: PW, role: "owner" });
    const coActor = (await actorFromToken(pool(), await login(pool(), e2, PW)))!;
    const r = await Promise.allSettled([setMemberDisabled(m.owner, co, true), setMemberDisabled(coActor, m.owner.userId, true)]);
    const active = await one<{ n: string }>(pool(), "SELECT count(*) n FROM memberships WHERE merchant_id=$1 AND role='owner' AND disabled_at IS NULL", [m.owner.merchantId]);
    expect(Number(active!.n)).toBe(1);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const rejected = r.find((x) => x.status === "rejected") as PromiseRejectedResult;
    // El perdedor ya fue dado de baja cuando obtiene el bloqueo: deja de ser propietario activo.
    expect(rejected.reason).toMatchObject({ code: "forbidden" });
  });
});

describe("Control de acceso · cambio de contraseña", () => {
  it("exige la contraseña actual, cierra las demás sesiones y conserva la actual", async () => {
    const m = await makeMerchant("Acceso Clave");
    const e = email("vend");
    await addMember(m.owner, { name: "Vend", email: e, password: PW, role: "seller" });
    const phone = await login(pool(), e, PW);
    const laptop = await login(pool(), e, PW);
    const actor = (await actorFromToken(pool(), phone))!;
    await expect(changePassword(actor, phone, "no-es-la-actual", "nueva-clave-segura")).rejects.toMatchObject({ code: "bad_current_password" });
    await expect(changePassword(actor, phone, PW, "corta")).rejects.toMatchObject({ code: "weak_password" });
    await expect(changePassword(actor, phone, PW, PW)).rejects.toMatchObject({ code: "same_password" });
    await changePassword(actor, phone, PW, "nueva-clave-segura");
    expect(await actorFromToken(pool(), phone)).not.toBeNull();
    expect(await actorFromToken(pool(), laptop)).toBeNull();
    await expect(login(pool(), e, PW)).rejects.toMatchObject({ code: "bad_credentials" });
    await expect(login(pool(), e, "nueva-clave-segura")).resolves.toBeTypeOf("string");
  });
});

describe("Bitácora", () => {
  it("solo el propietario la consulta, solo ve su comercio, filtra por origen, liga la venta y pagina sin repetir filas", async () => {
    const m = await makeMerchant("Bitácora Roble");
    const other = await makeMerchant("Bitácora Forja");
    await expect(merchantAuditLog(m.seller)).rejects.toMatchObject({ code: "forbidden" });
    const sale = await createSale(m.seller, { concept: "Ropero", totalCents: 900000, mode: "full" });
    await createSale(other.seller, { concept: "Reja ajena", totalCents: 300000, mode: "full" });

    const all = await merchantAuditLog(m.owner, { limit: 200 });
    expect(all.rows.every((r) => r.concept !== "Reja ajena")).toBe(true);
    const created = all.rows.find((r) => r.action === "sale.created");
    expect(created).toMatchObject({ sale_id: sale.id, concept: "Ropero", actor_name: "Vendedor Prueba" });

    const users = await merchantAuditLog(m.owner, { actor: "user" });
    expect(users.rows.length).toBeGreaterThan(0);
    expect(users.rows.every((r) => r.actor === "user")).toBe(true);

    const p1 = await merchantAuditLog(m.owner, { limit: 2 });
    expect(p1.rows).toHaveLength(2);
    expect(p1.nextBeforeId).not.toBeNull();
    const p2 = await merchantAuditLog(m.owner, { limit: 2, beforeId: p1.nextBeforeId! });
    const ids1 = new Set(p1.rows.map((r) => r.id));
    expect(p2.rows.some((r) => ids1.has(r.id))).toBe(false);
    expect(Number(p2.rows[0].id)).toBeLessThan(Number(p1.rows[1].id));
  });
});
