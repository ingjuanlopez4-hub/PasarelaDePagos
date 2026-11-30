import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { pool } from "./db";
import { actorFromToken, type Actor } from "@/domain/auth";

export const SESSION_COOKIE = "sid";

export async function getActor(): Promise<Actor | null> {
  const c = await cookies();
  return actorFromToken(pool(), c.get(SESSION_COOKIE)?.value);
}

export async function requireActor(): Promise<Actor> {
  const a = await getActor();
  if (!a) redirect("/login");
  return a;
}

export async function setSessionCookie(token: string) {
  const c = await cookies();
  c.set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: process.env.APP_URL?.startsWith("https://") ?? false, path: "/", maxAge: 14 * 86400 });
}

export async function clearSessionCookie() {
  (await cookies()).delete(SESSION_COOKIE);
}
