import { makeMerchant, deliverEvents, suppressEvents, balanceOf, movementsOf, attemptsOf, linkToken, payCard, transferSpei } from "../helpers";
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { pool, one, q, closePool } from "@/lib/db";
import { createSale, updateSale, adjustSale, getSale, listSales, revokeLink, setLinksPaused } from "@/domain/sales";
import { startPayment, publicView } from "@/domain/checkout";
import { reconcile } from "@/domain/reconcile";
import { requestRefund, cancelSale, applyCustomerBalance, fundsDestination, listIncidents } from "@/domain/refunds";
import { syncAttempt } from "@/domain/ledger";
import { startOnboarding } from "@/domain/accounts";
import { setSimControl, redeliverSimEvent } from "@/provider/simulator";
import { drain } from "@/worker/main";
import { claim } from "@/worker/queue";
import { exportMovementsCsv } from "@/domain/reports";
import { receiptData } from "@/domain/receipts";

const DOOR = { concept: "Puerta de pino 2.10 m", totalCents: 480000 };
const layaway = { ...DOOR, mode: "layaway" as const, depositType: "percent" as const, depositValue: 2500, minInstallmentCents: 50000 };

beforeEach(async () => {
  await setSimControl({ suppress: [], fail_next_create_response: false });
  await pool().query("UPDATE sim.outbox SET delivered=true"); // aislar pruebas
});
afterAll(async () => {
  await closePool();
});

describe("Módulo 2 · comercios y permisos", () => {
  it("cuentas habilitada, pendiente y restringida: solo la habilitada puede cobrar", async () => {
    for (const outcome of ["enabled", "pending", "restricted"] as const) {
      const m = await makeMerchant(`Comercio ${outcome}`, outcome);
      const acct = await one<any>(pool(), "SELECT status, charges_enabled FROM provider_accounts WHERE merchant_id=$1", [m.owner.merchantId]);
      expect(acct.status).toBe(outcome);
      const sale = await createSale(m.seller, { ...DOOR, mode: "full" });
      const v = await publicView(sale.token);
      if (outcome === "enabled") {
        expect(v!.window.open).toBe(true);
      } else {
        expect(v!.window).toEqual({ open: false, reason: "account" });
        await expect(startPayment(sale.token, { method: "card", amountCents: 480000 })).rejects.toMatchObject({ code: "account_not_ready" });
      }
    }
  });

  it("vendedor no gestiona cuenta ni devoluciones; usuario de otro comercio no ve ni actúa sobre ventas ajenas", async () => {
    const a = await makeMerchant("Comercio A");
    const b = await makeMerchant("Comercio B");
    await expect(startOnboarding(a.seller)).rejects.toMatchObject({ code: "forbidden" });
    const sale = await createSale(a.seller, { ...DOOR, mode: "full" });
    await expect(getSale(pool(), b.owner.merchantId, sale.id)).rejects.toMatchObject({ code: "not_found" });
    expect((await listSales(b.owner)).find((s) => s.id === sale.id)).toBeUndefined();
    await expect(updateSale(b.owner, sale.id, { ...DOOR, mode: "full", totalCents: 100 })).rejects.toMatchObject({ code: "not_found" });
    await expect(revokeLink(b.owner, sale.id, false)).rejects.toMatchObject({ code: "not_found" });
    await expect(cancelSale(b.owner, sale.id, "intento ajeno")).rejects.toMatchObject({ code: "not_found" });
    await expect(adjustSale(a.seller, sale.id, { reason: "no autorizado", newTotalCents: 1000 })).rejects.toMatchObject({ code: "forbidden" });
    const csvB = await exportMovementsCsv(b.owner, {});
    expect(csvB).not.toContain(sale.id);
  });
});

