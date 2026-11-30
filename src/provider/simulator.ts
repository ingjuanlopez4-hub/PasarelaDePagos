import Stripe from "stripe";
import { randomBytes, createHash } from "node:crypto";
import { env } from "@/lib/env";
import { pool, one, q } from "@/lib/db";
import type {
  AccountState,
  BankInstructions,
  CashBalanceTx,
  PaymentProvider,
  ProviderAttemptState,
  ProviderDisputeState,
  ProviderRefundState,
  VerifiedEvent,
} from "./types";

/**
 * SIMULADOR LOCAL del proveedor. Reproduce la semántica relevante de Stripe (idempotencia,
 * eventos firmados con el mismo formato Stripe-Signature, Checkout, saldo de cliente con CLABE,
 * fondeo parcial, reembolsos, disputas) para probar la lógica local sin red.
 * Demuestra lógica local; NO sustituye la evidencia de la sandbox real del proveedor.
 */

const helper = new Stripe("sk_test_simulator_helper_only");

/** Sesión de Checkout simulada aún pagable. */
export function simSessionOpen(cs: { status: string; expires_at: number }) {
  return cs.status === "open" && cs.expires_at * 1000 >= Date.now();
}

export const SIM_CARDS: Record<string, { brand: string; funding: "credit" | "debit"; outcome: "success" | "decline" | "3ds" | "dispute"; decline?: string; label: string }> = {
  "4242424242424242": { brand: "visa", funding: "credit", outcome: "success", label: "Visa crédito · aprobada" },
  "5555555555554444": { brand: "mastercard", funding: "credit", outcome: "success", label: "Mastercard crédito · aprobada" },
  "4000056655665556": { brand: "visa", funding: "debit", outcome: "success", label: "Visa débito · aprobada" },
  "5200828282828210": { brand: "mastercard", funding: "debit", outcome: "success", label: "Mastercard débito · aprobada" },
  "4000000000000002": { brand: "visa", funding: "credit", outcome: "decline", decline: "generic_decline", label: "Rechazo genérico" },
  "4000000000009995": { brand: "visa", funding: "debit", outcome: "decline", decline: "insufficient_funds", label: "Débito · fondos insuficientes" },
  "4000002760003184": { brand: "visa", funding: "credit", outcome: "3ds", label: "Requiere autenticación 3DS" },
  "4000000000000259": { brand: "visa", funding: "credit", outcome: "dispute", label: "Aprobada y luego disputada" },
};

type Obj = Record<string, any>;
const id = (p: string) => `${p}_sim_${randomBytes(9).toString("base64url")}`;

async function get(oid: string): Promise<Obj | undefined> {
  const r = await one<{ data: Obj }>(pool(), "SELECT data FROM sim.objects WHERE id=$1", [oid]);
  return r?.data;
}
async function put(o: Obj) {
  await pool().query(
    `INSERT INTO sim.objects (id, type, account, data) VALUES ($1,$2,$3,$4)
     ON CONFLICT (id) DO UPDATE SET data=EXCLUDED.data, updated_at=now()`,
    [o.id, o.object, o.account ?? null, JSON.stringify(o)],
  );
}
async function control(): Promise<Obj> {
  return (await get("control")) ?? { id: "control", object: "control", suppress: [], fail_next_create_response: false };
}
export async function setSimControl(patch: Obj) {
  await put({ ...(await control()), ...patch, id: "control", object: "control" });
}

async function emit(type: string, account: string | null, object: Obj) {
  const ev = {
    id: id("evt"),
    object: "event",
    api_version: "2025-sim",
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    type,
    account,
    data: { object },
  };
  const ctl = await control();
  const suppressed = (ctl.suppress as string[]).includes(type);
  await pool().query("INSERT INTO sim.outbox (event, suppressed) VALUES ($1,$2)", [JSON.stringify(ev), suppressed]);
  return ev;
}

