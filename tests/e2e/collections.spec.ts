import { test, expect } from "@playwright/test";
import { loginAs, createSale, customerPage, choose, payOnHostedCheckout } from "./helpers";

const inDays = (d: number) => {
  const t = new Date(Date.now() + d * 86400_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Mexico_City" }).format(t);
};

test.describe("Cobranza de apartados (móvil)", () => {
  test("un apartado que vence en 5 días aparece en «por vencer» y el recordatorio lleva saldo, mínimo, fecha y enlace", async ({ page, browser }) => {
    await loginAs(page, "duena@forja.test");
    const concept = `Barandal ${Date.now().toString(36)}`;
    const { link, saleUrl } = await createSale(page, { concept, total: "3000", layaway: { amount: "1000", min: "400", due: inDays(5) } });
    const c = await customerPage(browser, link);
    await choose(c, "Tarjeta de débito");
    await c.getByTestId("pay-button").click();
    await payOnHostedCheckout(c, "4000056655665556");
    await expect(c.getByTestId("confirmed")).toBeVisible();

    await page.goto("/app");
    await expect(page.getByTestId("collections")).toBeVisible();
    await page.getByRole("link", { name: /Vencen en 7 días/ }).click();
    await expect(page).toHaveURL(/estado=due_soon/);
    const row = page.getByRole("listitem").filter({ hasText: concept });
    await expect(row).toBeVisible();
    await expect(row).toContainText("vence");

    await page.goto(saleUrl);
    const href = decodeURIComponent((await page.getByTestId("reminder").getAttribute("href"))!);
    expect(href).toContain(`apartado de "${concept}" en Herrería La Forja`);
    expect(href).toMatch(/llevas \$1,000\.00 de \$3,000\.00 y te faltan \$2,000\.00/);
    expect(href).toContain("abonar desde $400.00");
    expect(href).toContain("Fecha límite:");
    expect(href).toContain(link);
  });

  test("una venta liquidada no ofrece recordatorio", async ({ page, browser }) => {
    await loginAs(page, "duena@forja.test");
    const { link, saleUrl } = await createSale(page, { concept: `Contado ${Date.now().toString(36)}`, total: "500" });
    const c = await customerPage(browser, link);
    await choose(c, "Tarjeta de crédito");
    await c.getByTestId("pay-button").click();
    await payOnHostedCheckout(c, "4242424242424242");
    await expect(c.getByTestId("confirmed")).toBeVisible();
    await page.goto(saleUrl);
    await expect(page.getByTestId("balance")).toContainText("0.00");
    await expect(page.getByTestId("reminder")).toHaveCount(0);
  });
});
