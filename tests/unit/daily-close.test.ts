import { makeMerchant, payCard, deliverEvents, transferSpei, movementsOf } from "../helpers";
import { describe, it, expect, afterAll, beforeEach } from "vitest";
import { pool, closePool } from "@/lib/db";
import { createSale } from "@/domain/sales";
import { startPayment } from "@/domain/checkout";
import { requestRefund } from "@/domain/refunds";
import { dailyClose, merchantSummary, exportMovementsCsv, todayLocal, channelOf } from "@/domain/reports";
import { setSimControl } from "@/provider/simulator";

beforeEach(async () => {
  await setSimControl({ suppress: [], fail_next_create_response: false });
  await pool().query("UPDATE sim.outbox SET delivered=true");
});
afterAll(async () => {
  await closePool();
});

async function payWithCard(token: string, amountCents: number, card: string) {
  const a = await startPayment(token, { method: "card", amountCents });
  await payCard(a.checkoutUrl!, card);
  await deliverEvents();
}
const DEBIT = "4000056655665556";
const CREDIT = "4242424242424242";

describe("Corte del día", () => {
  it("desglosa por método y vendedor, resta devoluciones y cuadra con el resumen y el CSV del mismo día", async () => {
    const m = await makeMerchant("Corte Roble");
    const tz = m.owner.timezone;
    const today = todayLocal(tz);

    const door = await createSale(m.seller, { concept: "Puerta corte", totalCents: 480000, mode: "layaway", depositType: "percent", depositValue: 2500, minInstallmentCents: 50000 });
    await payWithCard(door.token, 120000, DEBIT);
    await startPayment(door.token, { method: "spei", amountCents: 100000 });
    await transferSpei(door.id, 100000);
    await deliverEvents();
    await payWithCard(door.token, 260000, CREDIT);

    const table = await createSale(m.owner, { concept: "Mesa corte", totalCents: 90000, mode: "full" });
    await payWithCard(table.token, 90000, CREDIT);
    const paid = (await movementsOf(table.id)).find((x) => x.kind === "payment")!;
    await requestRefund(m.owner, { saleId: table.id, movementId: paid.id, amountCents: 20000, reason: "Rayón en la cubierta", reducesPrice: true, idempotencyKey: `corte-${Date.now()}` });
    await deliverEvents();

    const c = await dailyClose(m.seller, today);
    expect(c.byChannel.debit).toMatchObject({ count: 1, grossCents: 120000 });
    expect(c.byChannel.credit).toMatchObject({ count: 2, grossCents: 350000 });
    expect(c.byChannel.spei).toMatchObject({ count: 1, grossCents: 100000 });
    expect(c.byChannel.card.count).toBe(0);
    expect(c.payments).toMatchObject({ count: 4, grossCents: 570000 });
    // Por vendedor: quien creó la venta, ordenado por importe.
    expect(c.sellers.map((s) => [s.name, s.count, s.grossCents])).toEqual([
      ["Vendedor Prueba", 3, 480000],
      ["Dueña Prueba", 1, 90000],
    ]);
    expect(c.outflows).toHaveLength(1);
    expect(c.outflows[0]).toMatchObject({ kind: "refund", grossCents: -20000, folio: table.folio });
    expect(c.receipts.count).toBe(4);

    // Cada línea: neto = bruto − comisión; los canales suman el total de abonos.
    for (const l of Object.values(c.byChannel)) expect(l.netCents).toBe(l.grossCents - l.feeCents);
    const sum = (k: "grossCents" | "feeCents" | "count") => Object.values(c.byChannel).reduce((a, l) => a + l[k], 0);
    expect(sum("grossCents")).toBe(c.payments.grossCents);
    expect(sum("feeCents")).toBe(c.payments.feeCents);
    expect(c.sellers.reduce((a, s) => a + s.grossCents, 0)).toBe(c.payments.grossCents);

    // Cuadre con el resumen del panel filtrado a ese día.
    const s = await merchantSummary(pool(), m.owner.merchantId, { from: today, to: today });
    expect(c.totals).toEqual({ grossCents: s.grossCents, feeCents: s.feeCents, refundCents: s.refundCents, netCents: s.netCents, pendingFees: s.pendingFees });
    expect(c.totals.refundCents).toBe(20000);

    // Cuadre con el CSV del día: suma de la columna neto.
    const csv = await exportMovementsCsv(m.owner, { from: today, to: today });
    const net = csv.trim().split("\n").slice(1).reduce((a, line) => a + Math.round(Number(line.split(",")[9]) * 100), 0);
    expect(net).toBe(c.totals.netCents);
  });

  it("usa el día local del comercio, aísla comercios y rechaza fechas inválidas", async () => {
    const m = await makeMerchant("Corte Nocturno");
    const sale = await createSale(m.seller, { concept: "Banco nocturno", totalCents: 70000, mode: "full" });
    await payWithCard(sale.token, 70000, DEBIT);
    // 2026-11-30 05:30 UTC = 2026-11-29 23:30 en America/Mexico_City.
    await pool().query("UPDATE money_movements SET occurred_at='2026-11-30T05:30:00Z' WHERE sale_id=$1", [sale.id]);
    expect((await dailyClose(m.owner, "2026-11-29")).payments.grossCents).toBe(70000);
    expect((await dailyClose(m.owner, "2026-11-30")).payments.count).toBe(0);

    const other = await makeMerchant("Corte Ajeno");
    expect((await dailyClose(other.owner, "2026-11-29")).payments.count).toBe(0);

    for (const bad of ["2026-02-30", "29/11/2026", "", "2026-13-01", "x' OR 1=1"]) {
      await expect(dailyClose(m.owner, bad)).rejects.toMatchObject({ code: "invalid_date" });
    }
  });

  it("canal por método y tipo de tarjeta", () => {
    expect(channelOf("spei", null)).toBe("spei");
    expect(channelOf("card", "debit")).toBe("debit");
    expect(channelOf("card", "credit")).toBe("credit");
    expect(channelOf("card", "prepaid")).toBe("card");
    expect(channelOf("card", null)).toBe("card");
  });
});
