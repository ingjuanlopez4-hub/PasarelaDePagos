/** Datos ficticios: dos comercios con propietario y vendedor. Cuentas habilitadas en el simulador. */
import "../src/lib/load-env";
import { pool, one, closePool } from "../src/lib/db";
import { registerMerchant, login, actorFromToken, addMember } from "../src/domain/auth";
import { startOnboarding, syncAccount } from "../src/domain/accounts";
import { env } from "../src/lib/env";

export const SEED_PASSWORD = "piloto-pruebas-2026";
export const SEED = [
  { merchant: "Carpintería El Roble", owner: "dueno@roble.test", seller: "vendedor@roble.test" },
  { merchant: "Herrería La Forja", owner: "duena@forja.test", seller: "vendedora@forja.test" },
];

async function main() {
  for (const m of SEED) {
    if (await one(pool(), "SELECT 1 FROM users WHERE email=$1", [m.owner])) {
      console.log(`ya existe: ${m.merchant}`);
      continue;
    }
    await registerMerchant({ merchantName: m.merchant, name: `Propietario ${m.merchant.split(" ")[0]}`, email: m.owner, password: SEED_PASSWORD });
    const owner = (await actorFromToken(pool(), await login(pool(), m.owner, SEED_PASSWORD)))!;
    await addMember(owner, { name: `Vendedor ${m.merchant.split(" ")[0]}`, email: m.seller, password: SEED_PASSWORD, role: "seller" });
    if (env.provider === "simulator") {
      const url = await startOnboarding(owner);
      const acct = url.split("/sim/onboarding/")[1]!.split("?")[0]!;
      const { SimulatorProvider } = await import("../src/provider/simulator");
      await new SimulatorProvider().simCompleteOnboarding(acct, "enabled");
      await syncAccount(pool(), "simulator", acct);
    }
    console.log(`creado: ${m.merchant} · propietario ${m.owner} · vendedor ${m.seller}`);
  }
  await closePool();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
