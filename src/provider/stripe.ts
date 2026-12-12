import Stripe from "stripe";
import { env } from "@/lib/env";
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
 * Adaptador Stripe Connect con cargos directos (Stripe-Account), Checkout alojado para tarjeta
 * y PaymentIntent customer_balance / mx_bank_transfer para SPEI (CLABE virtual por cliente).
 * Cada venta tiene su propio Customer en la cuenta conectada, así cada venta tiene su CLABE.
 */
export class StripeProvider implements PaymentProvider {
  readonly name = "stripe" as const;
  private s: Stripe;
  private readonly live: boolean;

  constructor(secretKey = env.stripeSecretKey) {
    if (!secretKey) throw new Error("STRIPE_SECRET_KEY no configurada");
    this.live = /^(sk|rk)_live_/.test(secretKey);
    this.s = new Stripe(secretKey, { maxNetworkRetries: 2, timeout: 20000 });
  }

  /**
   * Accounts v2, perfil SaaS con cargos directos: el comercio es el titular de cada cobro (merchant of record),
   * dashboard completo, Stripe cobra sus comisiones al comercio y asume pérdidas por saldo negativo.
   */
  async createConnectedAccount(m: { merchantId: string; name: string; email: string }, idemKey: string) {
    const a = await this.s.v2.core.accounts.create(
      {
        display_name: m.name,
        contact_email: m.email,
        dashboard: "full",
        identity: { country: "MX" },
        defaults: { currency: "mxn", locales: ["es-419"], responsibilities: { fees_collector: "stripe", losses_collector: "stripe" } },
        configuration: {
          merchant: { capabilities: { card_payments: { requested: true }, mx_bank_transfer_payments: { requested: true } } },
        },
        metadata: { merchant_id: m.merchantId },
        include: ["configuration.merchant", "requirements"],
      } as any,
      { idempotencyKey: idemKey },
    );
    return { accountId: a.id };
  }

  async createOnboardingLink(accountId: string, returnUrl: string, refreshUrl: string) {
    const l = await this.s.v2.core.accountLinks.create({
      account: accountId,
      use_case: { type: "account_onboarding", account_onboarding: { refresh_url: refreshUrl, return_url: returnUrl } },
    });
    return l.url;
  }

  /** Estado por capacidades v2 (no por charges_enabled): tarjeta y SPEI deben estar activas para cobrar. */
  async retrieveAccount(accountId: string): Promise<AccountState> {
    const a: any = await this.s.v2.core.accounts.retrieve(accountId, { include: ["configuration.merchant", "requirements"] });
    const caps = a.configuration?.merchant?.capabilities ?? {};
    const card = caps.card_payments?.status;
    const spei = caps.mx_bank_transfer_payments?.status;
    const entries: any[] = a.requirements?.entries ?? [];
    const reqs = entries.filter((e) => e.minimum_deadline?.status === "currently_due" || e.minimum_deadline?.status === "past_due").map((e) => String(e.description ?? e.awaiting_action_from ?? "requisito"));
    const bad = (x?: string) => x === "rejected" || x === "restricted" || x === "unsupported";
    const status: AccountState["status"] = card === "active" && spei === "active" ? "enabled" : bad(card) || bad(spei) ? "restricted" : "pending";
    if (spei && spei !== "active") reqs.push(`SPEI (mx_bank_transfer_payments): ${spei}`);
    return { accountId: a.id, chargesEnabled: card === "active", detailsSubmitted: entries.length === 0 || card === "active", status, requirements: reqs };
  }

  async createCustomer(accountId: string, c: { saleId: string; name: string }, idemKey: string) {
    const cu = await this.s.customers.create({ name: c.name, metadata: { sale_id: c.saleId } }, { stripeAccount: accountId, idempotencyKey: idemKey });
    return cu.id;
  }

  async createCardCheckout(
    accountId: string,
    p: { attemptId: string; saleId: string; amountCents: number; description: string; successUrl: string; cancelUrl: string; expiresAt: Date },
    idemKey: string,
  ) {
    const meta = { attempt_id: p.attemptId, sale_id: p.saleId };
    const cs = await this.s.checkout.sessions.create(
      {
        mode: "payment",
        allowed_payment_method_types: ["card"],
        line_items: [{ quantity: 1, price_data: { currency: "mxn", unit_amount: p.amountCents, product_data: { name: p.description } } }],
        client_reference_id: p.attemptId,
        metadata: meta,
        payment_intent_data: { metadata: meta, description: p.description },
        success_url: p.successUrl,
        cancel_url: p.cancelUrl,
        expires_at: Math.floor(p.expiresAt.getTime() / 1000),
        locale: "es",
      },
      { stripeAccount: accountId, idempotencyKey: idemKey },
    );
    return { sessionId: cs.id, url: cs.url!, expiresAt: new Date(cs.expires_at * 1000) };
  }

