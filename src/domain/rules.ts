/**
 * Reglas puras de dinero (sin E/S). Todo en centavos enteros.
 * Probadas unitariamente en tests/unit/rules.test.ts.
 */
import { percentOf, MoneyError } from "@/lib/money";

/** Mínimo por cargo del proveedor en MXN (Stripe: $10.00). Ningún abono puede dejar un saldo menor. */
export const PROVIDER_MIN_CHARGE_CENTS = 1000;
export const MAX_SALE_CENTS = 100_000_000; // $1,000,000.00

export type DepositType = "amount" | "percent";

export interface TermsInput {
  totalCents: number;
  depositType: DepositType;
  depositValue: number; // centavos o centésimas de punto
  minInstallmentCents: number;
}

/** Calcula el anticipo redondeando una sola vez al centavo. */
export function computeDeposit(totalCents: number, type: DepositType, value: number): number {
  if (type === "amount") return value;
  if (!(value > 0 && value < 10000)) throw new MoneyError("El porcentaje del anticipo debe ser mayor a 0 y menor a 100");
  return percentOf(totalCents, value);
}

export function validateTotal(totalCents: number) {
  if (!Number.isSafeInteger(totalCents) || totalCents < PROVIDER_MIN_CHARGE_CENTS) throw new MoneyError("El precio mínimo es $10.00");
  if (totalCents > MAX_SALE_CENTS) throw new MoneyError("El precio máximo para el piloto es $1,000,000.00");
}

/** Valida condiciones del apartado y devuelve el anticipo resultante. */
export function validateTerms(t: TermsInput): { depositCents: number } {
  validateTotal(t.totalCents);
  const depositCents = computeDeposit(t.totalCents, t.depositType, t.depositValue);
  if (depositCents < PROVIDER_MIN_CHARGE_CENTS) throw new MoneyError("El anticipo debe ser de al menos $10.00");
  if (depositCents >= t.totalCents) throw new MoneyError("El anticipo debe ser menor al precio total; para cobrar todo elige pago total");
  if (t.totalCents - depositCents < PROVIDER_MIN_CHARGE_CENTS) throw new MoneyError("El saldo después del anticipo debe ser de al menos $10.00");
  if (!Number.isSafeInteger(t.minInstallmentCents) || t.minInstallmentCents < PROVIDER_MIN_CHARGE_CENTS)
    throw new MoneyError("El abono mínimo debe ser de al menos $10.00");
  if (t.minInstallmentCents > t.totalCents - depositCents) throw new MoneyError("El abono mínimo no puede superar el saldo después del anticipo");
  return { depositCents };
}

/** Simulación del plan para el vendedor: anticipo y abonos mínimos hasta liquidar. */
export function simulatePlan(totalCents: number, depositCents: number, minInstallmentCents: number, maxRows = 24) {
  const rows: { label: string; amountCents: number; remainingCents: number }[] = [];
  let remaining = totalCents - depositCents;
  rows.push({ label: "Anticipo", amountCents: depositCents, remainingCents: remaining });
  let n = 1;
  while (remaining > 0 && rows.length < maxRows) {
    let amt = Math.min(minInstallmentCents, remaining);
    // Evita dejar un residuo menor al mínimo del proveedor: se absorbe en este abono.
    if (remaining - amt > 0 && remaining - amt < PROVIDER_MIN_CHARGE_CENTS) amt = remaining;
    remaining -= amt;
    rows.push({ label: remaining === 0 && amt < minInstallmentCents ? `Abono ${n} (saldo final)` : `Abono ${n}`, amountCents: amt, remainingCents: remaining });
    n++;
  }
  const totalInstallments = Math.ceil((totalCents - depositCents) / minInstallmentCents);
  return { rows, truncated: remaining > 0, maxInstallments: totalInstallments };
}

export interface Financials {
  originalTotalCents: number;
  adjustmentsCents: number;
  currentTotalCents: number;
  appliedCents: number;
  reversedAppliedCents: number;
  collectedCents: number; // aplicado neto de reversiones
  balanceCents: number; // saldo por cobrar
  inVerificationCents: number;
  collectionStatus: "none" | "partial" | "paid";
}

export function computeFinancials(x: {
  originalTotalCents: number;
  adjustmentsCents: number;
  appliedCents: number;
  reversedAppliedCents: number;
  inVerificationCents: number;
}): Financials {
  const currentTotalCents = x.originalTotalCents + x.adjustmentsCents;
  const collectedCents = x.appliedCents - x.reversedAppliedCents;
  // Saldo = total exigible vigente − cobros confirmados aplicados + devoluciones definitivas de importes aplicados
  const balanceCents = currentTotalCents - x.appliedCents + x.reversedAppliedCents;
  const collectionStatus = balanceCents <= 0 && currentTotalCents > 0 ? "paid" : collectedCents > 0 ? "partial" : "none";
  return { ...x, currentTotalCents, collectedCents, balanceCents, collectionStatus };
}

export type PaymentWindow =
  | { open: true; minCents: number; maxCents: number; suggestedCents: number; isFirst: boolean; fixed: boolean }
  | { open: false; reason: "paid" | "expired" | "cancelled" | "revoked" | "paused" | "account" | "nothing_due" };

/** Importes permitidos para el siguiente abono según modo, condiciones y saldo. */
export function paymentWindow(x: {
  mode: "full" | "layaway";
  commercialStatus: "open" | "expired" | "cancelled";
  fin: Financials;
  depositCents?: number;
  minInstallmentCents?: number;
}): PaymentWindow {
  if (x.commercialStatus === "cancelled") return { open: false, reason: "cancelled" };
  if (x.fin.balanceCents <= 0) return { open: false, reason: x.fin.collectionStatus === "paid" ? "paid" : "nothing_due" };
  if (x.commercialStatus === "expired") return { open: false, reason: "expired" };
  const bal = x.fin.balanceCents;
  if (x.mode === "full") return { open: true, minCents: bal, maxCents: bal, suggestedCents: bal, isFirst: x.fin.collectedCents === 0, fixed: true };
  const isFirst = x.fin.collectedCents === 0;
  const floor = isFirst ? x.depositCents! : x.minInstallmentCents!;
  let min = Math.min(floor, bal);
  // Si el mínimo dejaría un residuo menor al mínimo del proveedor, solo cabe liquidar.
  if (bal - min > 0 && bal - min < PROVIDER_MIN_CHARGE_CENTS) min = bal;
  return { open: true, minCents: min, maxCents: bal, suggestedCents: min, isFirst, fixed: min === bal };
}

/** Valida el importe elegido por el cliente. La última cuota admite el saldo exacto aunque sea menor al mínimo. */
export function validatePaymentAmount(w: PaymentWindow, amountCents: number): void {
  if (!w.open) throw new MoneyError("Esta venta no admite pagos");
  if (!Number.isSafeInteger(amountCents)) throw new MoneyError("Importe inválido");
  if (amountCents > w.maxCents) throw new MoneyError("El importe supera el saldo pendiente");
  if (amountCents < w.minCents) throw new MoneyError(w.isFirst ? "El primer pago debe cubrir al menos el anticipo" : "El importe es menor al abono mínimo");
  const rest = w.maxCents - amountCents;
  if (rest > 0 && rest < PROVIDER_MIN_CHARGE_CENTS) throw new MoneyError("El abono dejaría un saldo menor a $10.00; paga el saldo completo o un importe menor");
}
