import { createRoot } from "react-dom/client";
import { useState } from "react";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";

interface ReportSummary {
  totalRevenue: string;
  totalOrders: number;
  byMonth: { month: string; revenue: string }[];
  byProduct: { productId: number; productName: string; revenue: string; units: number }[];
  byCustomer: { customerId: number; customerName: string; revenue: string }[];
}

interface ReportStatus {
  reportId: string;
  fromYear: number;
  toYear: number;
  status: "processing" | "awaiting_approval" | "published" | "refused" | "cancelled";
  currentStep: string | null;
  summary: ReportSummary | null;
  error: string | null;
}

function asReportStatus(value: unknown): ReportStatus | null {
  return value && typeof value === "object" && "reportId" in value && "status" in value ? (value as ReportStatus) : null;
}

const STEP_LABELS: Record<string, string> = {
  started: "Starting",
  fetched_orders: "Reading orders",
  computed_summary: "Computing totals",
  awaiting_approval: "Waiting for approval",
  published: "Published",
  refused: "Refused",
  cancelled: "Cancelled",
};

function StatusBadge({ status }: { status: ReportStatus["status"] }) {
  const label = { processing: "Processing", awaiting_approval: "Awaiting approval", published: "Published", refused: "Refused", cancelled: "Cancelled" }[
    status
  ];
  return <span className={`badge badge-${status}`}>{label}</span>;
}

function TaskStatus() {
  const [report, setReport] = useState<ReportStatus | null>(null);
  const { app } = useApp({
    appInfo: { name: "TaskStatus", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (app) => {
      app.ontoolresult = ({ structuredContent }) => {
        setReport(asReportStatus(structuredContent));
      };
    },
  });
  useHostStyles(app, app?.getHostContext());

  if (!report) {
    return <p className="empty">Loading report status…</p>;
  }

  const rangeLabel = report.fromYear === report.toYear ? `${report.fromYear}` : `${report.fromYear}–${report.toYear}`;

  return (
    <div className="task-status">
      <div className="head">
        <strong>Sales report {rangeLabel}</strong>
        <StatusBadge status={report.status} />
      </div>
      <p className="step">{STEP_LABELS[report.currentStep ?? ""] ?? report.currentStep ?? "Working…"}</p>

      {(report.status === "refused" || report.status === "cancelled") && report.error && <p className="error">{report.error}</p>}

      {report.status === "published" && report.summary && (
        <div className="summary">
          <p className="totals">
            <strong>{report.summary.totalRevenue}</strong> total revenue across <strong>{report.summary.totalOrders}</strong> orders
          </p>

          <p className="section-title">By month</p>
          <div className="chart">
            {report.summary.byMonth.map((m) => {
              const max = Math.max(...report.summary!.byMonth.map((x) => Number(x.revenue)));
              const pct = max > 0 ? (Number(m.revenue) / max) * 100 : 0;
              return (
                <div className="row" key={m.month}>
                  <span className="label">{m.month}</span>
                  <div className="track">
                    <div className="bar" style={{ width: `${pct}%` }} />
                  </div>
                  <span className="value">{m.revenue}</span>
                </div>
              );
            })}
          </div>

          <p className="section-title">Top products</p>
          <table>
            <tbody>
              {report.summary.byProduct.slice(0, 5).map((p) => (
                <tr key={p.productId}>
                  <td>{p.productName}</td>
                  <td className="num">{p.units} units</td>
                  <td className="num">{p.revenue}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <p className="section-title">Top customers</p>
          <table>
            <tbody>
              {report.summary.byCustomer.slice(0, 5).map((c) => (
                <tr key={c.customerId}>
                  <td>{c.customerName}</td>
                  <td className="num">{c.revenue}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
