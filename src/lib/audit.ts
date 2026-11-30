import type { Db } from "./db";

export async function audit(
  db: Db,
  e: {
    merchantId?: string | null;
    actorUserId?: string | null;
    actor?: "user" | "system" | "provider" | "customer";
    action: string;
    entity: string;
    entityId?: string | null;
    data?: unknown;
  },
) {
  await db.query(
    "INSERT INTO audit_log (merchant_id, actor_user_id, actor, action, entity, entity_id, data) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [e.merchantId ?? null, e.actorUserId ?? null, e.actor ?? "user", e.action, e.entity, e.entityId ?? null, JSON.stringify(e.data ?? {})],
  );
}
