import { test, expect } from "@playwright/test";
import { loginAs, phone, PW } from "./helpers";

test.describe("Control de acceso (móvil)", () => {
  test("el propietario da de baja a un vendedor: su sesión se cierra, no puede volver a entrar y queda en la bitácora", async ({ page, browser }) => {
    const stamp = Date.now().toString(36);
    const email = `temporal-${stamp}@roble.test`;
    const name = `Temporal ${stamp}`;
    await loginAs(page, "dueno@roble.test");
    await page.goto("/app/cuenta");
    await page.getByText("Agregar usuario").click();
    await page.getByLabel("Nombre", { exact: true }).fill(name);
    await page.getByLabel("Correo", { exact: true }).fill(email);
    await page.getByLabel("Contraseña inicial (mín. 10)").fill(PW);
    await page.getByRole("button", { name: "Agregar", exact: true }).click();
    await expect(page.getByText("Usuario agregado")).toBeVisible();

    // El vendedor entra desde su teléfono.
    const ctx = await browser.newContext(phone());
    const seller = await ctx.newPage();
    await loginAs(seller, email);
    await expect(seller.getByRole("link", { name: "Bitácora" })).toHaveCount(0);
    expect((await seller.goto("/app/bitacora"))!.status()).toBe(404);

    // Baja desde el panel del propietario (con confirmación).
    await page.reload();
    page.once("dialog", (d) => d.accept());
    const member = page.getByTestId("member").filter({ hasText: email });
    await member.getByRole("button", { name: `Dar de baja a ${name}` }).click();
    await expect(page.getByText("Acceso dado de baja; sus sesiones se cerraron")).toBeVisible();
    await page.reload();
    await expect(member).toContainText("Dado de baja");

    // La sesión abierta del vendedor ya no sirve y no puede volver a entrar.
    await seller.goto("/app");
    await expect(seller).toHaveURL(/\/login$/);
    await seller.getByLabel("Correo").fill(email);
    await seller.getByLabel("Contraseña").fill(PW);
    await seller.getByRole("button", { name: "Entrar" }).click();
    await expect(seller.locator(".notice.bad")).toContainText("Tu acceso fue dado de baja");

    // Queda registrado en la bitácora con el nombre de quien lo hizo.
    await page.getByRole("link", { name: "Bitácora" }).click();
    const row = page.getByTestId("audit-row").filter({ hasText: "Integrante dado de baja" }).first();
    await expect(row).toBeVisible();
    await expect(row).toContainText("Propietario Carpintería");

    // Reactivación devuelve el acceso.
    await page.goto("/app/cuenta");
    await member.getByRole("button", { name: `Reactivar a ${name}` }).click();
    await expect(page.getByText("Acceso reactivado")).toBeVisible();
    await loginAs(seller, email);
  });

  test("bitácora del propietario: filtra por origen y liga la venta", async ({ page }) => {
    await loginAs(page, "dueno@roble.test");
    await page.getByRole("link", { name: "Bitácora" }).click();
    await expect(page.getByRole("heading", { name: "Bitácora" })).toBeVisible();
    await page.getByRole("link", { name: "Usuario", exact: true }).click();
    await expect(page).toHaveURL(/actor=user/);
    const rows = page.getByTestId("audit-row");
    await expect(rows.first()).toBeVisible();
    await expect(rows.filter({ hasText: "Cliente" })).toHaveCount(0);
  });

  test("tras 5 contraseñas incorrectas el correo queda bloqueado temporalmente", async ({ page }) => {
    const email = `nadie-${Date.now()}@test.local`;
    await page.goto("/login");
    await page.getByLabel("Correo").fill(email);
    for (let i = 0; i < 5; i++) {
      await page.getByLabel("Contraseña").fill(`incorrecta-${i}-xyz`);
      await page.getByRole("button", { name: "Entrar" }).click();
      await expect(page.locator(".notice.bad")).toHaveText("Correo o contraseña incorrectos");
    }
    await page.getByLabel("Contraseña").fill("otra-mas-incorrecta");
    await page.getByRole("button", { name: "Entrar" }).click();
    await expect(page.locator(".notice.bad")).toContainText("Demasiados intentos fallidos");
  });
});
