import Link from "next/link";
import { notFound } from "next/navigation";
import { pool, one } from "@/lib/db";
import { receiptData } from "@/domain/receipts";
import { Receipt } from "../../../../Receipt";

export default async function PublicReceipt({ params }: { params: Promise<{ token: string; receipt: string }> }) {
  const { token, receipt } = await params;
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token) || !/^R-\d{6}$/.test(receipt)) notFound();
  // El comprobante solo se muestra si pertenece a la venta del enlace (aunque el enlace esté revocado).
  const link = await one<{ sale_id: string; merchant_id: string }>(pool(), "SELECT sale_id, merchant_id FROM payment_links WHERE token=$1", [token]);
  if (!link) notFound();
  const r = await receiptData(pool(), { movementId: "", merchantId: link.merchant_id, saleId: link.sale_id, receiptNumber: receipt });
  if (!r) notFound();
  return (
    <main>
      <p className="small noprint">
        <Link href={`/p/${token}`}>← Volver a la venta</Link>
      </p>
      <Receipt r={r} />
    </main>
  );
}
