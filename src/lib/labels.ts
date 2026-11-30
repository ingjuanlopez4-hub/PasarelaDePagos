export const commercialLabel: Record<string, string> = { open: "Abierta", expired: "Vencida", cancelled: "Cancelada" };
export const collectionLabel: Record<string, string> = { none: "Sin abonos", partial: "Parcial", paid: "Liquidada" };
export const attemptLabel: Record<string, string> = { created: "Creado", pending: "Pendiente", confirmed: "Confirmado", failed: "Fallido", expired: "Expirado" };
export const methodLabel = (m: string | null, funding?: string | null) =>
  m === "spei" ? "Transferencia SPEI" : m === "card" ? (funding === "debit" ? "Tarjeta de débito" : funding === "credit" ? "Tarjeta de crédito" : "Tarjeta") : "—";
export const kindLabel: Record<string, string> = { payment: "Abono", refund: "Devolución", dispute_loss: "Disputa perdida", dispute_reversal: "Disputa revertida" };
export const incidentLabel: Record<string, string> = {
  excess: "Excedente sin aplicar",
  unmatched: "Sin correspondencia",
  dispute: "Disputa",
  underpaid: "Transferencia inferior",
  late_payment: "Pago tardío",
  ambiguous: "Ambiguo",
  cancelled_with_funds: "Cancelada con fondos",
};
export const accountLabel: Record<string, string> = { pending: "Pendiente de verificación", enabled: "Habilitada para cobrar", restricted: "Restringida" };
export const closedReasonLabel: Record<string, string> = {
  paid: "Esta venta ya está liquidada. ¡Gracias!",
  expired: "El plazo de esta venta venció. Contacta al comercio.",
  cancelled: "Esta venta fue cancelada por el comercio.",
  revoked: "Este enlace fue desactivado por el comercio.",
  paused: "El comercio pausó temporalmente los cobros. Intenta más tarde.",
  account: "El comercio aún no puede recibir pagos. Intenta más tarde.",
  nothing_due: "No hay saldo por pagar.",
};
export const pillClass = (s: string) => (["paid", "enabled", "confirmed", "resolved"].includes(s) ? "ok" : ["partial", "pending", "open", "created"].includes(s) ? "warn" : ["expired", "cancelled", "restricted", "failed"].includes(s) ? "bad" : "");
