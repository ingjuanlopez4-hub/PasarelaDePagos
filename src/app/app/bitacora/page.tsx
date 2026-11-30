import Link from "next/link";
import { notFound } from "next/navigation";
import { requireActor } from "@/lib/session";
import { formatDateTime } from "@/lib/time";
import { formatMXN } from "@/lib/money";
import { merchantAuditLog, type AuditFilters } from "@/domain/reports";
import { auditActionLabel, auditActorLabel, accountLabel } from "@/lib/labels";

const ACTORS = ["user", "customer", "provider", "system"] as const;

/** Resumen legible de los datos de la entrada; nunca muestra secretos (la bitácora no los guarda). */
function detail(action: string, data: any): string | null {
  if (!data || typeof data !== "object") return null;
  const parts: string[] = [];
  if (data.amount != null && Number.isFinite(Number(data.amount))) parts.push(formatMXN(Number(data.amount)));
  if (data.method) parts.push(data.method === "spei" ? "SPEI" : "tarjeta");
  if (data.role) parts.push(data.role === "owner" ? "propietario" : "vendedor");
  if (data.from && data.to) parts.push(`${accountLabel[data.from] ?? data.from} → ${accountLabel[data.to] ?? data.to}`);
  if (typeof data.reason === "string" && data.reason) parts.push(`motivo: ${data.reason}`);
  if (typeof data.newTotalCents === "number") parts.push(`nuevo total ${formatMXN(data.newTotalCents)}`);
  if (typeof data.sessionsClosed === "number") parts.push(`${data.sessionsClosed} sesión(es) cerrada(s)`);
  if (data.purpose) parts.push(data.purpose === "invite" ? "invitación" : "restablecimiento");
  if (data.by === "operator") parts.push("emitido por el operador");
  if (action === "attempt.closed" && data.source) parts.push(`origen: ${data.source}`);
  return parts.length ? parts.join(" · ") : null;
}

export default async function AuditPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor();
  if (actor.role !== "owner") notFound();
  const sp = await searchParams;
  const f: AuditFilters = {
    actor: (ACTORS as readonly string[]).includes(sp.actor ?? "") ? (sp.actor as AuditFilters["actor"]) : undefined,
    beforeId: sp.antes && /^\d+$/.test(sp.antes) ? Number(sp.antes) : undefined,
  };
  const { rows, nextBeforeId } = await merchantAuditLog(actor, f);
  const qs = (extra: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ actor: f.actor, ...extra })) if (v) p.set(k, v);
    const s = p.toString();
    return s ? `?${s}` : "?";
  };
  return (
    <main>
      <h1>Bitácora</h1>
      <p className="small muted">Registro inalterable de lo que pasó en tu comercio: quién lo hizo y cuándo. Solo la ve el propietario.</p>
      <nav className="row small" aria-label="Filtrar por origen" style={{ gap: 12, flexWrap: "wrap" }}>
        <Link href={qs({ actor: undefined })} aria-current={!f.actor ? "page" : undefined}>
          Todo
        </Link>
        {ACTORS.map((a) => (
          <Link key={a} href={`?actor=${a}`} aria-current={f.actor === a ? "page" : undefined}>
            {auditActorLabel[a]}
          </Link>
        ))}
      </nav>
      {rows.length === 0 && <p className="muted">Sin registros.</p>}
      <ul className="list">
        {rows.map((r) => (
          <li key={r.id} data-testid="audit-row">
            <div className="row between">
              <strong>{auditActionLabel[r.action] ?? r.action}</strong>
              <span className="small muted">{formatDateTime(r.at, actor.timezone)}</span>
            </div>
            <div className="small">
              {r.actor === "user" ? r.actor_name ?? "Usuario" : auditActorLabel[r.actor] ?? r.actor}
              {r.folio && (
                <>
                  {" · "}
                  <Link href={`/app/ventas/${r.sale_id}`}>
                    Venta #{r.folio} · {r.concept}
                  </Link>
                </>
              )}
            </div>
            {detail(r.action, r.data) && <div className="small muted">{detail(r.action, r.data)}</div>}
          </li>
        ))}
      </ul>
      {nextBeforeId && (
        <p>
          <Link className="btn" href={qs({ antes: String(nextBeforeId) })}>
            Ver anteriores
          </Link>
        </p>
      )}
    </main>
  );
}
