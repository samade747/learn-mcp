// npm run evals — step 17 prompt 4.
//
// Part 1 (choice-only): reads this server's real tools/list from a live
// staging deployment, sends each prompts.json entry to the Claude API with
// those tool definitions attached, and records which tool (and arguments)
// the model picks — without running anything. This is the cheap, safe part
// that can run on every prompt, write tools included.
//
// Part 2 (live, read-only): for prompts marked readOnly in prompts.json,
// actually calls the tool the model chose against the same staging server
// over MCP, as a freshly signed-up test user (auto-provisioned into its own
// empty company — see src/auth.ts's afterSignUp hook). Write tools are
// never run here; they're exercised in the manual pass instead, where a
// human can watch for widgets and confirmation flows the choice-only eval
// can't see.
import { readFile, writeFile } from "node:fs/promises";
import { getAccessToken, callMcp } from "../evals/oauth-client.mjs";

const STAGING_URL = process.env.STAGING_URL ?? "https://learn-mcp-step-18.aicodeshub.workers.dev";
const CLAUDE_MODEL = "claude-sonnet-5-5";
const ALL_SCOPES = ["sales:read", "orders:write", "reports:write", "events:subscribe", "company:admin", "members:admin", "openid", "profile", "email"];

const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error("ANTHROPIC_API_KEY is required in .dev.vars to run npm run evals.");
  process.exit(1);
}

function mcpToolToClaudeTool(tool) {
  return { name: tool.name, description: tool.description, input_schema: tool.inputSchema };
}

async function askClaude(prompt, persona, tools) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 1024,
      system:
        "You are Stockroom's sales assistant, an MCP server client. You're talking with a " +
        persona +
        ". Use the tools you're given to answer; don't fabricate data. If something was already discussed " +
        "(a report id, an import id), reuse it rather than inventing one. When an action is destructive or costly, " +
        "call the tool anyway — the server itself will ask for confirmation if it needs to.",
      messages: [{ role: "user", content: prompt }],
      tools,
      tool_choice: { type: "auto" },
    }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Claude API error ${res.status}: ${JSON.stringify(body)}`);
  const toolUse = body.content?.find((block) => block.type === "tool_use");
  const text = body.content?.find((block) => block.type === "text")?.text ?? "";
  return { toolName: toolUse?.name ?? null, toolInput: toolUse?.input ?? null, text };
}

// Free-text fields (a search query, in the user's own words) are checked
// for presence, not exact wording — the model will reasonably paraphrase a
// question like "customs duties on large orders" differently each run.
// Enum, id and structural fields (question for answer_business_question,
// productId, email, role, ...) still need an exact match.
function argsLookReasonable(expected, actual, freeTextFields = []) {
  if (!expected) return true;
  if (!actual) return false;
  for (const [key, value] of Object.entries(expected)) {
    if (freeTextFields.includes(key)) {
      if (typeof actual[key] !== "string" || actual[key].trim().length === 0) return false;
      continue;
    }
    if (JSON.stringify(actual[key]) !== JSON.stringify(value)) return false;
  }
  return true;
}

async function main() {
  const prompts = JSON.parse(await readFile(new URL("../evals/prompts.json", import.meta.url), "utf8"));

  console.log(`Getting a staging access token from ${STAGING_URL}...`);
  const token = await getAccessToken(STAGING_URL, ALL_SCOPES);
  const listRes = await callMcp(STAGING_URL, token, { method: "tools/list" });
  const mcpTools = listRes.result?.tools;
  if (!mcpTools) throw new Error(`tools/list failed: ${JSON.stringify(listRes)}`);
  console.log(`Got ${mcpTools.length} tool definitions from the live server.\n`);
  const claudeTools = mcpTools.map(mcpToolToClaudeTool);

  const results = [];
  console.log("--- Part 1: choice-only eval (every prompt, nothing executed) ---");
  for (const p of prompts) {
    const { toolName, toolInput, text } = await askClaude(p.prompt, p.persona, claudeTools);
    const expectedNone = p.expectedBehavior?.noToolCall === true;
    const toolMatch = expectedNone ? toolName === null : toolName === p.expectedTool;
    const argsMatch = expectedNone ? true : argsLookReasonable(p.expectedArgs, toolInput, p.freeTextArgs);
    const pass = toolMatch && argsMatch;
    results.push({ ...p, chosenTool: toolName, chosenArgs: toolInput, choiceText: text, toolMatch, argsMatch, pass });
    console.log(`${p.id} ${pass ? "PASS" : "FAIL"}  expected=${expectedNone ? "(no tool)" : p.expectedTool}  got=${toolName ?? "(no tool)"}`);
  }

  console.log("\n--- Part 2: live run (read-only prompts only, real tool calls) ---");
  for (const r of results) {
    if (!r.readOnly || !r.chosenTool) {
      r.liveResult = "skipped (write tool or no tool chosen)";
      continue;
    }
    try {
      const callRes = await callMcp(STAGING_URL, token, {
        method: "tools/call",
        name: r.chosenTool,
        params: { name: r.chosenTool, arguments: r.chosenArgs ?? {} },
      });
      const isError = callRes.result?.isError === true;
      r.liveResult = isError ? `tool error: ${callRes.result.content?.[0]?.text ?? "unknown"}` : "ok";
      console.log(`${r.id} ${isError ? "TOOL ERROR" : "OK"}  (${r.chosenTool})`);
    } catch (err) {
      r.liveResult = `runner error: ${err instanceof Error ? err.message : String(err)}`;
      console.log(`${r.id} RUNNER ERROR  (${r.chosenTool})`);
    }
  }

  const passCount = results.filter((r) => r.pass).length;
  const lines = [];
  lines.push(`# Step 18 eval results`);
  lines.push("");
  lines.push(`Run against \`${STAGING_URL}\` with \`${CLAUDE_MODEL}\`, ${new Date().toISOString()}.`);
  lines.push("");
  lines.push(`**Choice-only pass rate: ${passCount}/${results.length} (${Math.round((100 * passCount) / results.length)}%).**`);
  lines.push("");
  lines.push("| ID | Persona | Expected tool | Chosen tool | Args OK | Live run |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const r of results) {
    const expected = r.expectedBehavior?.noToolCall ? "(none)" : r.expectedTool;
    lines.push(
      `| ${r.id} | ${r.persona} | \`${expected}\` | ${r.pass ? "✅" : "❌"} \`${r.chosenTool ?? "(none)"}\` | ${r.argsMatch ? "✅" : "❌"} | ${r.liveResult ?? "—"} |`
    );
  }
  lines.push("");
  lines.push("## Failures in detail");
  const failures = results.filter((r) => !r.pass);
  if (failures.length === 0) {
    lines.push("None.");
  } else {
    for (const f of failures) {
      lines.push(`- **${f.id}** (\`${f.prompt}\`): expected \`${f.expectedTool}\`${f.expectedArgs ? ` with ${JSON.stringify(f.expectedArgs)}` : ""}, got \`${f.chosenTool}\` with ${JSON.stringify(f.chosenArgs)}.`);
    }
  }
  const out = lines.join("\n") + "\n";
  await writeFile(new URL("../evals/results.md", import.meta.url), out);
  console.log(`\nWrote evals/results.md (${passCount}/${results.length} passed).`);
}

main().catch((err) => {
  console.error("FATAL", err);
  process.exit(1);
});
