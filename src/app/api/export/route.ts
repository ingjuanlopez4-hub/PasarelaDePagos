import { getActor } from "@/lib/session";
import { exportMovementsCsv } from "@/domain/reports";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Exportación de movimientos del comercio del usuario (solo propietario). */
export async function GET(req: Request) {
  const actor = await getActor();
  if (!actor) return new Response("No autenticado", { status: 401 });
  if (actor.role !== "owner") return new Response("Solo el propietario puede exportar", { status: 403 });
  const u = new URL(req.url);
  const valid = (d: string | null) => (d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : undefined);
  const csv = await exportMovementsCsv(actor, { from: valid(u.searchParams.get("desde")), to: valid(u.searchParams.get("hasta")) });
  return new Response("﻿" + csv, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="movimientos-${new Date().toISOString().slice(0, 10)}.csv"`, "cache-control": "no-store" },
  });
}
