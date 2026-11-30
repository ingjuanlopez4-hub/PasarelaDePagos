import { q, one, pool, type Db } from "@/lib/db";
import { localDate, formatDateTime } from "@/lib/time";
import type { Actor } from "./auth";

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
