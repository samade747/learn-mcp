export interface BarChartRow {
  label: string;
  value: number;
}

/** A simple horizontal bar chart, shared by the Sales Chart widget and the
 * monthly-breakdown section of Task Status, so the two render identically
 * rather than drifting apart. */
export function BarChart({ rows, emptyMessage }: { rows: BarChartRow[]; emptyMessage: string }) {
  if (rows.length === 0) {
    return <p className="empty">{emptyMessage}</p>;
  }
  const max = Math.max(...rows.map((r) => r.value));
  return (
    <div className="chart">
      {rows.map((r, i) => {
        const pct = max > 0 ? (r.value / max) * 100 : 0;
        return (
          <div className="row" key={i}>
            <span className="label">{r.label}</span>
            <div className="track">
              <div className="bar" style={{ width: `${pct}%` }} />
            </div>
            <span className="value">{r.value.toFixed(2)}</span>
          </div>
        );
      })}
    </div>
  );
}
