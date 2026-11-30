import { notFound } from "next/navigation";
import Link from "next/link";
import { randomUUID } from "node:crypto";
import { pool, q } from "@/lib/db";
import { env } from "@/lib/env";
import { requireActor } from "@/lib/session";
import { formatMXN, formatPercent } from "@/lib/money";
import { formatDateTime, formatDate } from "@/lib/time";
import { getSale, loadFinancials, activeLink, windowFor } from "@/domain/sales";
import { fundsDestination, movementBreakdown } from "@/domain/refunds";
import { reminderText } from "@/domain/reminders";
import { commercialLabel, collectionLabel, attemptLabel, methodLabel, kindLabel, incidentLabel, pillClass } from "@/lib/labels";
import { ActionForm, CopyButton } from "../../../ui";
import { adjustSaleAction, cancelSaleAction, refundAction, retainFundsAction, revokeLinkAction } from "../../../actions";

export default async function SaleDetail({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const actor = await requireActor();
  const { id } = await params;
  const sp = await searchParams;
  const s = await getSale(pool(), actor.merchantId, id).catch((e) => {
    if (e?.code === "not_found") notFound();
    throw e;
  });
  const tz = s.timezone;
  const [fin, link, attempts, movements, adjustments, incidents, refunds] = await Promise.all([
    loadFinancials(pool(), s.id),
    activeLink(pool(), s.id),
    q<any>(pool(), "SELECT * FROM payment_attempts WHERE sale_id=$1 ORDER BY created_at DESC", [s.id]),
    q<any>(
      pool(),
      `SELECT m.*, COALESCE(fa.amount_cents,0) applied_cents FROM money_movements m LEFT JOIN fund_applications fa ON fa.movement_id=m.id
        WHERE m.sale_id=$1 ORDER BY m.occurred_at, m.created_at`,
      [s.id],
    ),
    q<any>(pool(), "SELECT a.*, u.name actor_name FROM sale_adjustments a JOIN users u ON u.id=a.actor_user_id WHERE a.sale_id=$1 ORDER BY a.created_at", [s.id]),
    q<any>(pool(), "SELECT * FROM incidents WHERE sale_id=$1 ORDER BY created_at DESC", [s.id]),
    q<any>(pool(), "SELECT r.*, u.name requested_by_name FROM refunds r JOIN users u ON u.id=r.requested_by WHERE r.sale_id=$1 ORDER BY r.created_at", [s.id]),
  ]);
  const w = windowFor(s, fin);
  const isOwner = actor.role === "owner";
  const url = link ? `${env.appUrl}/p/${link.token}` : null;
  const waText = url
    ? `Hola, te comparto el enlace de pago de ${s.merchant_name} por "${s.concept}" (${formatMXN(fin.currentTotalCents)}${s.mode === "layaway" ? `, anticipo ${formatMXN(s.deposit_cents!)}` : ""}): ${url}`
    : "";
  // Sin enlace activo o sin pagos admitidos (liquidada, vencida, cancelada, pausada) no hay recordatorio.
  const reminder = url ? reminderText({ merchantName: s.merchant_name, concept: s.concept, mode: s.mode, fin, window: w, dueAt: s.due_at, timezone: tz, url }) : null;
  const payments = movements.filter((m) => m.kind === "payment");
  const breakdowns = Object.fromEntries(await Promise.all(payments.map(async (m) => [m.id, await movementBreakdown(pool(), m.id)] as const)));
  const dest = s.commercial_status === "cancelled" ? await fundsDestination(pool(), s.id) : null;

  return (
    <main>
      <p className="small">
        <Link href="/app">← Ventas</Link>
      </p>
      <h1>
        #{s.folio} · {s.concept}
      </h1>
      <p>
        <span className={`pill ${pillClass(s.commercial_status)}`}>{commercialLabel[s.commercial_status]}</span>{" "}
        <span className={`pill ${pillClass(fin.collectionStatus)}`} data-testid="collection-status">
          {collectionLabel[fin.collectionStatus]}
        </span>{" "}
        <span className="pill">{s.mode === "layaway" ? "Apartado" : "Pago total"}</span>
      </p>
      {sp.nueva && <div className="notice ok">Venta creada. Comparte el enlace con tu cliente.</div>}

      <section className="card">
        <dl className="kv">
          <dt>Precio</dt>
          <dd>{formatMXN(fin.currentTotalCents)}</dd>
          {fin.adjustmentsCents !== 0 && (
            <>
              <dt>Precio original</dt>
              <dd className="muted">{formatMXN(fin.originalTotalCents)}</dd>
            </>
          )}
          <dt>Abonado</dt>
          <dd data-testid="collected">{formatMXN(fin.collectedCents)}</dd>
          {fin.inVerificationCents > 0 && (
            <>
              <dt>En verificación (SPEI)</dt>
              <dd data-testid="verifying">{formatMXN(fin.inVerificationCents)}</dd>
            </>
          )}
          <dt>Saldo pendiente</dt>
          <dd className="big" data-testid="balance">
            {formatMXN(Math.max(0, fin.balanceCents))}
          </dd>
        </dl>
        {s.mode === "layaway" && (
          <p className="small muted" style={{ marginBottom: 0 }}>
            Anticipo {s.deposit_type === "percent" ? `${formatPercent(s.deposit_value!)} = ` : ""}
            {formatMXN(s.deposit_cents!)} · abono mínimo {formatMXN(s.min_installment_cents!)}
            {s.due_at ? ` · fecha límite ${formatDate(s.due_at, tz)}` : " · sin fecha límite"}
            {s.frozen_at ? " · condiciones congeladas" : ""}
          </p>
        )}
      </section>

      <section className="card">
        <h2 style={{ marginTop: 0 }}>Enlace de pago</h2>
        {url ? (
          <>
            <p className="small" style={{ wordBreak: "break-all" }} data-testid="payment-link">
              {url}
            </p>
            <div className="row">
              <a className="btn primary" href={`https://wa.me/?text=${encodeURIComponent(waText)}`} target="_blank" rel="noreferrer">
                Enviar por WhatsApp
              </a>
              <CopyButton text={url} label="Copiar enlace" />
              {reminder && (
                <a className="btn" href={`https://wa.me/?text=${encodeURIComponent(reminder)}`} target="_blank" rel="noreferrer" data-testid="reminder">
                  Enviar recordatorio
                </a>
              )}
              <a className="btn" href={url} target="_blank" rel="noreferrer">
                Ver como cliente
              </a>
            </div>
            {!w.open && <p className="small muted">El enlace muestra el estado pero no acepta pagos ({w.reason}).</p>}
            <details style={{ marginTop: 10 }}>
              <summary className="small">Desactivar o regenerar enlace</summary>
              <div className="row" style={{ marginTop: 8 }}>
                <ActionForm action={revokeLinkAction} submitLabel="Regenerar (el anterior deja de funcionar)" submitClass="" confirm="El enlace actual dejará de funcionar. ¿Continuar?">
                  <input type="hidden" name="saleId" value={s.id} />
                  <input type="hidden" name="reissue" value="1" />
                </ActionForm>
                <ActionForm action={revokeLinkAction} submitLabel="Desactivar enlace" submitClass="danger" confirm="Nadie podrá pagar con este enlace. ¿Continuar?">
                  <input type="hidden" name="saleId" value={s.id} />
                  <input type="hidden" name="reissue" value="0" />
                </ActionForm>
              </div>
            </details>
          </>
        ) : (
          <>
            <p className="muted">Sin enlace activo.</p>
            {s.commercial_status !== "cancelled" && (
              <ActionForm action={revokeLinkAction} submitLabel="Generar enlace nuevo">
                <input type="hidden" name="saleId" value={s.id} />
                <input type="hidden" name="reissue" value="1" />
              </ActionForm>
            )}
          </>
        )}
        {!s.frozen_at && s.commercial_status === "open" && (
          <p style={{ marginBottom: 0 }}>
            <Link href={`/app/ventas/${s.id}/editar`}>Editar venta</Link> <span className="small muted">(posible hasta el primer intento de cobro)</span>
          </p>
        )}
      </section>

      {dest && (
        <section className="card" data-testid="funds-destination">
          <h2 style={{ marginTop: 0 }}>Destino de los fondos (venta cancelada)</h2>
          <dl className="kv">
            <dt>Recibido</dt>
            <dd>{formatMXN(dest.receivedCents)}</dd>
            <dt>Devuelto al cliente</dt>
            <dd>{formatMXN(dest.refundedCents)}</dd>
            {dest.refundPendingCents > 0 && (
              <>
                <dt>Devolución en proceso</dt>
                <dd>{formatMXN(dest.refundPendingCents)}</dd>
              </>
            )}
            {dest.disputedCents > 0 && (
              <>
                <dt>Perdido en disputa</dt>
                <dd>{formatMXN(dest.disputedCents)}</dd>
              </>
            )}
            <dt>{dest.retainedNote ? "Retenido por el comercio" : "Pendiente de decidir"}</dt>
            <dd>{formatMXN(dest.heldCents)}</dd>
          </dl>
          {dest.retainedNote && <p className="small">{dest.retainedNote}</p>}
          {isOwner && dest.heldCents > 0 && !dest.retainedNote && (
            <details>
              <summary className="small">Retener con motivo</summary>
              <ActionForm action={retainFundsAction} submitLabel="Registrar retención">
                <input type="hidden" name="saleId" value={s.id} />
                <label htmlFor="note">Motivo (p. ej. penalización pactada)</label>
                <input id="note" name="note" required minLength={3} />
              </ActionForm>
            </details>
          )}
        </section>
      )}

      <section className="card">
        <h2 style={{ marginTop: 0 }}>Historial de movimientos</h2>
        {movements.length === 0 ? (
          <p className="muted">Aún no hay pagos confirmados.</p>
        ) : (
          <ul className="list" data-testid="movements">
            {movements.map((m) => (
              <li key={m.id}>
                <div className="row between">
                  <strong>
                    {kindLabel[m.kind]} {m.receipt_number ? `· ${m.receipt_number}` : ""}
                  </strong>
                  <span className="num">
                    {m.kind === "payment" ? "" : "−"}
                    {formatMXN(m.gross_cents)}
                  </span>
                </div>
                <div className="small muted">
                  {methodLabel(m.method, m.card_funding)} · {formatDateTime(m.occurred_at, tz)}
                </div>
                {m.kind === "payment" && (
                  <div className="small">
                    Bruto {formatMXN(m.gross_cents)} · Comisión {m.fee_cents == null ? "por informar" : formatMXN(m.fee_cents)} · Neto{" "}
                    {m.fee_cents == null ? "—" : formatMXN(m.gross_cents - m.fee_cents)}
                    {m.applied_cents !== m.gross_cents && <> · Aplicado {formatMXN(m.applied_cents)}</>}
                  </div>
                )}
                {m.kind === "payment" && (
                  <div className="row small" style={{ marginTop: 6 }}>
                    <Link href={`/app/comprobante/${m.id}`}>Comprobante</Link>
                    {isOwner && breakdowns[m.id]!.refundableLeft > 0 && (
                      <details>
                        <summary>Devolver</summary>
                        <ActionForm action={refundAction} submitLabel="Confirmar devolución" submitClass="danger" confirm="Se enviará la devolución a la pasarela. ¿Continuar?">
                          <input type="hidden" name="saleId" value={s.id} />
                          <input type="hidden" name="movementId" value={m.id} />
                          <input type="hidden" name="idempotencyKey" value={randomUUID()} />
                          <label htmlFor={`amt-${m.id}`}>Importe (máx. {formatMXN(breakdowns[m.id]!.refundableLeft)})</label>
                          <input id={`amt-${m.id}`} name="amount" inputMode="decimal" required defaultValue={(breakdowns[m.id]!.refundableLeft / 100).toFixed(2)} />
                          <label htmlFor={`rsn-${m.id}`}>Motivo</label>
                          <input id={`rsn-${m.id}`} name="reason" required minLength={3} />
                          <label style={{ fontWeight: 400 }}>
                            <input type="checkbox" name="reducesPrice" value="1" /> Reducir el precio de la venta en lo devuelto (no se volverá a cobrar)
                          </label>
                        </ActionForm>
                      </details>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {refunds.length > 0 && (
          <>
            <h2>Devoluciones</h2>
            <ul className="list small">
              {refunds.map((r) => (
                <li key={r.id}>
                  {formatMXN(r.amount_cents)} · <span className={`pill ${pillClass(r.status === "succeeded" ? "confirmed" : r.status)}`}>{r.status === "succeeded" ? "Realizada" : r.status === "pending" ? "En proceso" : "Fallida"}</span> · {r.reason}
                  {r.reduces_price ? " · reduce precio" : ""} · {r.requested_by_name} · {formatDateTime(r.created_at, tz)}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      {incidents.length > 0 && (
        <section className="card">
          <h2 style={{ marginTop: 0 }}>Incidencias</h2>
          <ul className="list small">
            {incidents.map((i) => (
              <li key={i.id}>
                <span className={`pill ${i.status === "open" ? "bad" : "ok"}`}>{i.status === "open" ? "Abierta" : "Resuelta"}</span> {incidentLabel[i.kind]}
                {i.amount_cents != null ? ` · ${formatMXN(Number(i.amount_cents))}` : ""} — {i.details?.message}
                {i.resolution && <div className="muted">Resolución: {i.resolution}</div>}
              </li>
            ))}
          </ul>
          <Link href="/app/incidencias">Ir a la bandeja de incidencias</Link>
        </section>
      )}

      <section className="card">
        <h2 style={{ marginTop: 0 }}>Intentos de cobro</h2>
        {attempts.length === 0 ? (
          <p className="muted">Sin intentos.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Método</th>
                  <th className="r">Importe</th>
                  <th>Estado</th>
                </tr>
              </thead>
              <tbody>
                {attempts.map((a) => (
                  <tr key={a.id}>
                    <td>{formatDateTime(a.created_at, tz)}</td>
                    <td>{methodLabel(a.method)}</td>
                    <td className="r">{formatMXN(a.amount_cents)}</td>
                    <td>
                      <span className={`pill ${pillClass(a.status)}`}>{attemptLabel[a.status]}</span>
                      {a.failure_reason && <div className="small muted">{a.failure_reason}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {adjustments.length > 0 && (
        <section className="card">
          <h2 style={{ marginTop: 0 }}>Ajustes</h2>
          <ul className="list small">
            {adjustments.map((a) => (
              <li key={a.id}>
                {formatDateTime(a.created_at, tz)} · {a.actor_name} · {a.kind === "price_change" ? "Cambio de precio" : a.kind === "refund_reduction" ? "Reducción por devolución" : a.kind === "cancellation" ? "Cancelación" : "Cambio de condiciones"}
                {a.delta_cents ? ` (${a.delta_cents > 0 ? "+" : "−"}${formatMXN(Math.abs(a.delta_cents))})` : ""} — {a.reason}
              </li>
            ))}
          </ul>
        </section>
      )}

      {isOwner && s.commercial_status !== "cancelled" && s.frozen_at && (
        <section className="card">
          <details>
            <summary>
              <strong>Registrar ajuste</strong> <span className="small muted">(precio, abono mínimo o fecha límite)</span>
            </summary>
            <ActionForm action={adjustSaleAction} submitLabel="Registrar ajuste">
              <input type="hidden" name="saleId" value={s.id} />
              <label htmlFor="newTotal">Nuevo precio (MXN, opcional)</label>
              <input id="newTotal" name="newTotal" inputMode="decimal" placeholder={(fin.currentTotalCents / 100).toFixed(2)} />
              {s.mode === "layaway" && (
                <>
                  <label htmlFor="newMin">Nuevo abono mínimo (MXN, opcional)</label>
                  <input id="newMin" name="newMin" inputMode="decimal" />
                  <label htmlFor="newDueDate">Nueva fecha límite (vacía = sin fecha)</label>
                  <input id="newDueDate" name="newDueDate" type="date" />
                </>
              )}
              <label htmlFor="reason">Motivo</label>
              <input id="reason" name="reason" required minLength={3} />
            </ActionForm>
          </details>
        </section>
      )}

      {isOwner && s.commercial_status !== "cancelled" && (
        <section className="card">
          <details>
            <summary>
              <strong>Cancelar venta</strong>
            </summary>
            <ActionForm action={cancelSaleAction} submitLabel="Cancelar venta" submitClass="danger" confirm="El enlace dejará de aceptar pagos. ¿Cancelar la venta?">
              <input type="hidden" name="saleId" value={s.id} />
              <label htmlFor="creason">Motivo</label>
              <input id="creason" name="reason" required minLength={3} />
              {fin.collectedCents > 0 && <p className="small notice warn">Hay {formatMXN(fin.collectedCents)} recibidos: después define si se devuelven o se retienen.</p>}
            </ActionForm>
          </details>
        </section>
      )}
    </main>
  );
}