describe("Módulo 3 · ventas y apartados (persistencia)", () => {
  it("edición libre antes del primer intento; congelado después, con ajuste registrado", async () => {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, layaway);
    await updateSale(m.seller, sale.id, { ...layaway, totalCents: 500000 });
    expect((await getSale(pool(), m.owner.merchantId, sale.id)).deposit_cents).toBe(125000);
    await startPayment(sale.token, { method: "card", amountCents: 125000 });
    await expect(updateSale(m.seller, sale.id, layaway)).rejects.toMatchObject({ code: "sale_frozen" });
    await adjustSale(m.owner, sale.id, { reason: "Descuento acordado", newTotalCents: 490000 });
    const b = await balanceOf(sale.id);
    expect(Number(b.original_total_cents)).toBe(500000);
    expect(Number(b.current_total_cents)).toBe(490000);
    const adj = await one<any>(pool(), "SELECT * FROM sale_adjustments WHERE sale_id=$1", [sale.id]);
    expect(adj).toMatchObject({ kind: "price_change", reason: "Descuento acordado", actor_user_id: m.owner.userId });
    expect(Number(adj.delta_cents)).toBe(-10000);
  });
});

describe("Módulo 3 · vencimiento", () => {
  it("al vencer: suspende intentos, cierra el activo y conserva movimientos; ampliar la fecha reabre", async () => {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, { ...layaway, dueDate: "2099-12-31" });
    const a1 = await startPayment(sale.token, { method: "card", amountCents: 120000 });
    await payCard(a1.checkoutUrl!, "4242424242424242");
    await deliverEvents();
    const a2 = await startPayment(sale.token, { method: "spei", amountCents: 50000 });
    await pool().query("UPDATE layaway_terms SET due_at=now() - interval '1 minute' WHERE sale_id=$1", [sale.id]);
    await pool().query("UPDATE payment_attempts SET updated_at=now() - interval '5 minutes' WHERE id=$1", [a2.attemptId]);
    const rep = await reconcile();
    expect(rep.expiredSales).toBeGreaterThanOrEqual(1);
    const v = await publicView(sale.token);
    expect(v!.sale.commercialStatus).toBe("expired");
    expect(v!.window).toEqual({ open: false, reason: "expired" });
    expect((await attemptsOf(sale.id)).find((a: any) => a.id === a2.attemptId).status).toBe("expired");
    expect((await movementsOf(sale.id)).length).toBe(1);
    expect(v!.fin.balanceCents).toBe(360000);
    await expect(startPayment(sale.token, { method: "card", amountCents: 50000 })).rejects.toMatchObject({ code: "closed_expired" });
    await adjustSale(m.owner, sale.id, { reason: "Prórroga acordada con el cliente", newDueDate: "2099-12-31" });
    expect((await publicView(sale.token))!.window.open).toBe(true);
  });
});