  async createBankTransfer(
    accountId: string,
    p: { attemptId: string; saleId: string; customerId: string; amountCents: number; description: string },
    idemKey: string,
  ) {
    const pi = await this.s.paymentIntents.create(
      {
        amount: p.amountCents,
        currency: "mxn",
        customer: p.customerId,
        description: p.description,
        allowed_payment_method_types: ["customer_balance"],
        payment_method_data: { type: "customer_balance" },
        payment_method_options: { customer_balance: { funding_type: "bank_transfer", bank_transfer: { type: "mx_bank_transfer" } } },
        confirm: true,
        metadata: { attempt_id: p.attemptId, sale_id: p.saleId },
      },
      { stripeAccount: accountId, idempotencyKey: idemKey },
    );
    return { paymentId: pi.id, instructions: instructionsFromPI(pi) };
  }

  async getAttemptState(accountId: string, ref: { method: "card" | "spei"; sessionId?: string | null; paymentId?: string | null }): Promise<ProviderAttemptState> {
    let piId = ref.paymentId ?? null;
    if (ref.sessionId) {
      const cs = await this.s.checkout.sessions.retrieve(ref.sessionId, { expand: ["payment_intent.latest_charge"] }, { stripeAccount: accountId });
      const pi = typeof cs.payment_intent === "object" ? cs.payment_intent : null;
      if (pi) return stateFromPI(pi, cs.status === "expired");
      if (cs.status === "expired") return { status: "expired" };
      if (cs.status === "complete" && cs.payment_status === "paid" && typeof cs.payment_intent === "string") piId = cs.payment_intent;
      else return { status: "open" };
    }
    if (!piId) return { status: "open" };
    const pi = await this.s.paymentIntents.retrieve(piId, { expand: ["latest_charge"] }, { stripeAccount: accountId });
    return stateFromPI(pi, false);
  }

  async closeAttempt(accountId: string, ref: { method: "card" | "spei"; sessionId?: string | null; paymentId?: string | null }) {
    try {
      if (ref.sessionId) {
        await this.s.checkout.sessions.expire(ref.sessionId, {}, { stripeAccount: accountId });
      } else if (ref.paymentId) {
        await this.s.paymentIntents.cancel(ref.paymentId, {}, { stripeAccount: accountId });
      }
    } catch (e: any) {
      // Ya expirado/pagado/cancelado: el estado autoritativo se consulta abajo.
      if (e?.type !== "StripeInvalidRequestError") throw e;
    }
    const st = await this.getAttemptState(accountId, ref);
    return st.status === "open" ? { ...st, status: "expired" as const } : st;
  }

  async getFeeCents(accountId: string, chargeId: string) {
    const ch = await this.s.charges.retrieve(chargeId, { expand: ["balance_transaction"] }, { stripeAccount: accountId });
    const bt = ch.balance_transaction;
    if (!bt || typeof bt === "string") return null;
    return bt.fee;
  }

  async listCashBalance(accountId: string, customerId: string) {
    const [bal, txs] = await Promise.all([
      this.s.customers.retrieveCashBalance(customerId, {}, { stripeAccount: accountId }),
      this.s.customers.listCashBalanceTransactions(customerId, { limit: 100 }, { stripeAccount: accountId }),
    ]);
    const transactions: CashBalanceTx[] = txs.data.map((t) => ({
      id: t.id,
      type: (["funded", "applied_to_payment", "unapplied_from_payment", "refunded_from_payment", "return_initiated"].includes(t.type) ? t.type : "other") as CashBalanceTx["type"],
      amountCents: t.net_amount,
      paymentId:
        (t.applied_to_payment?.payment_intent as string | undefined) ??
        (t.unapplied_from_payment?.payment_intent as string | undefined) ??
        (t.refunded_from_payment?.refund as string | undefined),
      reference: t.funded?.bank_transfer?.reference ?? undefined,
      createdAt: new Date(t.created * 1000),
    }));
    return { availableCents: bal.available?.mxn ?? 0, transactions };
  }

