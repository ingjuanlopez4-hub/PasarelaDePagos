/**
 * Procedimiento del operador: enlace de restablecimiento para un usuario (p. ej. propietario único
 * que olvidó su contraseña). Verifica la identidad del titular por un canal independiente ANTES de usarlo.
 *   npx tsx scripts/reset-link.ts correo@negocio.mx
 */
import "../src/lib/load-env";
import { closePool } from "../src/lib/db";
import { operatorResetLink } from "../src/domain/auth";

const email = process.argv[2];
if (!email) {
  console.error("Uso: npx tsx scripts/reset-link.ts <correo>");
  process.exit(2);
}
operatorResetLink(email)
  .then((url) => console.log(`Enlace de un solo uso (vence en 24 h, o 72 h si es invitación; entrégalo solo al titular):\n${url}`))
  .catch((e) => {
    console.error(e.message ?? e);
    process.exitCode = 1;
  })
  .finally(() => closePool());