/** Ejecuta create de forma idempotente: misma clave -> mismo objeto (como Stripe). */
async function idempotent(key: string, create: () => Promise<Obj>): Promise<Obj> {
  const hit = await one<{ object_id: string }>(pool(), "SELECT object_id FROM sim.idempotency WHERE key=$1", [key]);
  if (hit) return (await get(hit.object_id))!;
  const o = await create();
  await pool().query("INSERT INTO sim.idempotency (key, object_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [key, o.id]);
  const ctl = await control();
  if (ctl.fail_next_create_response) {
    await setSimControl({ fail_next_create_response: false });
    throw Object.assign(new Error("SIM: respuesta de creación perdida (timeout de red)"), { code: "ETIMEDOUT" });
  }
  return o;
}

function feeFor(method: "card" | "spei", amount: number) {
  // Tarifas PROVISIONALES para simulación; las reales se validan contra el contrato del proveedor.
  const base = method === "card" ? Math.round(amount * 0.036) + 300 : Math.round(amount * 0.007) + 0;
  return base + Math.round(base * 0.16);
}

/**
 * CLABE de 18 dígitos: banco/plaza 646180 + 11 dígitos derivados del hash del id completo + verificador.
 * (Antes se usaban los primeros caracteres del id, casi todos constantes: solo variaban 3 dígitos y se repetían.)
 */
export function clabeFor(customerId: string) {
  const h = createHash("sha256").update(customerId).digest();
  const digits = (h.readBigUInt64BE(0) % 100_000_000_000n).toString().padStart(11, "0");
  const body = "646180" + digits;
  // Dígito verificador CLABE
  const w = [3, 7, 1];
  const sum = [...body].reduce((acc, d, i) => acc + ((Number(d) * w[i % 3]!) % 10), 0);
  return body + String((10 - (sum % 10)) % 10);
}

export class SimulatorProvider implements PaymentProvider {
  readonly name = "simulator" as const;

  async createConnectedAccount(m: { merchantId: string; name: string; email: string }, idemKey: string) {
    const a = await idempotent(idemKey, async () => {
      const o = { id: id("acct"), object: "account", account: null, business_name: m.name, metadata: { merchant_id: m.merchantId }, charges_enabled: false, details_submitted: false, sim_state: "new", requirements: ["business_profile", "external_account", "representative"] };
      await put(o);
      return o;
    });
    return { accountId: a.id as string };
  }

  async createOnboardingLink(accountId: string, returnUrl: string, refreshUrl: string) {
    const u = new URL(`${env.appUrl}/sim/onboarding/${accountId}`);
    u.searchParams.set("return_url", returnUrl);
    u.searchParams.set("refresh_url", refreshUrl);
    return u.toString();
  }

  async retrieveAccount(accountId: string): Promise<AccountState> {
    const a = await get(accountId);
    if (!a) throw new Error(`SIM: cuenta no encontrada ${accountId}`);
    const status = a.charges_enabled ? "enabled" : a.sim_state === "restricted" ? "restricted" : "pending";
    return { accountId, chargesEnabled: a.charges_enabled, detailsSubmitted: a.details_submitted, status, requirements: a.requirements };
  }

  /** Página de alta alojada del simulador: completar, dejar pendiente o restringir. */
  async simCompleteOnboarding(accountId: string, outcome: "enabled" | "pending" | "restricted") {
    const a = await get(accountId);
    if (!a) throw new Error("SIM: cuenta no encontrada");
    a.sim_state = outcome;
    a.details_submitted = true;
    a.charges_enabled = outcome === "enabled";
    a.requirements = outcome === "enabled" ? [] : outcome === "pending" ? ["verification.document (en revisión)"] : ["representative.verification (rechazada)"];
    await put(a);
    await emit("account.updated", accountId, a);
  }

  async createCustomer(accountId: string, c: { saleId: string; name: string }, idemKey: string) {
    const cu = await idempotent(idemKey, async () => {
      // Como el emisor real, una CLABE nunca se asigna a dos clientes.
      let cid = id("cus");
      while (await this.findCustomerByClabe(clabeFor(cid))) cid = id("cus");
      const o = { id: cid, object: "customer", account: accountId, name: c.name, metadata: { sale_id: c.saleId }, clabe: clabeFor(cid), cash_balance: 0, cash_txs: [] as Obj[] };
      await put(o);
      return o;
    });
    return cu.id as string;
  }

  async createCardCheckout(
    accountId: string,
    p: { attemptId: string; saleId: string; amountCents: number; description: string; successUrl: string; cancelUrl: string; expiresAt: Date },
    idemKey: string,
  ) {
    await this.assertCharges(accountId);
    const cs = await idempotent(idemKey, async () => {
      const sid = id("cs");
      const o = {
        id: sid,
        object: "checkout.session",
        account: accountId,
        amount_total: p.amountCents,
        currency: "mxn",
        description: p.description,
        status: "open",
        payment_status: "unpaid",
        payment_intent: null as string | null,
        client_reference_id: p.attemptId,
        metadata: { attempt_id: p.attemptId, sale_id: p.saleId },
        success_url: p.successUrl,
        cancel_url: p.cancelUrl,
        expires_at: Math.floor(p.expiresAt.getTime() / 1000),
        url: `${env.appUrl}/sim/checkout/${sid}`,
      };
      await put(o);
      return o;
    });
    return { sessionId: cs.id, url: cs.url, expiresAt: new Date(cs.expires_at * 1000) };
  }

  async createBankTransfer(accountId: string, p: { attemptId: string; saleId: string; customerId: string; amountCents: number; description: string }, idemKey: string) {
    await this.assertCharges(accountId);
    const pi = await idempotent(idemKey, async () => {
      const cu = await get(p.customerId);
      if (!cu || cu.account !== accountId) throw new Error("SIM: cliente no pertenece a la cuenta");
      const o = {
        id: id("pi"),
        object: "payment_intent",
        account: accountId,
        amount: p.amountCents,
        amount_received: 0,
        amount_remaining: p.amountCents,
        currency: "mxn",
        customer: p.customerId,
        method: "customer_balance",
        status: "requires_action",
        description: p.description,
        metadata: { attempt_id: p.attemptId, sale_id: p.saleId },
        reference: randomBytes(4).toString("hex").toUpperCase(),
        latest_charge: null as string | null,
        created: Math.floor(Date.now() / 1000),
      };
      await put(o);
      return o;
    });
    // Si había saldo del cliente disponible, Stripe lo aplica al confirmar.
    await this.reconcileCustomer(p.customerId);
    const fresh = (await get(pi.id))!;
    return { paymentId: pi.id, instructions: await this.instructions(fresh) };
  }

  private async instructions(pi: Obj): Promise<BankInstructions> {
    const cu = await get(pi.customer);
    const acct = await get(pi.account);
    return {
      clabe: cu!.clabe,
      bankName: "STP (sandbox)",
      reference: pi.reference,
      amountCents: pi.amount,
      amountRemainingCents: pi.amount_remaining,
      beneficiary: acct?.business_name ?? "",
    };
  }

  private async assertCharges(accountId: string) {
    const a = await get(accountId);
    if (!a?.charges_enabled) throw Object.assign(new Error("SIM: la cuenta conectada no tiene cobros habilitados"), { code: "account_charges_disabled" });
  }

  async getAttemptState(accountId: string, ref: { method: "card" | "spei"; sessionId?: string | null; paymentId?: string | null }): Promise<ProviderAttemptState> {
    let piId = ref.paymentId ?? null;
    let expired = false;
    if (ref.sessionId) {
      const cs = await get(ref.sessionId);
      if (!cs || cs.account !== accountId) throw new Error("SIM: sesión no encontrada");
      if (cs.status === "open" && cs.expires_at * 1000 < Date.now()) {
        cs.status = "expired";
        await put(cs);
        await emit("checkout.session.expired", accountId, cs);
      }
      expired = cs.status === "expired";
      piId = cs.payment_intent;
      if (!piId) return { status: expired ? "expired" : "open" };
    }
    if (!piId) return { status: "open" };
    const pi = await get(piId);
    if (!pi || pi.account !== accountId) throw new Error("SIM: pago no encontrado");
    return this.stateOf(pi, expired);
  }

  private async stateOf(pi: Obj, sessionExpired: boolean): Promise<ProviderAttemptState> {
    const ch = pi.latest_charge ? await get(pi.latest_charge) : undefined;
    const base = { paymentId: pi.id as string, chargeId: ch?.id, cardFunding: ch?.funding };
    if (pi.status === "succeeded") return { ...base, status: "succeeded", amountReceivedCents: pi.amount_received, succeededAt: new Date((ch?.created ?? pi.created) * 1000) };
    if (pi.status === "canceled") return { ...base, status: "expired" };
    if (pi.status === "requires_payment_method" && pi.last_error) return { ...base, status: sessionExpired ? "expired" : "failed", failureReason: pi.last_error };
    return { ...base, status: sessionExpired ? "expired" : "open", amountRemainingCents: pi.amount_remaining };
  }

  async closeAttempt(accountId: string, ref: { method: "card" | "spei"; sessionId?: string | null; paymentId?: string | null }) {
    if (ref.sessionId) {
      const cs = await get(ref.sessionId);
      if (cs && cs.status === "open") {
        cs.status = "expired";
        await put(cs);
        await emit("checkout.session.expired", accountId, cs);
      }
    } else if (ref.paymentId) {
      const pi = await get(ref.paymentId);
      if (pi && pi.status === "requires_action") {
        // Fondos parcialmente aplicados regresan al saldo del cliente.
        if (pi.amount_received > 0) await this.cashTx(pi.customer, "unapplied_from_payment", pi.amount_received, pi.id);
        pi.status = "canceled";
        await put(pi);
        await emit("payment_intent.canceled", accountId, pi);
      }
    }
    const st = await this.getAttemptState(accountId, ref);
    return st.status === "open" ? { ...st, status: "expired" as const } : st;
  }

  /** Acción del cliente en la página de pago alojada del simulador. */
  async simPayCheckout(sessionId: string, card: string, auth?: "approve" | "fail"): Promise<{ result: "succeeded" | "declined" | "requires_auth" | "closed"; redirect?: string; message?: string }> {
    const cs = await get(sessionId);
    if (!cs) throw new Error("SIM: sesión no encontrada");
    if (cs.status !== "open" || cs.expires_at * 1000 < Date.now()) return { result: "closed", message: "Esta sesión de pago ya no está disponible" };
    const spec = SIM_CARDS[card.replace(/\s/g, "")];
    if (!spec) return { result: "declined", message: "Tarjeta de prueba no reconocida" };

    let pi: Obj | undefined = cs.payment_intent ? await get(cs.payment_intent) : undefined;
    if (!pi) {
      pi = {
        id: id("pi"),
        object: "payment_intent",
        account: cs.account,
        amount: cs.amount_total,
        amount_received: 0,
        currency: "mxn",
        method: "card",
        status: "requires_payment_method",
        metadata: cs.metadata,
        latest_charge: null,
        created: Math.floor(Date.now() / 1000),
      };
      cs.payment_intent = pi.id;
      await put(cs);
    }
    if (spec.outcome === "3ds" && !auth) {
      pi.status = "requires_action";
      await put(pi);
      return { result: "requires_auth" };
    }
    if (spec.outcome === "decline" || (spec.outcome === "3ds" && auth === "fail")) {
      pi.status = "requires_payment_method";
      pi.last_error = spec.outcome === "3ds" ? "authentication_failed" : spec.decline;
      await put(pi);
      await emit("payment_intent.payment_failed", cs.account, pi);
      return { result: "declined", message: spec.outcome === "3ds" ? "La autenticación falló" : "Tarjeta rechazada" };
    }
    const ch = { id: id("ch"), object: "charge", account: cs.account, payment_intent: pi.id, amount: pi.amount, funding: spec.funding, brand: spec.brand, last4: card.slice(-4), fee: feeFor("card", pi.amount), created: Math.floor(Date.now() / 1000), refunded_amount: 0 };
    await put(ch);
    pi.status = "succeeded";
    pi.amount_received = pi.amount;
    pi.latest_charge = ch.id;
    delete pi.last_error;
    await put(pi);
    cs.status = "complete";
    cs.payment_status = "paid";
    await put(cs);
    // Orden deliberadamente variable como en producción.
    await emit("charge.succeeded", cs.account, ch);
    await emit("payment_intent.succeeded", cs.account, pi);
    await emit("checkout.session.completed", cs.account, cs);
    if (spec.outcome === "dispute") {
      const dp = { id: id("dp"), object: "dispute", account: cs.account, payment_intent: pi.id, charge: ch.id, amount: pi.amount, status: "needs_response", reason: "fraudulent" };
      await put(dp);
      await emit("charge.dispute.created", cs.account, dp);
    }
    return { result: "succeeded", redirect: cs.success_url };
  }

  async simCloseDispute(disputeId: string, outcome: "won" | "lost") {
    const dp = await get(disputeId);
    if (!dp) throw new Error("SIM: disputa no encontrada");
    dp.status = outcome;
    await put(dp);
    await emit("charge.dispute.closed", dp.account, dp);
  }

  private async cashTx(customerId: string, type: CashBalanceTx["type"], amount: number, paymentId?: string, reference?: string) {
    const cu = (await get(customerId))!;
    const signed = type === "funded" || type === "unapplied_from_payment" || type === "refunded_from_payment" ? amount : -amount;
    const t = { id: id("ccsbtxn"), object: "customer_cash_balance_transaction", type, net_amount: signed, payment_intent: paymentId, reference, created: Math.floor(Date.now() / 1000), customer: customerId };
    cu.cash_balance += signed;
    cu.cash_txs.push(t);
    await put(cu);
    await emit("customer_cash_balance_transaction.created", cu.account, t);
  }

  /** Aplicación automática del saldo del cliente al pago abierto (como la conciliación automática de Stripe). */
  private async reconcileCustomer(customerId: string) {
    const cu = (await get(customerId))!;
    if (cu.cash_balance <= 0) return;
    const open = await q<{ data: Obj }>(
      pool(),
      "SELECT data FROM sim.objects WHERE type='payment_intent' AND data->>'customer'=$1 AND data->>'status'='requires_action' ORDER BY created_at",
      [customerId],
    );
    for (const { data: pi } of open) {
      const fresh = (await get(customerId))!;
      if (fresh.cash_balance <= 0) break;
      const apply = Math.min(fresh.cash_balance, pi.amount_remaining);
      await this.cashTx(customerId, "applied_to_payment", apply, pi.id);
      pi.amount_received += apply;
      pi.amount_remaining -= apply;
      if (pi.amount_remaining === 0) {
        const ch = { id: id("ch"), object: "charge", account: pi.account, payment_intent: pi.id, amount: pi.amount, funding: null, fee: feeFor("spei", pi.amount), created: Math.floor(Date.now() / 1000), refunded_amount: 0 };
        await put(ch);
        pi.status = "succeeded";
        pi.latest_charge = ch.id;
        await put(pi);
        await emit("payment_intent.succeeded", pi.account, pi);
      } else {
        await put(pi);
        await emit("payment_intent.partially_funded", pi.account, pi);
      }
    }
  }

  async getFeeCents(_accountId: string, chargeId: string) {
    const ch = await get(chargeId);
    return ch ? (ch.fee as number) : null;
  }

  async listCashBalance(accountId: string, customerId: string) {
    const cu = await get(customerId);
    if (!cu || cu.account !== accountId) throw new Error("SIM: cliente no encontrado");
    return {
      availableCents: cu.cash_balance,
      transactions: (cu.cash_txs as Obj[]).map((t) => ({ id: t.id, type: t.type, amountCents: t.net_amount, paymentId: t.payment_intent, reference: t.reference, createdAt: new Date(t.created * 1000) })),
    };
  }

  async createRefund(accountId: string, p: { paymentId: string; amountCents: number; ourRefundId: string; method: "card" | "spei" }, idemKey: string) {
    const r = await idempotent(idemKey, async () => {
      const pi = await get(p.paymentId);
      if (!pi || pi.account !== accountId || pi.status !== "succeeded") throw new Error("SIM: pago no reembolsable");
      const ch = (await get(pi.latest_charge))!;
      if (ch.refunded_amount + p.amountCents > ch.amount) throw Object.assign(new Error("SIM: el reembolso excede lo cobrado"), { code: "amount_too_large" });
      ch.refunded_amount += p.amountCents;
      await put(ch);
      const o = { id: id("re"), object: "refund", account: accountId, payment_intent: pi.id, charge: ch.id, amount: p.amountCents, status: "succeeded", metadata: { our_refund_id: p.ourRefundId } };
      await put(o);
      if (pi.method === "customer_balance") await this.cashTx(pi.customer, "refunded_from_payment", p.amountCents, pi.id);
      await emit("refund.created", accountId, o);
      await emit("charge.refunded", accountId, ch);
      return o;
    });
    return { refundId: r.id, paymentId: r.payment_intent, amountCents: r.amount, status: r.status, ourRefundId: r.metadata.our_refund_id } as ProviderRefundState;
  }

  async retrieveRefund(accountId: string, refundId: string): Promise<ProviderRefundState> {
    const r = await get(refundId);
    if (!r || r.account !== accountId) throw new Error("SIM: reembolso no encontrado");
    return { refundId: r.id, paymentId: r.payment_intent, amountCents: r.amount, status: r.status, ourRefundId: r.metadata?.our_refund_id };
  }

  async retrieveDispute(accountId: string, disputeId: string): Promise<ProviderDisputeState> {
    const d = await get(disputeId);
    if (!d || d.account !== accountId) throw new Error("SIM: disputa no encontrada");
    return { disputeId: d.id, paymentId: d.payment_intent, amountCents: d.amount, status: d.status === "won" ? "won" : d.status === "lost" ? "lost" : "open", reason: d.reason };
  }

  verifyWebhook(rawBody: string, sig: string | null): VerifiedEvent {
    if (!sig) throw new Error("Falta Stripe-Signature");
    const ev = helper.webhooks.constructEvent(rawBody, sig, env.simulatorWebhookSecret) as any;
    return { id: ev.id, type: ev.type, account: ev.account ?? null, object: ev.data.object, raw: ev };
  }

  async simulateBankTransfer(accountId: string, customerId: string, amountCents: number, reference?: string) {
    const cu = await get(customerId);
    if (!cu || cu.account !== accountId) throw new Error("SIM: CLABE no encontrada");
    await this.cashTx(customerId, "funded", amountCents, undefined, reference);
    await this.reconcileCustomer(customerId);
  }

  /** Busca un cliente por CLABE (panel bancario del simulador). */
  async findCustomerByClabe(clabe: string) {
    const r = await q<{ data: Obj }>(pool(), "SELECT data FROM sim.objects WHERE type='customer' AND data->>'clabe'=$1 LIMIT 2", [clabe]);
    // Nunca abonar a un cliente elegido al azar: una CLABE repetida (datos previos a la corrección) se rechaza.
    if (r.length > 1) throw new Error("CLABE ambigua: el banco rechaza la transferencia");
    return r[0]?.data;
  }

  async getSession(sessionId: string) {
    return get(sessionId);
  }
}

/** Entrega de eventos del simulador al webhook (equivale a la red del proveedor). */
export async function deliverSimOutbox(webhookUrl = process.env.SIM_WEBHOOK_URL ?? `${env.appUrl}/api/webhooks/provider`, limit = 50): Promise<number> {
  const rows = await q<{ id: number; event: Obj }>(pool(), "SELECT id, event FROM sim.outbox WHERE NOT delivered AND NOT suppressed ORDER BY id LIMIT $1", [limit]);
  let n = 0;
  for (const r of rows) {
    const ok = await postSigned(webhookUrl, r.event);
    await pool().query("UPDATE sim.outbox SET delivered=$2, attempts=attempts+1 WHERE id=$1", [r.id, ok]);
    if (ok) n++;
  }
  return n;
}

/** Reenvía un evento ya entregado (prueba de duplicados). */
export async function redeliverSimEvent(eventId: string, webhookUrl = `${env.appUrl}/api/webhooks/provider`) {
  const r = await one<{ event: Obj }>(pool(), "SELECT event FROM sim.outbox WHERE event->>'id'=$1", [eventId]);
  if (!r) throw new Error("evento no encontrado");
  return postSigned(webhookUrl, r.event);
}

export async function postSigned(webhookUrl: string, event: Obj): Promise<boolean> {
  const payload = JSON.stringify(event);
  const header = helper.webhooks.generateTestHeaderString({ payload, secret: env.simulatorWebhookSecret });
  try {
    const res = await fetch(webhookUrl, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": header }, body: payload });
    return res.ok;
  } catch {
    return false;
  }
}
