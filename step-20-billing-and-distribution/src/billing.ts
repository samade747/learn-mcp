import type { Client } from "pg";
import Stripe from "stripe";
import { withDb, forTenant, type DbEnv } from "./db";
import { tenantKey } from "./tenant";

/** The three tiers this step sells (NOTES.md: "The three plans"). Starter
 * needs no Stripe object at all -- a company with no row in company_plan,
 * or no active subscription, is Starter by default (book lesson 17.9: a
 * plan check never hard-fails a company that simply hasn't paid). */
export type PlanId = "starter" | "growth" | "scale";
export const PAYABLE_PLANS = ["growth", "scale"] as const;
export type PayablePlanId = (typeof PAYABLE_PLANS)[number];

/** One Stripe Price lookup_key per payable plan (set when db/stripe-setup.mjs
 * creates them) -- looked up by key, not a hard-coded price id, so the same
 * code works whether it's pointed at a fresh Stripe test-mode account or an
 * existing one. */
export const PLAN_LOOKUP_KEYS: Record<PayablePlanId, string> = {
  growth: "step20_growth_monthly",
  scale: "step20_scale_monthly",
};

export interface CompanyPlanRow {
  plan: PlanId;
  status: "active" | "past_due" | "cancelled";
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
}

const DEFAULT_PLAN: CompanyPlanRow = { plan: "starter", status: "active", stripeCustomerId: null, stripeSubscriptionId: null };

/** Reads a company's current plan. No row means Starter -- never inserted
 * on a plain read, the same "default without a write" shape as
 * get_company_settings (src/settings.ts). */
export async function getCompanyPlan(client: Client, orgId: string): Promise<CompanyPlanRow> {
  const { rows } = await client.query<{ plan: PlanId; status: CompanyPlanRow["status"]; stripe_customer_id: string | null; stripe_subscription_id: string | null }>(
    "SELECT plan, status, stripe_customer_id, stripe_subscription_id FROM company_plan WHERE org_id = $1",
    [orgId]
  );
  if (rows.length === 0) return DEFAULT_PLAN;
  return {
    plan: rows[0].plan,
    status: rows[0].status,
    stripeCustomerId: rows[0].stripe_customer_id,
    stripeSubscriptionId: rows[0].stripe_subscription_id,
  };
}

/** Same "cache the read, invalidate on the write" shape get_company_settings
 * already uses: a plan check runs on every single tool call (prompt 4), so
 * reading Neon every time would add a database round trip to every call
 * this server handles. The one write that can change a plan is the
 * webhook (handleStripeWebhook below), which deletes this key itself right
 * after a successful update -- so a stale read here means at most the gap
 * between the webhook committing and finishing that one extra KV delete,
 * not an unbounded staleness window. */
export async function getCachedCompanyPlan(env: BillingEnv, orgId: string): Promise<CompanyPlanRow> {
  const cacheKey = tenantKey({ orgId }, "plan");
  const cached = await env.SETTINGS_KV.get<CompanyPlanRow>(cacheKey, "json");
  if (cached) return cached;
  const plan = await forTenant(env, { orgId, databaseBinding: "HYPERDRIVE" }, (client) => getCompanyPlan(client, orgId));
  await env.SETTINGS_KV.put(cacheKey, JSON.stringify(plan));
  return plan;
}

export interface UsageStub {
  checkAndIncrement(limit: number): Promise<{ allowed: boolean; used: number; limit: number }>;
}

/**
 * The plan-and-usage gate every tool call passes through (prompt 4,
 * except get_my_plan itself -- UNMETERED_TOOLS). Returns the tool-level
 * error text to show when the call should be refused, or null to let it
 * proceed. Never an HTTP error: book lesson 17.9's own example answers a
 * customer with no active plan through the tool's own content, with a
 * plans link, not a 403 the model would have no clear way to explain.
 */
export async function checkPlanAndUsage(env: BillingEnv, orgId: string, toolName: string, usage: UsageStub): Promise<string | null> {
  if (UNMETERED_TOOLS.has(toolName)) return null;
  const plan = await getCachedCompanyPlan(env, orgId);
  if (plan.plan === "starter" && STARTER_BLOCKED_TOOLS.has(toolName)) {
    return `The Starter plan doesn't include ${toolName}. Ask a company admin to upgrade with the upgrade_plan tool (Growth or Scale), or see get_my_plan for your current plan.`;
  }
  const limit = PLAN_LIMITS[plan.plan];
  const result = await usage.checkAndIncrement(limit);
  if (!result.allowed) {
    return `Your company has reached its ${plan.plan} plan's limit of ${limit} tool calls this month (${result.used} used). Ask a company admin to upgrade with the upgrade_plan tool, or see get_my_plan for details.`;
  }
  return null;
}

export interface BillingEnv extends DbEnv {
  STRIPE_SECRET_KEY: string;
  STRIPE_WEBHOOK_SECRET: string;
  BETTER_AUTH_URL: string;
  // Caches a company's current plan (tenantKey(ctx, "plan")), the same
  // "cache the read, invalidate on the write" shape get_company_settings
  // already uses for SETTINGS_KV -- here the one write that can change a
  // plan is the webhook (handleStripeWebhook), which deletes this key
  // itself right after a successful update.
  SETTINGS_KV: KVNamespace;
}

