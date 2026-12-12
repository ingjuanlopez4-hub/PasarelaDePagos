import "../src/lib/load-env";
import { setTimeout as wait } from "node:timers/promises";
import { StripeProvider } from "../src/provider/stripe";

async function main() {
  const account = process.argv[2] ?? "";
  if (process.argv.length !== 3 || !/^acct_[a-zA-Z0-9]+$/.test(account)) {
    throw new Error("Uso: npm run stripe:spei -- acct_…");
  }
  if (!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_")) {
    throw new Error("Se requiere una clave sk_test_ del sandbox para simular depósitos");
  }
  const provider = new StripeProvider();
  const saleId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const customerId = await provider.createCustomer(account, { saleId, name: "Prueba SPEI M0" }, saleId);
  const { paymentId, instructions } = await provider.createBankTransfer(account, {
    attemptId, saleId, customerId, amountCents: 50000, description: "Prueba SPEI parcial y excedente",
  }, attemptId);
  if (!instructions.clabe) throw new Error("Stripe no devolvió CLABE");
  for (const amount of [20000, 35000]) {
    await provider.simulateBankTransfer(account, customerId, amount, instructions.reference || undefined);
    for (let i = 0; ; i++) {
      await wait(1500);
      const state = await provider.getAttemptState(account, { method: "spei", paymentId });
      const balance = await provider.listCashBalance(account, customerId);
      const available = balance.availableCents;
      const funded = balance.transactions.filter(t => t.type === "funded").reduce((sum, t) => sum + t.amountCents, 0);
      const applied = available === 5000 && state.status === "succeeded" && state.amountReceivedCents === 50000 && funded === 55000;
      const partial = state.status === "open" && funded === 20000 && state.amountRemainingCents === 30000 && available === 0;
      const ok = amount === 20000 ? partial : applied;
      if (ok || i === 14) {
        console.log({ amount, funded, available, status: state.status, remaining: state.amountRemainingCents, received: state.amountReceivedCents });
        if (!ok) throw new Error("El saldo no coincide con el escenario SPEI");
        break;
      }
    }
  }
}

main().catch((error) => {
  console.error(error.type ? [error.type, error.code, error.param] : error.message);
  process.exitCode = 1;
});
