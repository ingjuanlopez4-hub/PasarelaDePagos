/** Utilidades de dinero. Todo en centavos enteros. */

export function assertCents(n: number, label = "importe"): number {
  if (!Number.isSafeInteger(n)) throw new MoneyError(`${label} debe ser un número entero de centavos`);
  return n;
}

export class MoneyError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "MoneyError";
  }
}

/** "4,800.50" | "4800.5" | "4800" -> 480050. Rechaza más de 2 decimales y negativos. */
export function parsePesos(input: string): number {
  const s = String(input).trim().replace(/[$\s,]/g, "");
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(s)) throw new MoneyError("Importe inválido. Usa pesos con hasta 2 decimales.");
  const [int, dec = ""] = s.split(".");
  return Number(int) * 100 + Number(dec.padEnd(2, "0"));
}

/** "25" | "12.5" | "33.33" -> centésimas de punto (2500, 1250, 3333). */
export function parsePercent(input: string): number {
  const s = String(input).trim().replace("%", "");
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) throw new MoneyError("Porcentaje inválido. Usa hasta 2 decimales.");
  const [int, dec = ""] = s.split(".");
  return Number(int) * 100 + Number(dec.padEnd(2, "0"));
}

/**
 * Porcentaje (en centésimas de punto) aplicado a un total, redondeado UNA sola vez al centavo,
 * medio hacia arriba. Aritmética entera: total * bp / 10000.
 */
export function percentOf(totalCents: number, basisPoints: number): number {
  assertCents(totalCents);
  assertCents(basisPoints, "porcentaje");
  const num = totalCents * basisPoints;
  if (!Number.isSafeInteger(num)) throw new MoneyError("Importe demasiado grande");
  return Math.floor((num + 5000) / 10000);
}

const fmt = new Intl.NumberFormat("es-MX", { style: "currency", currency: "MXN", minimumFractionDigits: 2 });
export function formatMXN(cents: number): string {
  return fmt.format(cents / 100);
}

export function formatPercent(bp: number): string {
  return `${(bp / 100).toLocaleString("es-MX", { maximumFractionDigits: 2 })} %`;
}