/** Monthly tool-call ceiling per plan (NOTES.md's "The three plans" table
 * from this step's own prompt-2 design: Starter 300, Growth 5,000, Scale
 * 50,000 -- chosen against Cloudflare Workers Free's published
 * 100,000-requests/day ceiling, so Starter alone can never push the
 * account into a paid tier). */
export const PLAN_LIMITS: Record<PlanId, number> = { starter: 300, growth: 5000, scale: 50000 };

/** find_products and search_sales_policy call Workers AI's bge-m3 on
 * every call, and bulk_import_orders fans out into many Neon writes --
 * none of the three is included on Starter at all (NOTES.md), regardless
 * of how much of the monthly call budget is left. */
export const STARTER_BLOCKED_TOOLS = new Set(["find_products", "search_sales_policy", "bulk_import_orders"]);

/** get_my_plan checks the plan it's about to report, which would be
 * circular (and pointless to meter) -- excluded from both the Starter
 * gate and the usage count. upgrade_plan is excluded for a different
 * reason: it's the tool that lifts the limit, so metering it would let a
 * company that hits its limit get permanently stuck -- upgrade_plan
 * itself refused by the same limit it exists to raise, with no way out
 * except waiting for the monthly reset. upgrade_plan still checks the
 * caller's admin role on its own (see its handler), so this doesn't
 * loosen who can call it. */
export const UNMETERED_TOOLS = new Set(["get_my_plan", "upgrade_plan"]);

function stripeClient(env: Pick<BillingEnv, "STRIPE_SECRET_KEY">): Stripe {
  // The Workers runtime has no Node "http"/"https" modules, which Stripe's
  // default HTTP client needs -- createFetchHttpClient swaps in the
  // platform `fetch` already available here instead.
  return new Stripe(env.STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient() });
}

/**
 * Starts (or resumes) a company's upgrade to a payable plan: finds or
 * creates its Stripe customer, records this attempt's own Checkout
 * session id against the company (the one thing the webhook below can use
 * to find it back, since the webhook arrives with no signed-in user), and
 * returns the Checkout URL for the model to hand the user through a
 * URL-mode elicitation (never a card field the model itself could see).
 */
export async function startPlanCheckout(
  env: BillingEnv,
  orgId: string,
  userEmail: string,
  plan: PayablePlanId
): Promise<{ checkoutUrl: string }> {
  const stripe = stripeClient(env);
  const current = await forTenant(env, { orgId, databaseBinding: "HYPERDRIVE" }, (client) => getCompanyPlan(client, orgId));

  const customerId =
    current.stripeCustomerId ??
    (await stripe.customers.create({ email: userEmail, metadata: { orgId } })).id;

  const prices = await stripe.prices.list({ lookup_keys: [PLAN_LOOKUP_KEYS[plan]], limit: 1 });
  const price = prices.data[0];
  if (!price) {
    throw new Error(`No Stripe price with lookup_key "${PLAN_LOOKUP_KEYS[plan]}" -- run db/stripe-setup.mjs first.`);
  }

  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer: customerId,
    line_items: [{ price: price.id, quantity: 1 }],
    success_url: `${env.BETTER_AUTH_URL}/billing/checkout-complete?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${env.BETTER_AUTH_URL}/billing/checkout-cancelled`,
    client_reference_id: orgId,
    metadata: { orgId, plan },
  });
  if (!session.url) throw new Error("Stripe did not return a Checkout URL.");

  await forTenant(env, { orgId, databaseBinding: "HYPERDRIVE" }, (client) =>
    client.query(
      `INSERT INTO company_plan (org_id, stripe_customer_id, pending_checkout_session_id, pending_plan, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (org_id) DO UPDATE SET
         stripe_customer_id = EXCLUDED.stripe_customer_id,
         pending_checkout_session_id = EXCLUDED.pending_checkout_session_id,
         pending_plan = EXCLUDED.pending_plan,
         updated_at = now()`,
      [orgId, customerId, session.id, plan]
    )
  );

  return { checkoutUrl: session.url };
}

/**
 * Handles a Stripe webhook delivery: verifies the signature first (nothing
 * below this line runs on an unverified body), then resolves which company
 * it's for -- by the checkout session id the row above was written against,
 * not by anything the request itself claims to be about -- and writes the
 * resulting plan. This is the one place company_plan is ever written from
 * outside a signed-in admin's own upgrade_plan call (book lesson 20.15:
 * the plan's source of truth is the webhook, never a chat message).
 */
