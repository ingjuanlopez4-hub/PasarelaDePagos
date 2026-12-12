import { NextResponse } from "next/server";
import { env } from "@/lib/env";
import { provider } from "@/provider";
import { ingestEvent } from "@/domain/events";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Recepción de eventos del proveedor: verifica la firma sobre el cuerpo crudo, persiste el evento
 * y encola su procesamiento ANTES de responder 200. Si la base falla, responde 500 y el proveedor reintenta.
 */
export async function POST(req: Request) {
  const raw = await req.text();
  const p = provider();
  let ev;
  try {
    ev = p.verifyWebhook(raw, req.headers.get("stripe-signature"));
  } catch {
    return NextResponse.json({ error: "evento o firma inválidos" }, { status: 400 });
  }
  try {
    const r = await ingestEvent(env.provider, ev);
    return NextResponse.json({ received: true, duplicate: r.duplicate });
  } catch (e) {
    console.error("[webhook] no se pudo persistir el evento", e);
    return NextResponse.json({ error: "no persistido" }, { status: 500 });
  }
}