describe("Módulo 4 · enlace y caja", () => {
  it("doble toque y dos pestañas llegan al mismo intento activo", async () => {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, { ...DOOR, mode: "full" });
    const results = await Promise.all(Array.from({ length: 6 }, () => startPayment(sale.token, { method: "card", amountCents: 480000 })));
    expect(new Set(results.map((r) => r.attemptId)).size).toBe(1);
    expect(new Set(results.map((r) => r.checkoutUrl)).size).toBe(1);
    expect((await attemptsOf(sale.id)).length).toBe(1);
  });

  it("si se pierde la respuesta de creación, reutiliza la clave idempotente y no duplica el objeto", async () => {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, { ...DOOR, mode: "full" });
    await setSimControl({ fail_next_create_response: true });
    await expect(startPayment(sale.token, { method: "card", amountCents: 480000 })).rejects.toMatchObject({ code: "provider_unavailable" });
    const [a] = await attemptsOf(sale.id);
    expect(a.status).toBe("created");
    const r = await startPayment(sale.token, { method: "card", amountCents: 480000 });
    expect(r.attemptId).toBe(a.id);
    const sessions = await q(pool(), "SELECT id FROM sim.objects WHERE type='checkout.session' AND data->'metadata'->>'attempt_id'=$1", [a.id]);
    expect(sessions.length).toBe(1);
  });

  it("enlace revocado, comercio en pausa y venta pagada no permiten cobrar", async () => {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, { ...DOOR, mode: "full" });
    const newToken = await revokeLink(m.seller, sale.id, true);
    await expect(startPayment(sale.token, { method: "card", amountCents: 480000 })).rejects.toMatchObject({ code: "link_revoked" });
    expect((await publicView(sale.token))!.window).toEqual({ open: false, reason: "revoked" });
    await setLinksPaused(m.owner, true);
    await expect(startPayment(newToken!, { method: "card", amountCents: 480000 })).rejects.toMatchObject({ code: "links_paused" });
    await setLinksPaused(m.owner, false);
    const r = await startPayment(newToken!, { method: "card", amountCents: 480000 });
    await payCard(r.checkoutUrl!, "4242424242424242");
    await deliverEvents();
    expect((await publicView(newToken!))!.window).toEqual({ open: false, reason: "paid" });
    await expect(startPayment(newToken!, { method: "card", amountCents: 480000 })).rejects.toMatchObject({ code: "closed_paid" });
  });

  it("el servidor recalcula el importe: rechaza importes manipulados", async () => {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, layaway);
    await expect(startPayment(sale.token, { method: "card", amountCents: 100 })).rejects.toMatchObject({ code: "invalid_amount" });
    await expect(startPayment(sale.token, { method: "card", amountCents: 999999 })).rejects.toMatchObject({ code: "invalid_amount" });
  });

  it("cambiar de método cierra el intento anterior en el proveedor", async () => {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, { ...DOOR, mode: "full" });
    const card = await startPayment(sale.token, { method: "card", amountCents: 480000 });
    const spei = await startPayment(sale.token, { method: "spei", amountCents: 480000 });
    expect(spei.attemptId).not.toBe(card.attemptId);
    const atts = await attemptsOf(sale.id);
    expect(atts.find((a) => a.id === card.attemptId).status).toBe("expired");
    const cs = await payCard(card.checkoutUrl!, "4242424242424242");
    expect(cs.result).toBe("closed");
  });
});

describe("Módulo 5 · confirmación y movimientos", () => {
  it("mismo evento repetido, eventos distintos del mismo pago, orden alterado y reinicio del worker -> un solo abono", async () => {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, { ...DOOR, mode: "full" });
    const t0 = new Date();
    const r = await startPayment(sale.token, { method: "card", amountCents: 480000 });
    await payCard(r.checkoutUrl!, "4000056655665556");
    // Orden invertido y cada evento entregado dos veces; sin procesar aún.
    await deliverEvents({ reverse: true, duplicate: true, process: false });
    const evs = await one<any>(pool(), "SELECT COUNT(*)::int n, COUNT(DISTINCT provider_event_id)::int d FROM provider_events WHERE received_at >= $1", [t0]);
    expect(evs.n).toBe(evs.d); // cada evento duplicado se persistió una sola vez
    expect(evs.n).toBeGreaterThanOrEqual(3); // charge.succeeded, payment_intent.succeeded, checkout.session.completed
    // "Worker caído" a mitad: toma un trabajo y no lo termina; el bloqueo vence (JOB_LOCK_TIMEOUT_S=1).
    const stolen = await claim("worker-caido");
    expect(stolen).toBeTruthy();
    await new Promise((res) => setTimeout(res, 1200));
    await drain();
    // Además, reentrega manual de un evento ya procesado.
    const evId = (await one<any>(pool(), "SELECT provider_event_id FROM provider_events ORDER BY received_at DESC LIMIT 1")).provider_event_id;
    await redeliverSimEvent(evId, "http://127.0.0.1:9/no-server").catch(() => {});
    const mv = await movementsOf(sale.id);
    expect(mv.filter((x) => x.kind === "payment").length).toBe(1);
    expect(mv[0]).toMatchObject({ method: "card", card_funding: "debit", receipt_number: expect.stringMatching(/^R-\d{6}$/) });
    expect(Number(mv[0].fee_cents)).toBeGreaterThan(0);
    expect(Number((await balanceOf(sale.id)).balance_cents)).toBe(0);
    const pending = await one<any>(pool(), "SELECT COUNT(*)::int n FROM provider_events WHERE processed_at IS NULL");
    expect(pending.n).toBe(0);
  });

  it("firma inválida se rechaza", async () => {
    const { simulator } = await import("@/provider");
    expect(() => simulator().verifyWebhook('{"id":"evt_x"}', "t=1,v1=deadbeef")).toThrow();
  });
});

