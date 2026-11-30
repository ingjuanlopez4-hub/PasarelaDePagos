import { test, expect } from "@playwright/test";
import { loginAs, createSale, customerPage, choose, payOnHostedCheckout, speiTransfer, phone } from "./helpers";

const money = (s: string) => new RegExp(s.replace(/[$.]/g, (c) => `\\${c}`));

test.describe("Prueba de aceptación del piloto (móvil)", () => {
  test("carpintería: puerta $4,800, anticipo 25 % débito, SPEI $1,000, liquida $2,600 crédito", async ({ page, browser }) => {
    // Vendedor
    await loginAs(page, "vendedor@roble.test");
    await page.goto("/app/ventas/nueva");
    await page.getByLabel("Concepto").fill("Puerta de pino");
    await page.getByLabel("Precio (MXN)").fill("4800");
    await page.getByText("Apartado", { exact: true }).click();
    await page.getByLabel("Porcentaje de anticipo (%)").fill("25");
    await page.getByLabel("Abono mínimo posterior (MXN)").fill("500");
    await expect(page.getByTestId("sim-deposit")).toHaveText(money("$1,200.00"));
    await page.getByRole("button", { name: "Crear venta y enlace" }).click();
    const link = (await page.getByTestId("payment-link").textContent())!.trim();
    const saleUrl = page.url().split("?")[0]!;
    await expect(page.getByRole("link", { name: "Enviar por WhatsApp" })).toHaveAttribute("href", /wa\.me/);

    // Cliente: reconoce comercio, precio, abonado, pendiente y pago de hoy
    const c = await customerPage(browser, link);
    await expect(c.getByTestId("merchant-name")).toHaveText("Carpintería El Roble");
    await expect(c.getByTestId("price")).toHaveText(money("$4,800.00"));
    await expect(c.getByTestId("paid")).toHaveText(money("$0.00"));
    await expect(c.getByTestId("pending")).toHaveText(money("$4,800.00"));
    await expect(c.getByLabel("¿Cuánto vas a pagar hoy? (MXN)")).toHaveValue("1200.00");
    await choose(c, "Tarjeta de débito");
    await expect(c.getByTestId("pay-button")).toHaveText(money("Pagar $1,200.00 hoy"));
    await c.getByTestId("pay-button").dblclick(); // doble toque
    await payOnHostedCheckout(c, "4000056655665556");
    await expect(c.getByTestId("confirmed")).toBeVisible();
    await expect(c.getByTestId("pending")).toHaveText(money("$3,600.00"));

    // SPEI $1,000: en verificación con saldo contable $3,600
    await c.getByLabel("¿Cuánto vas a pagar hoy? (MXN)").fill("1000");
    await choose(c, "Transferencia SPEI");
    await c.getByTestId("pay-button").click();
    await expect(c.getByTestId("spei-instructions")).toBeVisible();
    const clabe = (await c.getByTestId("clabe").textContent())!.trim();
    expect(clabe).toMatch(/^\d{18}$/);
    await expect(c.getByTestId("verifying")).toHaveText(money("$1,000.00"));
    await expect(c.getByTestId("pending")).toHaveText(money("$3,600.00"));
    await speiTransfer(browser, clabe, "1000");
    await expect(c.getByTestId("pending")).toHaveText(money("$2,600.00"), { timeout: 30_000 });
    await expect(c.getByTestId("verifying")).toHaveCount(0);

    // Liquida $2,600 con crédito
    await c.getByRole("button", { name: "Liquidar todo" }).click();
    await choose(c, "Tarjeta de crédito");
    await expect(c.getByTestId("pay-button")).toHaveText(money("Pagar $2,600.00 hoy"));
    await c.getByTestId("pay-button").click();
    await payOnHostedCheckout(c, "4242424242424242");
    await expect(c.getByTestId("confirmed")).toBeVisible();
    await expect(c.getByTestId("pending")).toHaveText(money("$0.00"));
    await expect(c.getByTestId("closed")).toContainText("liquidada");
    await expect(c.getByTestId("receipts").locator("li")).toHaveCount(3);
    await expect(c.getByTestId("pay-button")).toHaveCount(0); // cuarto intento cerrado

    // Comprobante del cliente
    await c.getByRole("link", { name: /Comprobante R-/ }).first().click();
    await expect(c.getByTestId("receipt")).toContainText("Tarjeta de débito");
    await expect(c.getByTestId("receipt")).toContainText(money("$1,200.00"));
    await expect(c.getByTestId("receipt")).toContainText(money("$3,600.00")); // saldo después del anticipo

    // Vendedor ve tres abonos y saldo cero
    await page.goto(saleUrl);
    await expect(page.getByTestId("balance")).toHaveText(money("$0.00"));
    await expect(page.getByTestId("collection-status")).toHaveText("Liquidada");
    await expect(page.getByTestId("movements").locator("li")).toHaveCount(3);
  });

  test("venta independiente $4,800 en un solo pago: un abono y un comprobante", async ({ page, browser }) => {
    await loginAs(page, "vendedor@roble.test");
    const { link, saleUrl } = await createSale(page, { concept: "Puerta contado", total: "4800" });
    const c = await customerPage(browser, link);
    await expect(c.getByTestId("pay-today")).toHaveText(money("$4,800.00"));
    await choose(c, "Tarjeta de crédito");
    await c.getByTestId("pay-button").click();
    await payOnHostedCheckout(c, "5555555555554444");
    await expect(c.getByTestId("confirmed")).toBeVisible();
    await expect(c.getByTestId("receipts").locator("li")).toHaveCount(1);
    await page.goto(saleUrl);
    await expect(page.getByTestId("movements").locator("li")).toHaveCount(1);
  });
});

