import { createRoot } from "react-dom/client";
import { useWidgetResult } from "../shared/useWidgetResult";
import { DataTable, type DataTableColumn } from "../shared/DataTable";

interface Order {
  orderId: string;
  orderDate: string;
  customerId: number;
  customerName: string;
  total: string;
}

interface ListOrdersResult {
  orders: Order[];
  nextCursor: string | null;
}

function isListOrdersResult(value: unknown): value is ListOrdersResult {
  return !!value && typeof value === "object" && Array.isArray((value as ListOrdersResult).orders);
}

const COLUMNS: DataTableColumn[] = [
  { key: "orderId", label: "Order" },
  { key: "orderDate", label: "Date" },
  { key: "customerName", label: "Customer" },
  { key: "total", label: "Total", align: "right" },
];

function OrdersTable() {
  const { result } = useWidgetResult<ListOrdersResult>("OrdersTable", isListOrdersResult);

  if (!result) {
    return <p className="empty">Loading orders…</p>;
  }

  return (
    <div>
      <DataTable rows={result.orders as unknown as Record<string, unknown>[]} columns={COLUMNS} emptyMessage="No orders match this filter." />
      {result.nextCursor && <p className="more">More orders are available — ask to see the next page.</p>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