describe("Módulo 6 · tarjetas", () => {
  it("rechazo deja el saldo intacto y permite reintentar en la misma sesión", async () => {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, layaway);
    const r = await startPayment(sale.token, { method: "card", amountCents: 120000 });
    expect((await payCard(r.checkoutUrl!, "4000000000009995")).result).toBe("declined");
    await deliverEvents();
    expect(Number((await balanceOf(sale.id)).balance_cents)).toBe(480000);
    const v = await publicView(sale.token);
    expect(v!.active).toMatchObject({ status: "pending", failureReason: "insufficient_funds" });
    expect((await payCard(r.checkoutUrl!, "4242424242424242")).result).toBe("succeeded");
    await deliverEvents();
    expect(Number((await balanceOf(sale.id)).balance_cents)).toBe(360000);
  });

  it("3DS: falla deja saldo intacto; aprobada acredita", async () => {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, { ...DOOR, mode: "full" });
    const r = await startPayment(sale.token, { method: "card", amountCents: 480000 });
    expect((await payCard(r.checkoutUrl!, "4000002760003184")).result).toBe("requires_auth");
    expect((await payCard(r.checkoutUrl!, "4000002760003184", "fail")).result).toBe("declined");
    await deliverEvents();
    expect(Number((await balanceOf(sale.id)).balance_cents)).toBe(480000);
    expect((await payCard(r.checkoutUrl!, "4000002760003184", "approve")).result).toBe("succeeded");
    await deliverEvents();
    expect(Number((await balanceOf(sale.id)).balance_cents)).toBe(0);
  });

  it("navegador cerrado tras pagar: el webhook acredita una vez; el retorno posterior no duplica", async () => {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, { ...DOOR, mode: "full" });
    const r = await startPayment(sale.token, { method: "card", amountCents: 480000 });
    await payCard(r.checkoutUrl!, "5555555555554444");
    await deliverEvents();
    await publicView(sale.token, { refresh: true });
    await syncAttempt(r.attemptId, "test");
    expect((await movementsOf(sale.id)).length).toBe(1);
    expect((await movementsOf(sale.id))[0].card_funding).toBe("credit");
  });

  it("abandono: el intento vence y la venta sigue abierta", async () => {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, layaway);
    const r = await startPayment(sale.token, { method: "card", amountCents: 120000 });
    await pool().query("UPDATE payment_attempts SET expires_at=now() - interval '1 second', updated_at=now() - interval '5 minutes' WHERE id=$1", [r.attemptId]);
    const rep = await reconcile();
    expect(rep.attemptsClosed).toBeGreaterThanOrEqual(1);
    expect((await attemptsOf(sale.id))[0].status).toBe("expired");
    const v = await publicView(sale.token);
    expect(v!.sale.commercialStatus).toBe("open");
    expect(v!.window.open).toBe(true);
  });
});

