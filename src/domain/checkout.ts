import { one, q, tx, pool } from "@/lib/db";
import { env } from "@/lib/env";
import { audit } from "@/lib/audit";
import { AppError } from "@/lib/errors";
import { MoneyError } from "@/lib/money";
import { provider } from "@/provider";
import { validatePaymentAmount, type PaymentWindow } from "./rules";
import { getProviderAccount } from "./accounts";
import { lockSale, loadFinancials, windowFor, type SaleRow } from "./sales";
import { getAttempt, syncAttempt, recordPayment, type AttemptRow } from "./ledger";

const CARD_TTL_MIN = 60; // Checkout exige entre 30 min y 24 h
const SPEI_TTL_H = 72;

interface LinkRow {
  id: string;
  sale_id: string;
  merchant_id: string;
  revoked_at: Date | null;
}

async function linkByToken(token: string) {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return undefined;
  return one<LinkRow>(pool(), "SELECT id, sale_id, merchant_id, revoked_at FROM payment_links WHERE token=$1", [token]);
}

export type ClosedReason = Extract<PaymentWindow, { open: false }>["reason"];

/** Vista pública de la venta para el cliente (sin datos internos). */
export async function publicView(token: string, opts: { refresh?: boolean; attemptId?: string } = {}) {
  const link = await linkByToken(token);
  if (!link) return null;
  // Al volver de la pasarela, se consulta el estado autoritativo del proveedor (no la redirección).
  if (opts.refresh) {
    const act = await one<{ id: string }>(pool(), "SELECT id FROM payment_attempts WHERE sale_id=$1 AND status IN ('created','pending')", [link.sale_id]);
    if (act) await syncAttempt(act.id, "customer_return").catch(() => {});
  }
  await lazyExpire(link.sale_id);
  const s = (await one<SaleRow>(
    pool(),
    `SELECT s.*, t.deposit_type, t.deposit_value, t.deposit_cents, t.min_installment_cents, t.due_at, m.name merchant_name, m.timezone, m.links_paused
       FROM sales s JOIN merchants m ON m.id=s.merchant_id LEFT JOIN layaway_terms t ON t.sale_id=s.id WHERE s.id=$1`,
    [link.sale_id],
  ))!;
  const fin = await loadFinancials(pool(), s.id);
  const acct = await getProviderAccount(pool(), s.merchant_id);
  let window: PaymentWindow = windowFor(s, fin);
  if (window.open && link.revoked_at) window = { open: false, reason: "revoked" };
  else if (window.open && s.links_paused) window = { open: false, reason: "paused" };
  else if (window.open && acct?.status !== "enabled") window = { open: false, reason: "account" };
  if (link.revoked_at && !window.open && window.reason !== "paid") window = { open: false, reason: "revoked" };
  const active = await one<AttemptRow>(pool(), "SELECT * FROM payment_attempts WHERE sale_id=$1 AND status IN ('created','pending')", [s.id]);
  const receipts = await q<any>(
    pool(),
    `SELECT m.id, m.receipt_number, m.gross_cents, m.method, m.card_funding, m.occurred_at, COALESCE(fa.amount_cents,0) applied_cents
       FROM money_movements m LEFT JOIN fund_applications fa ON fa.movement_id=m.id
      WHERE m.sale_id=$1 AND m.kind='payment' ORDER BY m.occurred_at`,
    [s.id],
  );
  const returned =
    opts.attemptId && /^[0-9a-f-]{36}$/i.test(opts.attemptId)
      ? await one<{ status: string; method: string }>(pool(), "SELECT status, method FROM payment_attempts WHERE id=$1 AND sale_id=$2", [opts.attemptId, s.id])
      : undefined;
  return {
    returnedAttempt: returned ?? null,
    linkRevoked: !!link.revoked_at,
    sale: {
      folio: s.folio,
      concept: s.concept,
      mode: s.mode,
      commercialStatus: s.commercial_status,
      dueAt: s.due_at,
      depositCents: s.deposit_cents,
      minInstallmentCents: s.min_installment_cents,
      depositType: s.deposit_type,
      depositValue: s.deposit_value,
    },
    merchant: { name: s.merchant_name, timezone: s.timezone },
    fin,
    window,
    active: active
      ? { id: active.id, method: active.method, amountCents: active.amount_cents, status: active.status, checkoutUrl: active.checkout_url, bank: active.bank_instructions, failureReason: active.failure_reason, expiresAt: active.expires_at }
      : null,
    receipts,
  };
}

