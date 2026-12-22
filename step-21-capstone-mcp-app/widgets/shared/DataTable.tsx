export interface DataTableColumn {
  key: string;
  label?: string;
  align?: "left" | "right";
}

function titleCase(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/^./, (c) => c.toUpperCase());
}

/**
 * A generic table for any tool whose rows are plain objects (answer_business_question,
 * list_company_members, and list_orders' own OrderSummary shape) — this is
 * one of the "fixed, approved parts" the model chooses among (book lesson
 * 20.10), not a renderer for arbitrary HTML. Columns are inferred from the
 * first row's keys unless the caller supplies its own labels/order/alignment.
 * Every cell goes through JSX text interpolation (`{...}`), never
 * dangerouslySetInnerHTML, so an untrusted string value (a customer name, a
 * policy snippet) can never execute as markup (book lesson 20.7) — it just
 * renders as inert text, even if it reads like an instruction.
 */
export function DataTable({
  rows,
  columns,
  emptyMessage,
}: {
  rows: Record<string, unknown>[];
  columns?: DataTableColumn[];
  emptyMessage: string;
}) {
  if (rows.length === 0) {
    return <p className="empty">{emptyMessage}</p>;
  }
  const cols: DataTableColumn[] = columns ?? Object.keys(rows[0]).map((key) => ({ key }));

  return (
    <table>
      <thead>
        <tr>
          {cols.map((c) => (
            <th key={c.key} className={c.align === "right" ? "num" : undefined}>
              {c.label ?? titleCase(c.key)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) => (
          <tr key={i}>
            {cols.map((c) => (
              <td key={c.key} className={c.align === "right" ? "num" : undefined}>
                {row[c.key] === null || row[c.key] === undefined ? "" : String(row[c.key])}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