describe("Módulo 7 · SPEI y conciliación", () => {
  async function speiSale(amount = 480000) {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, { ...DOOR, totalCents: amount, mode: "full" });
    const r = await startPayment(sale.token, { method: "spei", amountCents: amount });
    expect(r.bank.clabe).toMatch(/^\d{18}$/);
    return { m, sale, r };
  }

  it("importe exacto: en verificación hasta confirmar, luego un abono", async () => {
    const { sale } = await speiSale(100000);
    expect(Number((await balanceOf(sale.id)).in_verification_cents)).toBe(100000);
    await transferSpei(sale.id, 100000);
    await deliverEvents();
    const b = await balanceOf(sale.id);
    expect(Number(b.balance_cents)).toBe(0);
    expect(Number(b.in_verification_cents)).toBe(0);
    expect((await movementsOf(sale.id)).length).toBe(1);
  });

  it("importe inferior: queda en revisión; el comercio lo acepta como abono", async () => {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, layaway);
    const r = await startPayment(sale.token, { method: "spei", amountCents: 120000 });
    await transferSpei(sale.id, 80000);
    await deliverEvents();
    expect(Number((await balanceOf(sale.id)).balance_cents)).toBe(480000);
    const inc = (await listIncidents(pool(), m.owner.merchantId)).find((i) => i.kind === "underpaid");
    expect(inc).toMatchObject({ attempt_id: r.attemptId });
    expect(Number(inc.amount_cents)).toBe(80000);
    await expect(startPayment(sale.token, { method: "card", amountCents: 120000, replaceActive: true })).rejects.toMatchObject({ code: "spei_partially_funded" });
    const out = await applyCustomerBalance(m.owner, sale.id);
    expect(out.applied).toBe(80000);
    await deliverEvents();
    expect(Number((await balanceOf(sale.id)).balance_cents)).toBe(400000);
    expect((await listIncidents(pool(), m.owner.merchantId)).filter((i) => i.sale_id === sale.id).length).toBe(0);
  });

  it("excedente: aplica hasta el saldo y deja el resto identificado", async () => {
    const { m, sale } = await speiSale(100000);
    await transferSpei(sale.id, 130000, "REF-EXCEDENTE");
    await deliverEvents();
    expect(Number((await balanceOf(sale.id)).balance_cents)).toBe(0);
    const inc = (await listIncidents(pool(), m.owner.merchantId)).find((i) => i.kind === "excess" && i.sale_id === sale.id);
    expect(Number(inc.amount_cents)).toBe(30000);
    expect(JSON.stringify(inc.details)).toContain("REF-EXCEDENTE");
  });

  it("transferencia tardía (intento ya cerrado) y evento omitido: la conciliación los recupera", async () => {
    const { m, sale, r } = await speiSale(100000);
    // El cliente cambia a tarjeta: el intento SPEI se cierra.
    await startPayment(sale.token, { method: "card", amountCents: 100000, replaceActive: true });
    // Llega la transferencia tarde y además se pierden los eventos.
    await suppressEvents(["customer_cash_balance_transaction.created", "payment_intent.succeeded"]);
    await transferSpei(sale.id, 100000);
    await deliverEvents();
    expect((await listIncidents(pool(), m.owner.merchantId)).find((i) => i.sale_id === sale.id)).toBeUndefined();
    await reconcile({ minAgeSeconds: 0 });
    const inc = (await listIncidents(pool(), m.owner.merchantId)).find((i) => i.sale_id === sale.id && i.kind === "excess");
    expect(Number(inc.amount_cents)).toBe(100000);
    expect((await attemptsOf(sale.id)).find((a: any) => a.id === r.attemptId).status).toBe("expired");
  });

  it("dos ventas del mismo cliente con el mismo monto: cada CLABE acredita su venta, sin ambigüedad", async () => {
    const m = await makeMerchant();
    const s1 = await createSale(m.seller, { concept: "Silla A", totalCents: 150000, mode: "full" });
    const s2 = await createSale(m.seller, { concept: "Silla B", totalCents: 150000, mode: "full" });
    const r1 = await startPayment(s1.token, { method: "spei", amountCents: 150000 });
    const r2 = await startPayment(s2.token, { method: "spei", amountCents: 150000 });
    expect(r1.bank.clabe).not.toBe(r2.bank.clabe);
    await transferSpei(s2.id, 150000);
    await deliverEvents();
    expect(Number((await balanceOf(s1.id)).balance_cents)).toBe(150000);
    expect(Number((await balanceOf(s2.id)).balance_cents)).toBe(0);
    // Segunda transferencia del mismo monto a la venta ya pagada: queda en revisión, no se mueve a la otra venta.
    await transferSpei(s2.id, 150000);
    await deliverEvents();
    expect(Number((await balanceOf(s1.id)).balance_cents)).toBe(150000);
    const inc = (await listIncidents(pool(), m.owner.merchantId)).find((i) => i.sale_id === s2.id);
    expect(inc).toMatchObject({ kind: "excess" });
  });
});