async function lazyExpire(saleId: string) {
  await pool().query(
    `UPDATE sales s SET commercial_status='expired', updated_at=now()
       FROM layaway_terms t, sale_balances b
      WHERE s.id=$1 AND t.sale_id=s.id AND b.sale_id=s.id AND s.commercial_status='open'
        AND t.due_at IS NOT NULL AND t.due_at < now() AND b.balance_cents > 0`,
    [saleId],
  );
}

type Decision =
  | { kind: "reuse" | "new"; attempt: AttemptRow; sale: SaleRow }
  | { kind: "replace"; attempt: AttemptRow }
  | { kind: "need_customer"; sale: SaleRow; acct: string };

/**
 * Inicia (o retoma) el cobro desde el enlace público. El servidor recalcula el importe desde la venta.
 * Dos pestañas o un doble toque con el mismo método e importe llegan al mismo intento activo.
 */
export async function startPayment(token: string, input: { method: "card" | "spei"; amountCents: number; replaceActive?: boolean }) {
  if (input.method !== "card" && input.method !== "spei") throw new AppError("invalid_method", "Método de pago inválido");
  const link = await linkByToken(token);
  if (!link) throw new AppError("link_not_found", "Enlace no válido", 404);
  const p = provider();

  for (let round = 0; round < 4; round++) {
    await lazyExpire(link.sale_id);
    const d: Decision = await tx(async (c) => {
      const l = await one<LinkRow>(c, "SELECT id, sale_id, merchant_id, revoked_at FROM payment_links WHERE id=$1", [link.id]);
      if (l!.revoked_at) throw new AppError("link_revoked", "Este enlace fue desactivado por el comercio", 410);
      const s = await lockSale(c, link.merchant_id, link.sale_id);
      if (s.links_paused) throw new AppError("links_paused", "El comercio pausó temporalmente los cobros", 423);
      const acct = await getProviderAccount(c, s.merchant_id);
      if (!acct || acct.status !== "enabled" || acct.provider !== p.name) throw new AppError("account_not_ready", "El comercio aún no puede recibir pagos", 409);
      const fin = await loadFinancials(c, s.id);
      const w = windowFor(s, fin);
      try {
        validatePaymentAmount(w, input.amountCents);
      } catch (e) {
        if (e instanceof MoneyError) throw new AppError(w.open ? "invalid_amount" : `closed_${w.reason}`, e.message, w.open ? 400 : 409);
        throw e;
      }
      const active = await one<AttemptRow>(c, "SELECT * FROM payment_attempts WHERE sale_id=$1 AND status IN ('created','pending') FOR UPDATE", [s.id]);
      if (active) {
        if (active.method === input.method && active.amount_cents === input.amountCents) return { kind: "reuse", attempt: active, sale: s };
        if (active.method === "spei" && active.status === "pending" && !input.replaceActive)
          throw new AppError("spei_pending", "Tienes una transferencia SPEI pendiente. Si aún no la hiciste, puedes cambiar de método.", 409);
        return { kind: "replace", attempt: active };
      }
      if (input.method === "spei" && !s.provider_customer_id) return { kind: "need_customer", sale: s, acct: acct.external_account_id };
      const expiresAt =
        input.method === "card"
          ? new Date(Date.now() + CARD_TTL_MIN * 60_000)
          : new Date(Math.min(Date.now() + SPEI_TTL_H * 3_600_000, s.due_at ? new Date(s.due_at).getTime() : Infinity));
      const ins = await one<{ id: string }>(
        c,
        `INSERT INTO payment_attempts (sale_id, merchant_id, link_id, method, amount_cents, idempotency_key, provider, provider_account_id, expires_at)
         VALUES ($1,$2,$3,$4,$5, 'attempt:' || gen_random_uuid(), $6,$7,$8) RETURNING id`,
        [s.id, s.merchant_id, link.id, input.method, input.amountCents, p.name, acct.external_account_id, expiresAt],
      );
      // Congela precio y condiciones tras el primer intento.
      await c.query("UPDATE sales SET frozen_at=COALESCE(frozen_at, now()) WHERE id=$1", [s.id]);
      await audit(c, { merchantId: s.merchant_id, actor: "customer", action: "attempt.created", entity: "attempt", entityId: ins!.id, data: { method: input.method, amount: input.amountCents } });
      return { kind: "new", attempt: (await getAttempt(c, ins!.id))!, sale: s };
    });

    if (d.kind === "need_customer") {
      const cid = await p.createCustomer(d.acct, { saleId: d.sale.id, name: `Venta ${d.sale.folio} · ${d.sale.concept}`.slice(0, 120) }, `customer:${d.sale.id}`);
      await pool().query("UPDATE sales SET provider_customer_id=$2 WHERE id=$1 AND provider_customer_id IS NULL", [d.sale.id, cid]);
      continue;
    }
    if (d.kind === "replace") {
      await closeActiveAttempt(d.attempt, "customer_switch");
      continue;
    }
    const ready = d.attempt.status === "created" ? await ensureProviderObject(d.attempt, d.sale) : d.attempt;
    return { attemptId: ready.id, method: ready.method, amountCents: ready.amount_cents, status: ready.status, checkoutUrl: ready.checkout_url, bank: ready.bank_instructions };
  }
  throw new AppError("conflict", "No pudimos preparar el cobro; recarga la página", 409);
}

