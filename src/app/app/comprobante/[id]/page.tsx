import { notFound } from "next/navigation";
import { pool } from "@/lib/db";
import { requireActor } from "@/lib/session";
import { receiptData } from "@/domain/receipts";
import { Receipt } from "../../../Receipt";

export default async function MerchantReceipt({ params }: { params: Promise<{ id: string }> }) {
  const actor = await requireActor();
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const r = await receiptData(pool(), { movementId: id, merchantId: actor.merchantId });
  if (!r) notFound();
  return (
    <main>
      <Receipt r={r} />
    </main>
  );
}
