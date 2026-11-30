import type pg from "pg";
import { q, one, tx, pool, type Db } from "@/lib/db";
import { AppError, notFound } from "@/lib/errors";
import { audit } from "@/lib/audit";
import { opaqueToken } from "@/lib/crypto";
import { endOfLocalDay } from "@/lib/time";
import { MoneyError } from "@/lib/money";
import { requireRole, type Actor } from "./auth";
import { computeFinancials, paymentWindow, validateTerms, validateTotal, type DepositType, type Financials, type PaymentWindow } from "./rules";

export interface SaleInput {
  concept: string;
  totalCents: number;
  mode: "full" | "layaway";
  depositType?: DepositType;
  depositValue?: number;
  minInstallmentCents?: number;
  dueDate?: string | null; // AAAA-MM-DD en zona del comercio
}

export interface SaleRow {
  id: string;
  merchant_id: string;
  folio: number;
  concept: string;
  original_total_cents: number;
  mode: "full" | "layaway";
  commercial_status: "open" | "expired" | "cancelled";
  frozen_at: Date | null;
  provider_customer_id: string | null;
  created_at: Date;
  created_by: string;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  deposit_type: DepositType | null;
  deposit_value: number | null;
  deposit_cents: number | null;
  min_installment_cents: number | null;
  due_at: Date | null;
  merchant_name: string;
  timezone: string;
  links_paused: boolean;
}

function wrapMoney<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof MoneyError) throw new AppError("invalid_amount", e.message);
    throw e;
  }
}

function validateInput(input: SaleInput, tz: string) {
  const concept = input.concept?.trim() ?? "";
  if (concept.length < 2 || concept.length > 200) throw new AppError("invalid_concept", "Escribe un concepto de 2 a 200 caracteres");
  if (input.mode !== "full" && input.mode !== "layaway") throw new AppError("invalid_mode", "Elige pago total o apartado");
  let terms: { depositType: DepositType; depositValue: number; depositCents: number; minInstallmentCents: number; dueAt: Date | null } | null = null;
  wrapMoney(() => validateTotal(input.totalCents));
  if (input.mode === "layaway") {
    if (!input.depositType || input.depositValue == null || input.minInstallmentCents == null)
      throw new AppError("invalid_terms", "Completa el anticipo y el abono mínimo");
    const { depositCents } = wrapMoney(() =>
      validateTerms({ totalCents: input.totalCents, depositType: input.depositType!, depositValue: input.depositValue!, minInstallmentCents: input.minInstallmentCents! }),
    );
    let dueAt: Date | null = null;
    if (input.dueDate) {
      try {
        dueAt = endOfLocalDay(input.dueDate, tz);
      } catch {
        throw new AppError("invalid_date", "Fecha límite inválida");
      }
      if (dueAt.getTime() < Date.now()) throw new AppError("invalid_date", "La fecha límite no puede estar en el pasado");
    }
    terms = { depositType: input.depositType, depositValue: input.depositValue, depositCents, minInstallmentCents: input.minInstallmentCents, dueAt };
  }
  return { concept, terms };
}

export async function createSale(actor: Actor, input: SaleInput) {
  return tx(async (c) => {
    const m = await one<{ timezone: string }>(c, "SELECT timezone FROM merchants WHERE id=$1 FOR UPDATE", [actor.merchantId]);
    const { concept, terms } = validateInput(input, m!.timezone);
    const folio = (await one<{ n: number }>(c, "SELECT COALESCE(MAX(folio),0)+1 n FROM sales WHERE merchant_id=$1", [actor.merchantId]))!.n;
    const s = await one<{ id: string }>(
      c,
      "INSERT INTO sales (merchant_id, created_by, folio, concept, original_total_cents, mode) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
      [actor.merchantId, actor.userId, folio, concept, input.totalCents, input.mode],
    );
    if (terms) {
      await c.query(
        "INSERT INTO layaway_terms (sale_id, merchant_id, deposit_type, deposit_value, deposit_cents, min_installment_cents, due_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [s!.id, actor.merchantId, terms.depositType, terms.depositValue, terms.depositCents, terms.minInstallmentCents, terms.dueAt],
      );
    }
    const token = opaqueToken();
    await c.query("INSERT INTO payment_links (sale_id, merchant_id, token) VALUES ($1,$2,$3)", [s!.id, actor.merchantId, token]);
    await audit(c, { merchantId: actor.merchantId, actorUserId: actor.userId, action: "sale.created", entity: "sale", entityId: s!.id, data: { ...input } });
    return { id: s!.id, folio, token };
  });
}

