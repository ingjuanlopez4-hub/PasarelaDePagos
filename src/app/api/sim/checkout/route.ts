import { NextResponse } from "next/server";
import { env } from "@/lib/env";
import { simulator } from "@/provider";

export const runtime = "nodejs";

export async function POST(req: Request) {
  if (env.provider !== "simulator") return NextResponse.json({ error: "no disponible" }, { status: 404 });
  const b = await req.json().catch(() => ({}));
  try {
    return NextResponse.json(await simulator().simPayCheckout(String(b.sessionId), String(b.card), b.auth === "approve" || b.auth === "fail" ? b.auth : undefined));
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 400 });
  }
}
