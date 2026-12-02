import Link from "next/link";
import { requireActor } from "@/lib/session";
import { formatMXN } from "@/lib/money";
import { formatDate } from "@/lib/time";
import { dailyClose, todayLocal, type CloseChannel, type CloseLine } from "@/domain/reports";
import { kindLabel, methodLabel } from "@/lib/labels";
import { AppError } from "@/lib/errors";

const channelLabel: Record<CloseChannel, string> = { debit: "Tarjeta de débito", credit: "Tarjeta de crédito", card: "Tarjeta (tipo no informado)", spei: "Transferencia SPEI" };

/** Suma o resta un día a AAAA-MM-DD (aritmética de calendario, sin zona horaria). */
const shiftDay = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const time = (d: Date, tz: string) => new Intl.DateTimeFormat("es-MX", { timeZone: tz, timeStyle: "short" }).format(new Date(d));

function Line({ label, l, testId }: { label: string; l: CloseLine; testId?: string }) {
  return (
    <tr data-testid={testId}>
      <td>{label}</td>
      <td className="r">{l.count}</td>
      <td className="r">{formatMXN(l.grossCents)}</td>
      <td className="r">−{formatMXN(l.feeCents)}</td>
      <td className="r">
        {formatMXN(l.netCents)}
        {l.pendingFees > 0 && "*"}
      </td>
    </tr>
  );
}

