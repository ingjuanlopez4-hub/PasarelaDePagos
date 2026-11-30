import Link from "next/link";
import { pool } from "@/lib/db";
import { requireActor } from "@/lib/session";
import { formatMXN } from "@/lib/money";
import { formatDateTime, formatDate } from "@/lib/time";
import { listSales, collectionsSummary, DUE_SOON_DAYS } from "@/domain/sales";
import { merchantSummary } from "@/domain/reports";
import { getProviderAccount } from "@/domain/accounts";
import { commercialLabel, collectionLabel, pillClass } from "@/lib/labels";

export default async function Dashboard({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor();
  const sp = await searchParams;
  const filters = { status: sp.estado, q: sp.q, from: sp.desde, to: sp.hasta };
  const [sales, summary, acct, coll] = await Promise.all([
    listSales(actor, filters),
    merchantSummary(pool(), actor.merchantId, { from: sp.desde, to: sp.hasta }),
    getProviderAccount(pool(), actor.merchantId),
    collectionsSummary(pool(), actor.merchantId),
  ]);
  const tz = actor.timezone;
  const qs = new URLSearchParams(Object.entries({ desde: sp.desde, hasta: sp.hasta }).filter(([, v]) => v) as [string, string][]).toString();
  return (
    <main>
      {acct?.status !== "enabled" && (
        <div className="notice warn">
          Tu cuenta de cobro {acct ? "aún no está habilitada" : "no está vinculada"}. <Link href="/app/cuenta">Revisar</Link>
        </div>
      )}
      <div className="row between">
        <h1>Ventas</h1>
        <Link href="/app/ventas/nueva" className="btn primary">
          + Nueva venta
        </Link>
      </div>

      {(coll.activeLayaways > 0 || coll.overdue > 0) && (
        <section className="card" aria-label="Cobranza de apartados" data-testid="collections">
          <h2 style={{ marginTop: 0 }}>Cobranza de apartados</h2>
          <dl className="kv">
            <dt>Apartados con saldo</dt>
            <dd>
              {coll.activeLayaways} · {formatMXN(coll.activeBalanceCents)}
            </dd>
            <dt>
              <Link href="/app?estado=due_soon">Vencen en {DUE_SOON_DAYS} días</Link>
            </dt>
            <dd data-testid="due-soon">
              {coll.dueSoon} · {formatMXN(coll.dueSoonBalanceCents)}
            </dd>
            <dt>
              <Link href="/app?estado=overdue">Vencidos con saldo</Link>
            </dt>
            <dd data-testid="overdue" style={coll.overdue > 0 ? { color: "var(--bad)" } : undefined}>
              {coll.overdue} · {formatMXN(coll.overdueBalanceCents)}
            </dd>
          </dl>
          <p className="small muted" style={{ marginBottom: 0 }}>
            Abre cada venta y usa «Enviar recordatorio» para mandarle al cliente su saldo y el enlace. Para un vencido, amplía la fecha límite y luego recuérdale.
          </p>
        </section>
      )}

      <section className="card" aria-label="Resumen">
        <dl className="kv">
          <dt>Cobrado bruto</dt>
          <dd>{formatMXN(summary.grossCents)}</dd>
          <dt>Comisiones de la pasarela</dt>
          <dd>−{formatMXN(summary.feeCents)}</dd>
          <dt>Devoluciones y disputas</dt>
          <dd>−{formatMXN(summary.refundCents)}</dd>
          <dt>Neto</dt>
          <dd>{formatMXN(summary.netCents)}</dd>
          <dt>Por cobrar (ventas abiertas)</dt>
          <dd>{formatMXN(summary.receivableCents)}</dd>
          <dt>SPEI en verificación</dt>
          <dd>{formatMXN(summary.verifyingCents)}</dd>
        </dl>
        {summary.pendingFees > 0 && <p className="small muted">{summary.pendingFees} comisión(es) aún no informadas por la pasarela.</p>}
        {actor.role === "owner" && (
          <a className="btn" href={`/api/export${qs ? `?${qs}` : ""}`} style={{ marginTop: 10 }}>
            Exportar movimientos (CSV)
          </a>
        )}
      </section>

      <form className="card" method="get">
        <div className="row">
          <div style={{ flex: "2 1 200px" }}>
            <label htmlFor="q">Buscar</label>
            <input id="q" name="q" defaultValue={sp.q} placeholder="Concepto o folio" />
          </div>
          <div style={{ flex: "1 1 140px" }}>
            <label htmlFor="estado">Estado</label>
            <select id="estado" name="estado" defaultValue={sp.estado ?? ""}>
              <option value="">Todas</option>
              <option value="open">Abiertas</option>
              <option value="none">Sin abonos</option>
              <option value="partial">Con saldo (parcial)</option>
              <option value="paid">Liquidadas</option>
              <option value="expired">Vencidas</option>
              <option value="cancelled">Canceladas</option>
              <option value="due_soon">Apartados por vencer ({DUE_SOON_DAYS} días)</option>
              <option value="overdue">Vencidas con saldo</option>
            </select>
          </div>
          <div style={{ flex: "1 1 140px" }}>
            <label htmlFor="desde">Desde</label>
            <input id="desde" name="desde" type="date" defaultValue={sp.desde} />
          </div>
          <div style={{ flex: "1 1 140px" }}>
            <label htmlFor="hasta">Hasta</label>
            <input id="hasta" name="hasta" type="date" defaultValue={sp.hasta} />
          </div>
        </div>
        <button type="submit" style={{ marginTop: 12 }}>
          Filtrar
        </button>
      </form>

      {sales.length === 0 ? (
        <p className="muted">No hay ventas con estos filtros.</p>
      ) : (
        <ul className="list card" aria-label="Lista de ventas">
          {sales.map((s) => {
            const cs = s.balance <= 0 ? "paid" : s.collected > 0 ? "partial" : "none";
            return (
              <li key={s.id}>
                <Link href={`/app/ventas/${s.id}`} style={{ textDecoration: "none", color: "inherit", display: "block" }}>
                  <div className="row between">
                    <strong>
                      #{s.folio} · {s.concept}
                    </strong>
                    <span className="num">{formatMXN(Number(s.total))}</span>
                  </div>
                  <div className="row between small">
                    <span>
                      <span className={`pill ${pillClass(s.commercial_status)}`}>{commercialLabel[s.commercial_status]}</span>{" "}
                      <span className={`pill ${pillClass(cs)}`}>{collectionLabel[cs]}</span>{" "}
                      {s.has_incident && <span className="pill bad">Incidencia</span>}
                    </span>
                    <span className="muted num">Saldo {formatMXN(Math.max(0, Number(s.balance)))}</span>
                  </div>
                  <div className="small muted">
                    {s.mode === "layaway" ? "Apartado" : "Pago total"} · {formatDateTime(s.created_at, tz)}
                    {s.due_at && Number(s.balance) > 0 && s.commercial_status !== "cancelled" && <> · vence {formatDate(s.due_at, tz)}</>}
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </main>
  );
}