describe("Módulo 8 · operación del negocio", () => {
  it("devolución repetida conserva una sola operación; con reducción de precio no vuelve a exigir el importe", async () => {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, { ...DOOR, mode: "full" });
    const r = await startPayment(sale.token, { method: "card", amountCents: 480000 });
    await payCard(r.checkoutUrl!, "4242424242424242");
    await deliverEvents();
    const [mv] = await movementsOf(sale.id);
    const req = { saleId: sale.id, movementId: mv.id, amountCents: 20000, reason: "Devolvió una bisagra", reducesPrice: true, idempotencyKey: "form-key-abc123" };
    await expect(requestRefund(m.seller, req)).rejects.toMatchObject({ code: "forbidden" });
    const [x, y] = await Promise.all([requestRefund(m.owner, req), requestRefund(m.owner, req)]);
    expect(x.id).toBe(y.id);
    await requestRefund(m.owner, req);
    await deliverEvents();
    expect((await q(pool(), "SELECT * FROM refunds WHERE sale_id=$1", [sale.id])).length).toBe(1);
    expect((await movementsOf(sale.id)).filter((x) => x.kind === "refund").length).toBe(1);
    const b = await balanceOf(sale.id);
    expect(Number(b.balance_cents)).toBe(0);
    expect(Number(b.original_total_cents)).toBe(480000);
    expect(Number(b.current_total_cents)).toBe(460000);
    // Sin reducción de precio: el cliente vuelve a deber lo devuelto.
    await requestRefund(m.owner, { ...req, amountCents: 10000, reducesPrice: false, idempotencyKey: "form-key-def456", reason: "Reembolso temporal" });
    expect(Number((await balanceOf(sale.id)).balance_cents)).toBe(10000);
    await expect(requestRefund(m.owner, { ...req, amountCents: 999999, idempotencyKey: "form-key-zzz999" })).rejects.toMatchObject({ code: "refund_too_large" });
  });

  it("cancelación con dinero recibido muestra el destino de los fondos", async () => {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, layaway);
    const r = await startPayment(sale.token, { method: "card", amountCents: 120000 });
    await payCard(r.checkoutUrl!, "4242424242424242");
    await deliverEvents();
    await cancelSale(m.owner, sale.id, "El cliente desistió");
    let d = await fundsDestination(pool(), sale.id);
    expect(d).toMatchObject({ receivedCents: 120000, heldCents: 120000, refundedCents: 0 });
    expect((await listIncidents(pool(), m.owner.merchantId)).find((i) => i.kind === "cancelled_with_funds")).toBeTruthy();
    const [mv] = await movementsOf(sale.id);
    await requestRefund(m.owner, { saleId: sale.id, movementId: mv.id, amountCents: 120000, reason: "Devolución por cancelación", reducesPrice: false, idempotencyKey: "cancel-refund-1" });
    d = await fundsDestination(pool(), sale.id);
    expect(d).toMatchObject({ receivedCents: 120000, refundedCents: 120000, heldCents: 0 });
    expect((await listIncidents(pool(), m.owner.merchantId)).find((i) => i.kind === "cancelled_with_funds")).toBeUndefined();
    expect((await publicView(sale.token))!.window.open).toBe(false);
  });

  it("disputa: abre incidencia; perdida revierte lo aplicado", async () => {
    const m = await makeMerchant();
    const sale = await createSale(m.seller, { ...DOOR, mode: "full" });
    const r = await startPayment(sale.token, { method: "card", amountCents: 480000 });
    await payCard(r.checkoutUrl!, "4000000000000259");
    await deliverEvents();
    const inc = (await listIncidents(pool(), m.owner.merchantId)).find((i) => i.kind === "dispute");
    expect(inc).toBeTruthy();
    const { simulator } = await import("@/provider");
    await simulator().simCloseDispute(inc.details.disputeId, "lost");
    await deliverEvents();
    expect(Number((await balanceOf(sale.id)).balance_cents)).toBe(480000);
  });

  it("exportación cuadra con movimientos confirmados (bruto, comisión, neto)", async () => {
    const m = await makeMerchant();
    for (const card of ["4242424242424242", "4000056655665556"]) {
      const sale = await createSale(m.seller, { ...DOOR, mode: "full" });
      const r = await startPayment(sale.token, { method: "card", amountCents: 480000 });
      await payCard(r.checkoutUrl!, card);
    }
    await deliverEvents();
    const csv = await exportMovementsCsv(m.owner, {});
    const lines = csv.trim().split("\n");
    const header = lines[0]!.split(",");
    const rows = lines.slice(1).map((l) => Object.fromEntries(l.split(",").map((v, i) => [header[i], v])));
    const sum = (k: string) => rows.reduce((a, r) => a + Number(r[k]), 0);
    const db = await one<any>(pool(), "SELECT SUM(gross_cents)::bigint g, SUM(fee_cents)::bigint f FROM money_movements WHERE merchant_id=$1 AND kind='payment'", [m.owner.merchantId]);
    expect(Math.round(sum("bruto") * 100)).toBe(Number(db.g));
    expect(Math.round(sum("comision") * 100)).toBe(Number(db.f));
    expect(Math.round(sum("neto") * 100)).toBe(Number(db.g) - Number(db.f));
  });
});

