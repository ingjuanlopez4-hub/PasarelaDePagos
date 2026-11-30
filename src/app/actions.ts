"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { pool } from "@/lib/db";
import { AppError } from "@/lib/errors";
import { MoneyError, parsePesos, parsePercent } from "@/lib/money";
import { requireActor, setSessionCookie, clearSessionCookie } from "@/lib/session";
import { cookies, headers } from "next/headers";
import { login, logout, registerMerchant, inviteMember, issueAccessLink, redeemAccessLink, setMemberDisabled, changePassword } from "@/domain/auth";
import { createSale, updateSale, adjustSale, revokeLink, setLinksPaused, type SaleInput } from "@/domain/sales";
import { startOnboarding, syncAccount, getProviderAccount } from "@/domain/accounts";
import { requestRefund, cancelSale, retainCancelledFunds, resolveIncident, applyCustomerBalance } from "@/domain/refunds";

export type ActionState = { error?: string; ok?: string; data?: Record<string, unknown> } | undefined;

async function run(fn: () => Promise<ActionState | void>): Promise<ActionState> {
  try {
    return (await fn()) ?? { ok: "Listo" };
  } catch (e: any) {
    if (e?.digest?.startsWith?.("NEXT_REDIRECT")) throw e;
    if (e instanceof AppError) return { error: e.message };
    if (e instanceof MoneyError) return { error: e.message };
    console.error(e);
    return { error: "Ocurrió un error inesperado. Intenta de nuevo." };
  }
}

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();

/**
 * IP del cliente para el límite de intentos. Detrás del proxy (Caddy) se toma la última entrada de
 * X-Forwarded-For, que agrega el propio proxy; las entradas previas las controla el cliente.
 */
async function clientIp(): Promise<string | null> {
  const h = await headers();
  const xff = h.get("x-forwarded-for");
  if (xff) return xff.split(",").map((x) => x.trim()).filter(Boolean).pop() ?? null;
  return h.get("x-real-ip");
}

export async function loginAction(_: ActionState, f: FormData): Promise<ActionState> {
  const r = await run(async () => {
    const token = await login(pool(), str(f, "email"), String(f.get("password") ?? ""), await clientIp());
    await setSessionCookie(token);
  });
  if (r?.error) return r;
  redirect("/app");
}

export async function registerAction(_: ActionState, f: FormData): Promise<ActionState> {
  const r = await run(async () => {
    await registerMerchant({ merchantName: str(f, "merchantName"), name: str(f, "name"), email: str(f, "email"), password: String(f.get("password") ?? "") });
    await setSessionCookie(await login(pool(), str(f, "email"), String(f.get("password") ?? ""), await clientIp()));
  });
  if (r?.error) return r;
  redirect("/app/cuenta");
}

export async function logoutAction() {
  const t = (await cookies()).get("sid")?.value;
  if (t) await logout(pool(), t);
  await clearSessionCookie();
  redirect("/login");
}

function parseSale(f: FormData): SaleInput {
  const mode = str(f, "mode") === "layaway" ? "layaway" : "full";
  const input: SaleInput = { concept: str(f, "concept"), totalCents: parsePesos(str(f, "total")), mode };
  if (mode === "layaway") {
    input.depositType = str(f, "depositType") === "amount" ? "amount" : "percent";
    input.depositValue = input.depositType === "amount" ? parsePesos(str(f, "depositValue")) : parsePercent(str(f, "depositValue"));
    input.minInstallmentCents = parsePesos(str(f, "minInstallment"));
    input.dueDate = str(f, "dueDate") || null;
  }
  return input;
}

export async function createSaleAction(_: ActionState, f: FormData): Promise<ActionState> {
  let id = "";
  const r = await run(async () => {
    const actor = await requireActor();
    id = (await createSale(actor, parseSale(f))).id;
  });
  if (r?.error) return r;
  redirect(`/app/ventas/${id}?nueva=1`);
}

export async function updateSaleAction(_: ActionState, f: FormData): Promise<ActionState> {
  const id = str(f, "saleId");
  const r = await run(async () => updateSale(await requireActor(), id, parseSale(f)));
  if (r?.error) return r;
  redirect(`/app/ventas/${id}`);
}

export async function adjustSaleAction(_: ActionState, f: FormData): Promise<ActionState> {
  const id = str(f, "saleId");
  return run(async () => {
    await adjustSale(await requireActor(), id, {
      reason: str(f, "reason"),
      newTotalCents: str(f, "newTotal") ? parsePesos(str(f, "newTotal")) : undefined,
      newMinInstallmentCents: str(f, "newMin") ? parsePesos(str(f, "newMin")) : undefined,
      newDueDate: f.has("newDueDate") ? str(f, "newDueDate") || null : undefined,
    });
    revalidatePath(`/app/ventas/${id}`);
    return { ok: "Ajuste registrado" };
  });
}

export async function revokeLinkAction(_: ActionState, f: FormData): Promise<ActionState> {
  const id = str(f, "saleId");
  return run(async () => {
    await revokeLink(await requireActor(), id, str(f, "reissue") === "1");
    revalidatePath(`/app/ventas/${id}`);
    return { ok: str(f, "reissue") === "1" ? "Se generó un enlace nuevo; el anterior ya no funciona" : "Enlace desactivado" };
  });
}

export async function cancelSaleAction(_: ActionState, f: FormData): Promise<ActionState> {
  const id = str(f, "saleId");
  return run(async () => {
    await cancelSale(await requireActor(), id, str(f, "reason"));
    revalidatePath(`/app/ventas/${id}`);
    return { ok: "Venta cancelada" };
  });
}