/** Cierra un intento activo en el proveedor. Si resultó pagado, lo registra. */
export async function closeActiveAttempt(a: AttemptRow, source: string) {
  if (!a.provider_session_id && !a.provider_payment_id) {
    // Puede existir en el proveedor con la clave idempotente si se perdió la respuesta: lo materializamos primero.
    if (a.status === "created") {
      const sale = (await one<SaleRow>(pool(), "SELECT s.*, m.name merchant_name FROM sales s JOIN merchants m ON m.id=s.merchant_id WHERE s.id=$1", [a.sale_id]))!;
      try {
        a = await ensureProviderObject(a, sale);
      } catch {
        // Si el proveedor rechaza definitivamente, ensureProviderObject ya lo marcó como fallido.
        const cur = (await getAttempt(pool(), a.id))!;
        if (cur.status !== "created") return cur.status;
        throw new AppError("provider_unavailable", "No pudimos contactar a la pasarela; intenta de nuevo", 503);
      }
    }
  }
  if (a.method === "spei" && a.bank_instructions && a.bank_instructions.amountRemainingCents < a.amount_cents) {
    throw new AppError("spei_partially_funded", "Ya recibimos parte de tu transferencia; el comercio la revisará antes de abrir otro cobro.", 409);
  }
  const st = await provider(a.provider as any).closeAttempt(a.provider_account_id, { method: a.method, sessionId: a.provider_session_id, paymentId: a.provider_payment_id });
  if (st.status === "succeeded") {
    await recordPayment(a, st, source);
    return "confirmed";
  }
  const r = await pool().query("UPDATE payment_attempts SET status='expired', updated_at=now() WHERE id=$1 AND status IN ('created','pending')", [a.id]);
  if (r.rowCount) await audit(pool(), { merchantId: a.merchant_id, actor: "system", action: "attempt.closed", entity: "attempt", entityId: a.id, data: { source } });
  return "expired";
}

function isDefinitiveProviderError(e: any) {
  return e?.type === "StripeInvalidRequestError" || e?.type === "StripeCardError" || e?.code === "account_charges_disabled" || e?.type === "StripePermissionError";
}