export async function handleStripeWebhook(env: BillingEnv, body: string, signature: string): Promise<{ status: number; message: string }> {
  const stripe = stripeClient(env);
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(body, signature, env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return { status: 400, message: `Signature verification failed: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (event.type !== "checkout.session.completed" && event.type !== "customer.subscription.updated" && event.type !== "customer.subscription.deleted") {
    // Not a type this server tracks (Stripe sends many more event types to
    // every webhook endpoint by default) -- acknowledged, not an error.
    return { status: 200, message: `Ignored event type ${event.type}.` };
  }

  const session = event.type === "checkout.session.completed" ? (event.data.object as Stripe.Checkout.Session) : undefined;
  const subscription = event.type !== "checkout.session.completed" ? (event.data.object as Stripe.Subscription) : undefined;
  const sessionId = session?.id;
  const customerId = (session?.customer ?? subscription?.customer) as string | undefined;
  if (!sessionId && !customerId) return { status: 200, message: "No session or customer id on this event; nothing to update." };

  return withDb(env, async (client) => {
    await client.query("BEGIN");
    try {
      // Sets the two lookup settings this transaction's own extra RLS
      // policies (0019_create_company_plan.sql) key off -- never both at
      // once from anything but this one place, and always cleared by the
      // next line if a value doesn't apply, so an old setting from a
      // reused connection could never widen what's visible here. withDb
      // opens a fresh connection per call, so that can't happen in
      // practice, but setting both explicitly keeps this correct even if
      // that ever changes.
      await client.query("SELECT set_config('app.checkout_session_lookup', $1, true)", [sessionId ?? ""]);
      await client.query("SELECT set_config('app.customer_lookup', $1, true)", [customerId ?? ""]);
      const { rows } = await client.query<{ org_id: string }>("SELECT org_id FROM company_plan LIMIT 1");
      const orgId = rows[0]?.org_id;
      if (!orgId) {
        await client.query("ROLLBACK");
        // A customer.subscription.updated for a customer this server never
        // created a pending checkout for (shouldn't happen, since every
        // customer here comes from startPlanCheckout) -- acknowledged
        // rather than retried forever.
        return { status: 200, message: "No company found for this event; nothing to update." };
      }
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

      // Exactly-once: INSERT ... ON CONFLICT DO NOTHING is atomic even
      // against a concurrent redelivery of the same event racing this one
      // -- whichever transaction's INSERT actually lands 0 rows is the one
      // that stops here, before touching company_plan at all.
      const inserted = await client.query(
        `INSERT INTO stripe_processed_events (event_id, org_id) VALUES ($1, $2) ON CONFLICT (event_id) DO NOTHING`,
        [event.id, orgId]
      );
      if (inserted.rowCount === 0) {
        await client.query("COMMIT");
        return { status: 200, message: `Event ${event.id} was already processed; nothing to do.` };
      }

      // Out-of-order: a later-arriving event with an earlier `created`
      // timestamp than the last one actually applied would silently undo
      // a newer state (e.g. a stale "still processing" delivered after
      // the subscription was already confirmed active) -- ignored, but
      // still recorded above so a retry of this exact event doesn't keep
      // re-asking the question.
      const { rows: current } = await client.query<{ last_plan_event_created_at: string | null }>(
        "SELECT last_plan_event_created_at FROM company_plan WHERE org_id = $1",
        [orgId]
      );
      const lastAppliedAt = current[0]?.last_plan_event_created_at ? new Date(current[0].last_plan_event_created_at).getTime() : 0;
      const thisEventAt = event.created * 1000;
      if (thisEventAt < lastAppliedAt) {
        await client.query("COMMIT");
        return { status: 200, message: `Event ${event.id} is older than the last applied plan change; ignored.` };
      }

      if (event.type === "checkout.session.completed" && session) {
        const plan = (session.metadata?.plan as PayablePlanId | undefined) ?? "growth";
        // stripe_customer_id is written here too, not just by
        // startPlanCheckout: pending_checkout_session_id gets cleared
        // right below, in this same statement, so a redelivery of this
        // exact event (Stripe's own at-least-once guarantee) -- or any
        // later customer.subscription.* event for this customer -- has
        // to be findable some other way afterward. webhook_customer_lookup
        // (0019_create_company_plan.sql) is that other way.
        await client.query(
          `UPDATE company_plan SET plan = $2, status = 'active', stripe_customer_id = $3, stripe_subscription_id = $4,
             pending_checkout_session_id = NULL, pending_plan = NULL,
             last_plan_event_created_at = to_timestamp($5), updated_at = now()
           WHERE org_id = $1`,
          [orgId, plan, (session.customer as string | null) ?? customerId ?? null, session.subscription as string | null, event.created]
        );
      } else if (subscription) {
        const status = subscription.status === "active" || subscription.status === "trialing" ? "active" : subscription.status === "past_due" ? "past_due" : "cancelled";
        await client.query(
          `UPDATE company_plan SET status = $2, stripe_subscription_id = $3,
             last_plan_event_created_at = to_timestamp($4), updated_at = now()
           WHERE org_id = $1`,
          [orgId, status, subscription.id, event.created]
        );
      }
      await client.query("COMMIT");
      // Invalidated after the commit, not before: a reader racing this
      // webhook sees either the old cached plan or (once this line runs)
      // a fresh read of the now-committed new one, never a cache entry
      // for a plan change that then rolled back.
      await env.SETTINGS_KV.delete(tenantKey({ orgId }, "plan"));
      return { status: 200, message: `Updated plan for org ${orgId}.` };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  });
}
