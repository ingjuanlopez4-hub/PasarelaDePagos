import { SimOnboardingForm } from "../../SimForms";

export default async function SimOnboarding({ params, searchParams }: { params: Promise<{ acct: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { acct } = await params;
  const sp = await searchParams;
  return (
    <main>
      <div className="card">
        <h1>Alta de cuenta de cobro</h1>
        <p className="small muted">Alta alojada del proveedor (simulada). Aquí el comercio capturaría RFC, representante legal y cuenta bancaria; esos datos nunca pasan por la aplicación.</p>
        <SimOnboardingForm accountId={acct} returnUrl={sp.return_url ?? "/app/cuenta?alta=retorno"} />
      </div>
    </main>
  );
}
