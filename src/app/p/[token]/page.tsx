import Link from "next/link";
import { notFound } from "next/navigation";
import { formatMXN, formatPercent } from "@/lib/money";
import { formatDate, formatDateTime } from "@/lib/time";
import { publicView } from "@/domain/checkout";
import { methodLabel, closedReasonLabel } from "@/lib/labels";
import { PayBox, AutoRefresh } from "./PayBox";

export const dynamic = "force-dynamic";

export default async function PublicSale({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { token } = await params;
  const sp = await searchParams;
  // Al volver de la pasarela se consulta al proveedor; la redirección por sí sola no confirma fondos.
  const v = await publicView(token, { refresh: !!sp.retorno || !!sp.verificar, attemptId: sp.intento });
  if (!v) notFound();
  const { sale, fin, merchant, window: w, active, receipts, returnedAttempt } = v;
  const tz = merchant.timezone;
  const returnedOk = sp.retorno === "exito";
  const lastReceipt = receipts.at(-1);
  const justConfirmed = returnedOk && returnedAttempt?.status === "confirmed" && lastReceipt;
  const waitingConfirmation = returnedOk && (returnedAttempt?.status === "pending" || returnedAttempt?.status === "created");
  const speiPending = active?.method === "spei" && active.status === "pending";

  return (
    <main>
      <header style={{ textAlign: "center", marginTop: 8 }}>
        <p className="small muted" style={{ margin: 0 }}>
          Pago seguro para
        </p>
        <h1 style={{ margin: "2px 0 0" }} data-testid="merchant-name">
          {merchant.name}
        </h1>
      </header>

      {sp.retorno === "cancelado" && !active?.failureReason && <div className="notice warn">No se completó el pago. Tu saldo no cambió; puedes intentarlo de nuevo.</div>}
      {waitingConfirmation && (
        <div className="notice info" data-testid="awaiting">
          Estamos esperando la confirmación de la pasarela. Esta página se actualiza sola.
        </div>
      )}
      {justConfirmed && (
        <div className="notice ok" data-testid="confirmed">
          ¡Pago confirmado! Tu comprobante {lastReceipt.receipt_number} está abajo.
        </div>
      )}
      {active?.failureReason && active.method === "card" && !returnedOk && !waitingConfirmation && (
        <div className="notice bad">La tarjeta fue rechazada. Tu saldo no cambió; intenta con otra tarjeta o método.</div>
      )}

      <section className="card">
        <p className="small muted" style={{ margin: 0 }}>
          Venta #{sale.folio}
        </p>
        <h2 style={{ marginTop: 2 }} data-testid="concept">
          {sale.concept}
        </h2>
        <dl className="kv">
          <dt>Precio</dt>
          <dd data-testid="price">{formatMXN(fin.currentTotalCents)}</dd>
          <dt>Abonado</dt>
          <dd data-testid="paid">{formatMXN(fin.collectedCents)}</dd>
          {fin.inVerificationCents > 0 && (
            <>
              <dt>En verificación</dt>
              <dd data-testid="verifying">{formatMXN(fin.inVerificationCents)}</dd>
            </>
          )}
          <dt>Pendiente</dt>
          <dd className="big" data-testid="pending">
            {formatMXN(Math.max(0, fin.balanceCents))}
          </dd>
        </dl>
        {sale.mode === "layaway" && (
          <p className="small muted" style={{ marginBottom: 0 }}>
            Apartado: anticipo de {sale.depositType === "percent" ? `${formatPercent(sale.depositValue!)} (${formatMXN(sale.depositCents!)})` : formatMXN(sale.depositCents!)}, abonos desde{" "}
            {formatMXN(sale.minInstallmentCents!)}
            {sale.dueAt ? `, liquidar antes del ${formatDate(sale.dueAt, tz)}` : ""}. La última cuota puede ser menor para liquidar exacto.
          </p>
        )}
      </section>

      {speiPending && active.bank ? (
        <section className="card" data-testid="spei-instructions">
          <h2 style={{ marginTop: 0 }}>Transfiere por SPEI</h2>
          <p>
            Importe: <strong className="num">{formatMXN(active.amountCents)}</strong>
            {active.bank.amountRemainingCents < active.amountCents && <> · falta {formatMXN(active.bank.amountRemainingCents)}</>}
          </p>
          <p className="small muted" style={{ marginBottom: 2 }}>
            CLABE
          </p>
          <p className="clabe" data-testid="clabe">
            {active.bank.clabe}
          </p>
          <dl className="kv small">
            <dt>Banco</dt>
            <dd>{active.bank.bankName}</dd>
            <dt>Beneficiario</dt>
            <dd>{active.bank.beneficiary || merchant.name}</dd>
            {active.bank.reference && (
              <>
                <dt>Referencia</dt>
                <dd>{active.bank.reference}</dd>
              </>
            )}
          </dl>
          <p className="small">Esta CLABE es exclusiva de esta venta. Tu abono aparecerá aquí cuando la pasarela confirme la transferencia (normalmente minutos). Subir un comprobante no confirma el pago.</p>
          <AutoRefresh seconds={8} />
          <PayBox token={token} window={w} active={active} speiSwitch />
        </section>
      ) : w.open ? (
        <section className="card">
          <PayBox token={token} window={w} active={active} />
        </section>
      ) : (
        <div className={`notice ${w.reason === "paid" ? "ok" : "warn"}`} data-testid="closed">
          {closedReasonLabel[w.reason]}
        </div>
      )}
      {waitingConfirmation && <AutoRefresh seconds={3} verify />}

      {receipts.length > 0 && (
        <section className="card">
          <h2 style={{ marginTop: 0 }}>Tus pagos</h2>
          <ul className="list" data-testid="receipts">
            {receipts.map((r: any) => (
              <li key={r.id} className="row between">
                <span>
                  <strong>{formatMXN(r.gross_cents)}</strong> · {methodLabel(r.method, r.card_funding)}
                  <br />
                  <span className="small muted">{formatDateTime(r.occurred_at, tz)}</span>
                </span>
                <Link href={`/p/${token}/comprobante/${r.receipt_number}`}>Comprobante {r.receipt_number}</Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      <p className="small muted" style={{ textAlign: "center" }}>
        Puedes volver a este enlace cuando quieras para abonar o liquidar.
      </p>
    </main>
  );
}
