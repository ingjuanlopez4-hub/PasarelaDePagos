import { pool, one } from "@/lib/db";
import { env } from "@/lib/env";
import { requireActor } from "@/lib/session";
import { formatDateTime } from "@/lib/time";
import { getProviderAccount, syncAccount } from "@/domain/accounts";
import { listMembers } from "@/domain/auth";
import { accountLabel, pillClass } from "@/lib/labels";
import { ActionForm } from "../../ui";
import { onboardingAction, refreshAccountAction, addMemberAction, pauseLinksAction, setMemberDisabledAction, changePasswordAction, issueAccessLinkAction } from "../../actions";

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
            <li key={u.id} data-testid="member" style={u.disabled_at ? { opacity: 0.6 } : undefined}>
              {u.name} · <span className="muted">{u.email}</span> · <span className="pill">{u.role === "owner" ? "Propietario" : "Vendedor"}</span>
              {u.disabled_at && (
                <>
                  {" "}
                  <span className="pill bad">Dado de baja {formatDateTime(u.disabled_at, actor.timezone)}</span>
                </>
              )}
              {u.invite_pending && !u.disabled_at && (
                <>
                  {" "}
                  <span className="pill warn">Invitación pendiente</span>
                </>
              )}
              {isOwner && u.id !== actor.userId && !u.disabled_at && (
                <details style={{ marginTop: 6 }}>
                  <summary className="small">{u.invite_pending ? "Reenviar invitación" : "Olvidó su contraseña"}</summary>
                  <ActionForm action={issueAccessLinkAction} submitLabel={u.invite_pending ? `Generar nueva invitación para ${u.name}` : `Generar enlace para ${u.name}`} submitClass="">
                    <input type="hidden" name="userId" value={u.id} />
                    <input type="hidden" name="name" value={u.name} />
                  </ActionForm>
                </details>
              )}
              {isOwner && u.id !== actor.userId && (
                <ActionForm
                  action={setMemberDisabledAction}
                  submitLabel={u.disabled_at ? `Reactivar a ${u.name}` : `Dar de baja a ${u.name}`}
                  submitClass={u.disabled_at ? "" : "danger"}
                  confirm={u.disabled_at ? undefined : `¿Dar de baja a ${u.name}? Perderá el acceso de inmediato; sus ventas y movimientos se conservan.`}
                >
                  <input type="hidden" name="userId" value={u.id} />
                  <input type="hidden" name="disabled" value={u.disabled_at ? "0" : "1"} />
                </ActionForm>
              )}
            </li>
          ))}
        </ul>
        {isOwner && (
          <details>
            <summary>Agregar usuario</summary>
            <p className="small muted">Recibirás un enlace para enviarle por WhatsApp; con él define su propia contraseña. Nadie más la conoce.</p>
            <ActionForm action={addMemberAction} submitLabel="Agregar y generar invitación">
              <label htmlFor="mname">Nombre</label>
              <input id="mname" name="name" required />
              <label htmlFor="memail">Correo</label>
              <input id="memail" name="email" type="email" required />
              <label htmlFor="mrole">Rol</label>
              <select id="mrole" name="role" defaultValue="seller">
                <option value="seller">Vendedor: crea ventas y consulta cobros</option>
                <option value="owner">Propietario: además cuenta, devoluciones y ajustes</option>
              </select>
            </ActionForm>
          </details>
        )}
      </section>

      <section className="card">
        <h2 style={{ marginTop: 0 }}>Mi contraseña</h2>
        <p className="small muted">Al cambiarla se cierran tus sesiones en otros dispositivos.</p>
        <ActionForm action={changePasswordAction} submitLabel="Cambiar contraseña">
          <label htmlFor="pwcur">Contraseña actual</label>
          <input id="pwcur" name="current" type="password" autoComplete="current-password" required />
          <label htmlFor="pwnew">Nueva contraseña (mín. 10)</label>
          <input id="pwnew" name="next" type="password" autoComplete="new-password" required minLength={10} />
          <label htmlFor="pwconf">Confirma la nueva contraseña</label>
          <input id="pwconf" name="confirm" type="password" autoComplete="new-password" required minLength={10} />
        </ActionForm>
      </section>
    </main>
  );
}
