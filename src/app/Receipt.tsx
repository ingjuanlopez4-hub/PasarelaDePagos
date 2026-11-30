import { formatMXN } from "@/lib/money";
import { formatDateTime } from "@/lib/time";
import { methodLabel } from "@/lib/labels";

export interface ReceiptData {
  merchantName: string;
  timezone: string;
  receiptNumber: string;
  folio: number;
  concept: string;
  occurredAt: Date | string;
  method: string;
  cardFunding: string | null;
  grossCents: number;
  appliedCents: number;
  balanceAfterCents: number;
  totalCents: number;
  providerRef: string;
}

/** Comprobante de un abono confirmado por el proveedor. */
export function Receipt({ r }: { r: ReceiptData }) {
  return (
    <div className="card receipt" data-testid="receipt">
      <p className="small muted" style={{ margin: 0 }}>
        Comprobante de pago
      </p>
      <h1 style={{ margin: "4px 0" }}>{r.merchantName}</h1>
      <p className="small muted">
        {r.receiptNumber} · {formatDateTime(r.occurredAt, r.timezone)}
      </p>
      <dl className="kv">
        <dt>Venta</dt>
        <dd>
          #{r.folio} · {r.concept}
        </dd>
        <dt>Método</dt>
        <dd>{methodLabel(r.method, r.cardFunding)}</dd>
        <dt>Importe pagado</dt>
        <dd className="big">{formatMXN(r.grossCents)}</dd>
        {r.appliedCents !== r.grossCents && (
          <>
            <dt>Aplicado a la venta</dt>
            <dd>{formatMXN(r.appliedCents)}</dd>
          </>
        )}
        <dt>Precio de la venta</dt>
        <dd>{formatMXN(r.totalCents)}</dd>
        <dt>Saldo después de este abono</dt>
        <dd>{formatMXN(Math.max(0, r.balanceAfterCents))}</dd>
      </dl>
      <p className="small muted">Pago confirmado por la pasarela de pagos. Referencia: {r.providerRef}</p>
      <button className="noprint" type="button" data-print>
        Imprimir / guardar PDF
      </button>
      <script dangerouslySetInnerHTML={{ __html: "document.querySelectorAll('[data-print]').forEach(b=>b.addEventListener('click',()=>print()))" }} />
    </div>
  );
}
