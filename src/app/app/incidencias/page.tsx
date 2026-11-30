import Link from "next/link";
import { pool } from "@/lib/db";
import { requireActor } from "@/lib/session";
import { formatMXN } from "@/lib/money";
import { formatDateTime } from "@/lib/time";
import { listIncidents } from "@/domain/refunds";
import { incidentLabel } from "@/lib/labels";
import { ActionForm } from "../../ui";
import { resolveIncidentAction, applyBalanceAction } from "../../actions";

export default async function Incidents({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor();
  const sp = await searchParams;
  const status = sp.ver === "resueltas" ? "resolved" : "open";
  const rows = await listIncidents(pool(), actor.merchantId, status);
  const isOwner = actor.role === "owner";
  return (
    <main>
      <h1>Incidencias</h1>
      <p className="small">
        {status === "open" ? <Link href="?ver=resueltas">Ver resueltas</Link> : <Link href="?">Ver abiertas</Link>}
      </p>
      <p className="small muted">Entradas de dinero que requieren revisión: excedentes, transferencias inferiores o tardías, disputas y movimientos sin correspondencia. Nada se descarta: cada entrada queda con su rastro.</p>
      {rows.length === 0 && <p className="muted">No hay incidencias {status === "open" ? "abiertas" : "resueltas"}.</p>}
      {rows.map((i) => (
        <section className="card" key={i.id} data-testid="incident">
          <div className="row between">
            <strong>{incidentLabel[i.kind] ?? i.kind}</strong>
            {i.amount_cents != null && <span className="num">{formatMXN(Number(i.amount_cents))}</span>}
          </div>
          <p className="small" style={{ margin: "6px 0" }}>
            {i.details?.message}
          </p>
          <p className="small muted" style={{ margin: 0 }}>
            {i.folio ? (
              <Link href={`/app/ventas/${i.sale_id}`}>
                Venta #{i.folio} · {i.concept}
              </Link>
            ) : (
              "Sin venta asociada"
            )}{" "}
            · {formatDateTime(i.created_at, actor.timezone)}
          </p>
          {Array.isArray(i.details?.funded) && i.details.funded.length > 0 && (
            <ul className="small">
              {i.details.funded.map((f: any) => (
                <li key={f.id}>
                  Transferencia {formatMXN(f.amountCents)} {f.reference ? `· ref. ${f.reference}` : ""} · {formatDateTime(f.at, actor.timezone)}
                </li>
              ))}
            </ul>
          )}
          {i.resolution && <p className="small">Resolución: {i.resolution}</p>}
          {isOwner && i.status === "open" && (
            <div className="stack">
              {(i.kind === "underpaid" || (i.kind === "excess" && String(i.dedupe_key).startsWith("cash:"))) && i.sale_id && (
                <ActionForm action={applyBalanceAction} submitLabel="Aplicar lo recibido a la venta">
                  <input type="hidden" name="saleId" value={i.sale_id} />
                </ActionForm>
              )}
              <details>
                <summary className="small">Resolver con nota (p. ej. devuelto por la pasarela, aplicado a otra venta)</summary>
                <ActionForm action={resolveIncidentAction} submitLabel="Marcar resuelta" submitClass="">
                  <input type="hidden" name="incidentId" value={i.id} />
                  <label htmlFor={`res-${i.id}`}>Destino de los fondos / resolución</label>
                  <input id={`res-${i.id}`} name="resolution" required minLength={3} />
                </ActionForm>
              </details>
            </div>
          )}
        </section>
      ))}
    </main>
  );
}
