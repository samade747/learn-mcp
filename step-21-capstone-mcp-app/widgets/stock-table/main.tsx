import { createRoot } from "react-dom/client";
import { useWidgetResult } from "../shared/useWidgetResult";
import { DataTable, type DataTableColumn } from "../shared/DataTable";

interface StockLevel {
  productId: number;
  sku: string;
  name: string;
  unit: string;
  currentQty: number;
  reorderPoint: number;
  low: boolean;
}

interface ListStockResult {
  stock: StockLevel[];
}

function isListStockResult(value: unknown): value is ListStockResult {
  return !!value && typeof value === "object" && Array.isArray((value as ListStockResult).stock);
}

const COLUMNS: DataTableColumn[] = [
  { key: "sku", label: "SKU" },
  { key: "name", label: "Product" },
  { key: "currentQty", label: "Qty", align: "right" },
  { key: "unit", label: "Unit" },
  { key: "reorderPoint", label: "Reorder at", align: "right" },
];

function StockTable() {
  const { result } = useWidgetResult<ListStockResult>("StockTable", isListStockResult);

  if (!result) {
    return <p className="empty">Loading stock…</p>;
  }

  const rows = result.stock.map((s) => ({ ...s, currentQty: s.low ? `${s.currentQty} ⚠` : s.currentQty }));

  return <DataTable rows={rows as unknown as Record<string, unknown>[]} columns={COLUMNS} emptyMessage="No products yet." />;
}

createRoot(document.getElementById("root")!).render(<StockTable />);
