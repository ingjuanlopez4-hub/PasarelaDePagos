import { formatMXN } from "@/lib/money";
import { formatDate } from "@/lib/time";
import type { PaymentWindow, Financials } from "./rules";

/**
 * Texto del recordatorio de cobranza para WhatsApp. Solo hay recordatorio si la venta admite pagos.
 * Los importes salen de la misma ventana de pago que valida el servidor, así que el mínimo
 * mencionado es exactamente el que la caja aceptará.
 */
export function reminderText(x: {
  merchantName: string;
  concept: string;
  mode: "full" | "layaway";
  fin: Financials;
  window: PaymentWindow;
  dueAt: Date | string | null;
  timezone: string;
  url: string;
}): string | null {
  const w = x.window;
  if (!w.open) return null;
  const parts: string[] = [];
  if (x.mode === "full" || w.isFirst) {
    parts.push(`Hola, te recuerdo el ${x.mode === "layaway" ? "anticipo" : "pago"} de "${x.concept}" en ${x.merchantName}: ${formatMXN(w.minCents)}.`);
    if (x.mode === "layaway") parts.push(`El total es ${formatMXN(x.fin.currentTotalCents)} y después puedes abonar a tu ritmo.`);
  } else {
    parts.push(`Hola, te recuerdo tu apartado de "${x.concept}" en ${x.merchantName}: llevas ${formatMXN(x.fin.collectedCents)} de ${formatMXN(x.fin.currentTotalCents)} y te faltan ${formatMXN(w.maxCents)}.`);
    parts.push(w.fixed ? `Para liquidar paga ${formatMXN(w.maxCents)}.` : `Puedes abonar desde ${formatMXN(w.minCents)} o liquidar todo.`);
  }
  if (x.dueAt) parts.push(`Fecha límite: ${formatDate(x.dueAt, x.timezone)}.`);
  parts.push(`Paga aquí con tarjeta o SPEI: ${x.url}`);
  return parts.join(" ");
}
