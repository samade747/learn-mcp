// Shared OAuth helper for the evals runner: registers a throwaway native
// client, signs up a fresh test user, and completes the authorization-code
// + PKCE dance against a live deployed server to get a real access token.
//
// The consent step is the one non-obvious part: Better Auth's oauth-provider
// renders our own /consent page (src/pages.ts), whose "Allow" button POSTs
// { accept, oauth_query: <raw query string from /authorize's redirect> } to
// /api/auth/oauth2/consent. The provider's consent handler reads that
// oauth_query field itself — it does NOT recover the pending request from a
// cookie or from re-parsed URL query params, so this field must be sent
// exactly as /authorize returned it (undecoded, not re-encoded).
export async function getAccessToken(baseUrl, scopes) {
  const redirectUri = "http://127.0.0.1:9999/callback";

  const reg = await fetch(`${baseUrl}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    body: JSON.stringify({
      redirect_uris: [redirectUri],
      application_type: "native",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    }),
  });
  const client = await reg.json();
  if (!client.client_id) throw new Error(`register failed: ${JSON.stringify(client)}`);

  const email = `eval-${crypto.randomUUID()}@example.com`;
  const password = `Eval-${crypto.randomUUID()}!`;
  const signup = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    body: JSON.stringify({ email, password, name: "Eval Runner" }),
  });
  const signupBody = await signup.json();
  if (!signupBody.user) throw new Error(`sign-up failed: ${JSON.stringify(signupBody)}`);
  const cookie = signup.headers.get("set-cookie");

  const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");

  const authorizeUrl = new URL(`${baseUrl}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("client_id", client.client_id);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("scope", scopes.join(" "));
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  // RFC 8707 resource indicator: the mcp() plugin (src/auth.ts) only mints
  // an audience-bound "at+jwt" access token when the client names this
  // server's own /mcp endpoint as the resource it wants a token for.
  // Without it, Better Auth falls back to a generic opaque token that
  // requireMcpAuth's local JWKS verify can't read ("no token payload").
  authorizeUrl.searchParams.set("resource", `${baseUrl}/mcp`);

  const authRes = await fetch(authorizeUrl, { headers: { Cookie: cookie, Origin: baseUrl } });
  const authBody = await authRes.json();
  if (!authBody.redirect || !authBody.url) throw new Error(`authorize failed: ${JSON.stringify(authBody)}`);

  const redirectTarget = new URL(authBody.url, baseUrl);
  let code = redirectTarget.searchParams.get("code");

  if (!code) {
    // Consent required: replay the raw, still-encoded query string exactly
    // as /authorize produced it (see the module comment above).
    const rawQuery = authBody.url.split("?")[1];
    const consentRes = await fetch(`${baseUrl}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: baseUrl },
      body: JSON.stringify({ accept: true, oauth_query: rawQuery }),
    });
    const consentBody = await consentRes.json();
    if (!consentBody.url && !consentBody.redirectURI) throw new Error(`consent failed: ${JSON.stringify(consentBody)}`);
    const consentTarget = new URL(consentBody.url ?? consentBody.redirectURI, baseUrl);
    code = consentTarget.searchParams.get("code");
  }
  if (!code) throw new Error("no authorization code obtained");

  const tokenRes = await fetch(`${baseUrl}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: baseUrl },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: `${baseUrl}/mcp`,
    }),
  });
  const tokenBody = await tokenRes.json();
  if (!tokenBody.access_token) throw new Error(`token exchange failed: ${JSON.stringify(tokenBody)}`);
  return tokenBody.access_token;
}

export async function callMcp(baseUrl, accessToken, { method, name, params }) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${accessToken}`,
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(name ? { "Mcp-Name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method,
      params: {
        ...(params ?? {}),
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  return res.json();
}
