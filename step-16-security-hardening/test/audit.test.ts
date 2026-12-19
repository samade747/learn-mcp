import { describe, expect, it, vi } from "vitest";
import { logAudit } from "../src/audit";

/**
 * Prompt 6's audit log: proves the one thing that matters about a log line
 * nobody reads back programmatically — its shape, and that it never grows
 * a field beyond who/what/when/result.
 */
describe("logAudit", () => {
  it("writes one JSON line with exactly orgId, userId, tool, at and result", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      logAudit("org-1", "user-1", "create_order", "ok");
      expect(spy).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(spy.mock.calls[0]![0] as string);
      expect(parsed.audit).toMatchObject({ orgId: "org-1", userId: "user-1", tool: "create_order", result: "ok" });
      expect(Object.keys(parsed.audit).sort()).toEqual(["at", "orgId", "result", "tool", "userId"]);
      expect(new Date(parsed.audit.at).toISOString()).toBe(parsed.audit.at);
    } finally {
      spy.mockRestore();
    }
  });

  it("result is only ever \"ok\" or \"error\" — never a free-text reason that could carry data", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      logAudit("org-1", "user-1", "remove_member", "error");
      const parsed = JSON.parse(spy.mock.calls[0]![0] as string);
      expect(["ok", "error"]).toContain(parsed.audit.result);
    } finally {
      spy.mockRestore();
    }
  });
});
