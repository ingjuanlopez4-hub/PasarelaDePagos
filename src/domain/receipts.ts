import { one, type Db } from "@/lib/db";
import type { ReceiptData } from "@/app/Receipt";

/**
 * Datos del comprobante. El saldo posterior se calcula con las aplicaciones hasta ese abono
 * (incluido) y el total vigente, de modo que cada comprobante es estable en el tiempo.
 */
export async function receiptData(db: Db, where: { movementId: string; merchantId?: string; saleId?: string; receiptNumber?: string }): Promise<ReceiptData | null> {
  const r = await one<any>(
    db,
    `SELECT m.*, s.folio, s.concept, s.original_total_cents, me.name merchant_name, me.timezone,
       COALESCE((SELECT amount_cents FROM fund_applications WHERE movement_id=m.id),0) applied
     FROM money_movements m JOIN sales s ON s.id=m.sale_id JOIN merchants me ON me.id=m.merchant_id
     WHERE m.kind='payment' AND ($1::uuid IS NULL OR m.id=$1) AND ($2::uuid IS NULL OR m.merchant_id=$2)
       AND ($3::uuid IS NULL OR m.sale_id=$3) AND ($4::text IS NULL OR m.receipt_number=$4)`,
    [where.movementId || null, where.merchantId ?? null, where.saleId ?? null, where.receiptNumber ?? null],
  );
  if (!r) return null;
  // Corte en el propio movimiento, comparando marcas de tiempo en SQL (JS Date pierde microsegundos).
  const t = await one<any>(
    db,
    `WITH me AS (SELECT occurred_at, created_at FROM money_movements WHERE id=$1)
     SELECT
       s.original_total_cents + COALESCE((SELECT SUM(delta_cents) FROM sale_adjustments a WHERE a.sale_id=s.id AND a.created_at <= (SELECT created_at FROM me)),0) total,
       COALESCE((SELECT SUM(fa.amount_cents) FROM fund_applications fa JOIN money_movements mm ON mm.id=fa.movement_id
                  WHERE fa.sale_id=s.id AND (mm.occurred_at, mm.created_at) <= (SELECT occurred_at, created_at FROM me)),0) applied,
       COALESCE((SELECT SUM(applied_reversal_cents) FROM money_movements x WHERE x.sale_id=s.id AND x.kind IN ('refund','dispute_loss')
                  AND x.created_at <= (SELECT created_at FROM me)),0) reversed
     FROM sales s WHERE s.id=$2`,
    [r.id, r.sale_id],
  );
  const total = Number(t.total);
  return {
    merchantName: r.merchant_name,
    timezone: r.timezone,
    receiptNumber: r.receipt_number,
    folio: r.folio,
    concept: r.concept,
    occurredAt: r.occurred_at,
    method: r.method,
    cardFunding: r.card_funding,
    grossCents: r.gross_cents,
    appliedCents: Number(r.applied),
    totalCents: total,
    balanceAfterCents: total - Number(t.applied) + Number(t.reversed),
    providerRef: `…${String(r.provider_object_id).slice(-8)}`,
  };
}
