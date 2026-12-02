import Link from "next/link";
import { requireActor } from "@/lib/session";
import { logoutAction } from "../actions";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const actor = await requireActor();
  return (
    <>
      <nav className="topbar noprint">
        <div className="inner">
          <Link href="/app" className="brand">
            {actor.merchantName}
          </Link>
          <Link href="/app/ventas/nueva">Nueva venta</Link>
          <Link href="/app/corte">Corte</Link>
          <Link href="/app/incidencias">Incidencias</Link>
          {actor.role === "owner" && <Link href="/app/bitacora">Bitácora</Link>}
          <Link href="/app/cuenta">Cuenta</Link>
          <form action={logoutAction} style={{ marginLeft: "auto" }}>
            <button type="submit" style={{ minHeight: 36, padding: "6px 12px" }}>
              Salir
            </button>
          </form>
        </div>
      </nav>
      {children}
    </>
  );
}