describe("Prueba de aceptación del piloto", () => {
  async function carpinteria(opts: { duplicateSpei?: boolean; dropCardConfirmation?: boolean }) {
    const m = await makeMerchant("Carpintería El Roble");
    const sale = await createSale(m.seller, { concept: "Puerta", totalCents: 480000, mode: "layaway", depositType: "percent", depositValue: 2500, minInstallmentCents: 50000 });
    expect((await getSale(pool(), m.owner.merchantId, sale.id)).deposit_cents).toBe(120000);

    // 1) $1,200 con débito
    if (opts.dropCardConfirmation) await suppressEvents(["checkout.session.completed", "payment_intent.succeeded", "charge.succeeded"]);
    const a1 = await startPayment(sale.token, { method: "card", amountCents: 120000 });
    await payCard(a1.checkoutUrl!, "4000056655665556");
    await deliverEvents();
    if (opts.dropCardConfirmation) {
      expect(Number((await balanceOf(sale.id)).balance_cents)).toBe(480000); // sin confirmación aún
      await suppressEvents([]);
      await reconcile({ minAgeSeconds: 0 });
    }
    let v = await publicView(sale.token);
    expect(v!.fin.balanceCents).toBe(360000);
    expect(v!.fin.collectionStatus).toBe("partial");

    // 2) $1,000 por SPEI: en verificación con saldo contable de $3,600
    const a2 = await startPayment(sale.token, { method: "spei", amountCents: 100000 });
    v = await publicView(sale.token);
    expect(v!.fin.inVerificationCents).toBe(100000);
    expect(v!.fin.balanceCents).toBe(360000);
    await transferSpei(sale.id, 100000);
    await deliverEvents({ duplicate: !!opts.duplicateSpei });
    if (opts.duplicateSpei) {
      const ev = await one<any>(pool(), "SELECT provider_event_id FROM provider_events WHERE type='payment_intent.succeeded' ORDER BY received_at DESC LIMIT 1");
      await redeliverSimEvent(ev.provider_event_id, "http://127.0.0.1:9/").catch(() => {});
      await syncAttempt(a2.attemptId, "duplicate-confirmation");
    }
    v = await publicView(sale.token);
    expect(v!.fin.balanceCents).toBe(260000);
    expect(v!.fin.inVerificationCents).toBe(0);

    // 3) Liquida $2,600 con crédito
    const a3 = await startPayment(sale.token, { method: "card", amountCents: 260000 });
    await payCard(a3.checkoutUrl!, "4242424242424242");
    await deliverEvents();
    v = await publicView(sale.token);
    expect(v!.fin.balanceCents).toBe(0);
    expect(v!.fin.collectionStatus).toBe("paid");
    expect(v!.receipts.map((r: any) => [r.gross_cents, r.method, r.card_funding])).toEqual([
      [120000, "card", "debit"],
      [100000, "spei", null],
      [260000, "card", "credit"],
    ]);
    expect(v!.receipts.every((r: any) => /^R-\d{6}$/.test(r.receipt_number))).toBe(true);
    // Defecto detectado en E2E: el saldo posterior de cada comprobante debe incluir su propio abono.
    const after = [];
    for (const r of v!.receipts) after.push((await receiptData(pool(), { movementId: r.id }))!.balanceAfterCents);
    expect(after).toEqual([360000, 260000, 0]);
    // 4) Un cuarto intento queda cerrado
    expect(v!.window).toEqual({ open: false, reason: "paid" });
    await expect(startPayment(sale.token, { method: "card", amountCents: 100000 })).rejects.toMatchObject({ code: "closed_paid" });
    return { m, sale };
  }

  it("escenario base: tres abonos, tres comprobantes, saldo cero", async () => {
    await carpinteria({});
  });

  it("repetido con confirmación SPEI duplicada y confirmación de tarjeta omitida: la conciliación recupera el mismo resultado", async () => {
    const { sale } = await carpinteria({ duplicateSpei: true, dropCardConfirmation: true });
    expect((await movementsOf(sale.id)).length).toBe(3);
  });

  it("venta independiente de $4,800 en un solo pago: un abono y un comprobante", async () => {
    const m = await makeMerchant("Carpintería El Roble");
    const sale = await createSale(m.seller, { concept: "Puerta", totalCents: 480000, mode: "full" });
    const r = await startPayment(sale.token, { method: "card", amountCents: 480000 });
    await payCard(r.checkoutUrl!, "4242424242424242");
    await deliverEvents({ duplicate: true });
    const v = await publicView(sale.token);
    expect(v!.receipts.length).toBe(1);
    expect(v!.fin.balanceCents).toBe(0);
    expect((await movementsOf(sale.id)).length).toBe(1);
  });
});

describe("Invariantes contables tras todos los flujos", () => {
  it("ninguna consulta de deploy/staging/invariants.sql devuelve filas", async () => {
    const { readFileSync } = await import("node:fs");
    const sql = readFileSync("deploy/staging/invariants.sql", "utf8")
      .split("\n")
      .filter((l) => !l.startsWith("\\") && !l.startsWith("--"))
      .join("\n");
    const violations: string[] = [];
    for (const stmt of sql.split(";").map((x) => x.trim()).filter(Boolean)) {
      if (stmt.includes("5 minutes")) continue; // depende del reloj, no de la lógica
      const rows = await q(pool(), stmt);
      for (const r of rows) violations.push(Object.values(r).join(" "));
    }
    expect(violations).toEqual([]);
  });
});
