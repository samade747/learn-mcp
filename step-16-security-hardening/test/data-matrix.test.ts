import { env } from "cloudflare:workers";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { buildServer, type Identity } from "../src/index";
import { withDb, forTenant, type DbEnv } from "../src/db";
import { BUSINESS_QUESTION_IDS, BUSINESS_QUESTIONS, answerBusinessQuestion } from "../src/sales";
import { ALL_SCOPES_AUTH_INFO } from "./test-auth-info";

/**
 * Prompt 6's data matrix: act as one company against every tool, and prove
 * nothing of another company's rows ever comes back — generalized across
 * every read tool, not just the single business-question check in
 * stateless.test.ts.
 */
const testEnv = { ...(env as any), HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL } };
// Altering a policy is schema DDL — only the table owner can do it, not
// app_connector. Used only to plant/remove the bugs below, never for the
// data operations themselves (those run as app_connector, matching what
// the deployed server actually does).
const ownerEnv = { HYPERDRIVE: { connectionString: (env as any).TEST_DATABASE_URL } } as DbEnv;

function callTool(name: string, identity: Identity, args: Record<string, unknown>) {
  const handler = createMcpHandler(() => buildServer(testEnv, identity));
  return handler
    .fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `${name}-${Math.random()}`,
          method: "tools/call",
          params: {
            name,
            arguments: args,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
      { authInfo: ALL_SCOPES_AUTH_INFO }
    )
    .then((res) => res.json<{ result?: { isError?: boolean; structuredContent?: any } }>());
}

