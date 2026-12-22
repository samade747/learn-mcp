/**
 * Minimal sign-in and consent pages for Better Auth's OAuth provider
 * (mcp()). These are plain HTML + vanilla JS, not React — the stack only
 * adds React for widgets from step 9 on, and these pages exist purely to
 * let a human complete an OAuth flow in a browser.
 *
 * Both pages re-send the *same* query string the server redirected them
 * with, as an `oauth_query` field in their POST body. That query string is
 * itself signed by the server (it carries a `sig` param) when it builds the
 * redirect to /sign-in or /consent, so forwarding it verbatim is enough —
 * Better Auth's own client plugin does exactly this (see
 * @better-auth/oauth-provider's client.mjs), we just do it by hand instead
 * of pulling in the full auth client bundle.
 */

import { SCOPE_DESCRIPTIONS, type AppScope } from "./scopes";

const STANDARD_SCOPE_DESCRIPTIONS: Record<string, string> = {
  openid: "Confirm who you are.",
  profile: "Read your name.",
  email: "Read your email address.",
  offline_access: "Stay connected without you signing in again every time.",
};

function describeScope(scope: string): string {
  if (scope in SCOPE_DESCRIPTIONS) return SCOPE_DESCRIPTIONS[scope as AppScope];
  return STANDARD_SCOPE_DESCRIPTIONS[scope] ?? scope;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 28rem; margin: 3rem auto; padding: 0 1rem; }
    label { display: block; margin-top: 0.75rem; font-size: 0.9rem; }
    input { width: 100%; padding: 0.5rem; margin-top: 0.25rem; box-sizing: border-box; }
    button { margin-top: 1rem; padding: 0.5rem 1rem; }
    .error { color: #b00020; margin-top: 0.75rem; }
    .muted { color: #666; font-size: 0.85rem; }
  </style>
</head>
<body>
${body}
</body>
</html>`;
}

export function renderSignInPage(querySearch: string): string {
  // A real OAuth redirect always carries client_id (and the rest of the
  // signed oauth_query). Reaching this page without it means a browser
  // navigated here directly — a bookmark, history entry, or autocomplete —
  // not Claude/ChatGPT's "Connect" button, so there is no flow to resume.
  if (!new URLSearchParams(querySearch).get("client_id")) {
    return page(
      "Start sign-in from Claude or ChatGPT",
      `
  <h1>Start sign-in from Claude or ChatGPT</h1>
  <p>This page only works as part of an OAuth sign-in started by clicking
  <strong>Connect</strong> on this server's connector in Claude or ChatGPT.
  Visiting it directly (a bookmark, browser history, or a typed URL) has no
  sign-in request to complete.</p>
  <p class="muted">Go back to your connector's settings and click Connect
  again.</p>`
    );
  }
  return page(
    "Sign in",
    `
  <h1>Sign in to Stockroom's notes server</h1>
  <p class="muted">Signing in lets Claude or ChatGPT act as you.</p>
  <form id="form">
    <label>Name (sign-up only) <input name="name" autocomplete="name" /></label>
    <label>Email <input name="email" type="email" required autocomplete="email" /></label>
    <label>Password <input id="password" name="password" type="password" required autocomplete="current-password" /></label>
    <label class="muted"><input id="showPassword" type="checkbox" style="width:auto" /> Show password</label>
    <button type="submit" data-mode="sign-in">Sign in</button>
    <button type="submit" data-mode="sign-up">Create account</button>
  </form>
  <p id="error" class="error"></p>
  <script>
    const oauthQuery = location.search.slice(1);
    const form = document.getElementById("form");
    const errorEl = document.getElementById("error");
    document.getElementById("showPassword").addEventListener("change", (event) => {
      document.getElementById("password").type = event.target.checked ? "text" : "password";
    });
    let submitting = false;
    form.addEventListener("click", async (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      event.preventDefault();
      if (submitting) return;
      submitting = true;
      errorEl.textContent = "";
      const data = Object.fromEntries(new FormData(form));
      const path = button.dataset.mode === "sign-up" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
      const res = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...data, oauth_query: oauthQuery }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        errorEl.textContent = body.message || body.error_description || body.error || "Something went wrong.";
        submitting = false;
        return;
      }
      location.href = "/api/auth/oauth2/authorize" + location.search;
    });
  </script>`
  );
}

export interface AcceptInvitationState {
  invitationId: string;
  organizationName: string;
  invitedEmail: string;
  role: string;
  status: string;
  expired: boolean;
  signedInEmail: string | null;
}

/**
 * There's no email sending in this server (AGENTS.md's constraint), so the
 * admin who ran invite_member shares this URL with the invitee by hand.
 * Visiting it signed in with the exact email the invite names is the only
 * way to accept — matching a different signed-in account, or not being
 * signed in at all, only ever shows why it can't be accepted yet.
 */
export function renderAcceptInvitationPage(state: AcceptInvitationState): string {
  const { organizationName, invitedEmail, role, status, expired, signedInEmail, invitationId } = state;

  if (status !== "pending" || expired) {
    return page(
      "Invitation no longer available",
      `<h1>This invitation can't be accepted</h1>
  <p>${expired ? "It expired." : `Its status is "${escapeHtml(status)}".`} Ask ${escapeHtml(organizationName)}'s admin for a new one.</p>`
    );
  }

  if (!signedInEmail) {
    return page(
      "Accept invitation",
      `<h1>Join ${escapeHtml(organizationName)}</h1>
  <p>You've been invited as <strong>${escapeHtml(role)}</strong>, for <strong>${escapeHtml(invitedEmail)}</strong>. Sign in or create an account with that exact email to accept.</p>
  <form id="form">
    <label>Name (new account only) <input name="name" autocomplete="name" /></label>
    <label>Email <input name="email" type="email" required value="${escapeHtml(invitedEmail)}" autocomplete="email" /></label>
    <label>Password <input name="password" type="password" required autocomplete="current-password" /></label>
    <button type="submit" data-mode="sign-in">Sign in</button>
    <button type="submit" data-mode="sign-up">Create account</button>
  </form>
  <p id="error" class="error"></p>
  <script>
    const form = document.getElementById("form");
    const errorEl = document.getElementById("error");
    let submitting = false;
    form.addEventListener("click", async (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      event.preventDefault();
      if (submitting) return;
      submitting = true;
      errorEl.textContent = "";
      const data = Object.fromEntries(new FormData(form));
      const path = button.dataset.mode === "sign-up" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
      const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        errorEl.textContent = body.message || body.error_description || body.error || "Something went wrong.";
        submitting = false;
        return;
      }
      location.reload();
    });
  </script>`
    );
  }

  if (signedInEmail.toLowerCase() !== invitedEmail.toLowerCase()) {
    return page(
      "Wrong account",
      `<h1>Signed in as the wrong account</h1>
  <p>This invitation is for <strong>${escapeHtml(invitedEmail)}</strong>, but you're signed in as <strong>${escapeHtml(signedInEmail)}</strong>. Sign out and sign in with the invited email to accept.</p>`
    );
  }

  return page(
    "Accept invitation",
    `<h1>Join ${escapeHtml(organizationName)}</h1>
  <p>Accept as <strong>${escapeHtml(role)}</strong>, signed in as <strong>${escapeHtml(signedInEmail)}</strong>?</p>
  <button id="accept">Accept</button>
  <p id="error" class="error"></p>
  <script>
    document.getElementById("accept").addEventListener("click", async () => {
      const res = await fetch("/accept-invitation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: ${JSON.stringify(invitationId)} }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        document.getElementById("error").textContent = body.message || "Something went wrong.";
        return;
      }
      document.body.innerHTML = "<h1>You're in</h1><p>You've joined ${escapeHtml(organizationName)}. You can close this tab.</p>";
    });
  </script>`
  );
}

