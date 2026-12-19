import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { DEFAULT_OAUTH_SCOPES } from "@better-auth/oauth-provider";
import { fetchClientMetadataResource } from "./cimd-fetch";
import { hashPassword, verifyPassword } from "./password";
import { APP_SCOPES } from "./scopes";
import { sanitizeDisplayName } from "./untrusted";

type BetterAuthDatabase = Parameters<typeof betterAuth>[0]["database"];

interface BuildAuthOptions {
  database: BetterAuthDatabase;
  baseURL: string;
  secret: string;
  waitUntil: (promise: Promise<unknown>) => void;
  /**
   * Looks up the company (organization) id for a user, for stamping onto
   * issued access tokens. The *role* is deliberately not looked up here:
   * index.ts re-checks that fresh from the membership table on every tool
   * call, so a removal or demotion takes effect immediately, not just on
   * the next token (book lesson 18.9's "re-check authority at run time").
   */
  getOrgIdForUser: (userId: string) => Promise<string | null>;
}

/**
 * The Better Auth config shared by the real Worker (auth.ts's createAuth,
 * backed by D1) and the CLI-only config (auth.cli.ts, backed by a throwaway
 * local SQLite file just so `npx auth generate` has something to introspect).
 * Keeping this in one place means the schema the CLI generates always
 * matches the plugins the deployed server actually runs.
 */
function buildAuthOptions({ database, baseURL, secret, waitUntil, getOrgIdForUser }: BuildAuthOptions) {
  const resource = `${baseURL}/mcp`;

  // The databaseHooks below close over `auth` inside a callback, so they
  // only run later, on a real sign-up — by then this `const` has long
  // finished initializing. TypeScript allows the forward reference because
  // it's inside a function body, not evaluated during initialization.
  const auth = betterAuth({
    baseURL,
    secret,
    database,
    // mcp() is the OAuth provider (built on the JWT plugin, which signs its
    // access tokens). We don't want Better Auth's own session-to-JWT
    // endpoint or response header, so both are turned off.
    disabledPaths: ["/token"],
    // Default scrypt hashing is deliberately slow, which blows Workers'
    // per-request CPU budget — see password.ts for why PBKDF2 instead.
    emailAndPassword: { enabled: true, password: { hash: hashPassword, verify: verifyPassword } },
    advanced: {
      // Workers don't set X-Forwarded-For, which Better Auth reads by
      // default for rate limiting; cf-connecting-ip is the real client IP.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
      backgroundTasks: { handler: waitUntil },
    },
    databaseHooks: {
      user: {
        create: {
          // SECURITY.md risk #5: a display name is the one piece of free
          // text any member sets for themselves, and list_company_members
          // hands it straight to an admin's model. Cleaned once here, at
          // the source, rather than on every later read.
          before: async (user) => ({ data: { ...user, name: sanitizeDisplayName(user.name ?? "") } }),
          // Every new sign-up gets a personal company with themselves as
          // its admin, so a tool call always has a company and a role to
          // check — no sign-up is ever "company-less" (book lesson 18.9).
          after: async (user) => {
            await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email}'s company`,
                slug: `org-${user.id}`.toLowerCase(),
                userId: user.id,
              },
            });
          },
        },
      },
    },
    plugins: [
      organization({ creatorRole: "admin" }),
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource,
        // This server's own scopes (SECURITY.md risk #3), alongside the
        // provider's default OIDC ones. A request with no explicit `scope`
        // parameter — Claude's and ChatGPT's connector flow, in practice —
        // falls back to the client's own registered scopes, which default
        // to this full list (clientRegistrationDefaultScopes' own default
        // is `scopes`), so a normal connect still gets every scope below
        // without any extra step-up UI this server would have to build.
        scopes: [...DEFAULT_OAUTH_SCOPES, ...APP_SCOPES],
        // CIMD is the preferred client-registration path (see cimd()
        // below), but the 2026-07-28 spec still allows Dynamic Client
        // Registration as a fallback for hosts that haven't moved to CIMD.
        // Keeping it on gives Claude/ChatGPT a second way to register if
        // their CIMD path ever has trouble.
        allowDynamicClientRegistration: true,
        // allowDynamicClientRegistration only turns the endpoint ON; by
        // itself the oauth-provider still demands a logged-in session (or
        // an initial access token, which this server never issues) before
        // it will register a brand-new client — open by design, per its
        // own docs, "because" CIMD is meant to be the real mechanism. In
        // practice Claude's and ChatGPT's remote-connector setup registers
        // a client before any user has signed in, so without this flag a
        // first-time connection never gets past registration (a real
        // deployed symptom: a fresh connector failed to connect while an
        // already-registered one kept working, because its registration
        // predated this gap). There is nothing secret being protected
        // here — the actual security boundary is the per-user authorize/
        // consent step and the access token it issues, both still required
        // after registration, so open registration is the standard
        // tradeoff for a public remote MCP server.
        allowUnauthenticatedClientRegistration: true,
        customAccessTokenClaims: async ({ user }) => {
          if (!user) return {};
          const orgId = await getOrgIdForUser(user.id);
          return orgId ? { orgId } : {};
        },
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });

  return auth;
}

export interface AuthEnv {
  AUTH_DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
}

async function getOrgIdForUser(db: D1Database, userId: string): Promise<string | null> {
  const row = await db
    .prepare(`SELECT organizationId FROM member WHERE userId = ? LIMIT 1`)
    .bind(userId)
    .first<{ organizationId: string }>();
  return row?.organizationId ?? null;
}

/**
 * Builds a Better Auth instance for one request. Workers have no shared
 * module-scope state across requests, so this is called fresh each time
 * (same reasoning as buildServer() in index.ts): the D1 binding only exists
 * inside a request, and ExecutionContext.waitUntil must belong to the
 * request it schedules background work for.
 */
export function createAuth(env: AuthEnv, ctx: ExecutionContext) {
  return buildAuthOptions({
    database: env.AUTH_DB,
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    waitUntil: (promise) => ctx.waitUntil(promise),
    getOrgIdForUser: (userId) => getOrgIdForUser(env.AUTH_DB, userId),
  });
}

export type Auth = ReturnType<typeof createAuth>;
export { buildAuthOptions };
