import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import "../src/lib/load-env";

export async function migrate(url: string, reset = false) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    if (reset) {
      await c.query("DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS sim CASCADE; CREATE SCHEMA public;");
    }
    await c.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await c.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    const dir = join(process.cwd(), "migrations");
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      if (done.has(f)) continue;
      await c.query("BEGIN");
      try {
        await c.query(readFileSync(join(dir, f), "utf8"));
        await c.query("INSERT INTO schema_migrations(name) VALUES ($1)", [f]);
        await c.query("COMMIT");
        console.log(`migración aplicada: ${f}`);
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      }
    }
  } finally {
    await c.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const url = process.argv.includes("--test") ? process.env.TEST_DATABASE_URL! : process.env.DATABASE_URL!;
  migrate(url, process.argv.includes("--reset")).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
