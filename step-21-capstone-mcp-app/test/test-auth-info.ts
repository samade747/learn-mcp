import type { AuthInfo } from "@modelcontextprotocol/server";
import { APP_SCOPES } from "../src/scopes";

/**
 * Prompt 3 added a per-tool scopeChallenge (src/scopes.ts), checked against
 * the AuthInfo index.ts's `/mcp` handler builds from the verified token
 * before any tool runs. These existing tests call buildServer()'s handler
 * directly, bypassing that handler, so they need to supply their own
 * AuthInfo or every call would fail closed (toolScopeChallenge's own
 * doc comment explains why missing AuthInfo isn't treated as "skip the
 * check"). They exercise each tool's own behavior, not the scope gate
 * itself — test/scopes.test.ts covers that — so they run as a caller
 * granted every scope this server defines.
 */
export const ALL_SCOPES_AUTH_INFO: AuthInfo = {
  token: "test-token",
  clientId: "test-client",
  scopes: [...APP_SCOPES],
};