/** Edición libre solo antes del primer intento de cobro. */
export async function updateSale(actor: Actor, saleId: string, input: SaleInput) {
  return tx(async (c) => {
    const s = await lockSale(c, actor.merchantId, saleId);
    if (s.frozen_at) throw new AppError("sale_frozen", "El precio y las condiciones quedaron congelados tras el primer intento de cobro. Registra un ajuste.", 409);
    if (s.commercial_status !== "open") throw new AppError("sale_closed", "La venta no está abierta", 409);
    const { concept, terms } = validateInput(input, s.timezone);
    const before = await snapshot(c, saleId);
    await c.query("UPDATE sales SET concept=$2, original_total_cents=$3, mode=$4, updated_at=now() WHERE id=$1", [saleId, concept, input.totalCents, input.mode]);
    await c.query("DELETE FROM layaway_terms WHERE sale_id=$1", [saleId]);
    if (terms) {
      await c.query(
        "INSERT INTO layaway_terms (sale_id, merchant_id, deposit_type, deposit_value, deposit_cents, min_installment_cents, due_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [saleId, actor.merchantId, terms.depositType, terms.depositValue, terms.depositCents, terms.minInstallmentCents, terms.dueAt],
      );
    }
    await audit(c, { merchantId: actor.merchantId, actorUserId: actor.userId, action: "sale.edited", entity: "sale", entityId: saleId, data: { before, after: input } });
  });
}

async function snapshot(c: Db, saleId: string) {
  return one(c, "SELECT s.concept, s.original_total_cents, s.mode, t.* FROM sales s LEFT JOIN layaway_terms t ON t.sale_id=s.id WHERE s.id=$1", [saleId]);
}

/**
 * Ajustes tras el congelamiento (solo propietario): cambio de precio, condiciones o fecha.
 * Conserva importes originales; registra motivo, actor y fecha.
 */
export async function adjustSale(
  actor: Actor,
  saleId: string,
  input: { reason: string; newTotalCents?: number; newMinInstallmentCents?: number; newDueDate?: string | null },
) {
  requireRole(actor, "owner");
  const reason = input.reason?.trim() ?? "";
  if (reason.length < 3) throw new AppError("reason_required", "Escribe el motivo del ajuste");
  return tx(async (c) => {
    const s = await lockSale(c, actor.merchantId, saleId);
    if (s.commercial_status === "cancelled") throw new AppError("sale_closed", "La venta está cancelada", 409);
    const fin = await loadFinancials(c, saleId);
    const before = await snapshot(c, saleId);
    if (input.newTotalCents != null && input.newTotalCents !== fin.currentTotalCents) {
      wrapMoney(() => validateTotal(input.newTotalCents!));
      if (input.newTotalCents < fin.collectedCents)
        throw new AppError("below_collected", "El nuevo precio es menor a lo cobrado. Registra primero una devolución con reducción de precio.", 409);
      const delta = input.newTotalCents - fin.currentTotalCents;
      await c.query("INSERT INTO sale_adjustments (sale_id, merchant_id, kind, delta_cents, reason, actor_user_id, before, after) VALUES ($1,$2,'price_change',$3,$4,$5,$6,$7)", [
        saleId,
        actor.merchantId,
        delta,
        reason,
        actor.userId,
        JSON.stringify({ totalCents: fin.currentTotalCents }),
        JSON.stringify({ totalCents: input.newTotalCents }),
      ]);
    }
    if (s.mode === "layaway" && (input.newMinInstallmentCents != null || input.newDueDate !== undefined)) {
      const changes: Record<string, unknown> = {};
      if (input.newMinInstallmentCents != null && input.newMinInstallmentCents !== s.min_installment_cents) {
        if (input.newMinInstallmentCents < 1000) throw new AppError("invalid_amount", "El abono mínimo debe ser de al menos $10.00");
        changes.minInstallmentCents = input.newMinInstallmentCents;
        await c.query("UPDATE layaway_terms SET min_installment_cents=$2 WHERE sale_id=$1", [saleId, input.newMinInstallmentCents]);
      }
      if (input.newDueDate !== undefined) {
        const dueAt = input.newDueDate ? endOfLocalDay(input.newDueDate, s.timezone) : null;
        if (dueAt && dueAt.getTime() < Date.now()) throw new AppError("invalid_date", "La fecha límite no puede estar en el pasado");
        changes.dueAt = dueAt;
        await c.query("UPDATE layaway_terms SET due_at=$2 WHERE sale_id=$1", [saleId, dueAt]);
        if (s.commercial_status === "expired") {
          await c.query("UPDATE sales SET commercial_status='open', updated_at=now() WHERE id=$1", [saleId]);
          changes.reopened = true;
        }
      }
      if (Object.keys(changes).length) {
        await c.query("INSERT INTO sale_adjustments (sale_id, merchant_id, kind, delta_cents, reason, actor_user_id, before, after) VALUES ($1,$2,'terms_change',0,$3,$4,$5,$6)", [
          saleId,
          actor.merchantId,
          reason,
          actor.userId,
          JSON.stringify(before),
          JSON.stringify(changes),
        ]);
      }
    }
    await audit(c, { merchantId: actor.merchantId, actorUserId: actor.userId, action: "sale.adjusted", entity: "sale", entityId: saleId, data: { ...input } });
  });
}

