import "../helpers";
import { processEvent } from "@/domain/events";
import Stripe from "stripe";
import { afterEach, expect, test, vi } from "vitest";
import { POST } from "@/app/api/webhooks/provider/route";
import { pool } from "@/lib/db";

afterEach(() => vi.unstubAllEnvs());

test("Connect valida firma y entorno antes de persistir y deduplica reintentos", async () => {
  const secret = "whsec_fixture";
  vi.stubEnv("PAYMENT_PROVIDER", "stripe");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fixture");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", secret);
  const count = async () => (await pool().query("SELECT count(*) AS n FROM money_movements")).rows[0].n;
  const before = await count();
  const send = (livemode: boolean, tamper = false) => {
    const payload = JSON.stringify({ id: "evt_fixture", type: "checkout.session.expired", account: "acct_fixture", livemode, data: { object: { id: "cs_fixture", amount_total: 50000 } } });
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
    return POST(new Request("http://localhost/api/webhooks/provider", {
      method: "POST", headers: { "stripe-signature": signature }, body: payload + (tamper ? " " : ""),
    }));
  };
  expect((await send(false, true)).status).toBe(400);
  expect((await send(true)).status).toBe(400);
  expect(await (await send(false)).json()).toEqual({ received: true, duplicate: false });
  expect(await (await send(false)).json()).toEqual({ received: true, duplicate: true });
  const events = await pool().query(
    `SELECT e.id, e.account_id FROM provider_events e
     JOIN jobs j ON j.payload->>'eventRowId' = e.id::text AND j.kind='process_event'
     WHERE e.provider_event_id='evt_fixture'`,
  );
  expect(events.rows).toEqual([{ id: expect.anything(), account_id: "acct_fixture" }]);
  expect(await count()).toBe(before);
  await processEvent(events.rows[0].id);
  expect(await count()).toBe(before);
  await processEvent(events.rows[0].id);
  const incidents = await pool().query(
    "SELECT kind, amount_cents FROM incidents WHERE dedupe_key='unmatched:stripe:cs_fixture'",
  );
  expect(incidents.rows).toEqual([{ kind: "unmatched", amount_cents: 50000 }]);
  expect(await count()).toBe(before);
});