  async createRefund(accountId: string, p: { paymentId: string; amountCents: number; ourRefundId: string; method: "card" | "spei" }, idemKey: string) {
    const r = await this.s.refunds.create(
      { payment_intent: p.paymentId, amount: p.amountCents, metadata: { our_refund_id: p.ourRefundId } },
      { stripeAccount: accountId, idempotencyKey: idemKey },
    );
    return refundState(r);
  }

  async retrieveRefund(accountId: string, refundId: string) {
    return refundState(await this.s.refunds.retrieve(refundId, {}, { stripeAccount: accountId }));
  }

  async retrieveDispute(accountId: string, disputeId: string): Promise<ProviderDisputeState> {
    const d = await this.s.disputes.retrieve(disputeId, {}, { stripeAccount: accountId });
    return {
      disputeId: d.id,
      paymentId: typeof d.payment_intent === "string" ? d.payment_intent : (d.payment_intent?.id ?? ""),
      amountCents: d.amount,
      status: d.status === "won" ? "won" : d.status === "lost" ? "lost" : "open",
      reason: d.reason,
    };
  }

  verifyWebhook(rawBody: string, sig: string | null): VerifiedEvent {
    if (!sig) throw new Error("Falta Stripe-Signature");
    const ev = this.s.webhooks.constructEvent(rawBody, sig, env.stripeWebhookSecret);
    if (ev.livemode !== this.live) throw new Error("Entorno de Stripe incorrecto");
    return { id: ev.id, type: ev.type, account: ev.account ?? null, object: ev.data.object as any, raw: ev };
  }

  async simulateBankTransfer(accountId: string, customerId: string, amountCents: number, reference?: string) {
    if (!env.stripeSecretKey.startsWith("sk_test_")) throw new Error("Simulación de transferencia solo en modo prueba");
    await this.s.testHelpers.customers.fundCashBalance(customerId, { amount: amountCents, currency: "mxn", reference }, { stripeAccount: accountId });
  }
}

function instructionsFromPI(pi: Stripe.PaymentIntent): BankInstructions {
  const ins = pi.next_action?.display_bank_transfer_instructions;
  const spei = ins?.financial_addresses?.find((f) => f.type === "spei")?.spei;
  return {
    clabe: spei?.clabe ?? "",
    bankName: spei?.bank_name ?? "",
    reference: ins?.reference ?? "",
    amountCents: pi.amount,
    amountRemainingCents: ins?.amount_remaining ?? pi.amount,
    beneficiary: "",
    hostedUrl: ins?.hosted_instructions_url ?? undefined,
  };
}

function stateFromPI(pi: Stripe.PaymentIntent, sessionExpired: boolean): ProviderAttemptState {
  const ch = typeof pi.latest_charge === "object" ? pi.latest_charge : null;
  const funding = (ch?.payment_method_details?.card?.funding ?? undefined) as ProviderAttemptState["cardFunding"];
  const base = { paymentId: pi.id, chargeId: ch?.id, cardFunding: funding };
  switch (pi.status) {
    case "succeeded":
      return { ...base, status: "succeeded", amountReceivedCents: pi.amount_received, succeededAt: new Date((ch?.created ?? pi.created) * 1000) };
    case "processing":
      return { ...base, status: "processing" };
    case "canceled":
      return { ...base, status: "expired", failureReason: pi.cancellation_reason ?? undefined };
    case "requires_payment_method":
      if (pi.last_payment_error) return { ...base, status: sessionExpired ? "expired" : "failed", failureReason: pi.last_payment_error.decline_code ?? pi.last_payment_error.code };
      return { ...base, status: sessionExpired ? "expired" : "open" };
    default: {
      const remaining = pi.next_action?.display_bank_transfer_instructions?.amount_remaining;
      return { ...base, status: sessionExpired ? "expired" : "open", amountRemainingCents: remaining ?? undefined };
    }
  }
}

function refundState(r: Stripe.Refund): ProviderRefundState {
  return {
    refundId: r.id,
    paymentId: typeof r.payment_intent === "string" ? r.payment_intent : (r.payment_intent?.id ?? ""),
    amountCents: r.amount,
    status: r.status === "succeeded" ? "succeeded" : r.status === "failed" || r.status === "canceled" ? "failed" : "pending",
    ourRefundId: r.metadata?.our_refund_id,
  };
}