const SALE_SELECT = `
  SELECT s.*, t.deposit_type, t.deposit_value, t.deposit_cents, t.min_installment_cents, t.due_at,
         m.name merchant_name, m.timezone, m.links_paused
    FROM sales s JOIN merchants m ON m.id=s.merchant_id
    LEFT JOIN layaway_terms t ON t.sale_id=s.id`;

/** Bloquea la venta (FOR UPDATE) verificando que pertenezca al comercio. */
export async function lockSale(c: pg.PoolClient, merchantId: string, saleId: string): Promise<SaleRow> {
  const locked = await one(c, "SELECT id FROM sales WHERE id=$1 AND merchant_id=$2 FOR UPDATE", [saleId, merchantId]);
  if (!locked) throw notFound("Venta");
  return (await one<SaleRow>(c, `${SALE_SELECT} WHERE s.id=$1`, [saleId]))!;
}

export async function getSale(db: Db, merchantId: string, saleId: string): Promise<SaleRow> {
  if (!/^[0-9a-f-]{36}$/i.test(saleId)) throw notFound("Venta");
  const s = await one<SaleRow>(db, `${SALE_SELECT} WHERE s.id=$1 AND s.merchant_id=$2`, [saleId, merchantId]);
  if (!s) throw notFound("Venta");
  return s;
}

export async function loadFinancials(db: Db, saleId: string): Promise<Financials> {
  const r = await one<any>(db, "SELECT * FROM sale_balances WHERE sale_id=$1", [saleId]);
  if (!r) throw notFound("Venta");
  return computeFinancials({
    originalTotalCents: Number(r.original_total_cents),
    adjustmentsCents: Number(r.adjustments_cents),
    appliedCents: Number(r.applied_cents),
    reversedAppliedCents: Number(r.reversed_applied_cents),
    inVerificationCents: Number(r.in_verification_cents),
  });
}

export function windowFor(s: SaleRow, fin: Financials): PaymentWindow {
  return paymentWindow({
    mode: s.mode,
    commercialStatus: s.commercial_status,
    fin,
    depositCents: s.deposit_cents ?? undefined,
    minInstallmentCents: s.min_installment_cents ?? undefined,
  });
}

export interface SaleFilters {
  status?: string; // open|expired|cancelled|paid|partial|none|due_soon|overdue
  q?: string;
  from?: string; // AAAA-MM-DD en la zona del comercio
  to?: string;
  limit?: number;
}

/** Días hacia adelante que cuentan como «por vencer». */
export const DUE_SOON_DAYS = 7;

/**
 * Filtro de estado en SQL (antes se filtraba en memoria después del LIMIT y se perdían filas).
 * Las fechas se interpretan como días locales del comercio.
 */
const STATUS_SQL: Record<string, string> = {
  open: "s.commercial_status='open'",
  expired: "s.commercial_status='expired'",
  cancelled: "s.commercial_status='cancelled'",
  paid: "b.balance_cents<=0",
  partial: "b.balance_cents>0 AND b.collected_cents>0",
  none: "b.balance_cents>0 AND b.collected_cents=0",
  due_soon: `s.commercial_status='open' AND b.balance_cents>0 AND t.due_at IS NOT NULL AND t.due_at < now() + interval '${DUE_SOON_DAYS} days'`,
  overdue: "s.commercial_status='expired' AND b.balance_cents>0",
};

export async function listSales(actor: Actor, f: SaleFilters = {}, db: Db = pool()) {
  const statusSql = f.status && STATUS_SQL[f.status] ? STATUS_SQL[f.status] : "TRUE";
  const dateOk = (d?: string) => (d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null);
  const limit = Math.min(Math.max(f.limit ?? 500, 1), 500);
  return q<any>(
    db,
    `SELECT s.id, s.folio, s.concept, s.mode, s.commercial_status, s.created_at, s.original_total_cents, t.due_at,
            b.current_total_cents::bigint total, b.collected_cents::bigint collected, b.balance_cents::bigint balance,
            b.in_verification_cents::bigint in_verification,
            EXISTS (SELECT 1 FROM incidents i WHERE i.sale_id=s.id AND i.status='open') has_incident
       FROM sales s JOIN sale_balances b ON b.sale_id=s.id JOIN merchants me ON me.id=s.merchant_id
       LEFT JOIN layaway_terms t ON t.sale_id=s.id
      WHERE s.merchant_id=$1
        AND ($2::text IS NULL OR s.concept ILIKE '%'||$2||'%' OR s.folio::text=$2)
        AND ($3::date IS NULL OR s.created_at >= ($3::date::timestamp AT TIME ZONE me.timezone))
        AND ($4::date IS NULL OR s.created_at < (($4::date + 1)::timestamp AT TIME ZONE me.timezone))
        AND ${statusSql}
      ORDER BY ${f.status === "due_soon" ? "t.due_at ASC," : ""} s.created_at DESC LIMIT $5`,
    [actor.merchantId, f.q || null, dateOk(f.from), dateOk(f.to), limit],
  );
}

