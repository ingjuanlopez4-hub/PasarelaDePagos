"use client";
import { useActionState, useState, useTransition } from "react";
import type { ActionState } from "./actions";

/** Formulario con estado de acción: muestra error/éxito y evita doble envío. */
export function ActionForm({
  action,
  children,
  className,
  submitLabel,
  submitClass = "primary",
  confirm,
}: {
  action: (s: ActionState, f: FormData) => Promise<ActionState>;
  children?: React.ReactNode;
  className?: string;
  submitLabel: string;
  submitClass?: string;
  confirm?: string;
}) {
  const [state, formAction, actionPending] = useActionState(action, undefined);
  const [transitionPending, startTransition] = useTransition();
  const pending = actionPending || transitionPending;
  return (
    <form
      className={className}
      // Envío manual: evita que React reinicie el formulario y se pierda lo capturado si hay un error.
      onSubmit={(e) => {
        e.preventDefault();
        if (pending) return;
        if (confirm && !window.confirm(confirm)) return;
        const fd = new FormData(e.currentTarget);
        startTransition(() => formAction(fd));
      }}
    >
      {children}
      {state?.error && (
        <div className="notice bad" role="alert">
          {state.error}
        </div>
      )}
      {state?.ok && (
        <div className="notice ok" role="status">
          {state.ok}
        </div>
      )}
      <button type="submit" className={`${submitClass} full`} disabled={pending} style={{ marginTop: 12 }}>
        {pending ? "Procesando…" : submitLabel}
      </button>
    </form>
  );
}

export function CopyButton({ text, label = "Copiar" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {}
      }}
    >
      {done ? "Copiado ✓" : label}
    </button>
  );
}
