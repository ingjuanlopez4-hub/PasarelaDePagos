import type { Metadata } from "next";
import Link from "next/link";
import { pool } from "@/lib/db";
import { accessLinkInfo } from "@/domain/auth";
import { ActionForm } from "../../ui";
import { redeemAccessLinkAction } from "../../actions";

export const metadata: Metadata = { title: "Define tu contraseña", robots: { index: false, follow: false } };

export default async function AccessPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const info = await accessLinkInfo(pool(), token);
  if (!info) {
    return (
      <main>
        <h1>Enlace no válido</h1>
        <div className="notice bad" data-testid="access-invalid">
          Este enlace ya se usó, venció o fue reemplazado. Pide uno nuevo al propietario del comercio.
        </div>
        <p>
          <Link href="/login">Ir a Entrar</Link>
        </p>
      </main>
    );
  }
  return (
    <main>
      <h1>{info.purpose === "invite" ? `Bienvenido a ${info.merchantName}` : "Nueva contraseña"}</h1>
      <p>
        Hola <strong>{info.name}</strong> ({info.email}).{" "}
        {info.purpose === "invite" ? "Define tu contraseña para empezar a crear ventas y cobrar." : `Define una contraseña nueva para ${info.merchantName}. Se cerrarán tus sesiones abiertas.`}
      </p>
      <div className="card">
        <ActionForm action={redeemAccessLinkAction} submitLabel="Guardar y entrar">
          <input type="hidden" name="token" value={token} />
          <input type="email" name="username" value={info.email} autoComplete="username" readOnly hidden />
          <label htmlFor="apw">Contraseña (mínimo 10 caracteres)</label>
          <input id="apw" name="password" type="password" autoComplete="new-password" required minLength={10} />
          <label htmlFor="aconf">Confirma la contraseña</label>
          <input id="aconf" name="confirm" type="password" autoComplete="new-password" required minLength={10} />
        </ActionForm>
      </div>
    </main>
  );
}
