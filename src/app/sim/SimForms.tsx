"use client";
import { useState } from "react";

async function post(url: string, body: unknown) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error ?? "Error");
  return j;
}

export function SimCheckoutForm({ sessionId, cards, amount, cancelUrl }: { sessionId: string; cards: { number: string; label: string }[]; amount: string; cancelUrl: string }) {
  const [card, setCard] = useState(cards[0]!.number);
  const [msg, setMsg] = useState<string | null>(null);
  const [needsAuth, setNeedsAuth] = useState(false);
  const [busy, setBusy] = useState(false);
  async function pay(auth?: "approve" | "fail") {
    setBusy(true);
    setMsg(null);
    try {
      const r = await post("/api/sim/checkout", { sessionId, card, auth });
      if (r.result === "succeeded") return window.location.assign(r.redirect);
      if (r.result === "requires_auth") setNeedsAuth(true);
      else {
        setNeedsAuth(false);
        setMsg(r.message ?? "No se pudo completar");
      }
    } catch (e: any) {
      setMsg(e.message);
    }
    setBusy(false);
  }
  if (needsAuth)
    return (
      <div className="stack" data-testid="sim-3ds">
        <p>
          <strong>Autenticación del banco (3D Secure de prueba)</strong>
        </p>
        <button className="primary full" disabled={busy} onClick={() => pay("approve")}>
          Autorizar
        </button>
        <button className="danger full" disabled={busy} onClick={() => pay("fail")}>
          Rechazar autenticación
        </button>
      </div>
    );
  return (
    <div className="stack">
      <label htmlFor="card">Tarjeta de prueba</label>
      <select id="card" value={card} onChange={(e) => setCard(e.target.value)}>
        {cards.map((c) => (
          <option key={c.number} value={c.number}>
            {c.number.replace(/(\d{4})(?=\d)/g, "$1 ")} — {c.label}
          </option>
        ))}
      </select>
      {msg && (
        <div className="notice bad" role="alert">
          {msg}
        </div>
      )}
      <button className="primary full" disabled={busy} onClick={() => pay()} data-testid="sim-pay">
        Pagar {amount}
      </button>
      <a className="btn full" href={cancelUrl}>
        Cancelar y volver al comercio
      </a>
    </div>
  );
}

export function SimOnboardingForm({ accountId, returnUrl }: { accountId: string; returnUrl: string }) {
  const [busy, setBusy] = useState(false);
  async function go(outcome: string) {
    setBusy(true);
    await post("/api/sim/onboarding", { accountId, outcome });
    window.location.assign(returnUrl);
  }
  return (
    <div className="stack">
      <button className="primary full" disabled={busy} onClick={() => go("enabled")}>
        Enviar datos verificados (cuenta habilitada)
      </button>
      <button className="full" disabled={busy} onClick={() => go("pending")}>
        Enviar datos (verificación pendiente)
      </button>
      <button className="danger full" disabled={busy} onClick={() => go("restricted")}>
        Enviar datos rechazados (cuenta restringida)
      </button>
    </div>
  );
}

export function SimBankForm() {
  const [clabe, setClabe] = useState("");
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  async function send() {
    setBusy(true);
    setMsg(null);
    try {
      await post("/api/sim/bank", { clabe: clabe.replace(/\D/g, ""), amount, reference });
      setMsg({ ok: true, text: "Transferencia enviada. La pasarela notificará al comercio." });
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    }
    setBusy(false);
  }
  return (
    <div className="stack">
      <label htmlFor="clabe">CLABE destino</label>
      <input id="clabe" inputMode="numeric" value={clabe} onChange={(e) => setClabe(e.target.value)} />
      <label htmlFor="amount">Importe (MXN)</label>
      <input id="amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
      <label htmlFor="reference">Concepto / referencia (opcional)</label>
      <input id="reference" value={reference} onChange={(e) => setReference(e.target.value)} />
      {msg && <div className={`notice ${msg.ok ? "ok" : "bad"}`}>{msg.text}</div>}
      <button className="primary full" disabled={busy || !clabe || !amount} onClick={send} data-testid="sim-transfer">
        Transferir
      </button>
    </div>
  );
}
