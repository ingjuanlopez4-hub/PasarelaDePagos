import type pg from "pg";
import { one, q, tx, pool, type Db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { provider } from "@/provider";
import type { ProviderAttemptState } from "@/provider/types";
import { enqueue } from "@/worker/queue";
import { loadFinancials } from "./sales";

export interface AttemptRow {
  id: string;
  sale_id: string;
  merchant_id: string;
  link_id: string | null;
  method: "card" | "spei";
  amount_cents: number;
  status: "created" | "pending" | "confirmed" | "failed" | "expired";
  idempotency_key: string;
  provider: string;
  provider_account_id: string;
  provider_session_id: string | null;
  provider_payment_id: string | null;
  checkout_url: string | null;
  bank_instructions: any;
  failure_reason: string | null;
  expires_at: Date;
  confirmed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export async function getAttempt(db: Db, id: string) {
  return one<AttemptRow>(db, "SELECT * FROM payment_attempts WHERE id=$1", [id]);
}

/** Abre o actualiza una incidencia identificada por dedupeKey (idempotente). */
export async function upsertIncident(
  db: Db,
  i: { merchantId: string | null; saleId?: string | null; movementId?: string | null; attemptId?: string | null; kind: string; amountCents?: number | null; dedupeKey: string; details?: unknown; reopen?: boolean },
) {
  await db.query(
    `INSERT INTO incidents (merchant_id, sale_id, movement_id, attempt_id, kind, amount_cents, dedupe_key, details)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (dedupe_key) DO UPDATE SET amount_cents=EXCLUDED.amount_cents, details=EXCLUDED.details,
       status = CASE WHEN $9 THEN 'open' ELSE incidents.status END,
       resolved_at = CASE WHEN $9 THEN NULL ELSE incidents.resolved_at END`,
    [i.merchantId, i.saleId ?? null, i.movementId ?? null, i.attemptId ?? null, i.kind, i.amountCents ?? null, i.dedupeKey, JSON.stringify(i.details ?? {}), !!i.reopen],
  );
}

export async function resolveIncidentByKey(db: Db, dedupeKey: string, resolution: string, userId: string | null = null) {
  await db.query("UPDATE incidents SET status='resolved', resolution=$2, resolved_by=$3, resolved_at=now() WHERE dedupe_key=$1 AND status='open'", [dedupeKey, resolution, userId]);
}

async function nextReceipt(c: pg.PoolClient, merchantId: string) {
  // El comercio ya está bloqueado por el llamador: numeración consecutiva sin huecos por comercio.
  const r = await one<{ n: number }>(c, "SELECT COUNT(*)::int + 1 n FROM money_movements WHERE merchant_id=$1 AND receipt_number IS NOT NULL", [merchantId]);
  return `R-${String(r!.n).padStart(6, "0")}`;
}

/**
 * Registra un pago confirmado por el proveedor. Idempotente por (proveedor, 'payment', id del pago):
 * eventos repetidos, eventos distintos del mismo pago, conciliación y retorno del navegador
 * convergen en un único movimiento. Aplica hasta el saldo elegible; el excedente queda como incidencia.
 */
export async function recordPayment(a: AttemptRow, st: ProviderAttemptState, source: string) {
  if (st.status !== "succeeded" || !st.paymentId || !st.amountReceivedCents) throw new Error("recordPayment requiere un pago confirmado");
  const gross = st.amountReceivedCents;
  return tx(async (c) => {
    await c.query("SELECT 1 FROM merchants WHERE id=$1 FOR UPDATE", [a.merchant_id]);
    const sale = await one<{ commercial_status: string }>(c, "SELECT commercial_status FROM sales WHERE id=$1 FOR UPDATE", [a.sale_id]);
    const existing = await one<{ id: string }>(c, "SELECT id FROM money_movements WHERE provider=$1 AND kind='payment' AND provider_object_id=$2", [a.provider, st.paymentId]);
    if (existing) {
      await c.query("UPDATE payment_attempts SET status='confirmed', confirmed_at=COALESCE(confirmed_at, now()), updated_at=now() WHERE id=$1 AND status<>'confirmed'", [a.id]);
      return { movementId: existing.id, duplicate: true };
    }
    const current = await one<AttemptRow>(c, "SELECT * FROM payment_attempts WHERE id=$1 FOR UPDATE", [a.id]);
    const receipt = await nextReceipt(c, a.merchant_id);
    const mv = await one<{ id: string }>(
      c,
      `INSERT INTO money_movements (merchant_id, sale_id, attempt_id, kind, method, card_funding, gross_cents, provider, provider_object_id, provider_charge_id, receipt_number, occurred_at)
       VALUES ($1,$2,$3,'payment',$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [a.merchant_id, a.sale_id, a.id, a.method, st.cardFunding ?? null, gross, a.provider, st.paymentId, st.chargeId ?? null, receipt, st.succeededAt ?? new Date()],
    );
    await c.query(
      "UPDATE payment_attempts SET status='confirmed', provider_payment_id=COALESCE(provider_payment_id,$2), confirmed_at=now(), failure_reason=NULL, updated_at=now() WHERE id=$1",
      [a.id, st.paymentId],
    );
    const fin = await loadFinancials(c, a.sale_id);
    let applied = 0;
    if (sale!.commercial_status === "open") {
      applied = Math.max(0, Math.min(gross, fin.balanceCents));
      if (applied > 0) await c.query("INSERT INTO fund_applications (movement_id, sale_id, merchant_id, amount_cents) VALUES ($1,$2,$3,$4)", [mv!.id, a.sale_id, a.merchant_id, applied]);
      const excess = gross - applied;
      if (excess > 0) {
        await upsertIncident(c, {
          merchantId: a.merchant_id,
          saleId: a.sale_id,
          movementId: mv!.id,
          attemptId: a.id,
          kind: "excess",
          amountCents: excess,
          dedupeKey: `excess:${mv!.id}`,
          details: { message: "Pago confirmado por encima del saldo elegible", receipt, balanceBefore: fin.balanceCents },
        });
      }
    } else {
      await upsertIncident(c, {
        merchantId: a.merchant_id,
        saleId: a.sale_id,
        movementId: mv!.id,
        attemptId: a.id,
        kind: "late_payment",
        amountCents: gross,
        dedupeKey: `late:${mv!.id}`,
        details: { message: `Pago recibido con la venta ${sale!.commercial_status === "expired" ? "vencida" : "cancelada"}; no se aplicó`, receipt },
      });
    }
    await audit(c, {
      merchantId: a.merchant_id,
      actor: "provider",
      action: "payment.confirmed",
      entity: "sale",
      entityId: a.sale_id,
      data: { attemptId: a.id, movementId: mv!.id, receipt, gross, applied, source, attemptStatusBefore: current?.status },
    });
    await enqueue(c, "fetch_fee", { movementId: mv!.id }, { dedupeKey: `fee:${mv!.id}` });
    return { movementId: mv!.id, duplicate: false };
  });
}

/**
 * Sincroniza un intento con el estado autoritativo del proveedor. Es el único camino de
 * confirmación: webhook, conciliación, vencimiento y retorno del navegador lo usan.
 * Una redirección de éxito nunca confirma fondos por sí misma.
 */
export async function syncAttempt(attemptId: string, source: string): Promise<AttemptRow["status"] | null> {
  const a = await getAttempt(pool(), attemptId);
  if (!a) return null;
  if (!a.provider_session_id && !a.provider_payment_id) return a.status; // sin objeto en el proveedor aún
  const st = await provider(a.provider as any).getAttemptState(a.provider_account_id, { method: a.method, sessionId: a.provider_session_id, paymentId: a.provider_payment_id });
  return applyAttemptState(a, st, source);
}

export async function applyAttemptState(a: AttemptRow, st: ProviderAttemptState, source: string): Promise<AttemptRow["status"]> {
  switch (st.status) {
    case "succeeded":
      await recordPayment(a, st, source);
      return "confirmed";
    case "failed":
      // En Checkout un rechazo no cierra la sesión: el cliente puede reintentar con otra tarjeta.
      await pool().query("UPDATE payment_attempts SET failure_reason=$2, provider_payment_id=COALESCE(provider_payment_id,$3), updated_at=now() WHERE id=$1 AND status IN ('created','pending')", [
        a.id,
        st.failureReason ?? "declined",
        st.paymentId ?? null,
      ]);
      await audit(pool(), { merchantId: a.merchant_id, actor: "provider", action: "attempt.declined", entity: "attempt", entityId: a.id, data: { reason: st.failureReason, source } });
      return a.status;
    case "expired": {
      const r = await pool().query("UPDATE payment_attempts SET status='expired', updated_at=now() WHERE id=$1 AND status IN ('created','pending')", [a.id]);
      if (r.rowCount) await audit(pool(), { merchantId: a.merchant_id, actor: "system", action: "attempt.expired", entity: "attempt", entityId: a.id, data: { source } });
      return r.rowCount ? "expired" : a.status;
    }
    case "open":
    case "processing": {
      if (a.method === "spei" && st.amountRemainingCents != null) {
        const received = a.amount_cents - st.amountRemainingCents;
        await pool().query("UPDATE payment_attempts SET bank_instructions = bank_instructions || jsonb_build_object('amountRemainingCents', $2::bigint), updated_at=now() WHERE id=$1", [
          a.id,
          st.amountRemainingCents,
        ]);
        if (received > 0) {
          await upsertIncident(pool(), {
            merchantId: a.merchant_id,
            saleId: a.sale_id,
            attemptId: a.id,
            kind: "underpaid",
            amountCents: received,
            dedupeKey: `underpaid:${a.id}`,
            details: { message: "Transferencia inferior al importe del intento", expected: a.amount_cents, received, remaining: st.amountRemainingCents, paymentId: st.paymentId },
          });
        }
      }
      return a.status;
    }
  }
}

/** Obtiene la comisión del proveedor para un movimiento (se separa del importe abonado). */
export async function fetchFee(movementId: string) {
  const m = await one<any>(
    pool(),
    "SELECT m.*, pa.external_account_id acct FROM money_movements m JOIN provider_accounts pa ON pa.merchant_id=m.merchant_id WHERE m.id=$1",
    [movementId],
  );
  if (!m || m.fee_cents != null || !m.provider_charge_id) return m?.fee_cents ?? null;
  const fee = await provider(m.provider).getFeeCents(m.acct, m.provider_charge_id);
  if (fee == null) throw new Error("Comisión aún no disponible");
  await pool().query("UPDATE money_movements SET fee_cents=$2 WHERE id=$1 AND fee_cents IS NULL", [movementId, fee]);
  return fee;
}

/**
 * Revisa el saldo del cliente (CLABE de la venta) en el proveedor. Fondos no aplicados a un pago
 * (excedente, transferencia tardía o sin intento abierto) quedan identificados para resolución.
 */
export async function syncCashBalance(providerName: string, accountId: string, customerId: string) {
  const sale = await one<{ id: string; merchant_id: string; folio: number }>(pool(), "SELECT id, merchant_id, folio FROM sales WHERE provider_customer_id=$1", [customerId]);
  if (!sale) {
    const acct = await one<{ merchant_id: string }>(pool(), "SELECT merchant_id FROM provider_accounts WHERE provider=$1 AND external_account_id=$2", [providerName, accountId]);
    await upsertIncident(pool(), {
      merchantId: acct?.merchant_id ?? null,
      kind: "unmatched",
      dedupeKey: `customer:${providerName}:${customerId}`,
      details: { message: "Fondos en un cliente del proveedor sin venta asociada", accountId, customerId },
    });
    return;
  }
  const cb = await provider(providerName as any).listCashBalance(accountId, customerId);
  const key = `cash:${customerId}`;
  if (cb.availableCents > 0) {
    await upsertIncident(pool(), {
      merchantId: sale.merchant_id,
      saleId: sale.id,
      kind: "excess",
      amountCents: cb.availableCents,
      dedupeKey: key,
      reopen: true,
      details: {
        message: cb.transactions.some((t) => t.type === "refunded_from_payment")
          ? "Saldo del cliente en el proveedor sin aplicar (incluye devoluciones SPEI pendientes de enviar a su banco)"
          : "Transferencia SPEI recibida sin aplicar (excedente, tardía o sin intento abierto)",
        customerId,
        funded: cb.transactions.filter((t) => t.type === "funded").map((t) => ({ id: t.id, amountCents: t.amountCents, reference: t.reference, at: t.createdAt })),
      },
    });
  } else {
    await resolveIncidentByKey(pool(), key, "Saldo del cliente aplicado o devuelto en el proveedor");
  }
  return cb;
}

/** Ventas con CLABE y actividad SPEI reciente o incidencias abiertas: candidatas a conciliación. */
export async function customersToReconcile(db: Db = pool()) {
  return q<{ provider: string; acct: string; customer: string }>(
    db,
    `SELECT DISTINCT pa.provider, pa.external_account_id acct, s.provider_customer_id customer
       FROM sales s JOIN provider_accounts pa ON pa.merchant_id=s.merchant_id
      WHERE s.provider_customer_id IS NOT NULL AND (
        EXISTS (SELECT 1 FROM payment_attempts a WHERE a.sale_id=s.id AND a.method='spei' AND a.created_at > now() - interval '30 days')
        OR EXISTS (SELECT 1 FROM incidents i WHERE i.sale_id=s.id AND i.status='open'))`,
  );
}
