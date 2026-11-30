import { makeMerchant, payCard, deliverEvents } from "../helpers";
import { describe, it, expect, afterAll, beforeEach } from "vitest";
import { pool, closePool } from "@/lib/db";
import { createSale, listSales, collectionsSummary, expireDueSales } from "@/domain/sales";
import { startPayment } from "@/domain/checkout";
import { setSimControl } from "@/provider/simulator";

beforeEach(async () => {
  await setSimControl({ suppress: [], fail_next_create_response: false });
  await pool().query("UPDATE sim.outbox SET delivered=true");
});
afterAll(async () => {
  await closePool();
});

async function pay(token: string, amountCents: number) {
  const a = await startPayment(token, { method: "card", amountCents });
  await payCard(a.checkoutUrl!, "4242424242424242");
  await deliverEvents();
}
const plan = { mode: "layaway" as const, depositType: "amount" as const, depositValue: 100000, minInstallmentCents: 50000 };

describe("Panel · filtros de ventas", () => {
  it("estados en SQL: el LIMIT ya no oculta ventas que sí cumplen el filtro; por vencer y vencidas con saldo; resumen de cobranza", async () => {
    const m = await makeMerchant("Cobranza Roble");
    const paid = await createSale(m.seller, { concept: "Liquidada antigua", totalCents: 50000, mode: "full" });
    await pay(paid.token, 50000);
    const soon = await createSale(m.seller, { concept: "Apartado por vencer", totalCents: 400000, ...plan, dueDate: "2099-01-01" });
    await pay(soon.token, 100000);
    const late = await createSale(m.seller, { concept: "Apartado vencido", totalCents: 300000, ...plan, dueDate: "2099-01-01" });
    await pay(late.token, 100000);
    const calm = await createSale(m.seller, { concept: "Apartado sin prisa", totalCents: 200000, ...plan });
    await pay(calm.token, 100000);
    await createSale(m.seller, { concept: "Sin abonos reciente", totalCents: 90000, mode: "full" });
    await pool().query("UPDATE layaway_terms SET due_at = now() + interval '3 days' WHERE sale_id=$1", [soon.id]);
    await pool().query("UPDATE layaway_terms SET due_at = now() - interval '1 hour' WHERE sale_id=$1", [late.id]);
    await expireDueSales();

    // Antes: LIMIT en SQL y filtro en memoria -> con limit 1 la liquidada (la más antigua) desaparecía.
    expect((await listSales(m.owner, { status: "paid", limit: 1 })).map((s) => s.concept)).toEqual(["Liquidada antigua"]);
    expect((await listSales(m.owner, { status: "due_soon" })).map((s) => s.concept)).toEqual(["Apartado por vencer"]);
    expect((await listSales(m.owner, { status: "overdue" })).map((s) => s.concept)).toEqual(["Apartado vencido"]);
    expect((await listSales(m.owner, { status: "none" })).map((s) => s.concept)).toEqual(["Sin abonos reciente"]);
    expect((await listSales(m.owner, { status: "partial" })).map((s) => s.concept).sort()).toEqual(["Apartado por vencer", "Apartado sin prisa", "Apartado vencido"]);
    expect(await listSales(m.owner, { from: "fecha-mala", status: "inventado" })).toHaveLength(5);

    expect(await collectionsSummary(pool(), m.owner.merchantId)).toEqual({
      activeLayaways: 2,
      activeBalanceCents: 300000 + 100000,
      dueSoon: 1,
      dueSoonBalanceCents: 300000,
      overdue: 1,
      overdueBalanceCents: 200000,
    });
    // Aislado por comercio.
    const other = await makeMerchant("Cobranza Ajena");
    expect((await collectionsSummary(pool(), other.owner.merchantId)).activeLayaways).toBe(0);
    expect(await listSales(other.owner, { status: "overdue" })).toHaveLength(0);
  });

  it("el filtro por fecha usa el día local del comercio, no UTC (defecto: 23:00 en CDMX caía en el día siguiente)", async () => {
    const m = await makeMerchant("Filtro Fecha");
    const sale = await createSale(m.seller, { concept: "Silla nocturna", totalCents: 80000, mode: "full" });
    // 2026-11-30 05:00 UTC = 2026-11-29 23:00 en America/Mexico_City
    await pool().query("UPDATE sales SET created_at='2026-11-30T05:00:00Z' WHERE id=$1", [sale.id]);
    const day29 = await listSales(m.owner, { from: "2026-11-29", to: "2026-11-29" });
    const day30 = await listSales(m.owner, { from: "2026-11-30", to: "2026-11-30" });
    expect(day29.map((s) => s.id)).toContain(sale.id);
    expect(day30.map((s) => s.id)).not.toContain(sale.id);
  });
});

