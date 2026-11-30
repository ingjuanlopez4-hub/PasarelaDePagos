import { one, pool, type Db } from "@/lib/db";
import { env } from "@/lib/env";
import { audit } from "@/lib/audit";
import { AppError } from "@/lib/errors";
import { provider } from "@/provider";
import { requireRole, type Actor } from "./auth";

export interface ProviderAccountRow {
  id: string;
  merchant_id: string;
  provider: string;
  external_account_id: string;
  status: "pending" | "enabled" | "restricted";
  charges_enabled: boolean;
  details_submitted: boolean;
  requirements: string[];
  updated_at: Date;
}

export async function getProviderAccount(db: Db, merchantId: string) {
  return one<ProviderAccountRow>(db, "SELECT * FROM provider_accounts WHERE merchant_id=$1", [merchantId]);
}

/** Inicia (o retoma) el alta alojada del proveedor. Solo propietario. Devuelve la URL de alta. */
export async function startOnboarding(actor: Actor): Promise<string> {
  requireRole(actor, "owner");
  const p = provider();
  let acct = await getProviderAccount(pool(), actor.merchantId);
  if (!acct) {
    const { accountId } = await p.createConnectedAccount({ merchantId: actor.merchantId, name: actor.merchantName, email: actor.email }, `acct:${actor.merchantId}`);
    await pool().query(
      `INSERT INTO provider_accounts (merchant_id, provider, external_account_id) VALUES ($1,$2,$3)
       ON CONFLICT (merchant_id) DO NOTHING`,
      [actor.merchantId, p.name, accountId],
    );
    acct = (await getProviderAccount(pool(), actor.merchantId))!;
    await audit(pool(), { merchantId: actor.merchantId, actorUserId: actor.userId, action: "provider_account.created", entity: "provider_account", entityId: acct.id, data: { provider: p.name, account: accountId } });
  }
  if (acct.provider !== p.name) throw new AppError("provider_mismatch", "La cuenta vinculada pertenece a otro proveedor");
  return p.createOnboardingLink(acct.external_account_id, `${env.appUrl}/app/cuenta?alta=retorno`, `${env.appUrl}/app/cuenta?alta=reintentar`);
}

/** Sincroniza el estado de la cuenta desde el proveedor (evento account.updated o retorno del alta). */
export async function syncAccount(db: Db, providerName: string, accountId: string) {
  const st = await provider(providerName as any).retrieveAccount(accountId);
  const before = await one<ProviderAccountRow>(db, "SELECT * FROM provider_accounts WHERE provider=$1 AND external_account_id=$2", [providerName, accountId]);
  if (!before) return null;
  await db.query(
    "UPDATE provider_accounts SET status=$3, charges_enabled=$4, details_submitted=$5, requirements=$6, updated_at=now() WHERE provider=$1 AND external_account_id=$2",
    [providerName, accountId, st.status, st.chargesEnabled, st.detailsSubmitted, JSON.stringify(st.requirements)],
  );
  if (before.status !== st.status) {
    await audit(db, { merchantId: before.merchant_id, actor: "provider", action: "provider_account.status", entity: "provider_account", entityId: before.id, data: { from: before.status, to: st.status } });
  }
  return st;
}
