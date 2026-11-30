import { makeMerchant } from "../helpers";
import { describe, it, expect, afterAll } from "vitest";
import { pool, one, closePool } from "@/lib/db";
import {
  login,
  actorFromToken,
  inviteMember,
  issueAccessLink,
  accessLinkInfo,
  redeemAccessLink,
  operatorResetLink,
  setMemberDisabled,
  listMembers,
  MAX_FAILURES_PER_EMAIL,
} from "@/domain/auth";
import { merchantAuditLog } from "@/domain/reports";

afterAll(async () => {
  await closePool();
});

let n = 0;
const email = (p: string) => `${p}-${Date.now().toString(36)}${n++}@test.local`;
const tokenOf = (url: string) => url.split("/acceso/")[1]!;

describe("Enlaces de acceso · invitación", () => {
  it("el invitado no puede entrar hasta canjear; el canje define su contraseña, inicia sesión y el enlace no se reusa", async () => {
    const m = await makeMerchant("Enlaces Invita");
    const e = email("invitado");
    const { userId, url } = await inviteMember(m.owner, { name: "Lucía Invitada", email: e, role: "seller" });
    expect(url).toMatch(/\/acceso\/[A-Za-z0-9_-]{43}$/);
    const token = tokenOf(url);
    // El token no se guarda en claro.
    expect(await one(pool(), "SELECT 1 FROM access_links WHERE token_hash=$1", [token])).toBeUndefined();
    expect((await listMembers(pool(), m.owner)).find((x: any) => x.id === userId)).toMatchObject({ invite_pending: true });
    await expect(login(pool(), e, "cualquier-cosa-1")).rejects.toMatchObject({ code: "bad_credentials" });

    expect(await accessLinkInfo(pool(), token)).toEqual({ purpose: "invite", name: "Lucía Invitada", email: e, merchantName: "Enlaces Invita" });
    await expect(redeemAccessLink(token, "corta")).rejects.toMatchObject({ code: "weak_password" });
    const session = await redeemAccessLink(token, "mi-clave-propia-1");
    expect(await actorFromToken(pool(), session)).toMatchObject({ userId, role: "seller", merchantId: m.owner.merchantId });
    expect(await accessLinkInfo(pool(), token)).toBeNull();
    await expect(redeemAccessLink(token, "otra-clave-larga-2")).rejects.toMatchObject({ code: "link_invalid" });
    await expect(login(pool(), e, "mi-clave-propia-1")).resolves.toBeTypeOf("string");

    const actions = (await merchantAuditLog(m.owner)).rows.map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(["member.invited", "access_link.redeemed"]));
  });

  it("solo el propietario invita; correo repetido se rechaza", async () => {
    const m = await makeMerchant("Enlaces Permisos");
    await expect(inviteMember(m.seller, { name: "Nadie", email: email("x"), role: "seller" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(inviteMember(m.owner, { name: "Repetido", email: m.seller.email, role: "seller" })).rejects.toMatchObject({ code: "email_taken" });
  });

  it("dos canjes simultáneos del mismo enlace: solo uno gana y la contraseña vigente es la del ganador", async () => {
    const m = await makeMerchant("Enlaces Carrera");
    const e = email("doble");
    const { url } = await inviteMember(m.owner, { name: "Doble Toque", email: e, role: "seller" });
    const t = tokenOf(url);
    const r = await Promise.allSettled([redeemAccessLink(t, "clave-numero-uno"), redeemAccessLink(t, "clave-numero-dos")]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect((r.find((x) => x.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "link_invalid" });
    const winner = r[0]!.status === "fulfilled" ? "clave-numero-uno" : "clave-numero-dos";
    const loser = winner === "clave-numero-uno" ? "clave-numero-dos" : "clave-numero-uno";
    await expect(login(pool(), e, winner)).resolves.toBeTypeOf("string");
    await expect(login(pool(), e, loser)).rejects.toMatchObject({ code: "bad_credentials" });
  });
});

describe("Enlaces de acceso · restablecimiento", () => {
  it("cierra las sesiones previas, limpia el bloqueo por intentos y deja la contraseña nueva", async () => {
    const m = await makeMerchant("Enlaces Olvido");
    const oldSession = await login(pool(), m.seller.email, "contraseña-segura-2");
    for (let i = 0; i < MAX_FAILURES_PER_EMAIL; i++) await login(pool(), m.seller.email, "no-me-acuerdo-1").catch(() => {});
    await expect(login(pool(), m.seller.email, "contraseña-segura-2")).rejects.toMatchObject({ code: "too_many_attempts" });

    const { url, purpose } = await issueAccessLink(m.owner, m.seller.userId);
    expect(purpose).toBe("reset");
    expect(await accessLinkInfo(pool(), tokenOf(url))).toMatchObject({ purpose: "reset" });
    await redeemAccessLink(tokenOf(url), "ya-me-acorde-3");
    expect(await actorFromToken(pool(), oldSession)).toBeNull();
    await expect(login(pool(), m.seller.email, "ya-me-acorde-3")).resolves.toBeTypeOf("string");
    await expect(login(pool(), m.seller.email, "contraseña-segura-2")).rejects.toMatchObject({ code: "bad_credentials" });
  });

  it("emitir un enlace nuevo invalida el anterior; vence a las 24 h; dar de baja lo invalida aunque se reactive", async () => {
    const m = await makeMerchant("Enlaces Vigencia");
    const first = tokenOf((await issueAccessLink(m.owner, m.seller.userId)).url);
    const second = tokenOf((await issueAccessLink(m.owner, m.seller.userId)).url);
    expect(await accessLinkInfo(pool(), first)).toBeNull();
    expect(await accessLinkInfo(pool(), second)).not.toBeNull();

    await pool().query("UPDATE access_links SET expires_at = now() - interval '1 second' WHERE user_id=$1 AND used_at IS NULL", [m.seller.userId]);
    expect(await accessLinkInfo(pool(), second)).toBeNull();
    await expect(redeemAccessLink(second, "fuera-de-tiempo-1")).rejects.toMatchObject({ code: "link_invalid" });

    const third = tokenOf((await issueAccessLink(m.owner, m.seller.userId)).url);
    await setMemberDisabled(m.owner, m.seller.userId, true);
    await expect(issueAccessLink(m.owner, m.seller.userId)).rejects.toMatchObject({ code: "member_disabled" });
    await setMemberDisabled(m.owner, m.seller.userId, false);
    expect(await accessLinkInfo(pool(), third)).toBeNull();
  });

  it("límites: vendedor no emite, nadie emite para sí mismo, no alcanza a otro comercio, token basura no revela nada", async () => {
    const m = await makeMerchant("Enlaces Límites");
    const other = await makeMerchant("Enlaces Ajeno");
    await expect(issueAccessLink(m.seller, m.owner.userId)).rejects.toMatchObject({ code: "forbidden" });
    await expect(issueAccessLink(m.owner, m.owner.userId)).rejects.toMatchObject({ code: "self_link" });
    await expect(issueAccessLink(m.owner, other.seller.userId)).rejects.toMatchObject({ code: "not_found" });
    await expect(issueAccessLink(m.owner, "x")).rejects.toMatchObject({ code: "not_found" });
    expect(await accessLinkInfo(pool(), "token-que-no-existe")).toBeNull();
    expect(await accessLinkInfo(pool(), "a".repeat(500))).toBeNull();
    await expect(redeemAccessLink("token-que-no-existe", "clave-larga-123")).rejects.toMatchObject({ code: "link_invalid" });
  });

  it("invitación pendiente: reenviarla emite otra invitación (no un restablecimiento)", async () => {
    const m = await makeMerchant("Enlaces Reenvío");
    const { userId, url } = await inviteMember(m.owner, { name: "Pendiente", email: email("pend"), role: "owner" });
    const again = await issueAccessLink(m.owner, userId);
    expect(again.purpose).toBe("invite");
    expect(await accessLinkInfo(pool(), tokenOf(url))).toBeNull();
    const s = await redeemAccessLink(tokenOf(again.url), "propietaria-nueva-1");
    expect(await actorFromToken(pool(), s)).toMatchObject({ role: "owner" });
  });

  it("procedimiento del operador para propietario único: enlace válido y registrado en bitácora como sistema", async () => {
    const m = await makeMerchant("Enlaces Operador");
    const url = await operatorResetLink(m.owner.email);
    await redeemAccessLink(tokenOf(url), "dueña-recupera-1");
    await expect(login(pool(), m.owner.email, "dueña-recupera-1")).resolves.toBeTypeOf("string");
    const owner = (await actorFromToken(pool(), await login(pool(), m.owner.email, "dueña-recupera-1")))!;
    const row = (await merchantAuditLog(owner)).rows.find((r) => r.action === "access_link.issued");
    expect(row).toMatchObject({ actor: "system", data: { purpose: "reset", by: "operator" } });
    await expect(operatorResetLink("nadie@ningun.lado")).rejects.toMatchObject({ code: "not_found" });
  });
});
