import { one, pool, tx } from "@/lib/db";
import { audit } from "@/lib/audit";
import type { ProviderName } from "@/lib/env";
import type { VerifiedEvent } from "@/provider/types";
import { enqueue } from "@/worker/queue";
import { syncAccount } from "./accounts";
import { syncAttempt, syncCashBalance, upsertIncident, fetchFee } from "./ledger";
import { syncProviderRefund, syncDispute } from "./refunds";

/**
 * Persiste el evento verificado ANTES del acuse y encola su procesamiento en la misma transacción.
 * Duplicados del mismo evento se descartan por (proveedor, id del evento).
 */
export async function ingestEvent(providerName: ProviderName, ev: VerifiedEvent) {
  return tx(async (c) => {
    const ins = await one<{ id: string }>(
      c,
      `INSERT INTO provider_events (provider, provider_event_id, type, account_id, payload) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (provider, provider_event_id) DO NOTHING RETURNING id`,
      [providerName, ev.id, ev.type, ev.account, JSON.stringify(ev.raw)],
    );
    if (ins) await enqueue(c, "process_event", { eventRowId: ins.id }, { dedupeKey: `event:${ins.id}` });
    return { duplicate: !ins };
  });
}

/** Procesa un evento. Reintentable: todas las acciones consultan el estado autoritativo y son idempotentes. */
export async function processEvent(eventRowId: string) {
  const row = await one<any>(pool(), "SELECT * FROM provider_events WHERE id=$1", [eventRowId]);
  if (!row) return;
  await pool().query("UPDATE provider_events SET process_attempts=process_attempts+1 WHERE id=$1", [eventRowId]);
  try {
    await dispatch(row.provider, row.payload);
    await pool().query("UPDATE provider_events SET processed_at=now(), last_error=NULL WHERE id=$1", [eventRowId]);
  } catch (e: any) {
    await pool().query("UPDATE provider_events SET last_error=$2 WHERE id=$1", [eventRowId, String(e?.message ?? e).slice(0, 2000)]);
    throw e;
  }
}

async function attemptFor(providerName: string, obj: any, kind: "session" | "payment") {
  const attemptId = obj?.metadata?.attempt_id ?? obj?.client_reference_id;
  if (kind === "session") {
    return one<{ id: string }>(pool(), "SELECT id FROM payment_attempts WHERE provider=$1 AND (provider_session_id=$2 OR id::text=$3)", [providerName, obj.id, attemptId ?? ""]);
  }
  return one<{ id: string }>(pool(), "SELECT id FROM payment_attempts WHERE provider=$1 AND (provider_payment_id=$2 OR id::text=$3)", [providerName, obj.id, attemptId ?? ""]);
}

async function unmatched(providerName: string, ev: any, note: string) {
  const acct = ev.account
    ? await one<{ merchant_id: string }>(pool(), "SELECT merchant_id FROM provider_accounts WHERE provider=$1 AND external_account_id=$2", [providerName, ev.account])
    : undefined;
  await upsertIncident(pool(), {
    merchantId: acct?.merchant_id ?? null,
    kind: "unmatched",
    dedupeKey: `unmatched:${providerName}:${ev.data.object.id}`,
    amountCents: ev.data.object.amount ?? ev.data.object.amount_total ?? null,
    details: { message: note, eventId: ev.id, type: ev.type, account: ev.account, objectId: ev.data.object.id },
  });
  await audit(pool(), { merchantId: acct?.merchant_id ?? null, actor: "provider", action: "event.unmatched", entity: "provider_event", entityId: ev.id, data: { type: ev.type } });
}

async function dispatch(providerName: ProviderName, ev: any) {
  const obj = ev.data.object;
  const t: string = ev.type;
  if (t === "account.updated") {
    await syncAccount(pool(), providerName, ev.account ?? obj.id);
    return;
  }
  if (t.startsWith("checkout.session.")) {
    const a = await attemptFor(providerName, obj, "session");
    if (!a) return unmatched(providerName, ev, "Sesión de pago sin intento asociado");
    await syncAttempt(a.id, `webhook:${t}`);
    return;
  }
  if (t.startsWith("payment_intent.")) {
    const a = await attemptFor(providerName, obj, "payment");
    if (!a) {
      // En Checkout, el PaymentIntent puede llegar antes de que guardemos su id: se busca por metadata.
      if (obj?.metadata?.attempt_id) return;
      return unmatched(providerName, ev, "Pago sin intento asociado");
    }
    await syncAttempt(a.id, `webhook:${t}`);
    return;
  }
  if (t === "charge.succeeded" || t === "charge.updated") {
    const mv = await one<{ id: string }>(pool(), "SELECT id FROM money_movements WHERE provider=$1 AND kind='payment' AND provider_object_id=$2", [providerName, obj.payment_intent]);
    if (mv) await fetchFee(mv.id).catch(() => enqueue(pool(), "fetch_fee", { movementId: mv.id }, { dedupeKey: `fee:${mv.id}`, delaySeconds: 30 }));
    else {
      const a = await one<{ id: string }>(pool(), "SELECT id FROM payment_attempts WHERE provider=$1 AND provider_payment_id=$2", [providerName, obj.payment_intent]);
      if (a) await syncAttempt(a.id, `webhook:${t}`);
    }
    return;
  }
  if (t === "refund.created" || t === "refund.updated" || t === "charge.refund.updated") {
    await syncProviderRefund(providerName, ev.account, obj.id);
    return;
  }
  if (t === "charge.refunded") {
    // El objeto es el cargo; se sincronizan los reembolsos conocidos de ese pago.
    const rows = await pool().query(
      "SELECT r.provider_refund_id FROM refunds r JOIN money_movements m ON m.id=r.movement_id WHERE m.provider=$1 AND m.provider_object_id=$2 AND r.provider_refund_id IS NOT NULL",
      [providerName, obj.payment_intent],
    );
    for (const r of rows.rows) await syncProviderRefund(providerName, ev.account, r.provider_refund_id);
    return;
  }
  if (t.startsWith("charge.dispute.")) {
    await syncDispute(providerName, ev.account, obj.id);
    return;
  }
  if (t === "customer_cash_balance_transaction.created") {
    await syncCashBalance(providerName, ev.account, obj.customer);
    return;
  }
  // Otros tipos: se conservan en provider_events sin acción.
}

