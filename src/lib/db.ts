import pg from "pg";
import { env } from "./env";

// bigint (int8) -> number. Los importes en centavos caben de sobra en Number.MAX_SAFE_INTEGER.
pg.types.setTypeParser(20, (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`int8 fuera de rango: ${v}`);
  return n;
});

const g = globalThis as unknown as { __pgPool?: pg.Pool };

export function pool(): pg.Pool {
  if (!g.__pgPool) {
    g.__pgPool = new pg.Pool({ connectionString: env.databaseUrl, max: 10 });
  }
  return g.__pgPool;
}

export type Db = pg.Pool | pg.PoolClient;

export async function q<T extends pg.QueryResultRow = any>(db: Db, sql: string, params: unknown[] = []): Promise<T[]> {
  const r = await db.query<T>(sql, params);
  return r.rows;
}

export async function one<T extends pg.QueryResultRow = any>(db: Db, sql: string, params: unknown[] = []): Promise<T | undefined> {
  const rows = await q<T>(db, sql, params);
  return rows[0];
}

/** Ejecuta fn dentro de una transacción. Reintenta en conflictos de serialización/deadlock. */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>, retries = 3): Promise<T> {
  for (let i = 0; ; i++) {
    const c = await pool().connect();
    try {
      await c.query("BEGIN");
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e: any) {
      await c.query("ROLLBACK").catch(() => {});
      if (i < retries && (e?.code === "40001" || e?.code === "40P01")) continue;
      throw e;
    } finally {
      c.release();
    }
  }
}

export async function closePool() {
  if (g.__pgPool) {
    await g.__pgPool.end();
    g.__pgPool = undefined;
  }
}
