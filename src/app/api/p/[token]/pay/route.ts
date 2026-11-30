import { NextResponse } from "next/server";
import { AppError } from "@/lib/errors";
import { startPayment } from "@/domain/checkout";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** El cliente inicia o retoma el cobro. El importe se valida y recalcula en el servidor. */
export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Solicitud inválida" }, { status: 400 });
  }
  try {
    const r = await startPayment(token, { method: body?.method, amountCents: Number(body?.amountCents), replaceActive: body?.replaceActive === true });
    return NextResponse.json(r);
  } catch (e) {
    if (e instanceof AppError) return NextResponse.json({ error: e.message, code: e.code }, { status: e.status });
    console.error("[pay]", e);
    return NextResponse.json({ error: "No pudimos iniciar el pago. Intenta de nuevo." }, { status: 500 });
  }
}
