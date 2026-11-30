import { expect, devices, type Page, type Browser } from "@playwright/test";

/** Contexto de "teléfono del cliente": Pixel 7, español de México, sin sesión. */
export const phone = () => ({ ...devices["Pixel 7"], locale: "es-MX", timezoneId: "America/Mexico_City", baseURL: process.env.APP_URL, ignoreHTTPSErrors: !!process.env.STAGING_URL });

export const PW = "piloto-pruebas-2026";

export async function loginAs(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Correo").fill(email);
  await page.getByLabel("Contraseña").fill(PW);
  await page.getByRole("button", { name: "Entrar" }).click();
  await expect(page).toHaveURL(/\/app$/);
}

export async function createSale(
  page: Page,
  s: { concept: string; total: string; layaway?: { percent?: string; amount?: string; min: string; due?: string } },
): Promise<{ saleUrl: string; link: string }> {
  await page.goto("/app/ventas/nueva");
  await page.getByLabel("Concepto").fill(s.concept);
  await page.getByLabel("Precio (MXN)").fill(s.total);
  if (s.layaway) {
    await page.getByText("Apartado", { exact: true }).click();
    if (s.layaway.amount) {
      await page.getByLabel("Anticipo en").selectOption("amount");
      await page.getByLabel("Anticipo (MXN)").fill(s.layaway.amount);
    } else {
      await page.getByLabel("Porcentaje de anticipo (%)").fill(s.layaway.percent ?? "25");
    }
    await page.getByLabel("Abono mínimo posterior (MXN)").fill(s.layaway.min);
    if (s.layaway.due) await page.getByLabel("Fecha límite (opcional)").fill(s.layaway.due);
  }
  await page.getByRole("button", { name: "Crear venta y enlace" }).click();
  await expect(page).toHaveURL(/\/app\/ventas\/[0-9a-f-]{36}/);
  const link = (await page.getByTestId("payment-link").textContent())!.trim();
  return { saleUrl: page.url().split("?")[0]!, link };
}

/** Abre el enlace como cliente en un teléfono nuevo (sin sesión). */
export async function customerPage(browser: Browser, link: string) {
  const ctx = await browser.newContext(phone());
  const page = await ctx.newPage();
  await page.goto(link);
  return page;
}

export async function choose(page: Page, method: "Tarjeta de débito" | "Tarjeta de crédito" | "Transferencia SPEI") {
  await page.getByText(method, { exact: true }).click();
}

/** Paga en la página alojada (simulada) con una tarjeta de prueba. */
export async function payOnHostedCheckout(page: Page, card: string) {
  await expect(page).toHaveURL(/\/sim\/checkout\//);
  await page.getByLabel("Tarjeta de prueba").selectOption(card);
  await page.getByTestId("sim-pay").click();
}

/** Transferencia desde el "banco" de pruebas a la CLABE indicada. */
export async function speiTransfer(browser: Browser, clabe: string, amount: string, reference = "") {
  const ctx = await browser.newContext(phone());
  const p = await ctx.newPage();
  await p.goto("/sim/banco");
  await p.getByLabel("CLABE destino").fill(clabe);
  await p.getByLabel("Importe (MXN)").fill(amount);
  if (reference) await p.getByLabel("Concepto / referencia (opcional)").fill(reference);
  await p.getByTestId("sim-transfer").click();
  await expect(p.getByText("Transferencia enviada")).toBeVisible();
  await ctx.close();
}
