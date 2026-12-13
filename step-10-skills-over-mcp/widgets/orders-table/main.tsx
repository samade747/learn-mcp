import { createRoot } from "react-dom/client";
import { useState } from "react";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";

interface Order {
  orderId: string;
  orderDate: string;
  customerId: number;
  customerName: string;
  total: string;
}

interface ListOrdersResult {
  orders: Order[];
  nextCursor: string | null;
}

function asListOrdersResult(value: unknown): ListOrdersResult | null {
  return value && typeof value === "object" && Array.isArray((value as ListOrdersResult).orders)
    ? (value as ListOrdersResult)
    : null;
}

function OrdersTable() {
  const [result, setResult] = useState<ListOrdersResult | null>(null);
  const { app } = useApp({
    appInfo: { name: "OrdersTable", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (app) => {
      // The tool's `content[].text` is written for non-widget clients and is
      // prose with JSON appended, not parseable JSON on its own. structuredContent
      // is the same data already validated against the tool's outputSchema.
      app.ontoolresult = ({ structuredContent }) => {
        setResult(asListOrdersResult(structuredContent));
      };
    },
  });
  useHostStyles(app, app?.getHostContext());

  if (!result) {
    return <p className="empty">Loading orders…</p>;
  }
  if (result.orders.length === 0) {
    return <p className="empty">No orders match this filter.</p>;
  }

  return (
    <div>
      <table>
        <thead>
          <tr>
            <th>Order</th>
            <th>Date</th>
            <th>Customer</th>
            <th className="num">Total</th>
          </tr>
        </thead>
        <tbody>
          {result.orders.map((o) => (
            <tr key={o.orderId}>
              <td>{o.orderId}</td>
              <td>{o.orderDate}</td>
              <td>{o.customerName}</td>
              <td className="num">{o.total}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {result.nextCursor && <p className="more">More orders are available — ask to see the next page.</p>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
