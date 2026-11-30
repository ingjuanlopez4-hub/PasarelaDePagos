import { notFound } from "next/navigation";
import { env } from "@/lib/env";

export const dynamic = "force-dynamic";

/** Páginas del simulador: solo existen con PAYMENT_PROVIDER=simulator. */
export default function SimLayout({ children }: { children: React.ReactNode }) {
  if (env.provider !== "simulator") notFound();
  return (
    <>
      <div style={{ background: "#3b2a6b", color: "#fff", textAlign: "center", padding: "6px 12px", fontSize: ".85rem", fontWeight: 600 }}>
        SIMULADOR DE PASARELA · entorno de pruebas · sin dinero real
      </div>
      {children}
    </>
  );
}
