import { test, expect, type Page } from "@playwright/test";
import { loginAs, createSale, customerPage, choose, payOnHostedCheckout } from "./helpers";

/** Lee un importe "$1,234.56" como centavos. */
const cents = async (page: Page, testId: string) => Math.round(Number((await page.getByTestId(testId).textContent())!.replace(/[^0-9.-]/g, "")) * 100);

test.describe("Corte del día (móvil)", () => {
  test("una vendedora cobra con débito y crédito; el corte del día suma por método y por vendedor, y cuadra", async ({ page, browser }) => {
    // Staging persiste entre corridas: se comparan diferencias, no totales absolutos.
    await loginAs(page, "vendedora@forja.test");
    await page.getByRole("link", { name: "Corte", exact: true }).click();
    await expect(page).toHaveURL(/\/app\/corte/);
    const before = { gross: await cents(page, "close-gross"), net: await cents(page, "close-net") };

    const tag = Date.now().toString(36);
    for (const [method, card, total] of [
      ["Tarjeta de débito", "4000056655665556", "750"],
      ["Tarjeta de crédito", "4242424242424242", "1250"],
    ] as const) {
      const { link } = await createSale(page, { concept: `Reja corte ${tag} ${total}`, total });
      const c = await customerPage(browser, link);
      await choose(c, method);
      await c.getByTestId("pay-button").click();
      await payOnHostedCheckout(c, card);
      await expect(c.getByTestId("confirmed")).toBeVisible();
      await c.context().close();
    }

    await page.goto("/app/corte");
    await expect.poll(() => cents(page, "close-gross")).toBe(before.gross + 200000);
    const net = await cents(page, "close-net");
    expect(net).toBeLessThanOrEqual(before.net + 200000); // las comisiones se descuentan
    expect(net).toBeGreaterThan(before.net);
    await expect(page.getByTestId("close-debit")).toBeVisible();
    await expect(page.getByTestId("close-credit")).toBeVisible();
    await expect(page.getByTestId("close-seller").filter({ hasText: "Vendedor Herrería" })).toBeVisible();
    await expect(page.getByRole("cell", { name: new RegExp(`Reja corte ${tag} 750`) })).toBeVisible();
    // La vendedora no ve la exportación (solo propietario).
    await expect(page.getByRole("link", { name: "Exportar CSV del día" })).toHaveCount(0);

    // Día anterior: navegación y fecha inválida no rompen la página.
    await page.getByRole("link", { name: "Día anterior" }).click();
    await expect(page).toHaveURL(/fecha=\d{4}-\d{2}-\d{2}/);
    await expect(page.getByText("día cerrado")).toBeVisible();
    await page.goto("/app/corte?fecha=2026-02-30");
    await expect(page.getByText("Fecha inválida; se muestra el corte de hoy.")).toBeVisible();
  });

  test("otro comercio no ve en su corte los cobros ajenos; la propietaria puede exportar el CSV del día", async ({ page }) => {
    await loginAs(page, "dueno@roble.test");
    await page.goto("/app/corte");
    await expect(page.getByTestId("close-seller").filter({ hasText: "Vendedor Herrería" })).toHaveCount(0);
    await expect(page.getByRole("cell", { name: /Reja corte/ })).toHaveCount(0);
    const csv = page.getByRole("link", { name: "Exportar CSV del día" });
    await expect(csv).toHaveAttribute("href", /\/api\/export\?desde=\d{4}-\d{2}-\d{2}&hasta=\d{4}-\d{2}-\d{2}/);
  });
});
