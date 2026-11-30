import Link from "next/link";
import { ActionForm } from "../ui";
import { loginAction } from "../actions";

export default function LoginPage() {
  return (
    <main>
      <h1>Entrar</h1>
      <div className="card">
        <ActionForm action={loginAction} submitLabel="Entrar">
          <label htmlFor="email">Correo</label>
          <input id="email" name="email" type="email" autoComplete="username" required />
          <label htmlFor="password">Contraseña</label>
          <input id="password" name="password" type="password" autoComplete="current-password" required />
        </ActionForm>
      </div>
      <p className="muted">
        ¿Tu negocio aún no tiene cuenta? <Link href="/registro">Regístralo</Link>
      </p>
    </main>
  );
}
