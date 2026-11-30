import { NextResponse } from "next/server";
import { env } from "@/lib/env";
import { simulator } from "@/provider";

export const runtime = "nodejs";

export async function POST(req: Request) {
  if (env.provider !== "simulator") return NextResponse.json({ error: "no disponible" }, { status: 404 });
  const b = await req.json().catch(() => ({}));
  if (!["enabled", "pending", "restricted"].includes(b.outcome)) return NextResponse.json({ error: "resultado inválido" }, { status: 400 });
  try {
    await simulator().simCompleteOnboarding(String(b.accountId), b.outcome);
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 400 });
  }
}