export function renderConsentPage(querySearch: string): string {
  const params = new URLSearchParams(querySearch);
  const clientId = params.get("client_id") ?? "(unknown client)";
  const scope = params.get("scope") ?? "";
  const scopeList = scope
    .split(/\s+/)
    .filter((s) => s.length > 0)
    .map((s) => `<li><code>${escapeHtml(s)}</code> — ${escapeHtml(describeScope(s))}</li>`)
    .join("");
  return page(
    "Allow access?",
    `
  <h1>Allow this app to connect?</h1>
  <p><strong>${escapeHtml(clientId)}</strong> wants to act as you on Stockroom's sales assistant. It will be able to:</p>
  ${scopeList ? `<ul>${scopeList}</ul>` : `<p class="muted">No scopes were requested.</p>`}
  <button id="allow">Allow</button>
  <button id="deny">Deny</button>
  <p id="error" class="error"></p>
  <script>
    const oauthQuery = location.search.slice(1);
    async function respond(accept) {
      const res = await fetch("/api/auth/oauth2/consent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accept, oauth_query: oauthQuery }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        document.getElementById("error").textContent = body.message || body.error_description || body.error || "Something went wrong.";
        return;
      }
      if (body.url) location.href = body.url;
    }
    document.getElementById("allow").addEventListener("click", () => respond(true));
    document.getElementById("deny").addEventListener("click", () => respond(false));
  </script>`
  );
}
