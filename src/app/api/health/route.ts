import { NextResponse } from "next/server";
import { env } from "@/lib/env";
import { opsHealth } from "@/domain/reconcile";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Monitoreo del piloto: eventos pendientes/atascados, cola, intentos activos e incidencias. Sin datos personales. */
export async function GET() {
  try {
    const h = await opsHealth();
    const lastRecon = h.last_reconcile ? new Date(h.last_reconcile).getTime() : 0;
    const degraded = h.events_stuck > 0 || h.jobs_failing > 0 || Date.now() - lastRecon > 10 * 60_000;
    return NextResponse.json({ status: degraded ? "degraded" : "ok", provider: env.provider, ...h }, { status: degraded ? 503 : 200 });
  } catch (e: any) {
    return NextResponse.json({ status: "down", error: "base de datos no disponible" }, { status: 503 });
  }
}
