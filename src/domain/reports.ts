import { q, one, pool, type Db } from "@/lib/db";
import { localDate, formatDateTime } from "@/lib/time";
import type { Actor } from "./auth";
import { forbidden, AppError } from "@/lib/errors";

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
            m.sale_id, s.folio, s.concept, me.timezone, s.created_by seller_id, u.name seller_name,
            COALESCE((SELECT SUM(amount_cents) FROM fund_applications fa WHERE fa.movement_id=m.id),0)::bigint applied_cents
       FROM money_movements m JOIN merchants me ON me.id=m.merchant_id LEFT JOIN sales s ON s.id=m.sale_id
       LEFT JOIN users u ON u.id=s.created_by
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

export type CloseChannel = "debit" | "credit" | "card" | "spei";
export interface CloseLine {
  count: number;
  grossCents: number;
  feeCents: number;
  netCents: number;
  /** Abonos cuya comisión aún no informa la pasarela (su neto es provisional). */
  pendingFees: number;
}
const emptyLine = (): CloseLine => ({ count: 0, grossCents: 0, feeCents: 0, netCents: 0, pendingFees: 0 });
const addTo = (l: CloseLine, gross: number, fee: number | null) => {
  l.count++;
  l.grossCents += gross;
  l.feeCents += fee ?? 0;
  l.netCents += gross - (fee ?? 0);
  if (fee == null && gross > 0) l.pendingFees++;
};
export const channelOf = (method: string | null, funding: string | null): CloseChannel =>
  method === "spei" ? "spei" : funding === "debit" ? "debit" : funding === "credit" ? "credit" : "card";

/** Hoy (AAAA-MM-DD) en la zona del comercio. */
export const todayLocal = (tz: string, now = new Date()) => localDate(now, tz);

/**
 * Corte del día: movimientos confirmados en el día local del comercio, desglosados por método y por
 * vendedor (quien creó la venta). Los totales usan las mismas reglas que `merchantSummary`, de modo que
 * el corte de un día cuadra con el resumen filtrado a ese día y con el CSV.
 */
export async function dailyClose(actor: Actor, date: string, db: Db = pool()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date)
    throw new AppError("invalid_date", "Fecha inválida (usa AAAA-MM-DD)");
  const rows = await merchantMovements(db, actor.merchantId, { from: date, to: date });
  const byChannel: Record<CloseChannel, CloseLine> = { debit: emptyLine(), credit: emptyLine(), card: emptyLine(), spei: emptyLine() };
  const sellers = new Map<string, CloseLine & { name: string }>();
  const outflows: { id: string; kind: string; method: string | null; grossCents: number; feeCents: number; folio: number | null; concept: string | null; saleId: string | null; at: Date }[] = [];
  const payments = emptyLine();
  let outCents = 0,
    outFees = 0;
  for (const r of rows) {
    const gross = Number(r.gross_cents);
    const fee = r.fee_cents == null ? null : Number(r.fee_cents);
    if (r.kind === "payment") {
      addTo(byChannel[channelOf(r.method, r.card_funding)], gross, fee);
      addTo(payments, gross, fee);
      const key = r.seller_id ?? "none";
      if (!sellers.has(key)) sellers.set(key, { name: r.seller_name ?? "Sin venta asociada", ...emptyLine() });
      addTo(sellers.get(key)!, gross, fee);
    } else {
      // Devoluciones y disputas perdidas restan; una disputa revertida devuelve el importe (mismo signo que el resumen).
      outCents += sign(r.kind) * -gross;
      outFees += fee ?? 0;
      outflows.push({ id: r.id, kind: r.kind, method: r.method, grossCents: sign(r.kind) * gross, feeCents: fee ?? 0, folio: r.folio, concept: r.concept, saleId: r.sale_id, at: r.occurred_at });
    }
  }
  const receipts = rows.filter((r) => r.kind === "payment" && r.receipt_number).map((r) => r.receipt_number as string);
  return {
    date,
    timezone: actor.timezone,
    byChannel,
    sellers: [...sellers.values()].sort((a, b) => b.grossCents - a.grossCents || a.name.localeCompare(b.name, "es")),
    payments,
    outflows,
    totals: {
      grossCents: payments.grossCents,
      feeCents: payments.feeCents + outFees,
      refundCents: outCents,
      netCents: payments.grossCents - outCents - payments.feeCents - outFees,
      pendingFees: payments.pendingFees,
    },
    receipts: { count: receipts.length, first: receipts[0] ?? null, last: receipts[receipts.length - 1] ?? null },
    movements: rows.map((r) => ({
      id: r.id,
      kind: r.kind as string,
      channel: r.kind === "payment" ? channelOf(r.method, r.card_funding) : null,
      method: r.method as string | null,
      cardFunding: r.card_funding as string | null,
      grossCents: sign(r.kind) * Number(r.gross_cents),
      feeCents: r.fee_cents == null ? null : Number(r.fee_cents),
      receipt: r.receipt_number as string | null,
      folio: r.folio as number | null,
      concept: r.concept as string | null,
      saleId: r.sale_id as string | null,
      seller: r.seller_name as string | null,
      at: r.occurred_at as Date,
    })),
  };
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
