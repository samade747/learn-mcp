import { describe, expect, it, vi, afterEach } from "vitest";
import { fetchClientMetadataResource } from "../src/cimd-fetch";

// cimd() trusts this transport to be the only thing standing between a
// client_id URL and an attacker-controlled redirect target, so every
// redirect status it can plausibly see gets its own case here (book
// lesson 18's "an MCP server's auth boundary is only as strong as its
// weakest fetch").
describe("fetchClientMetadataResource", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const redirectStatuses = [301, 302, 303, 307, 308];

  for (const status of redirectStatuses) {
    it(`refuses a ${status} redirect`, async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(null, { status }))
      );
      await expect(fetchClientMetadataResource("https://example.com/client.json")).rejects.toThrow(
        /Refusing redirect/
      );
    });
  }

  it("lets a 304 Not Modified through unchanged", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 304 }))
    );
    const response = await fetchClientMetadataResource("https://example.com/client.json");
    expect(response.status).toBe(304);
  });

  it("passes a normal 200 response through unchanged", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("{}", { status: 200 }))
    );
    const response = await fetchClientMetadataResource("https://example.com/client.json");
    expect(response.status).toBe(200);
  });

  it("always calls fetch with redirect: manual, even if the caller passed something else", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await fetchClientMetadataResource("https://example.com/client.json", { redirect: "follow" });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://example.com/client.json",
      expect.objectContaining({ redirect: "manual" })
    );
  });
});
