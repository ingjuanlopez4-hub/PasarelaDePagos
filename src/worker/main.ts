import "@/lib/load-env";
import { hostname } from "node:os";
import { pool, closePool } from "@/lib/db";
import { env } from "@/lib/env";
import { claim, complete, fail, enqueue, type Job } from "./queue";
import { processEvent } from "@/domain/events";
import { syncAttempt, fetchFee, syncCashBalance } from "@/domain/ledger";
import { reconcile } from "@/domain/reconcile";
import { deliverSimOutbox } from "@/provider/simulator";

/**
 * Proceso de fondo: consume la cola persistente (Postgres) y programa conciliación periódica.
 * Si el proceso cae a mitad de un trabajo, el bloqueo vence y otro worker lo reintenta;
 * cada trabajo es idempotente.
 */
const workerId = `${hostname()}:${process.pid}`;
const RECONCILE_EVERY_S = Number(process.env.RECONCILE_EVERY_S ?? 60);
const SIM_DELIVERY = env.provider === "simulator" && process.env.SIM_AUTO_DELIVER !== "false";
let stopping = false;

export async function runJob(job: Job) {
  switch (job.kind) {
    case "process_event":
      return processEvent(job.payload.eventRowId);
    case "sync_attempt":
      return syncAttempt(job.payload.attemptId, "job");
    case "fetch_fee":
      if ((await fetchFee(job.payload.movementId)) == null) throw new Error("comisión no disponible aún");
      return;
    case "sync_cash_balance":
      return syncCashBalance(job.payload.provider, job.payload.account, job.payload.customer);
    case "reconcile": {
      const rep = await reconcile();
      if (rep.errors.length) console.warn("[reconcile] errores:", rep.errors);
      return;
    }
    default:
      throw new Error(`trabajo desconocido: ${job.kind}`);
  }
}

/** Procesa trabajos listos hasta vaciar la cola (útil en pruebas). */
export async function drain(max = 1000) {
  let n = 0;
  for (; n < max; n++) {
    const job = await claim(workerId);
    if (!job) break;
    try {
      await runJob(job);
      await complete(job.id);
    } catch (e) {
      await fail(job, e);
    }
  }
  return n;
}

async function loop() {
  console.log(`[worker] ${workerId} iniciado · proveedor=${env.provider} · conciliación cada ${RECONCILE_EVERY_S}s`);
  let lastReconcile = 0;
  while (!stopping) {
    try {
      if (Date.now() - lastReconcile > RECONCILE_EVERY_S * 1000) {
        await enqueue(pool(), "reconcile", {}, { dedupeKey: "reconcile" });
        lastReconcile = Date.now();
      }
      if (SIM_DELIVERY) await deliverSimOutbox();
      const job = await claim(workerId);
      if (!job) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      try {
        await runJob(job);
        await complete(job.id);
      } catch (e) {
        console.error(`[worker] trabajo ${job.id} (${job.kind}) falló:`, e instanceof Error ? e.message : e);
        await fail(job, e);
      }
    } catch (e) {
      console.error("[worker] error de ciclo:", e);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  await closePool();
  console.log("[worker] detenido");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => (stopping = true));
  loop();
}
