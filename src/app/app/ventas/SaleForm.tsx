"use client";
import { useMemo, useState } from "react";
import { ActionForm } from "../../ui";
import type { ActionState } from "../../actions";
import { parsePesos, parsePercent, formatMXN } from "@/lib/money";
import { validateTerms, validateTotal, simulatePlan } from "@/domain/rules";

export interface SaleFormDefaults {
  saleId?: string;
  concept?: string;
  total?: string;
  mode?: "full" | "layaway";
  depositType?: "percent" | "amount";
  depositValue?: string;
  minInstallment?: string;
  dueDate?: string;
}

/** Formulario de venta con simulación en vivo del plan (mismas reglas que el servidor). */
export function SaleForm({ action, defaults = {}, submitLabel }: { action: (s: ActionState, f: FormData) => Promise<ActionState>; defaults?: SaleFormDefaults; submitLabel: string }) {
  const [total, setTotal] = useState(defaults.total ?? "");
  const [mode, setMode] = useState<"full" | "layaway">(defaults.mode ?? "full");
  const [depositType, setDepositType] = useState<"percent" | "amount">(defaults.depositType ?? "percent");
  const [depositValue, setDepositValue] = useState(defaults.depositValue ?? "25");
  const [minInstallment, setMinInstallment] = useState(defaults.minInstallment ?? "");

  const sim = useMemo(() => {
    try {
      if (!total) return null;
      const totalCents = parsePesos(total);
      validateTotal(totalCents);
      if (mode === "full") return { ok: true as const, totalCents, depositCents: totalCents, plan: null };
      if (!depositValue || !minInstallment) return null;
      const dv = depositType === "amount" ? parsePesos(depositValue) : parsePercent(depositValue);
      const min = parsePesos(minInstallment);
      const { depositCents } = validateTerms({ totalCents, depositType, depositValue: dv, minInstallmentCents: min });
      return { ok: true as const, totalCents, depositCents, plan: simulatePlan(totalCents, depositCents, min, 12) };
    } catch (e: any) {
      return { ok: false as const, error: e.message as string };
    }
  }, [total, mode, depositType, depositValue, minInstallment]);

  return (
    <ActionForm action={action} submitLabel={submitLabel}>
      {defaults.saleId && <input type="hidden" name="saleId" value={defaults.saleId} />}
      <label htmlFor="concept">Concepto</label>
      <input id="concept" name="concept" required minLength={2} maxLength={200} defaultValue={defaults.concept} placeholder="Ej. Puerta de pino 2.10 m" />
      <label htmlFor="total">Precio (MXN)</label>
      <input id="total" name="total" inputMode="decimal" required value={total} onChange={(e) => setTotal(e.target.value)} placeholder="4,800.00" />

      <fieldset style={{ border: 0, padding: 0, margin: "12px 0 0" }}>
        <legend style={{ fontWeight: 600 }}>Forma de cobro</legend>
        <div className="methods" style={{ marginTop: 6 }}>
          <label className="method" style={{ margin: 0, fontWeight: 400 }}>
            <input type="radio" name="mode" value="full" checked={mode === "full"} onChange={() => setMode("full")} /> <span><strong>Cobro total</strong><br /><span className="small muted">El cliente paga todo en un solo pago</span></span>
          </label>
          <label className="method" style={{ margin: 0, fontWeight: 400 }}>
            <input type="radio" name="mode" value="layaway" checked={mode === "layaway"} onChange={() => setMode("layaway")} /> <span><strong>Apartado</strong><br /><span className="small muted">Anticipo hoy y abonos voluntarios después</span></span>
          </label>
        </div>
      </fieldset>

      {mode === "layaway" && (
        <>
          <label htmlFor="depositType">Anticipo en</label>
          <select id="depositType" name="depositType" value={depositType} onChange={(e) => setDepositType(e.target.value as any)}>
            <option value="percent">Porcentaje del precio</option>
            <option value="amount">Pesos</option>
          </select>
          <label htmlFor="depositValue">{depositType === "percent" ? "Porcentaje de anticipo (%)" : "Anticipo (MXN)"}</label>
          <input id="depositValue" name="depositValue" inputMode="decimal" required value={depositValue} onChange={(e) => setDepositValue(e.target.value)} />
          <label htmlFor="minInstallment">Abono mínimo posterior (MXN)</label>
          <input id="minInstallment" name="minInstallment" inputMode="decimal" required value={minInstallment} onChange={(e) => setMinInstallment(e.target.value)} placeholder="500.00" />
          <label htmlFor="dueDate">Fecha límite (opcional)</label>
          <input id="dueDate" name="dueDate" type="date" defaultValue={defaults.dueDate} />
        </>
      )}

      <section aria-live="polite" style={{ marginTop: 14 }}>
        {sim?.ok === false && <div className="notice bad">{sim.error}</div>}
        {sim?.ok && (
          <div className="notice info">
            <strong>Simulación</strong>
            {sim.plan ? (
              <>
                <p style={{ margin: "6px 0" }}>
                  Anticipo hoy: <strong data-testid="sim-deposit">{formatMXN(sim.depositCents)}</strong> · Saldo después: {formatMXN(sim.totalCents - sim.depositCents)}
                </p>
                <table>
                  <tbody>
                    {sim.plan.rows.map((r, i) => (
                      <tr key={i}>
                        <td>{r.label}</td>
                        <td className="r">{formatMXN(r.amountCents)}</td>
                        <td className="r muted">resta {formatMXN(r.remainingCents)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {sim.plan.truncated && <p className="small muted">… hasta {sim.plan.maxInstallments} abonos mínimos. El cliente puede abonar más para liquidar antes.</p>}
                <p className="small muted">La última cuota puede ser menor al mínimo para liquidar el saldo exacto.</p>
              </>
            ) : (
              <p style={{ margin: "6px 0" }}>El cliente pagará {formatMXN(sim.totalCents)} en un solo pago.</p>
            )}
          </div>
        )}
      </section>
    </ActionForm>
  );
}
