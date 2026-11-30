import { SimBankForm } from "../SimForms";

export default function SimBank() {
  return (
    <main>
      <div className="card">
        <h1>Banco de pruebas · SPEI</h1>
        <p className="small muted">Simula la transferencia que el cliente haría desde su banca móvil hacia la CLABE mostrada en el enlace.</p>
        <SimBankForm />
      </div>
    </main>
  );
}
