import "../src/lib/load-env";
import { migrate } from "../scripts/migrate";

/** Las pruebas usan SIEMPRE la base de pruebas real (nunca la de desarrollo). */
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL no configurada");
  if (url === process.env.DATABASE_URL) throw new Error("TEST_DATABASE_URL debe ser distinta de DATABASE_URL");
  await migrate(url, true);
}
