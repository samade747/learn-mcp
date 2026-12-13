import { createRoot } from "react-dom/client";
import { useState } from "react";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";

interface SummaryRow {
  month?: string;
  name?: string;
  revenue: string | number;
}

interface SalesSummaryResult {
  groupBy: "month" | "product" | "customer";
  rows: SummaryRow[];
}

function asSalesSummaryResult(value: unknown): SalesSummaryResult | null {
  return value && typeof value === "object" && Array.isArray((value as SalesSummaryResult).rows)
    ? (value as SalesSummaryResult)
    : null;
}

function SalesChart() {
  const [result, setResult] = useState<SalesSummaryResult | null>(null);
  const { app } = useApp({
    appInfo: { name: "SalesChart", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (app) => {
      // See OrdersTable's main.tsx: content[].text is prose, not JSON — use
      // structuredContent, which already matches get_sales_summary's outputSchema.
      app.ontoolresult = ({ structuredContent }) => {
        setResult(asSalesSummaryResult(structuredContent));
      };
    },
  });
  useHostStyles(app, app?.getHostContext());

  if (!result) {
    return <p className="empty">Loading sales summary…</p>;
  }
  if (result.rows.length === 0) {
    return <p className="empty">No sales data for this grouping yet.</p>;
  }

  const max = Math.max(...result.rows.map((r) => Number(r.revenue)));
  return (
    <div className="chart">
      {result.rows.map((r, i) => {
        const label = r.month ?? r.name ?? "";
        const value = Number(r.revenue);
        const pct = max > 0 ? (value / max) * 100 : 0;
        return (
          <div className="row" key={i}>
            <span className="label">{label}</span>
            <div className="track">
              <div className="bar" style={{ width: `${pct}%` }} />
            </div>
            <span className="value">{value.toFixed(2)}</span>
          </div>
        );
      })}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
