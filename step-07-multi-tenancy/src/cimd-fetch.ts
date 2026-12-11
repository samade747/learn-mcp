/**
 * The transport the cimd() plugin uses to fetch a Client ID Metadata
 * Document (and discovery-owned resources such as jwks_uri). Better Auth's
 * own types say this MUST refuse redirects, because a 30x response could
 * point the authorization server at an attacker-controlled document.
 * `redirect: "manual"` stops the platform `fetch()` from following one
 * automatically, so we can inspect and reject it ourselves. A 304 Not
 * Modified is let through unchanged, because cimd() revalidates a cached
 * document with `If-None-Match` and expects 304 to mean "use the cache".
 *
 * cimd()'s own `validateClientIdUrl` already rejects RFC 6890 special-use
 * hostnames (loopback, private, link-local, cloud-metadata FQDNs) before
 * this function is ever called, so this transport only has to handle the
 * one thing that check can't: a 30x response pointing somewhere else
 * entirely. One real gap remains, and it's inherent to the Workers
 * fetch() API, not something this file can close: DNS rebinding, where a
 * hostname resolves to a public IP at validation time but a private one
 * at fetch time. There's no API here to pin or re-check the resolved
 * address (see NOTES.md's security review).
 */
export async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const response = await fetch(input, { ...init, redirect: "manual" });
  if (response.status >= 300 && response.status < 400 && response.status !== 304) {
    throw new Error(`Refusing redirect (HTTP ${response.status}) while fetching client metadata`);
  }
  return response;
}