/** Tablero de cobranza de apartados: cuánto falta, qué vence pronto y qué venció con saldo. */
export async function collectionsSummary(db: Db, merchantId: string) {
  const r = await one<any>(
    db,
    `SELECT count(*) FILTER (WHERE s.commercial_status='open' AND s.mode='layaway' AND b.balance_cents>0 AND b.collected_cents>0)::int active_layaways,
            COALESCE(SUM(b.balance_cents) FILTER (WHERE s.commercial_status='open' AND s.mode='layaway' AND b.balance_cents>0 AND b.collected_cents>0),0)::bigint active_balance,
            count(*) FILTER (WHERE ${STATUS_SQL.due_soon})::int due_soon,
            COALESCE(SUM(b.balance_cents) FILTER (WHERE ${STATUS_SQL.due_soon}),0)::bigint due_soon_balance,
            count(*) FILTER (WHERE ${STATUS_SQL.overdue})::int overdue,
            COALESCE(SUM(b.balance_cents) FILTER (WHERE ${STATUS_SQL.overdue}),0)::bigint overdue_balance
       FROM sales s JOIN sale_balances b ON b.sale_id=s.id LEFT JOIN layaway_terms t ON t.sale_id=s.id
      WHERE s.merchant_id=$1`,
    [merchantId],
  );
  return {
    activeLayaways: r.active_layaways as number,
    activeBalanceCents: r.active_balance as number,
    dueSoon: r.due_soon as number,
    dueSoonBalanceCents: r.due_soon_balance as number,
    overdue: r.overdue as number,
    overdueBalanceCents: r.overdue_balance as number,
  };
}

export async function activeLink(db: Db, saleId: string) {
  return one<{ id: string; token: string; created_at: Date }>(db, "SELECT id, token, created_at FROM payment_links WHERE sale_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1", [saleId]);
}

/** Revoca el enlace vigente y opcionalmente emite uno nuevo. */
export async function revokeLink(actor: Actor, saleId: string, reissue: boolean) {
  return tx(async (c) => {
    await lockSale(c, actor.merchantId, saleId);
    await c.query("UPDATE payment_links SET revoked_at=now(), revoked_by=$2 WHERE sale_id=$1 AND revoked_at IS NULL", [saleId, actor.userId]);
    let token: string | null = null;
    if (reissue) {
      token = opaqueToken();
      await c.query("INSERT INTO payment_links (sale_id, merchant_id, token) VALUES ($1,$2,$3)", [saleId, actor.merchantId, token]);
    }
    await audit(c, { merchantId: actor.merchantId, actorUserId: actor.userId, action: reissue ? "link.reissued" : "link.revoked", entity: "sale", entityId: saleId });
    return token;
  });
}

/** Pausa/reanuda todos los enlaces del comercio (procedimiento operativo del piloto). */
export async function setLinksPaused(actor: Actor, paused: boolean) {
  requireRole(actor, "owner");
  await tx(async (c) => {
    await c.query("UPDATE merchants SET links_paused=$2 WHERE id=$1", [actor.merchantId, paused]);
    await audit(c, { merchantId: actor.merchantId, actorUserId: actor.userId, action: paused ? "links.paused" : "links.resumed", entity: "merchant", entityId: actor.merchantId });
  });
}

/** Marca vencidas las ventas con fecha límite pasada y saldo. Devuelve ids para cerrar intentos. */
export async function expireDueSales(db: Db = pool()): Promise<string[]> {
  const rows = await q<{ id: string; merchant_id: string }>(
    db,
    `UPDATE sales s SET commercial_status='expired', updated_at=now()
       FROM layaway_terms t, sale_balances b
      WHERE t.sale_id=s.id AND b.sale_id=s.id AND s.commercial_status='open'
        AND t.due_at IS NOT NULL AND t.due_at < now() AND b.balance_cents > 0
      RETURNING s.id, s.merchant_id`,
  );
  for (const r of rows) await audit(db, { merchantId: r.merchant_id, actor: "system", action: "sale.expired", entity: "sale", entityId: r.id });
  return rows.map((r) => r.id);
}