export default async function DailyClose({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor();
  const sp = await searchParams;
  const tz = actor.timezone;
  const today = todayLocal(tz);
  let date = sp.fecha || today;
  let invalid = false;
  let c;
  try {
    c = await dailyClose(actor, date);
  } catch (e) {
    if (!(e instanceof AppError) || e.code !== "invalid_date") throw e;
    invalid = true;
    date = today;
    c = await dailyClose(actor, date);
  }
  const channels = (Object.keys(c.byChannel) as CloseChannel[]).filter((k) => k !== "card" || c.byChannel.card.count > 0);
  const isFuture = date > today;
  return (
    <main>
      <h1>Corte del día</h1>
      {invalid && <div className="notice bad">Fecha inválida; se muestra el corte de hoy.</div>}
      <form className="row noprint" method="get" style={{ marginBottom: 12 }}>
        <Link href={`?fecha=${shiftDay(date, -1)}`} aria-label="Día anterior">
          ← Anterior
        </Link>
        <input name="fecha" type="date" defaultValue={date} max={today} aria-label="Fecha del corte" style={{ flex: "1 1 160px" }} />
        <button type="submit">Ver</button>
        {date < today && (
          <Link href={`?fecha=${shiftDay(date, 1)}`} aria-label="Día siguiente">
            Siguiente →
          </Link>
        )}
      </form>

      <section className="card" aria-label="Totales del día" data-testid="close-totals">
        <p style={{ marginTop: 0 }}>
          <strong>{actor.merchantName}</strong>
          <br />
          <span className="muted">
            {formatDate(`${date}T12:00:00Z`, "UTC")} · {date === today ? "día en curso, puede cambiar" : "día cerrado"}
          </span>
        </p>
        {isFuture && <p className="small muted">Fecha futura: aún no hay movimientos.</p>}
        <dl className="kv">
          <dt>Cobrado bruto ({c.payments.count} abonos)</dt>
          <dd data-testid="close-gross">{formatMXN(c.totals.grossCents)}</dd>
          <dt>Comisiones de la pasarela</dt>
          <dd>−{formatMXN(c.totals.feeCents)}</dd>
          <dt>Devoluciones y disputas</dt>
          <dd>−{formatMXN(c.totals.refundCents)}</dd>
          <dt>Neto del día</dt>
          <dd data-testid="close-net">{formatMXN(c.totals.netCents)}</dd>
        </dl>
        {c.receipts.count > 0 && (
          <p className="small muted" style={{ marginBottom: 0 }}>
            Comprobantes del día: {c.receipts.count} ({c.receipts.first}
            {c.receipts.count > 1 && ` a ${c.receipts.last}`})
          </p>
        )}
        {c.totals.pendingFees > 0 && <p className="small muted">* {c.totals.pendingFees} comisión(es) aún no informadas por la pasarela: el neto puede bajar.</p>}
        <p className="small muted" style={{ marginBottom: 0 }}>
          Solo cuenta dinero confirmado por la pasarela. Una transferencia SPEI en verificación aparece el día en que se confirma.
        </p>
      </section>

      <section className="card" aria-label="Por método de pago">
        <h2 style={{ marginTop: 0 }}>Por método de pago</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Método</th>
                <th className="r">Abonos</th>
                <th className="r">Bruto</th>
                <th className="r">Comisión</th>
                <th className="r">Neto</th>
              </tr>
            </thead>
            <tbody>
              {channels.map((k) => (
                <Line key={k} label={channelLabel[k]} l={c.byChannel[k]} testId={`close-${k}`} />
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card" aria-label="Por vendedor">
        <h2 style={{ marginTop: 0 }}>Por vendedor</h2>
        {c.sellers.length === 0 ? (
          <p className="muted">Sin abonos este día.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Vendedor (creó la venta)</th>
                  <th className="r">Abonos</th>
                  <th className="r">Bruto</th>
                  <th className="r">Comisión</th>
                  <th className="r">Neto</th>
                </tr>
              </thead>
              <tbody>
                {c.sellers.map((s, i) => (
                  <Line key={i} label={s.name} l={s} testId="close-seller" />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {c.outflows.length > 0 && (
        <section className="card" aria-label="Devoluciones y disputas">
          <h2 style={{ marginTop: 0 }}>Devoluciones y disputas</h2>
          <ul className="list">
            {c.outflows.map((o) => (
              <li key={o.id} className="row between" data-testid="close-outflow">
                <span>
                  {kindLabel[o.kind] ?? o.kind} · {o.saleId ? <Link href={`/app/ventas/${o.saleId}`}>#{o.folio} {o.concept}</Link> : "sin venta"}
                  <span className="small muted"> · {time(o.at, tz)}</span>
                </span>
                <span className="num">{formatMXN(o.grossCents)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="card" aria-label="Movimientos del día">
        <h2 style={{ marginTop: 0 }}>Movimientos ({c.movements.length})</h2>
        {c.movements.length === 0 ? (
          <p className="muted">No hay movimientos confirmados este día.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Hora</th>
                  <th>Venta</th>
                  <th>Tipo</th>
                  <th className="r">Importe</th>
                </tr>
              </thead>
              <tbody>
                {c.movements.map((mv) => (
                  <tr key={mv.id}>
                    <td className="num">{time(mv.at, tz)}</td>
                    <td>
                      {mv.saleId ? <Link href={`/app/ventas/${mv.saleId}`}>#{mv.folio}</Link> : "—"} {mv.concept}
                      {mv.seller && <div className="small muted">{mv.seller}</div>}
                    </td>
                    <td>
                      {kindLabel[mv.kind] ?? mv.kind}
                      <div className="small muted">
                        {methodLabel(mv.method, mv.cardFunding)}
                        {mv.receipt && (
                          <>
                            {" · "}
                            {mv.kind === "payment" ? <Link href={`/app/comprobante/${mv.id}`}>{mv.receipt}</Link> : mv.receipt}
                          </>
                        )}
                      </div>
                    </td>
                    <td className="r">{formatMXN(mv.grossCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="row noprint">
        <button type="button" data-print>
          Imprimir corte
        </button>
        {actor.role === "owner" && (
          <a className="btn" href={`/api/export?desde=${date}&hasta=${date}`}>
            Exportar CSV del día
          </a>
        )}
      </div>
      <script dangerouslySetInnerHTML={{ __html: "document.querySelectorAll('[data-print]').forEach(b=>b.addEventListener('click',()=>print()))" }} />
    </main>
  );
}
