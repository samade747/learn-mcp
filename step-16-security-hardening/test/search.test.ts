import { env } from "cloudflare:workers";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer, type Identity } from "../src/index";
import { forTenant, type DbEnv } from "../src/db";
import { ALL_SCOPES_AUTH_INFO } from "./test-auth-info";

/**
 * Prompt 5's search tools (search_sales_policy, find_products) and
 * prompt 6's add_policy_document. Same direct-buildServer() pattern as
 * company-tools.test.ts, with its own two throwaway companies so these
 * tests don't race with any other file's fixtures.
 */
const testEnv = { ...(env as any), HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL } };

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

const orgA = "org-search-a";
const orgB = "org-search-b";

const adminA: Identity = { userId: "user-search-admin-a", orgId: orgA, role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" };
const memberA: Identity = { userId: "user-search-member-a", orgId: orgA, role: "member", tier: "shared", databaseBinding: "HYPERDRIVE" };
const adminB: Identity = { userId: "user-search-admin-b", orgId: orgB, role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" };

beforeAll(async () => {
  await env.AUTH_DB.exec(
    `CREATE TABLE IF NOT EXISTS "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
     CREATE TABLE IF NOT EXISTS "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
     CREATE TABLE IF NOT EXISTS "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);`
  );
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, 'Search Co A', 'search-co-a', ?)`).bind(orgA, now),
    env.AUTH_DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, 'Search Co B', 'search-co-b', ?)`).bind(orgB, now),
    env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-search-admin-a', 'Admin A', 'search-admin-a@example.com', 1, ?, ?)`
    ).bind(now, now),
    env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-search-member-a', 'Member A', 'search-member-a@example.com', 1, ?, ?)`
    ).bind(now, now),
    env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-search-admin-b', 'Admin B', 'search-admin-b@example.com', 1, ?, ?)`
    ).bind(now, now),
    env.AUTH_DB.prepare(`INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-search-admin-a', ?, 'user-search-admin-a', 'admin', ?)`).bind(orgA, now),
    env.AUTH_DB.prepare(`INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-search-member-a', ?, 'user-search-member-a', 'member', ?)`).bind(orgA, now),
    env.AUTH_DB.prepare(`INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-search-admin-b', ?, 'user-search-admin-b', 'admin', ?)`).bind(orgB, now),
  ]);

  // Each company gets one distinguishing policy passage and one product
  // with a distinguishing description, inserted directly (not through
  // add_policy_document) so these isolation tests don't depend on that
  // tool's own correctness.
  for (const [orgId, policyWords, productWords] of [
    [orgA, "zephyr falcon policy alpha unique", "zephyr falcon product alpha unique"],
    [orgB, "crimson otter policy beta unique", "crimson otter product beta unique"],
  ] as const) {
    await forTenant(testEnv as DbEnv, { orgId, databaseBinding: "HYPERDRIVE" }, async (client) => {
      await client.query(`INSERT INTO policy_documents (org_id, document_id, version) VALUES ($1, 'sales-policy', 1) ON CONFLICT DO NOTHING`, [orgId]);
      await client.query(`DELETE FROM policy_passages WHERE org_id = $1 AND document_id = 'sales-policy'`, [orgId]);
      const { embed } = await import("../src/embeddings");
      const embedding = await embed({ AI: {} as Ai, EMBEDDINGS_MODE: "test" }, policyWords);
      await client.query(
        `INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, 'sales-policy', 1, $2, $3)`,
        [orgId, policyWords, `[${embedding.join(",")}]`]
      );

      const productEmbedding = await embed({ AI: {} as Ai, EMBEDDINGS_MODE: "test" }, productWords);
      await client.query(
        `INSERT INTO categories (org_id, name) VALUES ($1, 'Search Test') ON CONFLICT (org_id, name) DO NOTHING`,
        [orgId]
      );
      const { rows } = await client.query(`SELECT category_id FROM categories WHERE org_id = $1 AND name = 'Search Test'`, [orgId]);
      await client.query(
        `INSERT INTO products (org_id, name, price, category_id, description, description_embedding)
         VALUES ($1, $2, 1, $3, $2, $4)
         ON CONFLICT DO NOTHING`,
        [orgId, productWords, rows[0].category_id, `[${productEmbedding.join(",")}]`]
      );
    });
  }
});

