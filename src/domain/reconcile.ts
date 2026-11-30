import { q, pool } from "@/lib/db";
import { expireDueSales } from "./sales";
import { syncAttempt, syncCashBalance, customersToReconcile, fetchFee, type AttemptRow } from "./ledger";
import { closeActiveAttempt } from "./checkout";
import { submitRefund, syncProviderRefund } from "./refunds";
import { enqueue } from "@/worker/queue";
import { syncAccount } from "./accounts";

export interface ReconcileReport {
  expiredSales: number;
  attemptsChecked: number;
  attemptsClosed: number;
  confirmedByReconcile: number;
  customersChecked: number;
  feesFetched: number;
  refundsRetried: number;
  eventsRequeued: number;
  errors: string[];
}

/**
 * Conciliación periódica: recupera eventos omitidos consultando al proveedor, vence intentos y ventas,
 * revisa saldos SPEI de clientes, completa comisiones y reintenta devoluciones pendientes.
 */
export async function reconcile(opts: { minAgeSeconds?: number } = {}): Promise<ReconcileReport> {
  const minAge = opts.minAgeSeconds ?? 60;
  const rep: ReconcileReport = { expiredSales: 0, attemptsChecked: 0, attemptsClosed: 0, confirmedByReconcile: 0, customersChecked: 0, feesFetched: 0, refundsRetried: 0, eventsRequeued: 0, errors: [] };
  const err = (where: string, e: unknown) => rep.errors.push(`${where}: ${e instanceof Error ? e.message : String(e)}`);

  // 1. Ventas vencidas: suspender nuevos intentos y cerrar los activos (los movimientos se conservan).
  const expired = await expireDueSales();
  rep.expiredSales = expired.length;

  // 2. Intentos activos: vencidos -> cerrar en el proveedor; resto -> consultar estado (eventos omitidos).
  const active = await q<AttemptRow & { sale_status: string }>(
    pool(),
    `SELECT a.*, s.commercial_status sale_status FROM payment_attempts a JOIN sales s ON s.id=a.sale_id
      WHERE a.status IN ('created','pending') AND a.updated_at < now() - make_interval(secs => $1)
      ORDER BY a.created_at LIMIT 200`,
    [minAge],
  );
  for (const a of active) {
    rep.attemptsChecked++;
    try {
      if (new Date(a.expires_at).getTime() < Date.now() || a.sale_status !== "open") {
        const r = await closeActiveAttempt(a, "reconcile_expiry");
        if (r === "confirmed") rep.confirmedByReconcile++;
        else rep.attemptsClosed++;
      } else {
        const r = await syncAttempt(a.id, "reconcile");
        if (r === "confirmed") rep.confirmedByReconcile++;
      }
    } catch (e) {
      err(`attempt ${a.id}`, e);
    }
  }

  // 3. Saldos SPEI de clientes: transferencias tardías, excedentes o sin intento.
  for (const c of await customersToReconcile()) {
    rep.customersChecked++;
    try {
      await syncCashBalance(c.provider, c.acct, c.customer);
    } catch (e) {
      err(`customer ${c.customer}`, e);
    }
  }

  // 4. Comisiones pendientes.
  for (const m of await q<{ id: string }>(pool(), "SELECT id FROM money_movements WHERE kind='payment' AND fee_cents IS NULL AND provider_charge_id IS NOT NULL LIMIT 200")) {
    try {
      if ((await fetchFee(m.id)) != null) rep.feesFetched++;
    } catch (e) {
      err(`fee ${m.id}`, e);
    }
  }

  // 5. Devoluciones pendientes: reenviar con la misma clave o consultar su estado.
  for (const r of await q<any>(
    pool(),
    "SELECT r.*, m.provider, pa.external_account_id acct FROM refunds r JOIN money_movements m ON m.id=r.movement_id JOIN provider_accounts pa ON pa.merchant_id=r.merchant_id WHERE r.status='pending' AND r.created_at < now() - make_interval(secs => $1)",
    [minAge],
  )) {
    rep.refundsRetried++;
    try {
      if (r.provider_refund_id) await syncProviderRefund(r.provider, r.acct, r.provider_refund_id);
      else await submitRefund(r);
    } catch (e) {
      err(`refund ${r.id}`, e);
    }
  }

  // 6. Cuentas no habilitadas: con Accounts v2 los cambios de capacidad llegan como eventos "thin";
  //    además de procesarlos, se consulta el estado periódicamente.
  for (const a of await q<{ provider: string; external_account_id: string }>(pool(), "SELECT provider, external_account_id FROM provider_accounts WHERE status<>'enabled' OR updated_at < now() - interval '1 day'")) {
    try {
      await syncAccount(pool(), a.provider, a.external_account_id);
    } catch (e) {
      err(`account ${a.external_account_id}`, e);
    }
  }

  // 7. Eventos recibidos sin procesar (p. ej. trabajo perdido): reencolar.
  for (const ev of await q<{ id: string }>(pool(), "SELECT id FROM provider_events WHERE processed_at IS NULL AND received_at < now() - interval '2 minutes' LIMIT 200")) {
    await enqueue(pool(), "process_event", { eventRowId: ev.id }, { dedupeKey: `event:${ev.id}` });
    rep.eventsRequeued++;
  }
  return rep;
}

/** Métricas operativas para el monitoreo del piloto. */
export async function opsHealth() {
  const [r] = await q<any>(
    pool(),
    `SELECT
      (SELECT COUNT(*) FROM provider_events WHERE processed_at IS NULL)::int events_pending,
      (SELECT COUNT(*) FROM provider_events WHERE processed_at IS NULL AND received_at < now() - interval '5 minutes')::int events_stuck,
      (SELECT COUNT(*) FROM jobs WHERE done_at IS NULL)::int jobs_pending,
      (SELECT COUNT(*) FROM jobs WHERE done_at IS NULL AND attempts >= 5)::int jobs_failing,
      (SELECT COUNT(*) FROM payment_attempts WHERE status IN ('created','pending'))::int attempts_active,
      (SELECT COUNT(*) FROM incidents WHERE status='open')::int incidents_open,
      (SELECT MAX(done_at) FROM jobs WHERE kind='reconcile') last_reconcile`,
  );
  return r;
}
