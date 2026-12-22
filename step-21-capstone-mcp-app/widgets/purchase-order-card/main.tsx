import { createRoot } from "react-dom/client";
import { useWidgetResult } from "../shared/useWidgetResult";
import { StatusBadge } from "../shared/StatusBadge";

interface PurchaseOrderLine {
  productId: number;
  productName: string;
  qty: number;
  unitCostCents: number;
}

interface PurchaseOrderResult {
  poId: number;
  supplierName: string;
  status: string;
  totalCostCents: number;
  lines: PurchaseOrderLine[];
}

function isPurchaseOrderResult(value: unknown): value is PurchaseOrderResult {
  return !!value && typeof value === "object" && "poId" in value && "lines" in value;
}

function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function PurchaseOrderCard() {
  const { result } = useWidgetResult<PurchaseOrderResult>("PurchaseOrderCard", isPurchaseOrderResult);

  if (!result) {
    return <p className="empty">Loading purchase order…</p>;
  }

  return (
    <div className="task-status">
      <div className="head">
        <strong>PO #{result.poId} — {result.supplierName}</strong>
        <StatusBadge status={result.status} label={result.status} />
      </div>
      <p className="totals">Total: {money(result.totalCostCents)}</p>
      <ul>
        {result.lines.map((line) => (
          <li key={line.productId}>
            {line.qty} × {line.productName} ({money(line.unitCostCents)} each)
          </li>
        ))}
      </ul>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PurchaseOrderCard />);
