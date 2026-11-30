import Link from "next/link";
import { ActionForm } from "../ui";
import { registerAction } from "../actions";

export default function RegisterPage() {
  return (
    <main>
      <h1>Registra tu negocio</h1>
      <div className="card">
        <ActionForm action={registerAction} submitLabel="Crear cuenta">
          <label htmlFor="merchantName">Nombre del negocio</label>
          <input id="merchantName" name="merchantName" required minLength={2} />
          <label htmlFor="name">Tu nombre</label>
          <input id="name" name="name" required minLength={2} />
          <label htmlFor="email">Correo</label>
          <input id="email" name="email" type="email" autoComplete="username" required />
          <label htmlFor="password">Contraseña (mínimo 10 caracteres)</label>
          <input id="password" name="password" type="password" autoComplete="new-password" required minLength={10} />
        </ActionForm>
      </div>
      <p className="muted">
        ¿Ya tienes cuenta? <Link href="/login">Entra</Link>
      </p>
    </main>
  );
}
