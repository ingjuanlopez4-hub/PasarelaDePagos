import { notFound } from "next/navigation";
import { simulator } from "@/provider";
import { SIM_CARDS, simSessionOpen } from "@/provider/simulator";
import { formatMXN } from "@/lib/money";
import { SimCheckoutForm } from "../../SimForms";

export default async function SimCheckout({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const cs = await simulator().getSession(id);
  if (!cs || cs.object !== "checkout.session") notFound();
  const closed = !simSessionOpen(cs as any);
  return (
    <main>
      <div className="card">
        <p className="small muted" style={{ margin: 0 }}>
          Pago con tarjeta
        </p>
        <h1 style={{ margin: "4px 0" }}>{formatMXN(cs.amount_total)}</h1>
        <p className="small">{cs.description}</p>
        {closed ? (
          <div className="notice warn">
            Esta sesión de pago ya no está disponible ({cs.status === "complete" ? "pagada" : "expirada"}). <a href={cs.cancel_url}>Volver al comercio</a>
          </div>
        ) : (
          <SimCheckoutForm sessionId={cs.id} amount={formatMXN(cs.amount_total)} cancelUrl={cs.cancel_url} cards={Object.entries(SIM_CARDS).map(([number, c]) => ({ number, label: c.label }))} />
        )}
      </div>
    </main>
  );
}
