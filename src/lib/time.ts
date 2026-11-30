/** Fechas: se guardan en UTC; se muestran e interpretan en la zona horaria del comercio. */

function tzOffsetMs(instant: number, tz: string): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const p = Object.fromEntries(dtf.formatToParts(new Date(instant)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!);
  return asUtc - (instant - (instant % 1000));
}

/** "2026-12-15" en la zona del comercio -> instante UTC del último milisegundo de ese día local. */
export function endOfLocalDay(dateStr: string, tz: string): Date {
  const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new Error("Fecha inválida (usa AAAA-MM-DD)");
  const guess = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, 23, 59, 59, 999);
  let t = guess - tzOffsetMs(guess, tz);
  t = guess - tzOffsetMs(t, tz); // segunda pasada por cambios de horario
  return new Date(t);
}

/** Fecha local AAAA-MM-DD de un instante en la zona del comercio. */
export function localDate(d: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

export function formatDateTime(d: Date | string, tz: string): string {
  return new Intl.DateTimeFormat("es-MX", { timeZone: tz, dateStyle: "medium", timeStyle: "short" }).format(new Date(d));
}

export function formatDate(d: Date | string, tz: string): string {
  return new Intl.DateTimeFormat("es-MX", { timeZone: tz, dateStyle: "long" }).format(new Date(d));
}
