// Bundles each widgets/<name>/main.tsx (React + @modelcontextprotocol/ext-apps,
// all pulled in by esbuild at build time) into one self-contained dist/widgets/<name>.html
// the Worker serves as a ui:// resource. No runtime network fetch happens
// inside the iframe — everything the widget needs is already inlined here,
// which is what keeps it inside the sandbox's CSP (references/iframe-sandbox.md
// in the build-mcp-app skill).
import { build } from "esbuild";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT_DIR = path.join(ROOT, "dist", "widgets");

const WIDGETS = [
  { name: "orders-table", title: "Orders Table" },
  { name: "sales-chart", title: "Sales Chart" },
  { name: "order-form", title: "Order Form" },
  { name: "task-status", title: "Task Status" },
  { name: "kpi-row", title: "Kpi Row" },
  { name: "billing-status", title: "Billing Status" },
];

// Shared across all three widgets: small, host-theme-aware, no external
// fonts or images (payload-budgeting.md) — `color-scheme: light dark` plus
// useHostStyles (widgets/*/main.tsx) handles the rest.
const SHARED_CSS = `
  :root { color-scheme: light dark; }
  body { font: 13px/1.4 system-ui, sans-serif; margin: 0; padding: 12px; }
  .empty { color: #767676; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid rgba(127,127,127,0.25); }
  .num { text-align: right; }
  .more { color: #767676; margin-top: 8px; }
  .chart .row { display: flex; align-items: center; gap: 8px; margin: 6px 0; }
  .chart .label { width: 90px; flex-shrink: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chart .track { flex: 1; background: rgba(127,127,127,0.2); border-radius: 3px; overflow: hidden; }
  .chart .bar { height: 10px; background: #4f7cff; }
  .chart .value { width: 70px; text-align: right; flex-shrink: 0; }
  .form label { display: block; margin-bottom: 10px; }
  .form select, .form input[type="number"] { width: 100%; padding: 6px; margin-top: 4px; box-sizing: border-box; }
  .line-item { display: flex; gap: 6px; align-items: center; margin-bottom: 6px; }
  .line-item select { flex: 1; }
  .line-item input { width: 60px; }
  .remove { flex-shrink: 0; background: none; border: none; cursor: pointer; font-size: 16px; color: #767676; }
  button[type="button"]:not(.remove) { padding: 6px 12px; margin-top: 6px; cursor: pointer; }
  .secondary { background: none; border: 1px solid rgba(127,127,127,0.4); border-radius: 4px; }
  .error { color: #d14343; }
  .task-status .head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px; }
  .task-status .step { color: #767676; margin: 0 0 10px; }
  .task-status .section-title { font-weight: 600; margin: 14px 0 4px; }
  .task-status .totals { margin: 4px 0 10px; }
  .badge { font-size: 11px; padding: 2px 8px; border-radius: 10px; }
  .badge-processing { background: rgba(79,124,255,0.18); color: #4f7cff; }
  .badge-awaiting_approval { background: rgba(230,160,30,0.18); color: #c47f00; }
  .badge-published { background: rgba(40,170,90,0.18); color: #1e8a4c; }
  .badge-refused, .badge-cancelled { background: rgba(209,67,67,0.18); color: #d14343; }
  .kpi-row { display: flex; flex-wrap: wrap; gap: 10px; }
  .kpi-card { flex: 1 1 120px; border: 1px solid rgba(127,127,127,0.25); border-radius: 8px; padding: 10px 12px; display: flex; flex-direction: column; gap: 2px; }
  .kpi-label { font-size: 11px; color: #767676; }
  .kpi-value { font-size: 20px; font-weight: 600; }
  .kpi-hint { font-size: 11px; color: #767676; }
  .kpi-danger { border-color: rgba(209,67,67,0.5); }
  .kpi-danger .kpi-value { color: #d14343; }
  .kpi-warning { border-color: rgba(230,160,30,0.5); }
  .kpi-warning .kpi-value { color: #c47f00; }
`;

function htmlShell(title, js) {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>${SHARED_CSS}</style>
</head>
<body>
<div id="root"></div>
<script type="module">
${js}
</script>
</body>
</html>`;
}

// zod/v4's classic entrypoint does `export * as locales from "../locales/index.js"`
// (zod/v4/classic/external.js) — a namespace re-export esbuild can't tree-shake
// away. @modelcontextprotocol/client pulls that classic entrypoint in for its
// JSON-RPC message schemas, so every widget silently carries all ~64 of zod's
// i18n error-message locale files (~260KB) even though nothing in the widget
// runtime ever reads `z.locales`. Stub that one module out — it's dead weight,
// not a real dependency of anything our widgets call.
const stubZodLocales = {
  name: "stub-zod-locales",
  setup(b) {
    // args.path here is the raw import specifier ("../locales/index.js"),
    // relative to whichever zod file imports it (zod/v4/classic/external.js
    // AND zod/v4/core/index.js both do) — not a resolved filesystem path —
    // so match it together with the importer, not path alone. This only
    // stubs the "index.js" barrel (all ~64 locales); "../locales/en.js",
    // the one default locale zod/v4/classic/schemas.js actually uses, is
    // untouched.
    b.onResolve({ filter: /locales[\\/]index\.js$/ }, (args) => {
      if (!/[\\/]zod[\\/]/.test(args.importer)) return undefined;
      return { path: args.path, namespace: "stub-zod-locales" };
    });
    b.onLoad({ filter: /.*/, namespace: "stub-zod-locales" }, () => ({ contents: "", loader: "js" }));
  },
};

async function buildWidget({ name, title }) {
  const entry = path.join(ROOT, "widgets", name, "main.tsx");
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    jsx: "automatic",
    target: "es2022",
    minify: true,
    logLevel: "silent",
    plugins: [stubZodLocales],
    // Without this, React ships its development build (warnings, prop
    // checks, the dev-only scheduler) inside every widget, roughly tripling
    // the bundle. esbuild's minifier then dead-code-eliminates every branch
    // this define makes unreachable.
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const js = result.outputFiles[0].text;
  const html = htmlShell(title, js);
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(path.join(OUT_DIR, `${name}.html`), html);
  console.log(`built dist/widgets/${name}.html (${(html.length / 1024).toFixed(1)} KB)`);
}

async function main() {
  for (const widget of WIDGETS) {
    await buildWidget(widget);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
