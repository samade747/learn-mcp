import { env } from "cloudflare:workers";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import { buildServer, type Identity } from "../src/index";

/**
 * These tests call buildServer() directly with a chosen Identity, instead of
 * going through the full HTTP + OAuth stack: they're proving our own
 * authorization logic (per-user KV scoping, the admin-only role check), not
 * Better Auth's OAuth protocol, which is exercised by hand in each client
 * (see step 7: "Connecting and signing in from Claude and ChatGPT").
 */
function callTool(identity: Identity, name: string, args: Record<string, unknown>) {
  const handler = createMcpHandler(() => buildServer(env as any, identity));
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
      })
    )
    .then((res) => res.json<{ result?: { isError?: boolean; structuredContent?: any } }>());
}

const alice: Identity = { userId: "user-alice", orgId: "org-a", role: "admin" };
const bob: Identity = { userId: "user-bob", orgId: "org-b", role: "admin" };
const member: Identity = { userId: "user-member", orgId: "org-a", role: "member" };

describe("create_note", () => {
  it("answers 20 concurrent calls each with their own title and a unique id", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Note-${i}`);
    const results = await Promise.all(titles.map((title) => callTool(alice, "create_note", { title, body: `Body for ${title}` })));

    results.forEach((result, i) => {
      expect(result.result!.structuredContent.title).toBe(titles[i]);
    });

    const ids = results.map((r) => r.result!.structuredContent.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("tenant isolation", () => {
  it("one user can't read another user's note", async () => {
    const created = await callTool(alice, "create_note", { title: "Alice's secret", body: "Only Alice should see this." });
    const noteId = created.result!.structuredContent.id as string;

    const bobsView = await callTool(bob, "get_note", { id: noteId });
    expect(bobsView.result!.isError).toBe(true);

    const alicesView = await callTool(alice, "get_note", { id: noteId });
    expect(alicesView.result!.isError).toBeFalsy();
    expect(alicesView.result!.structuredContent.title).toBe("Alice's secret");
  });

  it("one user's list_notes never includes another user's notes", async () => {
    await callTool(alice, "create_note", { title: "Alice only", body: "x" });
    const bobsList = await callTool(bob, "list_notes", {});
    const titles = (bobsList.result!.structuredContent.notes as Array<{ title: string }>).map((n) => n.title);
    expect(titles).not.toContain("Alice only");
  });
});

describe("list_company_members", () => {
  beforeAll(async () => {
    // The test runtime's D1 binding starts empty — it doesn't share state
    // with `wrangler d1 migrations apply --local`'s on-disk database, and
    // there's no migrations hook in this vitest plugin yet, so we create
    // just the tables this test touches, matching migrations/0001 exactly.
    await env.AUTH_DB.exec(
      `CREATE TABLE IF NOT EXISTS "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
       CREATE TABLE IF NOT EXISTS "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
       CREATE TABLE IF NOT EXISTS "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);`
    );

    const now = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org-a', 'Org A', 'org-a', ?)`
      ).bind(now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-alice', 'Alice', 'alice@example.com', 1, ?, ?)`
      ).bind(now, now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-member', 'Mel', 'mel@example.com', 1, ?, ?)`
      ).bind(now, now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-alice', 'org-a', 'user-alice', 'admin', ?)`
      ).bind(now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-member', 'org-a', 'user-member', 'member', ?)`
      ).bind(now),
    ]);
  });

  it("a member gets a 403-style error instead of the member list", async () => {
    const result = await callTool(member, "list_company_members", {});
    expect(result.result!.isError).toBe(true);
  });

  it("an admin sees every member of their company", async () => {
    const result = await callTool(alice, "list_company_members", {});
    expect(result.result!.isError).toBeFalsy();
    const userIds = (result.result!.structuredContent.members as Array<{ userId: string }>).map((m) => m.userId);
    expect(userIds).toEqual(expect.arrayContaining(["user-alice", "user-member"]));
  });
});
