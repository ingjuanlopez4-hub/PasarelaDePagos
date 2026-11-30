import { NextResponse } from "next/server";
import { env } from "@/lib/env";
import { simulator } from "@/provider";
import { parsePesos } from "@/lib/money";

export const runtime = "nodejs";

export async function POST(req: Request) {
  if (env.provider !== "simulator") return NextResponse.json({ error: "no disponible" }, { status: 404 });
  const b = await req.json().catch(() => ({}));
  try {
    const cents = parsePesos(String(b.amount));
    const cu = await simulator().findCustomerByClabe(String(b.clabe));
    if (!cu) return NextResponse.json({ error: "CLABE inexistente: el banco rechaza la transferencia" }, { status: 400 });
    await simulator().simulateBankTransfer(cu.account, cu.id, cents, b.reference ? String(b.reference).slice(0, 40) : undefined);
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 400 });
  }
}
