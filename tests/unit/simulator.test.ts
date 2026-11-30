import "../helpers";
import { describe, it, expect, afterAll } from "vitest";
import { randomBytes } from "node:crypto";
import { closePool } from "@/lib/db";
import { clabeFor } from "@/provider/simulator";

afterAll(async () => {
  await closePool();
});

/** Verificador CLABE implementado aparte (pesos 3,7,1 sobre 17 dígitos). */
function clabeValid(c: string) {
  if (!/^\d{18}$/.test(c)) return false;
  const w = [3, 7, 1];
  const sum = [...c.slice(0, 17)].reduce((a, d, i) => a + ((Number(d) * w[i % 3]!) % 10), 0);
  return (10 - (sum % 10)) % 10 === Number(c[17]);
}

describe("Simulador · CLABE por venta", () => {
  it("2,000 clientes reciben CLABEs distintas y válidas (defecto: solo 3 dígitos variaban y se repetían)", () => {
    const ids = Array.from({ length: 2000 }, () => `cus_sim_${randomBytes(9).toString("base64url")}`);
    const clabes = ids.map((i) => clabeFor(i));
    expect(clabes.every(clabeValid)).toBe(true);
    expect(clabes.every((c) => c.startsWith("646180"))).toBe(true);
    expect(new Set(clabes).size).toBe(clabes.length);
  });
});

import { pool } from "@/lib/db";
import { simulator } from "@/provider";

describe("Simulador · banco de pruebas", () => {
  it("una CLABE repetida (datos previos) se rechaza en lugar de abonar a un cliente al azar", async () => {
    const clabe = "646180" + "99999999999" + "0";
    for (const n of [1, 2])
      await pool().query("INSERT INTO sim.objects (id, type, account, data) VALUES ($1,'customer','acct_x',$2)", [
        `cus_sim_dup${n}_${Date.now()}`,
        JSON.stringify({ id: `cus_sim_dup${n}`, object: "customer", account: "acct_x", clabe, cash_balance: 0, cash_txs: [] }),
      ]);
    await expect(simulator().findCustomerByClabe(clabe)).rejects.toThrow("CLABE ambigua");
    await pool().query("DELETE FROM sim.objects WHERE data->>'clabe'=$1", [clabe]);
  });
});
