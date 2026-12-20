import { createRoot } from "react-dom/client";
import { useWidgetResult } from "../shared/useWidgetResult";
import { KpiCard } from "../shared/KpiCard";

interface DashboardOverview {
  period: string;
  totalRevenue: string;
  orderCount: number;
  topProduct: { name: string; revenue: string } | null;
  threshold: { limit: string; current: string; crossed: boolean } | null;
}

function isDashboardOverview(value: unknown): value is DashboardOverview {
  return !!value && typeof value === "object" && "period" in value && "totalRevenue" in value;
}

function KpiRow() {
  const { result } = useWidgetResult<DashboardOverview>("KpiRow", isDashboardOverview);

  if (!result) {
    return <p className="empty">Loading overview…</p>;
  }

  return (
    <div className="kpi-row">
      <KpiCard label={`Revenue — ${result.period}`} value={result.totalRevenue} />
      <KpiCard label="Orders" value={String(result.orderCount)} />
      {result.topProduct && <KpiCard label="Top product" value={result.topProduct.name} hint={`${result.topProduct.revenue} revenue`} />}
      {result.threshold && (
        <KpiCard
          label="Sales alert threshold"
          value={result.threshold.current}
          hint={`of ${result.threshold.limit}`}
          tone={result.threshold.crossed ? "danger" : "default"}
        />
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<KpiRow />);
