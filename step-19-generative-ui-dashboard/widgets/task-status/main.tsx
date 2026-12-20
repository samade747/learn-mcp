import { createRoot } from "react-dom/client";
import { useWidgetResult } from "../shared/useWidgetResult";
import { BarChart } from "../shared/BarChart";
import { DataTable, type DataTableColumn } from "../shared/DataTable";
import { StatusBadge } from "../shared/StatusBadge";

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

function isReportStatus(value: unknown): value is ReportStatus {
  return !!value && typeof value === "object" && "reportId" in value && "status" in value;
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

const STATUS_LABELS: Record<ReportStatus["status"], string> = {
  processing: "Processing",
  awaiting_approval: "Awaiting approval",
  published: "Published",
  refused: "Refused",
  cancelled: "Cancelled",
};

const PRODUCT_COLUMNS: DataTableColumn[] = [
  { key: "productName", label: "Product" },
  { key: "units", label: "Units", align: "right" },
  { key: "revenue", label: "Revenue", align: "right" },
];

const CUSTOMER_COLUMNS: DataTableColumn[] = [
  { key: "customerName", label: "Customer" },
  { key: "revenue", label: "Revenue", align: "right" },
];

function TaskStatus() {
  const { result: report } = useWidgetResult<ReportStatus>("TaskStatus", isReportStatus);

  if (!report) {
    return <p className="empty">Loading report status…</p>;
  }

  const rangeLabel = report.fromYear === report.toYear ? `${report.fromYear}` : `${report.fromYear}–${report.toYear}`;

  return (
    <div className="task-status">
      <div className="head">
        <strong>Sales report {rangeLabel}</strong>
        <StatusBadge status={report.status} label={STATUS_LABELS[report.status]} />
      </div>
      <p className="step">{STEP_LABELS[report.currentStep ?? ""] ?? report.currentStep ?? "Working…"}</p>

      {(report.status === "refused" || report.status === "cancelled") && report.error && <p className="error">{report.error}</p>}

      {report.status === "published" && report.summary && (
        <div className="summary">
          <p className="totals">
            <strong>{report.summary.totalRevenue}</strong> total revenue across <strong>{report.summary.totalOrders}</strong> orders
          </p>

          <p className="section-title">By month</p>
          <BarChart
            rows={report.summary.byMonth.map((m) => ({ label: m.month, value: Number(m.revenue) }))}
            emptyMessage="No monthly data."
          />

          <p className="section-title">Top products</p>
          <DataTable rows={report.summary.byProduct.slice(0, 5)} columns={PRODUCT_COLUMNS} emptyMessage="No products." />

          <p className="section-title">Top customers</p>
          <DataTable rows={report.summary.byCustomer.slice(0, 5)} columns={CUSTOMER_COLUMNS} emptyMessage="No customers." />
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