import { reminderText } from "@/domain/reminders";
import { computeFinancials, paymentWindow } from "@/domain/rules";

describe("Recordatorio de cobranza (texto)", () => {
  const base = { merchantName: "Carpintería El Roble", concept: "Puerta", timezone: "America/Mexico_City", url: "https://pagos.test/p/abc" };
  const fin = (collected: number, total = 480000) =>
    computeFinancials({ originalTotalCents: total, adjustmentsCents: 0, appliedCents: collected, reversedAppliedCents: 0, inVerificationCents: 0 });

  it("apartado con abonos: abonado, saldo, mínimo exacto de la caja y fecha límite local", () => {
    const f = fin(120000);
    const w = paymentWindow({ mode: "layaway", commercialStatus: "open", fin: f, depositCents: 120000, minInstallmentCents: 50000 });
    const t = reminderText({ ...base, mode: "layaway", fin: f, window: w, dueAt: new Date("2026-12-16T05:59:59.999Z") })!;
    expect(t).toContain("llevas $1,200.00 de $4,800.00 y te faltan $3,600.00");
    expect(t).toContain("abonar desde $500.00");
    expect(t).toContain("Fecha límite: 15 de diciembre de 2026");
    expect(t.endsWith("https://pagos.test/p/abc")).toBe(true);
  });

  it("última cuota menor al mínimo: pide liquidar el saldo exacto", () => {
    const f = fin(450000);
    const w = paymentWindow({ mode: "layaway", commercialStatus: "open", fin: f, depositCents: 120000, minInstallmentCents: 50000 });
    const t = reminderText({ ...base, mode: "layaway", fin: f, window: w, dueAt: null })!;
    expect(t).toContain("Para liquidar paga $300.00");
    expect(t).not.toContain("Fecha límite");
  });

  it("apartado sin abonos pide el anticipo; venta de contado pide el total", () => {
    const f0 = fin(0);
    const wl = paymentWindow({ mode: "layaway", commercialStatus: "open", fin: f0, depositCents: 120000, minInstallmentCents: 50000 });
    expect(reminderText({ ...base, mode: "layaway", fin: f0, window: wl, dueAt: null })).toContain("anticipo de \"Puerta\" en Carpintería El Roble: $1,200.00");
    const wf = paymentWindow({ mode: "full", commercialStatus: "open", fin: f0 });
    expect(reminderText({ ...base, mode: "full", fin: f0, window: wf, dueAt: null })).toContain("pago de \"Puerta\" en Carpintería El Roble: $4,800.00");
  });

  it("venta liquidada, vencida o cancelada: no hay recordatorio", () => {
    expect(reminderText({ ...base, mode: "full", fin: fin(480000), window: paymentWindow({ mode: "full", commercialStatus: "open", fin: fin(480000) }), dueAt: null })).toBeNull();
    const f = fin(120000);
    for (const cs of ["expired", "cancelled"] as const)
      expect(reminderText({ ...base, mode: "layaway", fin: f, window: paymentWindow({ mode: "layaway", commercialStatus: cs, fin: f, depositCents: 120000, minInstallmentCents: 50000 }), dueAt: null })).toBeNull();
  });
});
