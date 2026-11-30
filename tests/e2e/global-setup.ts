import pg from "pg";
import { execFileSync } from "node:child_process";
import { migrate } from "../../scripts/migrate";

/** Base E2E aislada: se crea si falta, se reinicia y se siembran los dos comercios ficticios. */
export default async function setup() {
  const url = process.env.DATABASE_URL!;
  const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, "/pagos") });
  await admin.connect();
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname='pagos_e2e'");
  if (!exists.rowCount) await admin.query("CREATE DATABASE pagos_e2e");
  await admin.end();
  await migrate(url, true);
  execFileSync("npx", ["tsx", "scripts/seed.ts"], { env: process.env, stdio: "inherit" });
}
