import { env, type ProviderName } from "@/lib/env";
import type { PaymentProvider } from "./types";
import { SimulatorProvider } from "./simulator";
import { StripeProvider } from "./stripe";

const cache = new Map<ProviderName, PaymentProvider>();

/** Proveedor por nombre. Un solo proveedor activo en el piloto (PAYMENT_PROVIDER). */
export function provider(name: ProviderName = env.provider): PaymentProvider {
  let p = cache.get(name);
  if (!p) {
    p = name === "stripe" ? new StripeProvider() : new SimulatorProvider();
    cache.set(name, p);
  }
  return p;
}

export function simulator(): SimulatorProvider {
  if (env.provider !== "simulator") throw new Error("El simulador solo está disponible con PAYMENT_PROVIDER=simulator");
  return provider("simulator") as SimulatorProvider;
}
