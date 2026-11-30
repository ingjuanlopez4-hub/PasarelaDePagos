import { one, q, tx, pool, type Db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { AppError, notFound } from "@/lib/errors";
import { provider } from "@/provider";
import type { ProviderRefundState } from "@/provider/types";
import { requireRole, type Actor } from "./auth";
import { lockSale, loadFinancials } from "./sales";
import { upsertIncident, resolveIncidentByKey, getAttempt, type AttemptRow } from "./ledger";

interface RefundRow {
  id: string;
  merchant_id: string;
  sale_id: string | null;
  movement_id: string;
  amount_cents: number;
  applied_part_cents: number;
  excess_part_cents: number;
  reduces_price: boolean;
  status: "pending" | "succeeded" | "failed";
  reason: string;
  idempotency_key: string;
  provider_refund_id: string | null;
  requested_by: string;
}

/** Desglose de un pago: aplicado, excedente y lo ya devuelto de cada parte (pendiente + exitoso). */
export async function movementBreakdown(db: Db, movementId: string) {
  const r = await one<any>(
    db,
    `SELECT m.gross_cents,
       COALESCE((SELECT SUM(amount_cents) FROM fund_applications WHERE movement_id=m.id),0)::bigint applied,
       COALESCE((SELECT SUM(applied_part_cents) FROM refunds WHERE movement_id=m.id AND status<>'failed'),0)::bigint applied_refunded,
       COALESCE((SELECT SUM(excess_part_cents) FROM refunds WHERE movement_id=m.id AND status<>'failed'),0)::bigint excess_refunded,
       COALESCE((SELECT SUM(applied_reversal_cents) FROM money_movements d WHERE d.reverses_movement_id=m.id AND d.kind='dispute_loss'),0)::bigint disputed
     FROM money_movements m WHERE m.id=$1`,
    [movementId],
  );
  const applied = Number(r.applied);
  const excess = r.gross_cents - applied;
  const appliedLeft = applied - Number(r.applied_refunded) - Number(r.disputed);
  const excessLeft = excess - Number(r.excess_refunded);
  return { gross: r.gross_cents as number, applied, excess, appliedLeft, excessLeft, refundableLeft: appliedLeft + excessLeft };
}

/**
 * Devolución parcial o total (solo propietario). Idempotente por clave del formulario: repetir la
 * solicitud conserva una sola operación. Consume primero el excedente no aplicado y luego lo aplicado.
 * Si reducesPrice, la parte aplicada también reduce el total exigible (ajuste comercial).
 */
export async function requestRefund(
  actor: Actor,
  input: { saleId: string; movementId: string; amountCents: number; reason: string; reducesPrice: boolean; idempotencyKey: string },
) {
  requireRole(actor, "owner");
  const reason = input.reason?.trim() ?? "";
  if (reason.length < 3) throw new AppError("reason_required", "Escribe el motivo de la devolución");
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(input.idempotencyKey ?? "")) throw new AppError("invalid_key", "Solicitud inválida; recarga la página");
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) throw new AppError("invalid_amount", "Importe inválido");
  const idemKey = `${actor.merchantId}:${input.idempotencyKey}`;

  const refund = await tx(async (c) => {
    await c.query("SELECT 1 FROM merchants WHERE id=$1 FOR UPDATE", [actor.merchantId]);
    const prior = await one<RefundRow>(c, "SELECT * FROM refunds WHERE idempotency_key=$1", [idemKey]);
    if (prior) return prior;
    await lockSale(c, actor.merchantId, input.saleId);
    const mv = await one<any>(c, "SELECT * FROM money_movements WHERE id=$1 AND merchant_id=$2 AND sale_id=$3 AND kind='payment'", [input.movementId, actor.merchantId, input.saleId]);
    if (!mv) throw notFound("Pago");
    const b = await movementBreakdown(c, mv.id);
    if (input.amountCents > b.refundableLeft) throw new AppError("refund_too_large", "El importe supera lo disponible para devolver de este pago", 409);
    const excessPart = Math.min(input.amountCents, b.excessLeft);
    const appliedPart = input.amountCents - excessPart;
    const r = await one<RefundRow>(
      c,
      `INSERT INTO refunds (merchant_id, sale_id, movement_id, amount_cents, applied_part_cents, excess_part_cents, reduces_price, reason, idempotency_key, requested_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [actor.merchantId, input.saleId, mv.id, input.amountCents, appliedPart, excessPart, input.reducesPrice && appliedPart > 0, reason, idemKey, actor.userId],
    );
    await audit(c, { merchantId: actor.merchantId, actorUserId: actor.userId, action: "refund.requested", entity: "refund", entityId: r!.id, data: { ...input } });
    return r!;
  });
  if (refund.status === "pending") await submitRefund(refund);
  return (await one<RefundRow>(pool(), "SELECT * FROM refunds WHERE id=$1", [refund.id]))!;
}

/** Envía (o reenvía con la misma clave) la devolución al proveedor. */
export async function submitRefund(r: RefundRow) {
  const m = await one<any>(
    pool(),
    "SELECT m.provider, m.provider_object_id, m.method, pa.external_account_id acct FROM money_movements m JOIN provider_accounts pa ON pa.merchant_id=m.merchant_id WHERE m.id=$1",
    [r.movement_id],
  );
  try {
    const st = await provider(m.provider).createRefund(m.acct, { paymentId: m.provider_object_id, amountCents: r.amount_cents, ourRefundId: r.id, method: m.method }, `refund:${r.id}`);
    await completeRefund(r.id, st);
  } catch (e: any) {
    if (e?.type === "StripeInvalidRequestError" || e?.code === "amount_too_large") {
      await pool().query("UPDATE refunds SET status='failed', failure_reason=$2 WHERE id=$1 AND status='pending'", [r.id, String(e.message).slice(0, 300)]);
      throw new AppError("refund_rejected", `El proveedor rechazó la devolución: ${e.message}`, 502);
    }
    // Error transitorio: queda pendiente y la conciliación lo reintenta con la misma clave.
  }
}

/** Aplica el resultado definitivo del proveedor a una devolución nuestra (idempotente). */
export async function completeRefund(refundId: string, st: ProviderRefundState) {
  await tx(async (c) => {
    const r = await one<RefundRow>(c, "SELECT * FROM refunds WHERE id=$1 FOR UPDATE", [refundId]);
    if (!r) return;
    if (!r.provider_refund_id) await c.query("UPDATE refunds SET provider_refund_id=$2 WHERE id=$1", [r.id, st.refundId]);
    if (r.status !== "pending" || st.status === "pending") return;
    if (st.status === "failed") {
      await c.query("UPDATE refunds SET status='failed', completed_at=now() WHERE id=$1", [r.id]);
      await audit(c, { merchantId: r.merchant_id, actor: "provider", action: "refund.failed", entity: "refund", entityId: r.id });
      return;
    }
    await c.query("UPDATE refunds SET status='succeeded', completed_at=now() WHERE id=$1", [r.id]);
    const orig = await one<any>(c, "SELECT provider, method FROM money_movements WHERE id=$1", [r.movement_id]);
    await c.query(
      `INSERT INTO money_movements (merchant_id, sale_id, kind, method, gross_cents, fee_cents, provider, provider_object_id, reverses_movement_id, applied_reversal_cents, refund_id, occurred_at)
       VALUES ($1,$2,'refund',$3,$4,0,$5,$6,$7,$8,$9, now()) ON CONFLICT (provider, kind, provider_object_id) DO NOTHING`,
      [r.merchant_id, r.sale_id, orig.method, r.amount_cents, orig.provider, st.refundId, r.movement_id, r.applied_part_cents, r.id],
    );
    if (r.reduces_price && r.applied_part_cents > 0 && r.sale_id) {
      await c.query(
        "INSERT INTO sale_adjustments (sale_id, merchant_id, kind, delta_cents, reason, actor_user_id, refund_id, before, after) VALUES ($1,$2,'refund_reduction',$3,$4,$5,$6,'{}','{}')",
        [r.sale_id, r.merchant_id, -r.applied_part_cents, `Reducción de precio por devolución: ${r.reason}`, r.requested_by, r.id],
      );
    }
    // Excedente totalmente devuelto: la incidencia queda resuelta con su destino.
    const b = await movementBreakdown(c, r.movement_id);
    if (b.excessLeft === 0) {
      await resolveIncidentByKey(c, `excess:${r.movement_id}`, `Excedente devuelto al cliente (devolución ${r.id.slice(0, 8)})`);
      if (b.applied === 0) await resolveIncidentByKey(c, `late:${r.movement_id}`, `Pago tardío devuelto al cliente (devolución ${r.id.slice(0, 8)})`);
    }
    if (r.sale_id) await refreshCancelledFunds(c, r.sale_id);
    await audit(c, { merchantId: r.merchant_id, actor: "provider", action: "refund.succeeded", entity: "refund", entityId: r.id, data: { providerRefundId: st.refundId, amount: r.amount_cents } });
  });
}

/** Evento o conciliación de un reembolso del proveedor. Los iniciados fuera de la app quedan en revisión. */
export async function syncProviderRefund(providerName: string, accountId: string, refundId: string) {
  const st = await provider(providerName as any).retrieveRefund(accountId, refundId);
  const ours = await one<{ id: string }>(pool(), "SELECT id FROM refunds WHERE provider_refund_id=$1 OR id::text=$2", [refundId, st.ourRefundId ?? ""]);
  if (ours) return completeRefund(ours.id, st);
  const mv = await one<any>(pool(), "SELECT * FROM money_movements WHERE provider=$1 AND kind='payment' AND provider_object_id=$2", [providerName, st.paymentId]);
  await upsertIncident(pool(), {
    merchantId: mv?.merchant_id ?? null,
    saleId: mv?.sale_id ?? null,
    movementId: mv?.id ?? null,
    kind: "unmatched",
    amountCents: st.amountCents,
    dedupeKey: `ext-refund:${providerName}:${refundId}`,
    details: { message: "Reembolso iniciado fuera de la aplicación; revisar y registrar su efecto en la venta", refundId, status: st.status, paymentId: st.paymentId },
  });
}

/** Disputa: abre incidencia y procesa el desenlace del proveedor. Perdida = reversión del importe aplicado. */
export async function syncDispute(providerName: string, accountId: string, disputeId: string) {
  const st = await provider(providerName as any).retrieveDispute(accountId, disputeId);
  const mv = await one<any>(pool(), "SELECT * FROM money_movements WHERE provider=$1 AND kind='payment' AND provider_object_id=$2", [providerName, st.paymentId]);
  const key = `dispute:${providerName}:${disputeId}`;
  await upsertIncident(pool(), {
    merchantId: mv?.merchant_id ?? null,
    saleId: mv?.sale_id ?? null,
    movementId: mv?.id ?? null,
    kind: "dispute",
    amountCents: st.amountCents,
    dedupeKey: key,
    details: { message: "Disputa abierta por el banco del cliente", disputeId, status: st.status, reason: st.reason },
  });
  if (!mv || st.status === "open") return;
  if (st.status === "won") {
    await resolveIncidentByKey(pool(), key, "Disputa ganada: los fondos se conservan");
    return;
  }
  await tx(async (c) => {
    await c.query("SELECT 1 FROM sales WHERE id=$1 FOR UPDATE", [mv.sale_id]);
    const b = await movementBreakdown(c, mv.id);
    const reversal = Math.max(0, Math.min(st.amountCents, b.appliedLeft));
    await c.query(
      `INSERT INTO money_movements (merchant_id, sale_id, kind, method, gross_cents, fee_cents, provider, provider_object_id, reverses_movement_id, applied_reversal_cents, occurred_at)
       VALUES ($1,$2,'dispute_loss',$3,$4,NULL,$5,$6,$7,$8, now()) ON CONFLICT (provider, kind, provider_object_id) DO NOTHING`,
      [mv.merchant_id, mv.sale_id, mv.method, st.amountCents, providerName, disputeId, mv.id, reversal],
    );
    await resolveIncidentByKey(c, key, `Disputa perdida: se revirtieron ${reversal / 100} MXN del importe aplicado; el saldo se actualizó`);
    await audit(c, { merchantId: mv.merchant_id, actor: "provider", action: "dispute.lost", entity: "sale", entityId: mv.sale_id, data: { disputeId, reversal } });
  });
}

/** Destino de fondos de una venta: recibido, aplicado, devuelto, retenido y pendiente de decidir. */
export async function fundsDestination(db: Db, saleId: string) {
  const r = await one<any>(
    db,
    `SELECT
       COALESCE((SELECT SUM(gross_cents) FROM money_movements WHERE sale_id=$1 AND kind='payment'),0)::bigint received,
       COALESCE((SELECT SUM(gross_cents) FROM money_movements WHERE sale_id=$1 AND kind='refund'),0)::bigint refunded,
       COALESCE((SELECT SUM(gross_cents) FROM money_movements WHERE sale_id=$1 AND kind='dispute_loss'),0)::bigint disputed,
       COALESCE((SELECT SUM(amount_cents) FROM refunds WHERE sale_id=$1 AND status='pending'),0)::bigint refund_pending,
       (SELECT resolution FROM incidents WHERE dedupe_key='cancel:'||$1::text AND status='resolved') retained_note`,
    [saleId],
  );
  const received = Number(r.received);
  const refunded = Number(r.refunded);
  const disputed = Number(r.disputed);
  const held = received - refunded - disputed;
  return { receivedCents: received, refundedCents: refunded, disputedCents: disputed, refundPendingCents: Number(r.refund_pending), heldCents: held, retainedNote: r.retained_note as string | null };
}

async function refreshCancelledFunds(c: Db, saleId: string) {
  const s = await one<{ commercial_status: string; merchant_id: string }>(c, "SELECT commercial_status, merchant_id FROM sales WHERE id=$1", [saleId]);
  if (s?.commercial_status !== "cancelled") return;
  const d = await fundsDestination(c, saleId);
  if (d.heldCents <= 0) await resolveIncidentByKey(c, `cancel:${saleId}`, "Todos los fondos fueron devueltos al cliente");
  else await c.query("UPDATE incidents SET amount_cents=$2 WHERE dedupe_key=$1 AND status='open'", [`cancel:${saleId}`, d.heldCents]);
}

/** Cancela la venta. Con dinero recibido, abre incidencia hasta definir el destino de los fondos. */
export async function cancelSale(actor: Actor, saleId: string, reason: string) {
  requireRole(actor, "owner");
  if ((reason?.trim() ?? "").length < 3) throw new AppError("reason_required", "Escribe el motivo de la cancelación");
  const active = await tx(async (c) => {
    const s = await lockSale(c, actor.merchantId, saleId);
    if (s.commercial_status === "cancelled") throw new AppError("already_cancelled", "La venta ya está cancelada", 409);
    await c.query("UPDATE sales SET commercial_status='cancelled', cancelled_at=now(), cancel_reason=$2, updated_at=now() WHERE id=$1", [saleId, reason.trim()]);
    await c.query("INSERT INTO sale_adjustments (sale_id, merchant_id, kind, delta_cents, reason, actor_user_id) VALUES ($1,$2,'cancellation',0,$3,$4)", [saleId, actor.merchantId, reason.trim(), actor.userId]);
    await c.query("UPDATE payment_links SET revoked_at=now(), revoked_by=$2 WHERE sale_id=$1 AND revoked_at IS NULL", [saleId, actor.userId]);
    const d = await fundsDestination(c, saleId);
    if (d.heldCents > 0) {
      await upsertIncident(c, {
        merchantId: actor.merchantId,
        saleId,
        kind: "cancelled_with_funds",
        amountCents: d.heldCents,
        dedupeKey: `cancel:${saleId}`,
        details: { message: "Venta cancelada con dinero recibido: define su destino (devolver o retener con motivo)" },
      });
    }
    await audit(c, { merchantId: actor.merchantId, actorUserId: actor.userId, action: "sale.cancelled", entity: "sale", entityId: saleId, data: { reason, held: d.heldCents } });
    return one<AttemptRow>(c, "SELECT * FROM payment_attempts WHERE sale_id=$1 AND status IN ('created','pending')", [saleId]);
  });
  if (active) {
    const { closeActiveAttempt } = await import("./checkout");
    await closeActiveAttempt(active, "sale_cancelled").catch(() => {});
  }
}

/** Retener fondos de una venta cancelada (p. ej. penalización pactada), con motivo. */
export async function retainCancelledFunds(actor: Actor, saleId: string, note: string) {
  requireRole(actor, "owner");
  if ((note?.trim() ?? "").length < 3) throw new AppError("reason_required", "Escribe el motivo");
  await tx(async (c) => {
    await lockSale(c, actor.merchantId, saleId);
    const d = await fundsDestination(c, saleId);
    await resolveIncidentByKey(c, `cancel:${saleId}`, `Retenidos ${d.heldCents / 100} MXN: ${note.trim()}`, actor.userId);
    await audit(c, { merchantId: actor.merchantId, actorUserId: actor.userId, action: "funds.retained", entity: "sale", entityId: saleId, data: { note, held: d.heldCents } });
  });
}

/** Resolución manual de una incidencia (solo propietario), con nota obligatoria. */
export async function resolveIncident(actor: Actor, incidentId: string, resolution: string) {
  requireRole(actor, "owner");
  if ((resolution?.trim() ?? "").length < 3) throw new AppError("reason_required", "Describe la resolución");
  const r = await pool().query("UPDATE incidents SET status='resolved', resolution=$3, resolved_by=$4, resolved_at=now() WHERE id=$1 AND merchant_id=$2 AND status='open'", [
    incidentId,
    actor.merchantId,
    resolution.trim(),
    actor.userId,
  ]);
  if (!r.rowCount) throw notFound("Incidencia");
  await audit(pool(), { merchantId: actor.merchantId, actorUserId: actor.userId, action: "incident.resolved", entity: "incident", entityId: incidentId, data: { resolution } });
}

/**
 * Aplica a la venta el saldo SPEI del cliente que quedó sin aplicar (excedente/tardío/inferior aceptado).
 * Crea un intento SPEI por el disponible (hasta el saldo de la venta); el proveedor lo aplica de inmediato.
 */
export async function applyCustomerBalance(actor: Actor, saleId: string) {
  requireRole(actor, "owner");
  const s = await one<any>(
    pool(),
    "SELECT s.*, pa.external_account_id acct, pa.provider pname FROM sales s JOIN provider_accounts pa ON pa.merchant_id=s.merchant_id WHERE s.id=$1 AND s.merchant_id=$2",
    [saleId, actor.merchantId],
  );
  if (!s) throw notFound("Venta");
  if (!s.provider_customer_id) throw new AppError("no_balance", "La venta no tiene saldo SPEI del cliente");
  if (s.commercial_status !== "open") throw new AppError("sale_closed", "Reabre la venta (ajusta la fecha límite) antes de aplicar fondos", 409);
  // Cierra un intento SPEI parcialmente fondeado: sus fondos regresan al saldo del cliente.
  const active = await one<AttemptRow>(pool(), "SELECT * FROM payment_attempts WHERE sale_id=$1 AND status IN ('created','pending')", [saleId]);
  if (active) {
    const st = await provider(active.provider as any).closeAttempt(active.provider_account_id, { method: active.method, sessionId: active.provider_session_id, paymentId: active.provider_payment_id });
    const { applyAttemptState } = await import("./ledger");
    await applyAttemptState(active, st.status === "open" ? { ...st, status: "expired" } : st, "owner_apply_balance");
    if (st.status === "succeeded") return { applied: 0, note: "El intento activo ya estaba pagado" };
    await resolveIncidentByKey(pool(), `underpaid:${active.id}`, "Transferencia inferior aceptada como abono por el comercio", actor.userId);
  }
  const cb = await provider(s.pname).listCashBalance(s.acct, s.provider_customer_id);
  const fin = await loadFinancials(pool(), saleId);
  const amount = Math.min(cb.availableCents, fin.balanceCents);
  if (amount <= 0) throw new AppError("no_balance", "No hay saldo del cliente por aplicar o la venta ya está liquidada");
  const attemptId = await tx(async (c) => {
    await lockSale(c, actor.merchantId, saleId);
    const ins = await one<{ id: string }>(
      c,
      `INSERT INTO payment_attempts (sale_id, merchant_id, method, amount_cents, idempotency_key, provider, provider_account_id, expires_at)
       VALUES ($1,$2,'spei',$3,'attempt:' || gen_random_uuid(),$4,$5, now() + interval '1 hour') RETURNING id`,
      [saleId, actor.merchantId, amount, s.pname, s.acct],
    );
    await audit(c, { merchantId: actor.merchantId, actorUserId: actor.userId, action: "balance.apply", entity: "attempt", entityId: ins!.id, data: { amount } });
    return ins!.id;
  });
  const { ensureProviderObjectPublic } = await import("./checkout");
  await ensureProviderObjectPublic(attemptId);
  const { syncCashBalance } = await import("./ledger");
  await syncCashBalance(s.pname, s.acct, s.provider_customer_id);
  const a = await getAttempt(pool(), attemptId);
  return { applied: a?.status === "confirmed" ? amount : 0, status: a?.status };
}

export async function listIncidents(db: Db, merchantId: string, status: "open" | "resolved" | "all" = "open") {
  return q<any>(
    db,
    `SELECT i.*, s.folio, s.concept FROM incidents i LEFT JOIN sales s ON s.id=i.sale_id
      WHERE i.merchant_id=$1 AND ($2='all' OR i.status=$2) ORDER BY i.created_at DESC LIMIT 200`,
    [merchantId, status],
  );
}
