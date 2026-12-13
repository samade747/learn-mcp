import { createRoot } from "react-dom/client";
import { useState, type ChangeEvent } from "react";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";

interface Customer {
  customerId: number;
  name: string;
}

interface Product {
  productId: number;
  name: string;
  price: string;
}

interface FormOptionsResult {
  customers: Customer[];
  products: Product[];
}

interface LineItem {
  productId: number | "";
  quantity: number;
}

function asFormOptionsResult(value: unknown): FormOptionsResult | null {
  const v = value as FormOptionsResult;
  return v && typeof v === "object" && Array.isArray(v.customers) && Array.isArray(v.products) ? v : null;
}

function OrderForm() {
  const [options, setOptions] = useState<FormOptionsResult | null>(null);
  const [customerId, setCustomerId] = useState<number | "">("");
  const [items, setItems] = useState<LineItem[]>([{ productId: "", quantity: 1 }]);
  const [status, setStatus] = useState<"idle" | "submitting" | "error">("idle");
  const [errorMessage, setErrorMessage] = useState("");

  const { app } = useApp({
    appInfo: { name: "OrderForm", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (app) => {
      // See OrdersTable's main.tsx: use structuredContent, already validated
      // against new_order_form's outputSchema, not the prose content[].text.
      app.ontoolresult = ({ structuredContent }) => {
        setOptions(asFormOptionsResult(structuredContent));
      };
    },
  });
  useHostStyles(app, app?.getHostContext());

  if (!options) {
    return <p className="empty">Loading customers and products…</p>;
  }

  function updateItem(index: number, patch: Partial<LineItem>) {
    setItems((prev) => prev.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  }

  function addItem() {
    setItems((prev) => [...prev, { productId: "", quantity: 1 }]);
  }

  function removeItem(index: number) {
    setItems((prev) => prev.filter((_, i) => i !== index));
  }

  async function submit() {
    if (!app || customerId === "") return;
    const validItems = items.filter((item) => item.productId !== "" && item.quantity > 0);
    if (validItems.length === 0) {
      setStatus("error");
      setErrorMessage("Add at least one product and quantity.");
      return;
    }
    setStatus("submitting");
    const result = await app.callServerTool({
      name: "create_order",
      arguments: { customerId, items: validItems.map((item) => ({ productId: item.productId, quantity: item.quantity })) },
    });
    if (result.isError) {
      setStatus("error");
      const text = result.content.find((c): c is { type: "text"; text: string } => c.type === "text")?.text;
      setErrorMessage(text ?? "Could not create the order.");
      return;
    }
    setStatus("idle");
    const text = result.content.find((c): c is { type: "text"; text: string } => c.type === "text")?.text;
    await app.sendMessage({ role: "user", content: [{ type: "text", text: text ?? "Order created." }] });
  }

  return (
    <div className="form">
      <label>
        Customer
        <select
          value={customerId}
          onChange={(e: ChangeEvent<HTMLSelectElement>) =>
            setCustomerId(e.target.value ? Number(e.target.value) : "")
          }
        >
          <option value="">Choose a customer…</option>
          {options.customers.map((c) => (
            <option key={c.customerId} value={c.customerId}>
              {c.name}
            </option>
          ))}
        </select>
      </label>

      {items.map((item, i) => (
        <div className="line-item" key={i}>
          <select
            value={item.productId}
            onChange={(e: ChangeEvent<HTMLSelectElement>) =>
              updateItem(i, { productId: e.target.value ? Number(e.target.value) : "" })
            }
          >
            <option value="">Choose a product…</option>
            {options.products.map((p) => (
              <option key={p.productId} value={p.productId}>
                {p.name} ({p.price})
              </option>
            ))}
          </select>
          <input
            type="number"
            min={1}
            value={item.quantity}
            onChange={(e: ChangeEvent<HTMLInputElement>) =>
              updateItem(i, { quantity: Math.max(1, Number(e.target.value)) })
            }
          />
          {items.length > 1 && (
            <button type="button" className="remove" onClick={() => removeItem(i)}>
              ×
            </button>
          )}
        </div>
      ))}
      <button type="button" className="secondary" onClick={addItem}>
        + Add product
      </button>

      {status === "error" && <p className="error">{errorMessage}</p>}

      <button type="button" disabled={customerId === "" || status === "submitting"} onClick={submit}>
        {status === "submitting" ? "Creating order…" : "Create order"}
      </button>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