/**
 * Crea el objeto en el proveedor con la clave idempotente del intento. Si la respuesta se pierde,
 * el siguiente llamado reutiliza la misma clave y obtiene el mismo objeto: nunca se duplica el cobro.
 */
async function ensureProviderObject(a: AttemptRow, s: Pick<SaleRow, "id" | "folio" | "concept" | "merchant_name" | "provider_customer_id">): Promise<AttemptRow> {
  const p = provider(a.provider as any);
  const description = `${s.merchant_name} · Venta ${s.folio}: ${s.concept}`.slice(0, 200);
  try {
    if (a.method === "card") {
      const token = (await one<{ token: string }>(pool(), "SELECT token FROM payment_links WHERE id=$1", [a.link_id]))?.token;
      const back = `${env.appUrl}/p/${token}`;
      const res = await p.createCardCheckout(
        a.provider_account_id,
        { attemptId: a.id, saleId: a.sale_id, amountCents: a.amount_cents, description, successUrl: `${back}?retorno=exito&intento=${a.id}`, cancelUrl: `${back}?retorno=cancelado&intento=${a.id}`, expiresAt: new Date(a.expires_at) },
        a.idempotency_key,
      );
      await pool().query("UPDATE payment_attempts SET status='pending', provider_session_id=$2, checkout_url=$3, updated_at=now() WHERE id=$1 AND status='created'", [a.id, res.sessionId, res.url]);
    } else {
      const customerId = s.provider_customer_id ?? (await one<{ c: string }>(pool(), "SELECT provider_customer_id c FROM sales WHERE id=$1", [a.sale_id]))?.c;
      if (!customerId) throw new Error("Venta sin cliente del proveedor");
      const res = await p.createBankTransfer(a.provider_account_id, { attemptId: a.id, saleId: a.sale_id, customerId, amountCents: a.amount_cents, description }, a.idempotency_key);
      res.instructions.beneficiary ||= s.merchant_name;
      await pool().query("UPDATE payment_attempts SET status='pending', provider_payment_id=$2, bank_instructions=$3, updated_at=now() WHERE id=$1 AND status='created'", [
        a.id,
        res.paymentId,
        JSON.stringify(res.instructions),
      ]);
    }
  } catch (e: any) {
    if (isDefinitiveProviderError(e)) {
      await pool().query("UPDATE payment_attempts SET status='failed', failure_reason=$2, updated_at=now() WHERE id=$1 AND status='created'", [a.id, String(e.message).slice(0, 300)]);
      await audit(pool(), { merchantId: a.merchant_id, actor: "provider", action: "attempt.rejected", entity: "attempt", entityId: a.id, data: { error: e.message } });
      throw new AppError("provider_rejected", "La pasarela rechazó el cobro. Intenta de nuevo o contacta al comercio.", 502);
    }
    await audit(pool(), { merchantId: a.merchant_id, actor: "system", action: "attempt.provider_unavailable", entity: "attempt", entityId: a.id, data: { error: String(e?.message ?? e) } });
    throw new AppError("provider_unavailable", "No pudimos contactar a la pasarela; intenta de nuevo", 503);
  }
  const fresh = (await getAttempt(pool(), a.id))!;
  // Con SPEI, un saldo previo del cliente pudo cubrir el pago de inmediato.
  if (fresh.method === "spei") await syncAttempt(fresh.id, "create").catch(() => {});
  return (await getAttempt(pool(), a.id))!;
}

/** Materializa en el proveedor un intento creado internamente (p. ej. aplicar saldo del cliente). */
export async function ensureProviderObjectPublic(attemptId: string) {
  const a = await getAttempt(pool(), attemptId);
  if (!a) throw new AppError("not_found", "Intento no encontrado", 404);
  if (a.status !== "created") return a;
  const s = (await one<SaleRow>(pool(), "SELECT s.*, m.name merchant_name FROM sales s JOIN merchants m ON m.id=s.merchant_id WHERE s.id=$1", [a.sale_id]))!;
  return ensureProviderObject(a, s);
}
