import { pool, one } from "@/lib/db";
import { env } from "@/lib/env";
import { requireActor } from "@/lib/session";
import { formatDateTime } from "@/lib/time";
import { getProviderAccount, syncAccount } from "@/domain/accounts";
import { listMembers } from "@/domain/auth";
import { accountLabel, pillClass } from "@/lib/labels";
import { ActionForm } from "../../ui";
import { onboardingAction, refreshAccountAction, addMemberAction, pauseLinksAction } from "../../actions";

export default async function AccountPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor();
  const sp = await searchParams;
  let acct = await getProviderAccount(pool(), actor.merchantId);
  // Al volver del alta alojada se consulta el estado autoritativo del proveedor.
  if (acct && sp.alta) {
    await syncAccount(pool(), acct.provider, acct.external_account_id).catch(() => {});
    acct = await getProviderAccount(pool(), actor.merchantId);
  }
  const members = await listMembers(pool(), actor);
  const m = await one<{ links_paused: boolean }>(pool(), "SELECT links_paused FROM merchants WHERE id=$1", [actor.merchantId]);
  const isOwner = actor.role === "owner";
  return (
    <main>
      <h1>Cuenta</h1>
      {sp.error && <div className="notice bad">{sp.error}</div>}
      <section className="card">
        <h2 style={{ marginTop: 0 }}>Cuenta de cobro</h2>
        <p className="small muted">
          Proveedor: {env.provider === "simulator" ? "Simulador local (sandbox, sin dinero real)" : "Stripe (modo prueba)"}. Tu negocio es el titular de cada cobro; las credenciales y datos de tarjeta nunca pasan por esta aplicación.
        </p>
        {acct ? (
          <>
            <p>
              Estado: <span className={`pill ${pillClass(acct.status)}`} data-testid="account-status">{accountLabel[acct.status]}</span>
            </p>
            {acct.requirements.length > 0 && (
              <div className="notice warn small">
                Pendiente: {acct.requirements.join(", ")}
              </div>
            )}
            <p className="small muted">Actualizado {formatDateTime(acct.updated_at, actor.timezone)}</p>
          </>
        ) : (
          <p>Aún no vinculas una cuenta de cobro.</p>
        )}
        {isOwner ? (
          <div className="row">
            {acct?.status !== "enabled" && (
              <form action={onboardingAction}>
                <button className="primary" type="submit">
                  {acct ? "Continuar alta" : "Vincular cuenta de cobro"}
                </button>
              </form>
            )}
            {acct && (
              <form action={refreshAccountAction}>
                <button type="submit">Actualizar estado</button>
              </form>
            )}
          </div>
        ) : (
          <p className="small muted">Solo el propietario gestiona la cuenta de cobro.</p>
        )}
      </section>

      {isOwner && (
        <section className="card">
          <h2 style={{ marginTop: 0 }}>Pausar cobros</h2>
          <p className="small muted">Procedimiento de emergencia: mientras esté en pausa ningún enlace acepta pagos nuevos. Los pagos ya iniciados se siguen registrando.</p>
          <p>
            Estado: <span className={`pill ${m!.links_paused ? "bad" : "ok"}`}>{m!.links_paused ? "En pausa" : "Activos"}</span>
          </p>
          <ActionForm action={pauseLinksAction} submitLabel={m!.links_paused ? "Reanudar cobros" : "Pausar todos los enlaces"} submitClass={m!.links_paused ? "primary" : "danger"}>
            <input type="hidden" name="paused" value={m!.links_paused ? "0" : "1"} />
          </ActionForm>
        </section>
      )}

      <section className="card">
        <h2 style={{ marginTop: 0 }}>Equipo</h2>
        <ul className="list">
          {members.map((u: any) => (
            <li key={u.id}>
              {u.name} · <span className="muted">{u.email}</span> · <span className="pill">{u.role === "owner" ? "Propietario" : "Vendedor"}</span>
            </li>
          ))}
        </ul>
        {isOwner && (
          <details>
            <summary>Agregar usuario</summary>
            <ActionForm action={addMemberAction} submitLabel="Agregar">
              <label htmlFor="mname">Nombre</label>
              <input id="mname" name="name" required />
              <label htmlFor="memail">Correo</label>
              <input id="memail" name="email" type="email" required />
              <label htmlFor="mpw">Contraseña inicial (mín. 10)</label>
              <input id="mpw" name="password" type="password" required minLength={10} />
              <label htmlFor="mrole">Rol</label>
              <select id="mrole" name="role" defaultValue="seller">
                <option value="seller">Vendedor: crea ventas y consulta cobros</option>
                <option value="owner">Propietario: además cuenta, devoluciones y ajustes</option>
              </select>
            </ActionForm>
          </details>
        )}
      </section>
    </main>
  );
}
