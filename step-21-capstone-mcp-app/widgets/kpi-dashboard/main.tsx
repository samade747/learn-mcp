import { createRoot } from "react-dom/client";
import { useWidgetResult } from "../shared/useWidgetResult";
import { KpiCard } from "../shared/KpiCard";

interface DashboardOverview {
  lowStockCount: number;
  openPurchaseOrders: number;
  stockValueCents: number;
}

function isDashboardOverview(value: unknown): value is DashboardOverview {
  return !!value && typeof value === "object" && "lowStockCount" in value;
}

function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function KpiDashboard() {
  const { result } = useWidgetResult<DashboardOverview>("KpiDashboard", isDashboardOverview);

  if (!result) {
    return <p className="empty">Loading overview…</p>;
  }

  return (
    <div className="kpi-row">
      <KpiCard label="Low stock" value={String(result.lowStockCount)} tone={result.lowStockCount > 0 ? "warning" : "default"} />
      <KpiCard label="Open purchase orders" value={String(result.openPurchaseOrders)} />
      <KpiCard label="Stock value" value={money(result.stockValueCents)} />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<KpiDashboard />);
