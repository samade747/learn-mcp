import { z } from "zod";
import { acceptedContent, inputRequired, createRequestStateCodec, type RequestStateCodec } from "@modelcontextprotocol/server";

/**
 * Every destructive or irreversible tool (SECURITY.md risk #4) asks the
 * same question through the same codec, so there is one sealed shape to
 * audit rather than one per tool. `tool` and `argsHash` bind the
 * confirmation to exactly the call it was minted for — a confirmation
 * minted for cancel_report("R-1") can't be replayed against
 * cancel_report("R-2") or against remove_member. `channel` keeps an
 * elicitation-mode state from being replayed as a fallback-mode token and
 * vice versa, since the two carry different trust assumptions (one is
 * typed by the person into a form the client rendered; the other is
 * whatever the model passes back as a tool argument — see
 * requireConfirmation's own doc comment on why that matters).
 */
export interface ConfirmationState {
  channel: "elicit" | "fallback";
  orgId: string;
  userId: string;
  tool: string;
  argsHash: string;
  nonce: string;
}

const CONFIRMATION_TTL_SECONDS = 5 * 60;

export function createConfirmationCodec(secret: string): RequestStateCodec<ConfirmationState> {
  return createRequestStateCodec<ConfirmationState>({ key: secret, ttlSeconds: CONFIRMATION_TTL_SECONDS });
}

/** Stable hash of a tool's own business arguments (never the confirmation
 * fields themselves — see each call site), so a confirmation can't be
 * minted for one set of arguments and spent against a different one. */
export async function hashArgs(args: Record<string, unknown>): Promise<string> {
  const canonical = JSON.stringify(Object.keys(args).sort().map((key) => [key, args[key]]));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const confirmInputSchema = z.object({ confirm: z.string().min(1) });

export interface RequireConfirmationParams {
  codec: RequestStateCodec<ConfirmationState>;
  orgId: string;
  userId: string;
  tool: string;
  /** This call's own business arguments — never confirmToken/confirm. */
  args: Record<string, unknown>;
  /** Exactly what will happen, shown in the elicitation form. */
  message: string;
  /** What the user must type back — something already on screen (an id,
   * an email, a count), never a password, token or payment detail. */
  confirmWord: string;
  hasElicitation: boolean;
  /** `ctx.mcpReq.requestState<ConfirmationState>()` for the elicitation
   * path. */
  requestState: ConfirmationState | undefined;
  /** `ctx.mcpReq.inputResponses` for the elicitation path. */
  inputResponses: unknown;
  /** The fallback path's own two plain arguments, echoed by the model on
   * its second call — never trusted without the codec's own verification. */
  fallback?: { confirmToken?: string; confirm?: string };
  /** Consumes a nonce exactly once; `false` means it was already spent
   * (a replayed confirmation, even a genuinely confirmed one, most ever
   * runs the action once — AGENTS.md's "Confirmations"). */
  consumeNonce: (nonce: string) => Promise<boolean>;
}

export type ToolErrorResult = { isError: true; content: [{ type: "text"; text: string }] };

export type ConfirmationOutcome =
  | { kind: "confirmed" }
  | { kind: "ask"; result: ReturnType<typeof inputRequired> }
  | { kind: "refused"; result: ToolErrorResult };

/**
 * Gates a destructive or irreversible tool call behind a typed
 * confirmation, through whichever of the two channels the client
 * supports:
 *
 * - **Elicitation** (form mode): mints requestState, asks via
 *   `inputRequired`; the retry carries both back on the wire, verified by
 *   the one global `requestState.verify` hook before this function ever
 *   runs, so `requestState` here is already the decoded, trusted payload
 *   (never the raw string).
 * - **Fallback** (no elicitation capability): the first call returns a
 *   sealed token as plain text; the second call must pass it back as the
 *   `confirmToken` input argument, alongside `confirm`. This is weaker —
 *   the model, not the person, decides what to send back as `confirm`, so
 *   a prompt-injected model could fabricate a typed value no person ever
 *   saw. Treating tool results as untrusted data (prompt 5) is what keeps
 *   that from being the only thing standing between an attacker and a
 *   destructive call; the form path is the strong one.
 *
 * Either way, a confirmation is single-use (`consumeNonce`): expiry alone
 * would let the same confirmed retry be replayed again inside its 5-minute
 * window, which matters most for a tool like bulk_import_orders that would
 * otherwise run twice.
 */
export async function requireConfirmation(p: RequireConfirmationParams): Promise<ConfirmationOutcome> {
  const argsHash = await hashArgs(p.args);

  if (p.hasElicitation) {
    const state = p.requestState;
    const sameRequest =
      state !== undefined &&
      state.channel === "elicit" &&
      state.orgId === p.orgId &&
      state.userId === p.userId &&
      state.tool === p.tool &&
      state.argsHash === argsHash;
    const answer = acceptedContent(p.inputResponses as never, "confirm", confirmInputSchema);

    if (!sameRequest || answer === undefined) {
      const newState = await p.codec.mint({
        channel: "elicit",
        orgId: p.orgId,
        userId: p.userId,
        tool: p.tool,
        argsHash,
        nonce: crypto.randomUUID(),
      });
      return {
        kind: "ask",
        result: inputRequired({
          inputRequests: { confirm: inputRequired.elicit({ message: p.message, requestedSchema: confirmInputSchema }) },
          requestState: newState,
        }),
      };
    }
    if (answer.confirm !== p.confirmWord) {
      return {
        kind: "refused",
        result: { isError: true, content: [{ type: "text", text: `Not confirmed: type exactly "${p.confirmWord}" to proceed.` }] },
      };
    }
    const fresh = await p.consumeNonce(state.nonce);
    if (!fresh) {
      return { kind: "refused", result: { isError: true, content: [{ type: "text", text: "This confirmation was already used." }] } };
    }
    return { kind: "confirmed" };
  }

  // Plain two-call fallback (AGENTS.md's "Confirmations": "a plain two-call
  // fallback for clients without elicitation").
  const token = p.fallback?.confirmToken;
  if (!token) {
    const newToken = await p.codec.mint({
      channel: "fallback",
      orgId: p.orgId,
      userId: p.userId,
      tool: p.tool,
      argsHash,
      nonce: crypto.randomUUID(),
    });
    return {
      kind: "refused",
      result: {
        isError: true,
        content: [
          {
            type: "text",
            text: `${p.message} Ask the user to confirm, then call this tool again with confirmToken: ${JSON.stringify(newToken)} and confirm: "${p.confirmWord}".`,
          },
        ],
      },
    };
  }
  const state = await p.codec.verify(token, {} as never).catch(() => undefined);
  const valid =
    state !== undefined &&
    state.channel === "fallback" &&
    state.orgId === p.orgId &&
    state.userId === p.userId &&
    state.tool === p.tool &&
    state.argsHash === argsHash;
  if (!valid) {
    return {
      kind: "refused",
      result: { isError: true, content: [{ type: "text", text: "This confirmation token is missing, changed, expired, or from another call. Call this tool again without confirmToken to get a fresh one." }] },
    };
  }
  if (p.fallback?.confirm !== p.confirmWord) {
    return {
      kind: "refused",
      result: { isError: true, content: [{ type: "text", text: `Not confirmed: type exactly "${p.confirmWord}" to proceed.` }] },
    };
  }
  const fresh = await p.consumeNonce(state.nonce);
  if (!fresh) {
    return { kind: "refused", result: { isError: true, content: [{ type: "text", text: "This confirmation was already used." }] } };
  }
  return { kind: "confirmed" };
}
