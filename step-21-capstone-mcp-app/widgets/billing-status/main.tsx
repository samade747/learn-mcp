import { createRoot } from "react-dom/client";
import { useWidgetResult } from "../shared/useWidgetResult";
import { KpiCard } from "../shared/KpiCard";

interface PlanUsage {
  plan: string;
  status: string;
  usedThisMonth: number;
  limit: number;
  month: string;
}

function isPlanUsage(value: unknown): value is PlanUsage {
  return !!value && typeof value === "object" && "plan" in value && "limit" in value;
}

// Book lesson 20.15: this widget shows plan and usage only -- no checkout
// button, no upgrade link rendered inside the iframe. An upgrade happens
// through the upgrade_plan tool's own URL-mode elicitation, never from a
// click inside this UI.
function PlanUsage() {
  const { result } = useWidgetResult<PlanUsage>("PlanUsage", isPlanUsage);

  if (!result) {
    return <p className="empty">Loading plan…</p>;
  }

  const ratio = result.limit > 0 ? result.usedThisMonth / result.limit : 0;
  const tone = ratio >= 1 ? "danger" : ratio >= 0.8 ? "warning" : "default";

  return (
    <div className="kpi-row">
      <KpiCard label="Plan" value={result.plan} hint={result.status !== "active" ? result.status : undefined} />
      <KpiCard
        label={`Usage — ${result.month}`}
        value={`${result.usedThisMonth} / ${result.limit}`}
        hint="tool calls this month"
        tone={tone}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PlanUsage />);
