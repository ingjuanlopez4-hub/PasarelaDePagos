import { describe, it, expect } from "vitest";
import { percentOf, parsePesos, parsePercent, formatMXN } from "@/lib/money";
import { computeDeposit, validateTerms, simulatePlan, computeFinancials, paymentWindow, validatePaymentAmount } from "@/domain/rules";
import { endOfLocalDay } from "@/lib/time";

describe("dinero en centavos", () => {
  it("parsea pesos con hasta 2 decimales", () => {
    expect(parsePesos("4,800")).toBe(480000);
    expect(parsePesos("$1,200.5")).toBe(120050);
    expect(parsePesos("0.01")).toBe(1);
    expect(() => parsePesos("1.234")).toThrow();
    expect(() => parsePesos("-5")).toThrow();
    expect(() => parsePesos("abc")).toThrow();
  });
  it("parsea porcentajes a centésimas de punto", () => {
    expect(parsePercent("25")).toBe(2500);
    expect(parsePercent("33.33%")).toBe(3333);
    expect(() => parsePercent("12.345")).toThrow();
  });
  it("formatea MXN", () => {
    expect(formatMXN(480000)).toMatch(/4,800\.00/);
  });
});

describe("anticipo", () => {
  it("25 % de $4,800 = $1,200 exactos", () => {
    expect(computeDeposit(480000, "percent", 2500)).toBe(120000);
  });
  it("porcentaje con fracción de centavo se redondea UNA vez al centavo (medio hacia arriba)", () => {
    // 33.33 % de $1,000.01 = 33,330.3333 centavos -> 33,330
    expect(percentOf(100001, 3333)).toBe(33330);
    // 12.5 % de $0.99 → 12.375 -> 12 centavos; 12.5 % de $1.00 -> 12.5 -> 13
    expect(percentOf(99, 1250)).toBe(12);
    expect(percentOf(100, 1250)).toBe(13);
    // 15 % de $1,234.57 = 18,518.55 -> 18,519
    expect(percentOf(123457, 1500)).toBe(18519);
  });
  it("importe fijo se respeta", () => {
    expect(validateTerms({ totalCents: 480000, depositType: "amount", depositValue: 150000, minInstallmentCents: 50000 }).depositCents).toBe(150000);
  });
  it("rechaza anticipos inválidos", () => {
    const base = { totalCents: 480000, minInstallmentCents: 50000 };
    expect(() => validateTerms({ ...base, depositType: "amount", depositValue: 480000 })).toThrow(/menor al precio total/);
    expect(() => validateTerms({ ...base, depositType: "amount", depositValue: 500 })).toThrow(/al menos \$10/);
    expect(() => validateTerms({ ...base, depositType: "percent", depositValue: 10000 })).toThrow(/menor a 100/);
    expect(() => validateTerms({ ...base, depositType: "percent", depositValue: 0 })).toThrow();
    expect(() => validateTerms({ ...base, depositType: "amount", depositValue: 479500 })).toThrow(/saldo después del anticipo/);
    expect(() => validateTerms({ totalCents: 480000, depositType: "amount", depositValue: 120000, minInstallmentCents: 400000 })).toThrow(/abono mínimo/);
  });
});

describe("simulación del plan", () => {
  it("anticipo, abonos mínimos y última cuota menor al mínimo", () => {
    const p = simulatePlan(480000, 120000, 100000);
    expect(p.rows.map((r) => r.amountCents)).toEqual([120000, 100000, 100000, 100000, 60000]);
    expect(p.rows.at(-1)!.remainingCents).toBe(0);
    expect(p.rows.at(-1)!.label).toMatch(/saldo final/);
  });
  it("no deja residuos menores a $10 (mínimo del proveedor)", () => {
    const p = simulatePlan(100500, 50000, 50000); // saldo 505 -> 500 dejaría 5
    expect(p.rows.map((r) => r.amountCents)).toEqual([50000, 50500]);
  });
});

