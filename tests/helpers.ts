// Ejecutado antes de importar el código de la app: apunta a la base de pruebas.
import "../src/lib/load-env";
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.PAYMENT_PROVIDER = "simulator";

import Stripe from "stripe";
import { pool, q, one } from "@/lib/db";
import { env } from "@/lib/env";
import { registerMerchant, login, actorFromToken, addMember, type Actor } from "@/domain/auth";
import { startOnboarding, syncAccount } from "@/domain/accounts";
import { simulator } from "@/provider";
import { ingestEvent } from "@/domain/events";
import { drain } from "@/worker/main";
import { setSimControl } from "@/provider/simulator";

let seq = 0;
const uniq = () => `${Date.now().toString(36)}${(seq++).toString(36)}`;

export async function makeMerchant(name = "Carpintería Prueba", accountOutcome: "enabled" | "pending" | "restricted" | "none" = "enabled") {
  const email = `owner-${uniq()}@test.local`;
  await registerMerchant({ merchantName: name, name: "Dueña Prueba", email, password: "contraseña-segura-1" });
  const owner = (await actorFromToken(pool(), await login(pool(), email, "contraseña-segura-1")))!;
  const sellerEmail = `seller-${uniq()}@test.local`;
  await addMember(owner, { name: "Vendedor Prueba", email: sellerEmail, password: "contraseña-segura-2", role: "seller" });
  const seller = (await actorFromToken(pool(), await login(pool(), sellerEmail, "contraseña-segura-2")))!;
  let accountId: string | null = null;
  if (accountOutcome !== "none") {
    const url = await startOnboarding(owner);
    accountId = url.split("/sim/onboarding/")[1]!.split("?")[0]!;
    await simulator().simCompleteOnboarding(accountId, accountOutcome);
    await syncAccount(pool(), "simulator", accountId);
  }
  return { owner, seller, accountId };
}

const signer = new Stripe("sk_test_signer_only");

/**
 * Entrega los eventos del simulador por la misma ruta lógica del webhook: firma Stripe-Signature,
 * verificación, persistencia antes del acuse y procesamiento por el worker.
 */
export async function deliverEvents(opts: { duplicate?: boolean; reverse?: boolean; process?: boolean } = {}) {
  const rows = await q<{ id: number; event: any }>(pool(), "SELECT id, event FROM sim.outbox WHERE NOT delivered AND NOT suppressed ORDER BY id");
  const list = opts.reverse ? [...rows].reverse() : rows;
  for (const r of list) {
    for (let i = 0; i < (opts.duplicate ? 2 : 1); i++) {
      const payload = JSON.stringify(r.event);
      const header = signer.webhooks.generateTestHeaderString({ payload, secret: env.simulatorWebhookSecret });
      const ev = simulator().verifyWebhook(payload, header);
      await ingestEvent("simulator", ev);
    }
    await pool().query("UPDATE sim.outbox SET delivered=true WHERE id=$1", [r.id]);
  }
  if (opts.process !== false) await drain();
  return list.length;
}

export async function suppressEvents(types: string[]) {
  await setSimControl({ suppress: types });
}

export async function balanceOf(saleId: string) {
  return one<any>(pool(), "SELECT * FROM sale_balances WHERE sale_id=$1", [saleId]);
}

export async function movementsOf(saleId: string) {
  return q<any>(pool(), "SELECT * FROM money_movements WHERE sale_id=$1 ORDER BY created_at", [saleId]);
}

export async function attemptsOf(saleId: string) {
  return q<any>(pool(), "SELECT * FROM payment_attempts WHERE sale_id=$1 ORDER BY created_at", [saleId]);
}

export async function linkToken(saleId: string) {
  return (await one<{ token: string }>(pool(), "SELECT token FROM payment_links WHERE sale_id=$1 AND revoked_at IS NULL", [saleId]))!.token;
}

/** El cliente paga en la página alojada del simulador con una tarjeta de prueba. */
export async function payCard(sessionUrl: string, card: string, auth?: "approve" | "fail") {
  const sid = sessionUrl.split("/sim/checkout/")[1]!;
  return simulator().simPayCheckout(sid, card, auth);
}

export async function transferSpei(saleId: string, amountCents: number, reference?: string) {
  const s = await one<any>(pool(), "SELECT s.provider_customer_id, pa.external_account_id FROM sales s JOIN provider_accounts pa ON pa.merchant_id=s.merchant_id WHERE s.id=$1", [saleId]);
  await simulator().simulateBankTransfer(s.external_account_id, s.provider_customer_id, amountCents, reference);
}

export type { Actor };
