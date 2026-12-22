import { createRoot } from "react-dom/client";
import { useState, type ChangeEvent } from "react";
import { useWidgetResult } from "../shared/useWidgetResult";

interface Supplier {
  supplierId: number;
  name: string;
}

interface Product {
  productId: number;
  sku: string;
  name: string;
}

interface FormOptionsResult {
  suppliers: Supplier[];
  products: Product[];
}

interface LineItem {
  productId: number | "";
  quantity: number;
}

function isFormOptionsResult(value: unknown): value is FormOptionsResult {
  const v = value as FormOptionsResult;
  return !!v && typeof v === "object" && Array.isArray(v.suppliers) && Array.isArray(v.products);
}

function PoForm() {
  const [supplierId, setSupplierId] = useState<number | "">("");
  const [items, setItems] = useState<LineItem[]>([{ productId: "", quantity: 1 }]);
  const [status, setStatus] = useState<"idle" | "submitting" | "error">("idle");
  const [errorMessage, setErrorMessage] = useState("");

  const { app, result: options } = useWidgetResult<FormOptionsResult>("PoForm", isFormOptionsResult);

  if (!options) {
    return <p className="empty">Loading suppliers and products…</p>;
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
    if (!app || supplierId === "") return;
    const validItems = items.filter((item) => item.productId !== "" && item.quantity > 0);
    if (validItems.length === 0) {
      setStatus("error");
      setErrorMessage("Add at least one product and quantity.");
      return;
    }
    setStatus("submitting");
    // Builds the draft one line at a time, then submits it — the same
    // add_to_draft/submit_draft tools the model itself calls, so this form
    // and a plain chat request go through the exact same validation.
    for (const item of validItems) {
      const added = await app.callServerTool({
        name: "add_to_draft",
        arguments: { productId: item.productId, quantity: item.quantity, supplierId },
      });
      if (added.isError) {
        setStatus("error");
        const text = added.content.find((c): c is { type: "text"; text: string } => c.type === "text")?.text;
        setErrorMessage(text ?? "Could not add to the draft.");
        return;
      }
    }
    const result = await app.callServerTool({ name: "submit_draft", arguments: {} });
    if (result.isError) {
      setStatus("error");
      const text = result.content.find((c): c is { type: "text"; text: string } => c.type === "text")?.text;
      setErrorMessage(text ?? "Could not submit the purchase order.");
      return;
    }
    setStatus("idle");
    const text = result.content.find((c): c is { type: "text"; text: string } => c.type === "text")?.text;
    await app.sendMessage({ role: "user", content: [{ type: "text", text: text ?? "Purchase order submitted." }] });
  }

  return (
    <div className="form">
      <label>
        Supplier
        <select value={supplierId} onChange={(e: ChangeEvent<HTMLSelectElement>) => setSupplierId(e.target.value ? Number(e.target.value) : "")}>
          <option value="">Choose a supplier…</option>
          {options.suppliers.map((s) => (
            <option key={s.supplierId} value={s.supplierId}>
              {s.name}
            </option>
          ))}
        </select>
      </label>

      {items.map((item, i) => (
        <div className="line-item" key={i}>
          <select value={item.productId} onChange={(e: ChangeEvent<HTMLSelectElement>) => updateItem(i, { productId: e.target.value ? Number(e.target.value) : "" })}>
            <option value="">Choose a product…</option>
            {options.products.map((p) => (
              <option key={p.productId} value={p.productId}>
                {p.sku} — {p.name}
              </option>
            ))}
          </select>
          <input
            type="number"
            min={1}
            value={item.quantity}
            onChange={(e: ChangeEvent<HTMLInputElement>) => updateItem(i, { quantity: Math.max(1, Number(e.target.value)) })}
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

      <button type="button" disabled={supplierId === "" || status === "submitting"} onClick={submit}>
        {status === "submitting" ? "Submitting…" : "Submit purchase order"}
      </button>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PoForm />);