export async function retainFundsAction(_: ActionState, f: FormData): Promise<ActionState> {
  const id = str(f, "saleId");
  return run(async () => {
    await retainCancelledFunds(await requireActor(), id, str(f, "note"));
    revalidatePath(`/app/ventas/${id}`);
    return { ok: "Destino registrado" };
  });
}

export async function refundAction(_: ActionState, f: FormData): Promise<ActionState> {
  const id = str(f, "saleId");
  return run(async () => {
    const r = await requestRefund(await requireActor(), {
      saleId: id,
      movementId: str(f, "movementId"),
      amountCents: parsePesos(str(f, "amount")),
      reason: str(f, "reason"),
      reducesPrice: str(f, "reducesPrice") === "1",
      idempotencyKey: str(f, "idempotencyKey"),
    });
    revalidatePath(`/app/ventas/${id}`);
    return { ok: r.status === "succeeded" ? "Devolución realizada" : r.status === "pending" ? "Devolución en proceso con la pasarela" : "La devolución falló" };
  });
}

export async function onboardingAction(): Promise<void> {
  const actor = await requireActor();
  let url = "";
  const r = await run(async () => {
    url = await startOnboarding(actor);
  });
  if (r?.error) redirect(`/app/cuenta?error=${encodeURIComponent(r.error)}`);
  redirect(url);
}

export async function refreshAccountAction(): Promise<void> {
  const actor = await requireActor();
  const acct = await getProviderAccount(pool(), actor.merchantId);
  if (acct) await syncAccount(pool(), acct.provider, acct.external_account_id).catch(() => {});
  revalidatePath("/app/cuenta");
}

export async function addMemberAction(_: ActionState, f: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await requireActor();
    const name = str(f, "name");
    const r = await inviteMember(actor, { name, email: str(f, "email"), role: str(f, "role") === "owner" ? "owner" : "seller" });
    revalidatePath("/app/cuenta");
    return {
      ok: `Listo. Envía a ${name} este enlace para que defina su contraseña (vence en 72 h).`,
      data: { shareUrl: r.url, shareText: `Hola ${name}, te invito a cobrar con ${actor.merchantName}. Define tu contraseña aquí:` },
    };
  });
}

export async function issueAccessLinkAction(_: ActionState, f: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await requireActor();
    const r = await issueAccessLink(actor, str(f, "userId"));
    const name = str(f, "name");
    return {
      ok: r.purpose === "invite" ? "Nueva invitación generada (vence en 72 h); la anterior dejó de servir." : "Enlace generado (vence en 24 h). Al usarlo se cierran sus sesiones abiertas.",
      data: { shareUrl: r.url, shareText: `Hola ${name}, define tu nueva contraseña de ${actor.merchantName} aquí:` },
    };
  });
}

export async function redeemAccessLinkAction(_: ActionState, f: FormData): Promise<ActionState> {
  const r = await run(async () => {
    const pw = String(f.get("password") ?? "");
    if (pw !== String(f.get("confirm") ?? "")) throw new AppError("mismatch", "La confirmación no coincide con la contraseña");
    await setSessionCookie(await redeemAccessLink(str(f, "token"), pw));
  });
  if (r?.error) return r;
  redirect("/app");
}

export async function pauseLinksAction(_: ActionState, f: FormData): Promise<ActionState> {
  return run(async () => {
    const paused = str(f, "paused") === "1";
    await setLinksPaused(await requireActor(), paused);
    revalidatePath("/app/cuenta");
    return { ok: paused ? "Cobros pausados: ningún enlace acepta pagos" : "Cobros reanudados" };
  });
}

export async function resolveIncidentAction(_: ActionState, f: FormData): Promise<ActionState> {
  return run(async () => {
    await resolveIncident(await requireActor(), str(f, "incidentId"), str(f, "resolution"));
    revalidatePath("/app/incidencias");
    return { ok: "Incidencia resuelta" };
  });
}

export async function applyBalanceAction(_: ActionState, f: FormData): Promise<ActionState> {
  return run(async () => {
    const r = await applyCustomerBalance(await requireActor(), str(f, "saleId"));
    revalidatePath("/app/incidencias");
    return { ok: r.applied ? `Se aplicaron ${(r.applied / 100).toFixed(2)} MXN a la venta` : "Solicitud enviada a la pasarela; se reflejará al confirmarse" };
  });
}

export async function setMemberDisabledAction(_: ActionState, f: FormData): Promise<ActionState> {
  return run(async () => {
    const disabled = str(f, "disabled") === "1";
    await setMemberDisabled(await requireActor(), str(f, "userId"), disabled);
    revalidatePath("/app/cuenta");
    return { ok: disabled ? "Acceso dado de baja; sus sesiones se cerraron" : "Acceso reactivado" };
  });
}

export async function changePasswordAction(_: ActionState, f: FormData): Promise<ActionState> {
  return run(async () => {
    const next = String(f.get("next") ?? "");
    if (next !== String(f.get("confirm") ?? "")) throw new AppError("mismatch", "La confirmación no coincide con la nueva contraseña");
    const token = (await cookies()).get("sid")?.value ?? "";
    await changePassword(await requireActor(), token, String(f.get("current") ?? ""), next);
    return { ok: "Contraseña actualizada. Se cerraron tus otras sesiones." };
  });
}
