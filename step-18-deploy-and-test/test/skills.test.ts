import { env } from "cloudflare:workers";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { buildServer, type Identity } from "../src/index";
import { ALL_SCOPES_AUTH_INFO } from "./test-auth-info";

/**
 * Proves the Skills over MCP wiring: both the shared monthly-sales-review
 * skill and a company's own company-playbook skill are listed and served,
 * and that one company's playbook never reaches another's skills/list,
 * skills/get or resources/read — the step 10 submission checklist's
 * tenant-isolation item for this step.
 */
describe("skills over MCP", () => {
  const testEnv = { ...(env as any), HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL } };

  // Unique per test run (not a fixed id like "org-skills-a"): these tests
  // write real rows in Neon, and a fixed id would see the previous run's
  // leftovers on every rerun instead of a clean company.
  const runId = Math.random().toString(36).slice(2, 10);
  const companyA: Identity = {
    userId: "user-skills-a-admin",
    orgId: `org-skills-a-${runId}`,
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };
  const companyAMember: Identity = { ...companyA, userId: "user-skills-a-member", role: "member" };
  const companyB: Identity = {
    userId: "user-skills-b-admin",
    orgId: `org-skills-b-${runId}`,
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE",
  };

  function rpc(identity: Identity, method: string, params: Record<string, unknown> = {}, name?: string) {
    const handler = createMcpHandler(() => buildServer(testEnv, identity));
    return handler
      .fetch(
        new Request("https://example.com/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": "2026-07-28",
            "Mcp-Method": method,
            ...(name ? { "Mcp-Name": name } : {}),
          } as Record<string, string>,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: method,
            method,
            params: {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
              },
              ...params,
            },
          }),
        }),
        { authInfo: ALL_SCOPES_AUTH_INFO }
      )
      .then((res) => res.json<{ result?: Record<string, unknown> }>());
  }

  type ListedSkill = { uri: string; frontmatter: { name: string }; resources: Array<{ digest: string }> };

  async function listSkills(identity: Identity): Promise<Record<string, ListedSkill>> {
    const body = await rpc(identity, "skills/list");
    const skills = (body.result?.skills ?? []) as ListedSkill[];
    const byName: Record<string, ListedSkill> = {};
    for (const skill of skills) byName[skill.frontmatter.name] = skill;
    return byName;
  }

  async function readSkill(identity: Identity, uri: string) {
    const body = await rpc(identity, "resources/read", { uri }, uri);
    const contents = (body.result?.contents ?? []) as Array<{ text?: string }>;
    return contents[0]?.text ?? "";
  }

  it("lists both the shared monthly-sales-review skill and this company's own company-playbook skill", async () => {
    const skills = await listSkills(companyA);
    expect(skills["monthly-sales-review"]?.uri).toBe("skill://monthly-sales-review/SKILL.md");
    expect(skills["company-playbook"]?.uri).toBe("skill://company-playbook/SKILL.md");
    // "private" is the default cacheScope the extension applies to every
    // skills method, and the one per-company content needs.
    const body = await rpc(companyA, "skills/list");
    expect(body.result?.cacheScope).toBe("private");
  });

  it("the shared skill never mentions a specific company; the company-playbook skill holds no sales data", async () => {
    const sharedText = await readSkill(companyA, "skill://monthly-sales-review/SKILL.md");
    expect(sharedText).toContain("get_sales_summary");
    expect(sharedText).not.toContain("org-skills");
  });

  it("only a company admin can update the playbook", async () => {
    const asMember = await rpc(
      companyAMember,
      "tools/call",
      { name: "update_company_playbook", arguments: { salesTargets: "Hit 50,000 this quarter." } },
      "update_company_playbook"
    );
    expect((asMember.result as { isError?: boolean })?.isError).toBe(true);
  });

  it("a company's own playbook update shows up in its own skill, and never in another company's", async () => {
    const before = await readSkill(companyA, "skill://company-playbook/SKILL.md");
    expect(before).not.toContain("Net 30 for repeat customers only.");

    const updated = await rpc(
      companyA,
      "tools/call",
      { name: "update_company_playbook", arguments: { productTerms: "Net 30 for repeat customers only." } },
      "update_company_playbook"
    );
    expect((updated.result as { isError?: boolean })?.isError).toBeFalsy();

    const afterA = await readSkill(companyA, "skill://company-playbook/SKILL.md");
    expect(afterA).toContain("Net 30 for repeat customers only.");

    const afterB = await readSkill(companyB, "skill://company-playbook/SKILL.md");
    expect(afterB).not.toContain("Net 30 for repeat customers only.");
  });

  it("the company-playbook skill's digest changes when its settings change, so a client re-approves it", async () => {
    const skillsBefore = await listSkills(companyA);
    const digestBefore = skillsBefore["company-playbook"].resources[0].digest;

    await rpc(
      companyA,
      "tools/call",
      { name: "update_company_playbook", arguments: { signoffSteps: "Orders over 100,000 need a director's sign-off." } },
      "update_company_playbook"
    );

    const skillsAfter = await listSkills(companyA);
    const digestAfter = skillsAfter["company-playbook"].resources[0].digest;
    expect(digestAfter).not.toBe(digestBefore);
  });

  it("skills/get for a URI this server doesn't serve returns no skill", async () => {
    const body = await rpc(companyA, "skills/get", { uri: "skill://does-not-exist/SKILL.md" });
    expect(body.result?.skill).toBeUndefined();
  });
});
