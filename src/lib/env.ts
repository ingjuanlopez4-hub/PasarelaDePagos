export type ProviderName = "simulator" | "stripe";

export const env = {
  get databaseUrl() {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL no configurada");
    return url;
  },
  get appUrl() {
    return (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
  },
  get provider(): ProviderName {
    const p = process.env.PAYMENT_PROVIDER ?? "simulator";
    if (p !== "simulator" && p !== "stripe") throw new Error(`PAYMENT_PROVIDER inválido: ${p}`);
    return p;
  },
  get stripeSecretKey() {
    const k = process.env.STRIPE_SECRET_KEY ?? "";
    if (k.startsWith("sk_live_") || k.startsWith("rk_live_")) {
      if (process.env.LIVE_PAYMENTS_AUTHORIZED !== "true") {
        throw new Error("Clave live detectada sin LIVE_PAYMENTS_AUTHORIZED=true. Los cobros reales requieren autorización del titular.");
      }
    }
    return k;
  },
  get stripeWebhookSecret() {
    return process.env.STRIPE_WEBHOOK_SECRET ?? "";
  },
  get simulatorWebhookSecret() {
    return process.env.SIMULATOR_WEBHOOK_SECRET ?? "whsec_simulator_dev_only";
  },
  get isProduction() {
    return process.env.NODE_ENV === "production";
  },
};
