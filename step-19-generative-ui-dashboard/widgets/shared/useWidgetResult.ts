import { useState } from "react";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";

/**
 * Every widget's main.tsx repeated the same useApp/useHostStyles/ontoolresult
 * wiring (step 9's original orders-table, sales-chart, order-form and
 * task-status widgets) — factored into one hook so a new widget gets it for
 * free, and so there is exactly one place that decides how a tool result
 * reaches a widget's state. `structuredContent` is already validated against
 * the bound tool's outputSchema (see any widget's own comment on this); a
 * widget passes its own type guard rather than trusting the cast.
 */
export function useWidgetResult<T>(appName: string, isValid: (value: unknown) => value is T) {
  const [result, setResult] = useState<T | null>(null);
  const { app } = useApp({
    appInfo: { name: appName, version: "1.0.0" },
    capabilities: {},
    onAppCreated: (app) => {
      app.ontoolresult = ({ structuredContent }) => {
        setResult(isValid(structuredContent) ? structuredContent : null);
      };
    },
  });
  useHostStyles(app, app?.getHostContext());
  return { app, result };
}
