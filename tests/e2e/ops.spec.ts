import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { loginAs, createSale, phone } from "./helpers";

/**
 * Ensayo operativo SOLO en el entorno de pruebas desplegado (STAGING_URL + OPS=1):
 * el worker cae, el cliente paga y cierra el navegador (sin retorno), el worker vuelve,
 * entrega/procesa los eventos pendientes y la conciliación deja un solo abono.
 */
const compose = ["compose", "-f", "deploy/staging/docker-compose.yml", "--env-file", "deploy/staging/staging.env"];
const dc = (...args: string[]) => execFileSync("docker", [...compose, ...args], { stdio: "pipe" }).toString();

test.skip(!process.env.STAGING_URL || process.env.OPS !== "1", "solo en staging con OPS=1");

test("worker caído durante el pago: al volver, confirma una vez sin intervención del navegador", async ({ page, browser }) => {
  await loginAs(page, "duena@forja.test");
  const { link, saleUrl } = await createSale(page, { concept: "Ensayo worker caído", total: "2300" });

  dc("stop", "worker");
  try {
    const ctx = await browser.newContext(phone());
    const c = await ctx.newPage();
    await c.goto(link);
    await c.getByText("Tarjeta de débito", { exact: true }).click();
    await c.getByTestId("pay-button").click();
    await c.waitForURL(/\/sim\/checkout\//);
    const sessionId = c.url().split("/sim/checkout/")[1]!;
    // El cliente paga y cierra el navegador antes de volver al comercio.
    const r = await ctx.request.post("/api/sim/checkout", { data: { sessionId, card: "4000056655665556" } });
    expect((await r.json()).result).toBe("succeeded");
    await ctx.close();

    await page.goto(saleUrl);
    await expect(page.getByTestId("balance")).toHaveText(/2,300\.00/);
  } finally {
    dc("start", "worker");
  }
  // El worker entrega y procesa los eventos; la venta queda liquidada con un solo abono.
  await expect(async () => {
    await page.reload();
    await expect(page.getByTestId("balance")).toHaveText(/\$0\.00/, { timeout: 1000 });
  }).toPass({ timeout: 60_000, intervals: [2000] });
  await expect(page.getByTestId("movements").locator("li")).toHaveCount(1);
  const health = await (await page.request.get("/api/health")).json();
  expect(health.events_pending).toBe(0);
});