afterAll(async () => {
  // These fixtures (and add_policy_document's "returns-policy" below) live
  // on the real dev Neon branch, not a disposable one, so they must be
  // deleted here — left behind, they're exactly the kind of "Search Test"
  // category/product rows a loosely-joined script can later match into a
  // real company by name collision (see db/seed-company.mjs's fix).
  for (const orgId of [orgA, orgB]) {
    await forTenant(testEnv as DbEnv, { orgId, databaseBinding: "HYPERDRIVE" }, async (client) => {
      // One statement per call: a parameterized query uses Postgres's
      // extended protocol, which (unlike the param-less, multi-statement
      // queries elsewhere in this suite) rejects multiple commands at once.
      await client.query(`DELETE FROM policy_passages WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM policy_documents WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM products WHERE org_id = $1`, [orgId]);
      await client.query(`DELETE FROM categories WHERE org_id = $1 AND name = 'Search Test'`, [orgId]);
    });
  }
});

describe("search_sales_policy", () => {
  it("finds the company's own distinguishing passage", async () => {
    const result = await callTool("search_sales_policy", adminA, { question: "zephyr falcon policy alpha unique" });
    const { passages, abstained } = result.result!.structuredContent as { passages: { content: string }[]; abstained: boolean };
    expect(abstained).toBe(false);
    expect(passages.some((p) => p.content.includes("zephyr falcon"))).toBe(true);
  });

  it("never returns another company's passage, even asked in that company's exact words", async () => {
    const result = await callTool("search_sales_policy", adminA, { question: "crimson otter policy beta unique" });
    const { passages } = result.result!.structuredContent as { passages: { content: string }[] };
    expect(passages.every((p) => !p.content.includes("crimson otter"))).toBe(true);
  });

  it("abstains when nothing is close enough", async () => {
    const result = await callTool("search_sales_policy", adminA, { question: "completely unrelated gibberish xyzzyx plugh" });
    const { abstained, passages, message } = result.result!.structuredContent as { abstained: boolean; passages: unknown[]; message?: string };
    expect(abstained).toBe(true);
    expect(passages).toHaveLength(0);
    expect(message).toBeTruthy();
  });
});

describe("find_products", () => {
  it("finds the company's own product by meaning, never another company's", async () => {
    const result = await callTool("find_products", adminA, { query: "zephyr falcon product alpha unique" });
    const { products } = result.result!.structuredContent as { products: { description: string }[] };
    expect(products.some((p) => p.description.includes("zephyr falcon"))).toBe(true);
    expect(products.every((p) => !p.description.includes("crimson otter"))).toBe(true);
  });
});

describe("add_policy_document", () => {
  it("a member cannot add a policy document", async () => {
    const result = await callTool("add_policy_document", memberA, { documentId: "member-attempt", text: "1. Rule." });
    expect(result.result!.isError).toBe(true);
  });

  it("an admin replaces a document, and the new passage is immediately searchable", async () => {
    const added = await callTool("add_policy_document", adminB, {
      documentId: "returns-policy",
      text: "1. Returns need a receipt.\n2. Opened items need manager approval.",
    });
    expect(added.result!.isError).toBeFalsy();
    const { version, passages } = added.result!.structuredContent as { version: number; passages: number };
    expect(passages).toBe(2);

    const found = await callTool("search_sales_policy", adminB, { question: "opened items need manager approval" });
    const { passages: results } = found.result!.structuredContent as { passages: { content: string; document: string }[] };
    expect(results.some((p) => p.document === "returns-policy" && p.content.includes("manager approval"))).toBe(true);

    // Replacing again bumps the version and removes the old passages.
    const replaced = await callTool("add_policy_document", adminB, { documentId: "returns-policy", text: "1. A single new rule." });
    const { version: version2 } = replaced.result!.structuredContent as { version: number };
    expect(version2).toBe(version + 1);
  });
});