const demoCompany: Identity = { userId: "user-demo", orgId: "org-demo-stockroom", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" };
const emptyCompany: Identity = { userId: "user-empty", orgId: "org-empty-for-tests", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" };

describe("data matrix: every read tool, two companies", () => {
  it("describe_schema: the empty company sees zero rows in every table; the demo company doesn't", async () => {
    const empty = await callTool("describe_schema", emptyCompany, {});
    const emptyTables = empty.result!.structuredContent.tables as Array<{ rowCount: number }>;
    expect(emptyTables.every((t) => t.rowCount === 0)).toBe(true);

    const demo = await callTool("describe_schema", demoCompany, {});
    const demoTables = demo.result!.structuredContent.tables as Array<{ rowCount: number }>;
    expect(demoTables.some((t) => t.rowCount > 0)).toBe(true);
  });

  it.each(BUSINESS_QUESTION_IDS)("answer_business_question(%s): empty company gets nothing, demo company does", async (question) => {
    const empty = await callTool("answer_business_question", emptyCompany, { question });
    const emptyRows = empty.result!.structuredContent.rows as Array<Record<string, unknown>>;
    // average_order_value is an aggregate over zero orders: SQL's avg()
    // still returns one row with a null average, not zero rows.
    if (question === "average_order_value") {
      expect(emptyRows).toEqual([{ average_order_value: null }]);
    } else {
      expect(emptyRows).toEqual([]);
    }

    const demo = await callTool("answer_business_question", demoCompany, { question });
    expect((demo.result!.structuredContent.rows as unknown[]).length).toBeGreaterThan(0);
  });

  it("list_orders: empty company gets an empty page, demo company gets orders", async () => {
    const empty = await callTool("list_orders", emptyCompany, {});
    expect(empty.result!.structuredContent.orders).toEqual([]);

    const demo = await callTool("list_orders", demoCompany, {});
    expect((demo.result!.structuredContent.orders as unknown[]).length).toBeGreaterThan(0);
  });

  it.each(["month", "product", "customer"] as const)("get_sales_summary(%s): empty company gets nothing, demo company does", async (groupBy) => {
    const empty = await callTool("get_sales_summary", emptyCompany, { groupBy });
    expect(empty.result!.structuredContent.rows).toEqual([]);

    const demo = await callTool("get_sales_summary", demoCompany, { groupBy });
    expect((demo.result!.structuredContent.rows as unknown[]).length).toBeGreaterThan(0);
  });
});

/**
 * Two bugs the data matrix above must catch, planted and verified here
 * (not left in the schema), then removed. A third bug it CAN'T catch is
 * demonstrated separately below, with the different kind of check that
 * does catch it.
 */
describe("planted bug 1: a WITH CHECK that doesn't check anything", () => {
  it("a cross-tenant write succeeds with the broken policy, and is rejected once fixed", async () => {
    // Break it: WITH CHECK (true) accepts a write for any org_id at all.
    await withDb(ownerEnv, (client) => client.query(`ALTER POLICY tenant_isolation ON customers WITH CHECK (true)`));

    try {
      // Scoped to the empty company, but writing a row claiming to be the
      // demo company's — exactly what WITH CHECK exists to refuse.
      const leaked = await forTenant(testEnv as DbEnv, emptyCompany, (client) =>
        client.query(
          `INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Leaked Customer', 'leaked@example.com', 'Nowhere')`,
          [demoCompany.orgId]
        )
      );
      expect(leaked.rowCount).toBe(1); // the bug: this should never have been allowed

      // Clean up: scoped to the demo company (where the leaked row actually
      // landed), or FORCE RLS hides it from this owner connection too.
      await forTenant(ownerEnv, demoCompany, (client) =>
        client.query(`DELETE FROM customers WHERE email = 'leaked@example.com'`)
      );
    } finally {
      // Fix it: restore the real check.
      await withDb(ownerEnv, (client) =>
        client.query(
          `ALTER POLICY tenant_isolation ON customers WITH CHECK (org_id = current_setting('app.tenant_id', true))`
        )
      );
    }

    // With the real check back, the same cross-tenant write is refused.
    await expect(
      forTenant(testEnv as DbEnv, emptyCompany, (client) =>
        client.query(`INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Should Fail', 'should-fail@example.com', 'Nowhere')`, [
          demoCompany.orgId,
        ])
      )
    ).rejects.toThrow();
  });
});

describe("planted bug 2: a query that skips forTenant entirely", () => {
  it("fails closed (sees nothing, not someone else's rows) rather than leaking", async () => {
    const dbEnv = testEnv as DbEnv;
    // No set_config at all — current_setting('app.tenant_id', true) is
    // null, and org_id = null is never true, so RLS hides every row.
    const rows = await withDb(dbEnv, (client) =>
      answerBusinessQuestion(client, demoCompany.orgId, "best_customers")
    );
    // The matrix catches this: the demo company's own tool call comes back
    // empty, which the "demo company doesn't get zero rows" assertions
    // above would fail on if this were the real (forTenant-using) code path.
    expect(rows).toEqual([]);
  });
});

/**
 * The third bug: a query missing its own org_id filter on a joined table,
 * but run through forTenant so app.tenant_id IS set correctly. RLS still
 * filters every row to the right company — the query "looks" correct to
 * the data matrix (right answer, right company) even though it's one
 * missing join condition away from disaster if RLS were ever misconfigured
 * or bypassed. No data-based test can tell this query apart from a safe
 * one; only reading the query's own text can.
 */
describe("planted bug 3: a query with no org_id filter of its own — undetectable by the data matrix", () => {
  const brokenQuery = `SELECT c.name, round(sum(oi.unit_price * oi.quantity), 2) AS revenue
    FROM order_items oi
    JOIN orders o ON o.order_id = oi.order_id
    JOIN customers c ON c.customer_id = o.customer_id
    WHERE oi.org_id = $1
    GROUP BY c.name
    ORDER BY revenue DESC
    LIMIT 5`;

  it("still returns the right company's own data, because RLS is doing the filtering instead", async () => {
    const dbEnv = testEnv as DbEnv;
    const rows = await forTenant(dbEnv, demoCompany, (client) => client.query(brokenQuery, [demoCompany.orgId]));
    // Looks completely correct — same shape, right company's rows. The
    // data matrix above would pass this query too.
    expect(rows.rows.length).toBeGreaterThan(0);
  });

  it("a static check of the query text catches it, even though the data matrix can't", () => {
    const hasUnfilteredJoin = (sql: string): boolean =>
      sql
        .split("\n")
        .filter((line) => /\bJOIN\b/i.test(line))
        .some((line) => !/org_id/i.test(line));

    // The real queries in BUSINESS_QUESTIONS all filter org_id on every
    // joined table — checked on the already-imported SQL strings, not by
    // reading src/sales.ts off disk (the Workers test runtime's fs doesn't
    // support that the way plain Node's does).
    const allJoinLines = Object.values(BUSINESS_QUESTIONS).flatMap((q) =>
      q.sql.split("\n").filter((line) => /\bJOIN\b/i.test(line))
    );
    expect(allJoinLines.length).toBeGreaterThan(0);
    expect(allJoinLines.some((line) => !/org_id/i.test(line))).toBe(false);

    // The same check flags the broken query above as soon as it's written
    // down — this is what would have caught bug 3 before it shipped.
    expect(hasUnfilteredJoin(brokenQuery)).toBe(true);
  });
});
