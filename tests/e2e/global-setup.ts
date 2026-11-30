import pg from "pg";
import { execFileSync } from "node:child_process";
import { migrate } from "../../scripts/migrate";

/** Base E2E aislada: se crea si falta, se reinicia y se siembran los dos comercios ficticios. */
export default async function setup() {
  const url = process.env.DATABASE_URL!;
  // El nombre sale de E2E_DATABASE_URL (antes estaba fijo en pagos_e2e): permite ejecuciones aisladas en paralelo.
  const name = new URL(url).pathname.replace(/^\//, "");
  if (!/^[a-z0-9_]+_e2e$/.test(name)) throw new Error(`La base E2E debe terminar en _e2e (recibido: ${name})`);
  const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, "/pagos") });
  await admin.connect();
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name]);
  if (!exists.rowCount) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  await migrate(url, true);
  execFileSync("npx", ["tsx", "scripts/seed.ts"], { env: process.env, stdio: "inherit" });
}
