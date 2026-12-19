import { describe, expect, it, vi } from "vitest";
import { classifyError, logAudit } from "../src/audit";

/**
 * Prompt 6's audit log, extended by prompt 5 with timing and a coarse error
 * type: proves the shape of a log line nobody reads back programmatically,
 * and that it never grows a field beyond who/what/when/how-long/result.
 */
describe("logAudit", () => {
  it("writes one JSON line with exactly orgId, userId, tool, at, durationMs and result on success", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      logAudit("org-1", "user-1", "create_order", 12.7, "ok");
      expect(spy).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(spy.mock.calls[0]![0] as string);
      expect(parsed.audit).toMatchObject({ orgId: "org-1", userId: "user-1", tool: "create_order", result: "ok", durationMs: 13 });
      expect(Object.keys(parsed.audit).sort()).toEqual(["at", "durationMs", "orgId", "result", "tool", "userId"]);
      expect(new Date(parsed.audit.at).toISOString()).toBe(parsed.audit.at);
    } finally {
      spy.mockRestore();
    }
  });

  it("adds errorType only on failure, and result is only ever \"ok\" or \"error\" — never a free-text reason that could carry data", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      logAudit("org-1", "user-1", "remove_member", 5, "error", "forbidden");
      const parsed = JSON.parse(spy.mock.calls[0]![0] as string);
      expect(["ok", "error"]).toContain(parsed.audit.result);
      expect(parsed.audit.errorType).toBe("forbidden");
      expect(Object.keys(parsed.audit).sort()).toEqual(["at", "durationMs", "errorType", "orgId", "result", "tool", "userId"]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("classifyError", () => {
  it("reads the leading HTTP-style code off a tool's own error text", () => {
    expect(classifyError(undefined, "403: only company admins can remove members.")).toBe("forbidden");
    expect(classifyError(undefined, "429: rate limit exceeded (60 read calls per minute per user). Try again in 12s.")).toBe("rate_limited");
    expect(classifyError(undefined, "400: toYear must be on or after fromYear.")).toBe("invalid_input");
  });

  it("recognizes a confirmation prompt distinctly from an ordinary tool error", () => {
    expect(classifyError(undefined, 'This will permanently discard your draft order. Type CLEAR to confirm.')).toBe("confirmation_required");
  });

  it("falls back to the thrown error's own name, never its message", () => {
    expect(classifyError(new TypeError("some message with a possible secret in it"))).toBe("TypeError");
    expect(classifyError("not an Error instance")).toBe("unknown_error");
  });
});
