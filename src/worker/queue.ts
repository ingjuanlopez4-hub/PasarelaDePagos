import { one, pool, type Db } from "@/lib/db";

export type JobKind = "process_event" | "sync_attempt" | "fetch_fee" | "sync_cash_balance" | "reconcile" | "deliver_sim_outbox";

/** Encola un trabajo. Con dedupeKey, un trabajo pendiente igual no se duplica. */
export async function enqueue(db: Db, kind: JobKind, payload: Record<string, unknown>, opts: { dedupeKey?: string; delaySeconds?: number } = {}) {
  await db.query(
    `INSERT INTO jobs (kind, payload, dedupe_key, run_at) VALUES ($1,$2,$3, now() + make_interval(secs => $4))
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [kind, JSON.stringify(payload), opts.dedupeKey ?? null, opts.delaySeconds ?? 0],
  );
}

export interface Job {
  id: number;
  kind: JobKind;
  payload: any;
  attempts: number;
}

const LOCK_TIMEOUT_S = () => Number(process.env.JOB_LOCK_TIMEOUT_S ?? 300);

/** Toma el siguiente trabajo listo. Un trabajo bloqueado por un worker caído se recupera tras el timeout. */
export async function claim(workerId: string): Promise<Job | undefined> {
  return one<Job>(
    pool(),
    `UPDATE jobs SET locked_at=now(), locked_by=$1, attempts=attempts+1
      WHERE id = (SELECT id FROM jobs
                   WHERE done_at IS NULL AND run_at <= now()
                     AND (locked_at IS NULL OR locked_at < now() - make_interval(secs => $2))
                   ORDER BY run_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id, kind, payload, attempts`,
    [workerId, LOCK_TIMEOUT_S()],
  );
}

export async function complete(jobId: number) {
  // Libera la clave de deduplicación para permitir futuros trabajos equivalentes.
  await pool().query("UPDATE jobs SET done_at=now(), locked_at=NULL, dedupe_key=NULL WHERE id=$1", [jobId]);
}

export async function fail(job: Job, err: unknown) {
  const backoff = Math.min(600, 2 ** Math.min(job.attempts, 9));
  const msg = err instanceof Error ? err.message : String(err);
  await pool().query("UPDATE jobs SET locked_at=NULL, run_at=now() + make_interval(secs => $2), last_error=$3 WHERE id=$1", [job.id, backoff, msg.slice(0, 2000)]);
}
