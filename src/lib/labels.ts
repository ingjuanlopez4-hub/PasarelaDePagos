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
export const auditActorLabel: Record<string, string> = { user: "Usuario", system: "Sistema", provider: "Pasarela", customer: "Cliente" };
export const auditActionLabel: Record<string, string> = {
  "merchant.registered": "Alta del comercio",
  "member.added": "Integrante agregado",
  "member.invited": "Integrante invitado",
  "access_link.issued": "Enlace de acceso generado",
  "access_link.redeemed": "Contraseña definida con enlace",
  "member.disabled": "Integrante dado de baja",
  "member.enabled": "Integrante reactivado",
  "user.password_changed": "Cambio de contraseña",
  "provider_account.created": "Cuenta de cobro creada",
  "provider_account.status": "Estado de cuenta de cobro",
  "links.paused": "Cobros pausados",
  "links.resumed": "Cobros reanudados",
  "sale.created": "Venta creada",
  "sale.edited": "Venta editada",
  "sale.adjusted": "Ajuste de venta",
  "sale.cancelled": "Venta cancelada",
  "sale.expired": "Venta vencida",
  "link.revoked": "Enlace revocado",
  "link.reissued": "Enlace reemplazado",
  "attempt.created": "Intento de cobro iniciado",
  "attempt.closed": "Intento cerrado",
  "attempt.declined": "Pago rechazado",
  "attempt.expired": "Intento expirado",
  "attempt.rejected": "Intento rechazado por la pasarela",
  "attempt.provider_unavailable": "Pasarela no disponible",
  "payment.confirmed": "Abono confirmado",
  "refund.requested": "Devolución solicitada",
  "refund.succeeded": "Devolución completada",
  "refund.failed": "Devolución fallida",
  "dispute.lost": "Disputa perdida",
  "funds.retained": "Fondos retenidos",
  "balance.apply": "Saldo del cliente aplicado",
  "incident.resolved": "Incidencia resuelta",
  "event.unmatched": "Evento sin correspondencia",
};