test.describe("Caja móvil: concurrencia, rechazos, enlace revocado", () => {
  test("dos pestañas llegan al mismo intento; rechazo deja saldo intacto", async ({ page, browser }) => {
    await loginAs(page, "vendedor@roble.test");
    const { link } = await createSale(page, { concept: "Mesa", total: "3000" });
    const ctx = await browser.newContext(phone());
    const [t1, t2] = [await ctx.newPage(), await ctx.newPage()];
    await t1.goto(link);
    await t2.goto(link);
    await choose(t1, "Tarjeta de débito");
    await choose(t2, "Tarjeta de crédito");
    await Promise.all([t1.getByTestId("pay-button").click(), t2.getByTestId("pay-button").click()]);
    await t1.waitForURL(/\/sim\/checkout\//);
    await t2.waitForURL(/\/sim\/checkout\//);
    expect(t1.url()).toBe(t2.url());
    await t1.getByLabel("Tarjeta de prueba").selectOption("4000000000000002");
    await t1.getByTestId("sim-pay").click();
    await expect(t1.locator(".notice.bad")).toContainText("rechazada");
    await t1.getByRole("link", { name: "Cancelar y volver al comercio" }).click();
    await expect(t1.getByText("Tu saldo no cambió")).toBeVisible();
    await expect(t1.getByTestId("pending")).toHaveText(money("$3,000.00"));
  });

  test("3DS: autenticación requerida y aprobada", async ({ page, browser }) => {
    await loginAs(page, "vendedor@roble.test");
    const { link } = await createSale(page, { concept: "Repisa", total: "900" });
    const c = await customerPage(browser, link);
    await choose(c, "Tarjeta de crédito");
    await c.getByTestId("pay-button").click();
    await c.getByLabel("Tarjeta de prueba").selectOption("4000002760003184");
    await c.getByTestId("sim-pay").click();
    await expect(c.getByTestId("sim-3ds")).toBeVisible();
    await c.getByRole("button", { name: "Autorizar" }).click();
    await expect(c.getByTestId("confirmed")).toBeVisible();
  });

  test("enlace revocado y regenerado", async ({ page, browser }) => {
    await loginAs(page, "dueno@roble.test");
    const { link } = await createSale(page, { concept: "Banco de madera", total: "1500" });
    page.on("dialog", (d) => d.accept());
    await page.getByText("Desactivar o regenerar enlace").click();
    await page.getByRole("button", { name: /Regenerar/ }).click();
    await expect(page.getByText("Se generó un enlace nuevo")).toBeVisible();
    const c = await customerPage(browser, link);
    await expect(c.getByTestId("closed")).toContainText("desactivado");
    const fresh = (await page.getByTestId("payment-link").textContent())!.trim();
    expect(fresh).not.toBe(link);
    await c.goto(fresh);
    await expect(c.getByTestId("pay-button")).toBeVisible();
  });

  test("validación: anticipo inválido y última cuota menor al mínimo", async ({ page, browser }) => {
    await loginAs(page, "vendedor@roble.test");
    await page.goto("/app/ventas/nueva");
    await page.getByLabel("Concepto").fill("Closet");
    await page.getByLabel("Precio (MXN)").fill("1000");
    await page.getByText("Apartado", { exact: true }).click();
    await page.getByLabel("Porcentaje de anticipo (%)").fill("100");
    await page.getByLabel("Abono mínimo posterior (MXN)").fill("100");
    await expect(page.getByText("menor a 100")).toBeVisible();
    await page.getByRole("button", { name: "Crear venta y enlace" }).click();
    await expect(page.locator("form .notice.bad").last()).toContainText("menor a 100");
    // Plan con última cuota menor: 1000 - 300 = 700 -> 300, 300, 100
    await page.getByLabel("Porcentaje de anticipo (%)").fill("30");
    await page.getByLabel("Abono mínimo posterior (MXN)").fill("300");
    await expect(page.getByText("Abono 3 (saldo final)")).toBeVisible();
    await page.getByRole("button", { name: "Crear venta y enlace" }).click();
    const link = (await page.getByTestId("payment-link").textContent())!.trim();
    const c = await customerPage(browser, link);
    await c.getByLabel("¿Cuánto vas a pagar hoy? (MXN)").fill("299");
    await expect(c.getByTestId("pay-button")).toBeDisabled();
  });
});

test.describe("Comercios y permisos", () => {
  test("otro comercio no ve ventas ajenas; vendedor no gestiona cuenta ni exporta", async ({ page, browser }) => {
    await loginAs(page, "vendedor@roble.test");
    const { saleUrl } = await createSale(page, { concept: "Privada Roble", total: "2000" });
    await expect(page.getByText("Vincular cuenta de cobro")).toHaveCount(0);
    await page.goto("/app/cuenta");
    await expect(page.getByText("Solo el propietario gestiona la cuenta de cobro")).toBeVisible();
    const exp = await page.request.get("/api/export");
    expect(exp.status()).toBe(403);

    const ctx = await browser.newContext(phone());
    const other = await ctx.newPage();
    await loginAs(other, "duena@forja.test");
    const res = await other.goto(saleUrl);
    expect(res!.status()).toBe(404);
    await other.goto("/app");
    await expect(other.getByText("Privada Roble")).toHaveCount(0);
    const csv = await (await other.request.get("/api/export")).text();
    expect(csv).not.toContain("Privada Roble");
  });

  test("alta de comercio nuevo: cuenta pendiente bloquea cobros; habilitada los permite", async ({ page, browser }) => {
    const email = `nuevo-${Date.now()}@test.local`;
    await page.goto("/registro");
    await page.getByLabel("Nombre del negocio").fill("Tapicería Nueva");
    await page.getByLabel("Tu nombre").fill("Ana Prueba");
    await page.getByLabel("Correo").fill(email);
    await page.getByLabel("Contraseña (mínimo 10 caracteres)").fill("piloto-pruebas-2026");
    await page.getByRole("button", { name: "Crear cuenta" }).click();
    await expect(page).toHaveURL(/\/app\/cuenta/);
    await page.getByRole("button", { name: "Vincular cuenta de cobro" }).click();
    await page.getByRole("button", { name: /verificación pendiente/ }).click();
    await expect(page.getByTestId("account-status")).toHaveText("Pendiente de verificación");
    const { link } = await createSale(page, { concept: "Sillón", total: "2500" });
    const c = await customerPage(browser, link);
    await expect(c.getByTestId("closed")).toContainText("aún no puede recibir pagos");
    await page.goto("/app/cuenta");
    await page.getByRole("button", { name: "Continuar alta" }).click();
    await page.getByRole("button", { name: /rechazados/ }).click();
    await expect(page.getByTestId("account-status")).toHaveText("Restringida");
    await page.getByRole("button", { name: "Continuar alta" }).click();
    await page.getByRole("button", { name: /habilitada/ }).click();
    await expect(page.getByTestId("account-status")).toHaveText("Habilitada para cobrar");
    await c.reload();
    await expect(c.getByTestId("pay-button")).toBeVisible();
  });
});

test.describe("Operación del negocio", () => {
  test("devolución parcial con reducción de precio y exportación cuadrada", async ({ page, browser }) => {
    await loginAs(page, "dueno@roble.test");
    // Concepto único: el recorrido se puede repetir sobre un entorno de pruebas con datos previos.
    const concept = `Puerta con bisagras ${Date.now().toString(36)}`;
    const { link, saleUrl } = await createSale(page, { concept, total: "4800" });
    const c = await customerPage(browser, link);
    await choose(c, "Tarjeta de débito");
    await c.getByTestId("pay-button").click();
    await payOnHostedCheckout(c, "4000056655665556");
    await expect(c.getByTestId("confirmed")).toBeVisible();

    await page.goto(saleUrl);
    page.on("dialog", (d) => d.accept());
    await page.getByText("Devolver", { exact: true }).click();
    await page.getByLabel(/Importe \(máx\./).fill("200");
    await page.locator('input[id^="rsn-"]').fill("Devolvió una bisagra");
    await page.getByLabel(/Reducir el precio/).check();
    const submit = page.getByRole("button", { name: "Confirmar devolución" });
    await submit.click();
    await expect(page.getByText("Devolución realizada")).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("balance")).toHaveText(money("$0.00"));
    await expect(page.getByText("Reducción por devolución")).toBeVisible();

    const csv = await (await page.request.get("/api/export")).text();
    const rows = csv.replace(/^﻿/, "").trim().split("\n");
    const header = rows[0]!.split(",");
    const idx = (k: string) => header.indexOf(k);
    const mine = rows.slice(1).map((r) => r.split(",")).filter((r) => r[idx("concepto")] === concept);
    expect(mine.map((r) => [r[idx("tipo")], r[idx("bruto")]])).toEqual([
      ["payment", "4800.00"],
      ["refund", "-200.00"],
    ]);
    const p = mine[0]!;
    expect((Number(p[idx("bruto")]) - Number(p[idx("comision")])).toFixed(2)).toBe(p[idx("neto")]);
  });

  test("pausar enlaces bloquea cobros y se reanuda", async ({ page, browser }) => {
    await loginAs(page, "duena@forja.test");
    const { link } = await createSale(page, { concept: "Reja", total: "6000" });
    await page.goto("/app/cuenta");
    await page.getByRole("button", { name: "Pausar todos los enlaces" }).click();
    await expect(page.getByText("Cobros pausados")).toBeVisible();
    const c = await customerPage(browser, link);
    await expect(c.getByTestId("closed")).toContainText("pausó");
    await page.reload();
    await page.getByRole("button", { name: "Reanudar cobros" }).click();
    await expect(page.getByText("Cobros reanudados")).toBeVisible();
    await c.reload();
    await expect(c.getByTestId("pay-button")).toBeVisible();
  });

  test("SPEI excedente queda en la bandeja de incidencias con trazabilidad", async ({ page, browser }) => {
    await loginAs(page, "duena@forja.test");
    const concept = `Portón ${Date.now().toString(36)}`;
    const { link } = await createSale(page, { concept, total: "1000" });
    const c = await customerPage(browser, link);
    await choose(c, "Transferencia SPEI");
    await c.getByTestId("pay-button").click();
    const clabe = (await c.getByTestId("clabe").textContent())!.trim();
    await speiTransfer(browser, clabe, "1250", "PORTON-EXTRA");
    await expect(c.getByTestId("pending")).toHaveText(money("$0.00"), { timeout: 30_000 });
    await page.goto("/app/incidencias");
    const inc = page.getByTestId("incident").filter({ hasText: concept });
    await expect(inc).toContainText("Excedente");
    await expect(inc).toContainText(money("$250.00"));
    await expect(inc).toContainText("PORTON-EXTRA");
  });
});
