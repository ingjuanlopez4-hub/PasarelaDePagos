import { q, one, pool, type Db } from "@/lib/db";
import { localDate, formatDateTime } from "@/lib/time";
import type { Actor } from "./auth";
import { forbidden } from "@/lib/errors";

export interface MovementFilters {
  from?: string;
  to?: string;
  saleId?: string;
}

/** Movimientos confirmados del comercio. Pagos en positivo; devoluciones y disputas perdidas en negativo. */
export async function merchantMovements(db: Db, merchantId: string, f: MovementFilters = {}) {
  return q<any>(
    db,
    `SELECT m.id, m.kind, m.method, m.card_funding, m.gross_cents, m.fee_cents, m.receipt_number, m.occurred_at,
            m.sale_id, s.folio, s.concept, me.timezone,
            COALESCE((SELECT SUM(amount_cents) FROM fund_applications fa WHERE fa.movement_id=m.id),0)::bigint applied_cents
       FROM money_movements m JOIN merchants me ON me.id=m.merchant_id LEFT JOIN sales s ON s.id=m.sale_id
      WHERE m.merchant_id=$1
        AND ($2::date IS NULL OR m.occurred_at >= ($2::date::timestamp AT TIME ZONE me.timezone))
        AND ($3::date IS NULL OR m.occurred_at < (($3::date + 1)::timestamp AT TIME ZONE me.timezone))
        AND ($4::uuid IS NULL OR m.sale_id=$4)
      ORDER BY m.occurred_at, m.created_at`,
    [merchantId, f.from || null, f.to || null, f.saleId || null],
  );
}

const sign = (kind: string) => (kind === "payment" || kind === "dispute_reversal" ? 1 : -1);
const pesos = (c: number) => (c / 100).toFixed(2);
const csvCell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function exportMovementsCsv(actor: Actor, f: MovementFilters, db: Db = pool()) {
  const rows = await merchantMovements(db, actor.merchantId, f);
  const header = ["fecha_local", "folio", "concepto", "tipo", "metodo", "tarjeta", "comprobante", "bruto", "comision", "neto", "aplicado", "movimiento_id", "venta_id"];
  const lines = [header.join(",")];
  for (const r of rows) {
    const s = sign(r.kind);
    const fee = r.fee_cents ?? 0;
    lines.push(
      [
        `${localDate(new Date(r.occurred_at), r.timezone)} ${formatDateTime(r.occurred_at, r.timezone).split(", ").pop()}`,
        r.folio ?? "",
        r.concept ?? "",
        r.kind,
        r.method ?? "",
        r.card_funding ?? "",
        r.receipt_number ?? "",
        pesos(s * r.gross_cents),
        pesos(fee),
        pesos(s * r.gross_cents - fee),
        pesos(Number(r.applied_cents)),
        r.id,
        r.sale_id ?? "",
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return lines.join("\n") + "\n";
}

/** Resumen del comercio: bruto, comisiones y neto por separado. */
export async function merchantSummary(db: Db, merchantId: string, f: MovementFilters = {}) {
  const rows = await merchantMovements(db, merchantId, f);
  let gross = 0,
    fees = 0,
    refunds = 0,
    pendingFees = 0;
  for (const r of rows) {
    if (r.kind === "payment") gross += r.gross_cents;
    else refunds += sign(r.kind) * -r.gross_cents;
    if (r.fee_cents == null && r.kind === "payment") pendingFees++;
    fees += r.fee_cents ?? 0;
  }
  const bal = await one<any>(
    db,
    `SELECT COALESCE(SUM(balance_cents) FILTER (WHERE s.commercial_status='open' AND balance_cents>0),0)::bigint receivable,
            COALESCE(SUM(in_verification_cents),0)::bigint verifying
       FROM sale_balances b JOIN sales s ON s.id=b.sale_id WHERE b.merchant_id=$1`,
    [merchantId],
  );
  return { grossCents: gross, feeCents: fees, refundCents: refunds, netCents: gross - refunds - fees, pendingFees, receivableCents: Number(bal.receivable), verifyingCents: Number(bal.verifying), count: rows.length };
}

export interface AuditFilters {
  actor?: "user" | "system" | "provider" | "customer";
  /** Paginación por cursor: id de la última fila vista. */
  beforeId?: number;
  limit?: number;
}

/** Bitácora del comercio (solo propietario), más reciente primero, con la venta relacionada cuando existe. */
export async function merchantAuditLog(actor: Actor, f: AuditFilters = {}, db: Db = pool()) {
  if (actor.role !== "owner") throw forbidden();
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 200);
  const rows = await q<any>(
    db,
    `SELECT a.id, a.actor, a.action, a.entity, a.entity_id, a.data, a.at, u.name actor_name,
            s.id sale_id, s.folio, s.concept
       FROM audit_log a
       LEFT JOIN users u ON u.id=a.actor_user_id
       LEFT JOIN payment_attempts pa ON a.entity='attempt' AND pa.id::text=a.entity_id AND pa.merchant_id=a.merchant_id
       LEFT JOIN refunds r ON a.entity='refund' AND r.id::text=a.entity_id AND r.merchant_id=a.merchant_id
       LEFT JOIN sales s ON s.merchant_id=a.merchant_id
            AND s.id::text = CASE a.entity WHEN 'sale' THEN a.entity_id WHEN 'attempt' THEN pa.sale_id::text WHEN 'refund' THEN r.sale_id::text END
      WHERE a.merchant_id=$1
        AND ($2::text IS NULL OR a.actor=$2)
        AND ($3::bigint IS NULL OR a.id < $3)
      ORDER BY a.id DESC
      LIMIT $4`,
    [actor.merchantId, f.actor ?? null, f.beforeId ?? null, limit + 1],
  );
  return { rows: rows.slice(0, limit), nextBeforeId: rows.length > limit ? Number(rows[limit - 1].id) : null };
}