describe("saldo y ventana de pago", () => {
  const fin = (o: Partial<Parameters<typeof computeFinancials>[0]> = {}) =>
    computeFinancials({ originalTotalCents: 480000, adjustmentsCents: 0, appliedCents: 0, reversedAppliedCents: 0, inVerificationCents: 0, ...o });

  it("saldo = total vigente − aplicado + devoluciones aplicadas", () => {
    expect(fin({ appliedCents: 120000 }).balanceCents).toBe(360000);
    expect(fin({ appliedCents: 120000, reversedAppliedCents: 20000 }).balanceCents).toBe(380000);
  });
  it("devolución de $200 con reducción pactada de $200 no vuelve a exigir esos $200", () => {
    const f = fin({ appliedCents: 480000, reversedAppliedCents: 20000, adjustmentsCents: -20000 });
    expect(f.balanceCents).toBe(0);
    expect(f.originalTotalCents).toBe(480000); // se conserva el original
    expect(f.currentTotalCents).toBe(460000);
  });
  it("pago total: importe fijo = saldo", () => {
    const w = paymentWindow({ mode: "full", commercialStatus: "open", fin: fin() });
    expect(w).toMatchObject({ open: true, minCents: 480000, maxCents: 480000, fixed: true });
  });
  it("apartado: primer pago ≥ anticipo; después ≥ mínimo; última cuota exacta aunque sea menor", () => {
    const first = paymentWindow({ mode: "layaway", commercialStatus: "open", fin: fin(), depositCents: 120000, minInstallmentCents: 100000 });
    expect(first).toMatchObject({ open: true, minCents: 120000, isFirst: true });
    expect(() => validatePaymentAmount(first, 119999)).toThrow(/anticipo/);
    validatePaymentAmount(first, 120000);

    const mid = paymentWindow({ mode: "layaway", commercialStatus: "open", fin: fin({ appliedCents: 120000 }), depositCents: 120000, minInstallmentCents: 100000 });
    expect(() => validatePaymentAmount(mid, 99999)).toThrow(/mínimo/);
    validatePaymentAmount(mid, 100000);

    const last = paymentWindow({ mode: "layaway", commercialStatus: "open", fin: fin({ appliedCents: 420000 }), depositCents: 120000, minInstallmentCents: 100000 });
    expect(last).toMatchObject({ open: true, minCents: 60000, maxCents: 60000, fixed: true });
    validatePaymentAmount(last, 60000);
    expect(() => validatePaymentAmount(last, 60001)).toThrow(/supera/);
  });
  it("no permite dejar un saldo menor a $10", () => {
    const w = paymentWindow({ mode: "layaway", commercialStatus: "open", fin: fin({ appliedCents: 120000 }), depositCents: 120000, minInstallmentCents: 100000 });
    expect(() => validatePaymentAmount(w, 359500)).toThrow(/menor a \$10/);
  });
  it("venta liquidada, vencida o cancelada no admite pagos", () => {
    expect(paymentWindow({ mode: "full", commercialStatus: "open", fin: fin({ appliedCents: 480000 }) })).toEqual({ open: false, reason: "paid" });
    expect(paymentWindow({ mode: "layaway", commercialStatus: "expired", fin: fin(), depositCents: 1000, minInstallmentCents: 1000 })).toEqual({ open: false, reason: "expired" });
    expect(paymentWindow({ mode: "full", commercialStatus: "cancelled", fin: fin() })).toEqual({ open: false, reason: "cancelled" });
  });
});

describe("zona horaria del comercio", () => {
  it("fin del día local en Ciudad de México (UTC-6) se guarda en UTC", () => {
    expect(endOfLocalDay("2026-12-15", "America/Mexico_City").toISOString()).toBe("2026-12-16T05:59:59.999Z");
  });
  it("Tijuana (con horario de verano) en julio es UTC-7", () => {
    expect(endOfLocalDay("2026-07-01", "America/Tijuana").toISOString()).toBe("2026-07-02T06:59:59.999Z");
  });
});
