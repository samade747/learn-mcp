import { DurableObject } from "cloudflare:workers";

// A draft purchase order built over several tool calls (add_to_draft,
// view_draft, clear_draft, submit_draft). supplierId and items are
// unvalidated against Neon until submit_draft actually tries to create the
// purchase order — this object only remembers what the user has said so far.
export interface Draft {
  supplierId: number | null;
  items: { productId: number; quantity: number }[];
  updatedAt: number | null;
}

const EMPTY_DRAFT: Draft = { supplierId: null, items: [], updatedAt: null };

// A draft left untouched this long is cleared by the alarm below.
const DRAFT_EXPIRY_MS = 24 * 60 * 60 * 1000;

// "At most 20 write-tool calls per user per minute" (step 11 README),
// exact because this object is the only place that ever increments the
// count — unlike Cloudflare's rate-limiting binding, which is approximate
// and counted per location (see the README's "Alternatives").
const WRITE_RATE_LIMIT_MAX_CALLS = 20;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;

// Read tools had no limit at all before prompt 6 (SECURITY.md risk #1's
// "no limits on read tools" line) — looser than the write limit since a
// read can't change anything, but still bounded so a runaway loop (or a
// model stuck re-polling) can't read Neon/KV without any ceiling.
const READ_RATE_LIMIT_MAX_CALLS = 60;

// Double src/confirm.ts's own 5-minute codec TTL — see
// consumeConfirmationNonce's doc comment.
const CONFIRMATION_NONCE_TTL_MS = 10 * 60 * 1000;

interface RateLimitState {
  windowStart: number;
  count: number;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

/**
 * One per signed-in user (named `org:<orgId>:user:<userId>` by
 * src/tenant.ts's tenantObjectName — never from tool input, so a company
 * can't be made to read or clear another company's user's state just by
 * guessing a user id). Holds a draft order and a rate-limit counter: state
 * that must be exact and would otherwise need to live in memory on a
 * Worker that keeps none between requests (AGENTS.md: "Never keep data in
 * a Worker's memory between requests").
 *
 * Every method below runs to completion before the next request's call
 * into this same object starts (Durable Objects' input gate around
 * storage access), so checkRateLimit's read-then-write of the counter is
 * safe even under truly concurrent calls — no explicit locking needed.
 */
export class UserState extends DurableObject {
  async viewDraft(): Promise<Draft> {
    return (await this.ctx.storage.get<Draft>("draft")) ?? EMPTY_DRAFT;
  }

  async addToDraft(productId: number, quantity: number, supplierId?: number): Promise<Draft> {
    const draft = (await this.ctx.storage.get<Draft>("draft")) ?? EMPTY_DRAFT;
    const items = [...draft.items];
    const existing = items.find((item) => item.productId === productId);
    if (existing) {
      existing.quantity += quantity;
    } else {
      items.push({ productId, quantity });
    }
    const next: Draft = {
      supplierId: supplierId ?? draft.supplierId,
      items,
      updatedAt: Date.now(),
    };
    await this.ctx.storage.put("draft", next);
    await this.touchExpiry();
    return next;
  }

  async clearDraft(): Promise<void> {
    await this.ctx.storage.delete("draft");
    await this.ctx.storage.deleteAlarm();
  }

  /**
   * Checks and consumes one call against a per-minute limit, resetting the
   * window once it has elapsed. Shared by checkRateLimit (write tools) and
   * checkReadRateLimit (read tools, prompt 6) — same windowing, different
   * storage key and ceiling, so the two counters never interfere.
   */
  private async checkWindowedLimit(storageKey: string, maxCalls: number): Promise<RateLimitResult> {
    const now = Date.now();
    const state = (await this.ctx.storage.get<RateLimitState>(storageKey)) ?? { windowStart: now, count: 0 };
    const windowAge = now - state.windowStart;
    const current = windowAge >= RATE_LIMIT_WINDOW_MS ? { windowStart: now, count: 0 } : state;
    if (current.count >= maxCalls) {
      const retryAfterSeconds = Math.ceil((current.windowStart + RATE_LIMIT_WINDOW_MS - now) / 1000);
      return { allowed: false, retryAfterSeconds };
    }
    current.count += 1;
    await this.ctx.storage.put(storageKey, current);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /** At most 20 write-tool calls per user per minute (step 11 README).
   * Called at the start of every write tool (src/index.ts's
   * enforceRateLimit), not just the draft tools. */
  async checkRateLimit(): Promise<RateLimitResult> {
    return this.checkWindowedLimit("rateLimit", WRITE_RATE_LIMIT_MAX_CALLS);
  }

  /** At most 60 read-tool calls per user per minute (prompt 6). Checked
   * centrally in buildServer's registerTool wrapper, not per tool. */
  async checkReadRateLimit(): Promise<RateLimitResult> {
    return this.checkWindowedLimit("readRateLimit", READ_RATE_LIMIT_MAX_CALLS);
  }

  // Re-arms the 24-hour alarm from now, so it always fires 24 hours after
  // the most recent touch rather than 24 hours after the draft was first
  // started — "a draft left untouched for 24 hours" (README), not "a draft
  // that is 24 hours old".
  private async touchExpiry(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + DRAFT_EXPIRY_MS);
  }

  /**
   * Single-use enforcement for a destructive-tool confirmation
   * (src/confirm.ts, SECURITY.md risk #4): the codec's own 5-minute expiry
   * stops a confirmation from being usable forever, but on its own would
   * still let the same confirmed retry be replayed again within that
   * window — this is what actually makes a confirmation spend exactly
   * once. Kept in this user's own object (never a shared one), matching
   * how the confirmation itself is bound to this user. Nonces carry a
   * generous TTL (double the codec's own) so a clock-skew edge case never
   * prunes one the codec would still accept; pruning on each call keeps
   * storage from growing without bound.
   */
  async consumeConfirmationNonce(nonce: string): Promise<boolean> {
    const now = Date.now();
    const nonces = (await this.ctx.storage.get<Record<string, number>>("confirmNonces")) ?? {};
    for (const [n, expiresAt] of Object.entries(nonces)) if (expiresAt < now) delete nonces[n];
    if (nonces[nonce] !== undefined) {
      await this.ctx.storage.put("confirmNonces", nonces);
      return false;
    }
    nonces[nonce] = now + CONFIRMATION_NONCE_TTL_MS;
    await this.ctx.storage.put("confirmNonces", nonces);
    return true;
  }

  // Cloudflare calls this when the alarm set above fires. If nothing else
  // ever calls this object again, it stays in storage, inactive, until
  // this alarm wakes it up — a Durable Object isn't "running" between
  // requests any more than the Worker is; it has no in-memory state to
  // lose, only what's in `this.ctx.storage`.
  async alarm(): Promise<void> {
    await this.ctx.storage.delete("draft");
  }
}
