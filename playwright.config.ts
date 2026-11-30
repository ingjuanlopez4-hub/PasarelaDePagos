import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.E2E_PORT ?? 3100);
// Con STAGING_URL las pruebas recorren el entorno de pruebas desplegado (HTTPS) en lugar de levantar uno local.
const STAGING = process.env.STAGING_URL;
const E2E_DB = process.env.E2E_DATABASE_URL ?? "postgres://pagos:pagos_dev_only@localhost:55432/pagos_e2e";
const env = {
  DATABASE_URL: E2E_DB,
  APP_URL: STAGING ?? `http://localhost:${PORT}`,
  PAYMENT_PROVIDER: "simulator",
  SIMULATOR_WEBHOOK_SECRET: "whsec_simulator_e2e_only",
  RECONCILE_EVERY_S: "4",
  JOB_LOCK_TIMEOUT_S: "5",
};
Object.assign(process.env, env);

/** Recorridos reales del vendedor y del cliente en un teléfono emulado (Pixel 7) contra la app compilada y el worker. */
export default defineConfig({
  testDir: "tests/e2e",
  globalSetup: STAGING ? undefined : "tests/e2e/global-setup.ts",
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: env.APP_URL,
    ...devices["Pixel 7"],
    channel: process.env.CI ? undefined : "chrome",
    locale: "es-MX",
    timezoneId: "America/Mexico_City",
    trace: "retain-on-failure",
    ignoreHTTPSErrors: !!STAGING, // CA interna de Caddy en pruebas
    screenshot: "only-on-failure",
  },
  webServer: STAGING ? undefined : [
    { command: `npx next start -p ${PORT}`, url: `${env.APP_URL}/login`, env, reuseExistingServer: false, timeout: 60_000 },
    { command: "npx tsx src/worker/main.ts", env, reuseExistingServer: false, wait: { stdout: /iniciado/ }, timeout: 30_000 },
  ],
});
