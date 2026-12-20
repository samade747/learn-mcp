import { createRoot } from "react-dom/client";
import { useWidgetResult } from "../shared/useWidgetResult";
import { BarChart } from "../shared/BarChart";

interface SummaryRow {
  month?: string;
  name?: string;
  revenue: string | number;
}

interface SalesSummaryResult {
  groupBy: "month" | "product" | "customer";
  rows: SummaryRow[];
}

function isSalesSummaryResult(value: unknown): value is SalesSummaryResult {
  return !!value && typeof value === "object" && Array.isArray((value as SalesSummaryResult).rows);
}

function SalesChart() {
  const { result } = useWidgetResult<SalesSummaryResult>("SalesChart", isSalesSummaryResult);

  if (!result) {
    return <p className="empty">Loading sales summary…</p>;
  }

  const rows = result.rows.map((r) => ({ label: r.month ?? r.name ?? "", value: Number(r.revenue) }));
  return <BarChart rows={rows} emptyMessage="No sales data for this grouping yet." />;
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
