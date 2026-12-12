/**
 * Módulo 0 · Viabilidad en la sandbox de Stripe (requiere STRIPE_SECRET_KEY=sk_test_/rk_test_).
 *
 *   npm run stripe:probe                      -> crea cuenta conectada v2 (MX) e imprime el enlace de alta
 *   npm run stripe:probe -- --account acct_…  -> con la cuenta ya dada de alta, prueba ambos rieles:
 *        tarjeta (Checkout alojado, cargo directo) y SPEI (customer_balance/mx_bank_transfer + fondeo de prueba)
 *
 * Imprime identificadores redactados y un resumen JSON reproducible para PROGRESO.md.
 */
import "../src/lib/load-env";
import Stripe from "stripe";
import { parseArgs } from "node:util";

const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!/^(sk|rk)_test_/.test(key)) {
  console.error("BLOQUEO: falta STRIPE_SECRET_KEY de prueba (sk_test_… o rk_test_…). No se ejecutó ninguna llamada.");
  process.exit(2);
}
const s = new Stripe(key);
const red = (id?: string | null) => (id ? `${id.slice(0, id.indexOf("_") + 1)}…${id.slice(-4)}` : null);
const out: Record<string, unknown> = { at: new Date().toISOString(), apiVersion: (s as any).getApiField?.("version") ?? "sdk-default" };

async function main() {
  const { values: { account, status, resume }, tokens } = parseArgs({
    options: { account: { type: "string" }, status: { type: "boolean" }, resume: { type: "boolean" } },
    tokens: true,
  });
  if (tokens.length && (!/^acct_[a-zA-Z0-9]+$/.test(account ?? "") || tokens.length !== (status || resume ? 2 : 1))) {
    throw new Error("Usa --account acct_… con una sola opción --status o --resume");
  }
  if (!account) {
    const a = await s.v2.core.accounts.create({
      display_name: "Carpintería sandbox",
      contact_email: "sandbox@example.com",
      dashboard: "full",
      identity: { country: "MX" },
      defaults: { currency: "mxn", responsibilities: { fees_collector: "stripe", losses_collector: "stripe" } },
      configuration: { merchant: { capabilities: { card_payments: { requested: true }, mx_bank_transfer_payments: { requested: true } } } },
    } as any);
    const link = await s.v2.core.accountLinks.create({
      account: a.id,
      use_case: { type: "account_onboarding", account_onboarding: { refresh_url: "https://example.com/r", return_url: "https://example.com/ok" } },
    });
    out.account = red(a.id);
    console.log("Cuenta creada:", a.id);
    console.log("Completa el alta de prueba en:", link.url);
    console.log("Luego ejecuta: npm run stripe:probe -- --account", a.id);
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  const acc: any = await s.v2.core.accounts.retrieve(account, { include: ["configuration.merchant"] });
  const caps = acc.configuration?.merchant?.capabilities ?? {};
  out.account = red(account);
  out.capabilities = { card_payments: caps.card_payments?.status, mx_bank_transfer_payments: caps.mx_bank_transfer_payments?.status };
  if (status || resume) {
    const legacy = await s.accounts.retrieve(account);
    out.detailsSubmitted = legacy.details_submitted;
    out.pastDue = legacy.requirements?.past_due?.length;
    console.log(JSON.stringify(out, null, 2));
    if (resume) {
      const link = await s.v2.core.accountLinks.create({
        account,
        use_case: { type: "account_onboarding", account_onboarding: { refresh_url: "https://example.com/r", return_url: "https://example.com/ok" } },
      });
      console.log("Enlace privado de prueba:", link.url);
    }
    return;
  }
  const opt = { stripeAccount: account };

  // Riel 1: tarjeta con Checkout alojado como cargo directo en la cuenta conectada.
  try {
    const cs = await s.checkout.sessions.create(
      {
        mode: "payment",
        allowed_payment_method_types: ["card"],
        line_items: [{ quantity: 1, price_data: { currency: "mxn", unit_amount: 120000, product_data: { name: "Anticipo puerta (sandbox)" } } }],
        success_url: "https://example.com/ok",
        cancel_url: "https://example.com/cancel",
        metadata: { probe: "1" },
        payment_intent_data: { metadata: { probe: "1" } },
      } as any,
      opt,
    );
    out.card = { session: red(cs.id), url_host: new URL(cs.url!).host, status: cs.status, note: "Paga en la URL con 4000 0566 5566 5556 (débito) para confirmar asíncronamente vía webhook" };
    console.log("Checkout de prueba:", cs.url);
  } catch (e: any) {
    out.card = { error: e.message, code: e.code };
  }

  // Riel 2: SPEI con customer_balance + mx_bank_transfer y fondeo de prueba.
  try {
    const cu = await s.customers.create({ name: "Cliente sandbox", metadata: { probe: "1" } }, opt);
    const pi = await s.paymentIntents.create(
      {
        amount: 100000,
        currency: "mxn",
        customer: cu.id,
        allowed_payment_method_types: ["customer_balance"],
        payment_method_data: { type: "customer_balance" },
        payment_method_options: { customer_balance: { funding_type: "bank_transfer", bank_transfer: { type: "mx_bank_transfer" } } },
        confirm: true,
        metadata: { probe: "1" },
      } as any,
      opt,
    );
    const ins = pi.next_action?.display_bank_transfer_instructions;
    const spei = ins?.financial_addresses?.find((f) => f.type === "spei")?.spei;
    await s.testHelpers.customers.fundCashBalance(cu.id, { amount: 100000, currency: "mxn", reference: ins?.reference ?? undefined }, opt);
    let after = await s.paymentIntents.retrieve(pi.id, { expand: ["latest_charge.balance_transaction"] }, opt);
    for (let i = 0; i < 10 && after.status !== "succeeded"; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      after = await s.paymentIntents.retrieve(pi.id, { expand: ["latest_charge.balance_transaction"] }, opt);
    }
    const bt: any = (after.latest_charge as any)?.balance_transaction;
    out.spei = {
      payment_intent: red(pi.id),
      clabe_present: !!spei?.clabe,
      clabe_masked: spei?.clabe ? `…${spei.clabe.slice(-4)}` : null,
      bank: spei?.bank_name,
      status_before_funding: pi.status,
      status_after_funding: after.status,
      on_behalf_of_account: account === (after as any).account || "cargo directo (Stripe-Account)",
      fee_cents: bt?.fee ?? null,
      net_cents: bt?.net ?? null,
    };
  } catch (e: any) {
    out.spei = { error: e.message, code: e.code };
  }
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => {
  console.error("Fallo del sondeo:", e.message);
  process.exit(1);
});
