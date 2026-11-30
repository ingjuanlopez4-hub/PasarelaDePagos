"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { formatMXN, parsePesos } from "@/lib/money";
import type { PaymentWindow } from "@/domain/rules";

type Method = "debit" | "credit" | "spei";

export function PayBox({
  token,
  window: w,
  active,
  speiSwitch,
}: {
  token: string;
  window: PaymentWindow;
  active: { method: string; amountCents: number; status: string } | null;
  speiSwitch?: boolean;
}) {
  const router = useRouter();
  const [method, setMethod] = useState<Method | null>(speiSwitch ? null : active?.method === "spei" ? "spei" : null);
  const [amount, setAmount] = useState(w.open ? (w.suggestedCents / 100).toFixed(2) : "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false); // bloquea el doble toque

  if (!w.open) return null;
  let amountCents: number | null = null;
  try {
    amountCents = w.fixed ? w.maxCents : parsePesos(amount);
  } catch {
    amountCents = null;
  }
  const amountOk = amountCents != null && amountCents >= w.minCents && amountCents <= w.maxCents;
  const methods: { id: Method; title: string; sub: string }[] = [
    { id: "debit", title: "Tarjeta de débito", sub: "Pago inmediato" },
    { id: "credit", title: "Tarjeta de crédito", sub: "Pago inmediato" },
    { id: "spei", title: "Transferencia SPEI", sub: "Te damos una CLABE exclusiva" },
  ];

  async function pay() {
    if (inFlight.current || !method || !amountOk) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/p/${token}/pay`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method: method === "spei" ? "spei" : "card", amountCents, replaceActive: !!speiSwitch || undefined }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "No se pudo iniciar el pago");
      if (body.method === "card" && body.checkoutUrl) {
        window.location.assign(body.checkoutUrl);
        return; // mantiene el bloqueo mientras navega
      }
      router.refresh();
    } catch (e: any) {
      setError(e.message);
    }
    inFlight.current = false;
    setBusy(false);
  }

  if (speiSwitch) {
    return (
      <details style={{ marginTop: 12 }}>
        <summary className="small">¿Aún no transfieres? Pagar con tarjeta</summary>
        <div className="methods" style={{ marginTop: 8 }}>
          {methods.slice(0, 2).map((m) => (
            <label key={m.id} className="method" style={{ margin: 0, fontWeight: 400 }}>
              <input type="radio" name="method" checked={method === m.id} onChange={() => setMethod(m.id)} /> <strong>{m.title}</strong>
            </label>
          ))}
        </div>
        {error && <div className="notice bad">{error}</div>}
        <button className="primary full" style={{ marginTop: 12 }} disabled={!method || busy} onClick={pay}>
          {busy ? "Preparando…" : `Pagar ${formatMXN(active!.amountCents)} con tarjeta`}
        </button>
      </details>
    );
  }

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{w.isFirst && !w.fixed ? "Paga tu anticipo" : w.fixed ? "Tu pago" : "Abona a tu saldo"}</h2>
      {w.fixed ? (
        <p>
          Importe a pagar hoy: <strong className="num" data-testid="pay-today">{formatMXN(w.maxCents)}</strong>
        </p>
      ) : (
        <>
          <label htmlFor="amount">¿Cuánto vas a pagar hoy? (MXN)</label>
          <input id="amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-describedby="amount-help" />
          <p id="amount-help" className="small muted">
            Mínimo {formatMXN(w.minCents)} · máximo {formatMXN(w.maxCents)} (liquidar).{" "}
            <button type="button" style={{ minHeight: 32, padding: "4px 10px" }} onClick={() => setAmount((w.maxCents / 100).toFixed(2))}>
              Liquidar todo
            </button>
          </p>
          {!amountOk && amount && <p className="small" style={{ color: "var(--bad)" }}>Escribe un importe entre {formatMXN(w.minCents)} y {formatMXN(w.maxCents)}.</p>}
        </>
      )}
      <fieldset style={{ border: 0, padding: 0, margin: "8px 0 0" }}>
        <legend style={{ fontWeight: 600, marginBottom: 6 }}>Método de pago</legend>
        <div className="methods">
          {methods.map((m) => (
            <label key={m.id} className="method" style={{ margin: 0, fontWeight: 400 }}>
              <input type="radio" name="method" value={m.id} checked={method === m.id} onChange={() => setMethod(m.id)} />
              <span>
                <strong>{m.title}</strong>
                <br />
                <span className="small muted">{m.sub}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {error && (
        <div className="notice bad" role="alert">
          {error}
        </div>
      )}
      <button className="primary full" style={{ marginTop: 14 }} disabled={!method || !amountOk || busy} onClick={pay} data-testid="pay-button">
        {busy ? "Preparando pago…" : amountOk ? `Pagar ${formatMXN(amountCents!)} hoy` : "Pagar"}
      </button>
      <p className="small muted" style={{ textAlign: "center" }}>
        Los datos de tu tarjeta se capturan en la página segura de la pasarela, no aquí.
      </p>
    </div>
  );
}

/** Refresca la vista mientras se espera una confirmación del servidor. */
export function AutoRefresh({ seconds, verify }: { seconds: number; verify?: boolean }) {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => {
      if (verify) {
        const u = new URL(window.location.href);
        u.searchParams.set("verificar", String(Date.now()));
        router.replace(u.pathname + u.search);
      } else router.refresh();
    }, seconds * 1000);
    return () => clearInterval(t);
  }, [router, seconds, verify]);
  return null;
}
