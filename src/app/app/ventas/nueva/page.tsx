import { SaleForm } from "../SaleForm";
import { createSaleAction } from "../../../actions";

export default function NewSale() {
  return (
    <main>
      <h1>Nueva venta</h1>
      <div className="card">
        <SaleForm action={createSaleAction} submitLabel="Crear venta y enlace" />
      </div>
    </main>
  );
}
