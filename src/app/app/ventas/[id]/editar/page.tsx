import { notFound } from "next/navigation";
import Link from "next/link";
import { pool } from "@/lib/db";
import { requireActor } from "@/lib/session";
import { localDate } from "@/lib/time";
import { getSale } from "@/domain/sales";
import { SaleForm } from "../../SaleForm";
import { updateSaleAction } from "../../../../actions";

export default async function EditSale({ params }: { params: Promise<{ id: string }> }) {
  const actor = await requireActor();
  const { id } = await params;
  const s = await getSale(pool(), actor.merchantId, id).catch((e) => {
    if (e?.code === "not_found") notFound();
    throw e;
  });
  if (s.frozen_at) {
    return (
      <main>
        <div className="notice warn">El precio y las condiciones quedaron congelados tras el primer intento de cobro. El propietario puede registrar un ajuste.</div>
        <Link href={`/app/ventas/${s.id}`}>Volver</Link>
      </main>
    );
  }
  return (
    <main>
      <p className="small">
        <Link href={`/app/ventas/${s.id}`}>← Volver</Link>
      </p>
      <h1>Editar venta #{s.folio}</h1>
      <div className="card">
        <SaleForm
          action={updateSaleAction}
          submitLabel="Guardar cambios"
          defaults={{
            saleId: s.id,
            concept: s.concept,
            total: (s.original_total_cents / 100).toFixed(2),
            mode: s.mode,
            depositType: s.deposit_type ?? "percent",
            depositValue: s.deposit_type === "amount" ? (s.deposit_value! / 100).toFixed(2) : s.deposit_value ? String(s.deposit_value / 100) : "25",
            minInstallment: s.min_installment_cents ? (s.min_installment_cents / 100).toFixed(2) : "",
            dueDate: s.due_at ? localDate(new Date(s.due_at), s.timezone) : undefined,
          }}
        />
      </div>
    </main>
  );
}
