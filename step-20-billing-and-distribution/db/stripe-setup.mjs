import Stripe from "stripe";

/**
 * One-off setup, run by hand (`node --env-file=.dev.vars db/stripe-setup.mjs`),
 * never by the deployed Worker: creates the two payable plans' Stripe
 * products/prices (idempotent by lookup_key -- src/billing.ts's
 * PLAN_LOOKUP_KEYS) and, if a webhook endpoint for a given URL doesn't
 * already exist, creates one and prints its signing secret for you to set
 * with `wrangler secret put STRIPE_WEBHOOK_SECRET`. Starter has no Stripe
 * object at all (NOTES.md: a company with no row, or no active
 * subscription, is Starter by default).
 */
const PLANS = [
  { lookupKey: "step20_growth_monthly", name: "Growth", amountCents: 2900 },
  { lookupKey: "step20_scale_monthly", name: "Scale", amountCents: 9900 },
];

async function ensurePrice(stripe, plan) {
  const existing = await stripe.prices.list({ lookup_keys: [plan.lookupKey], limit: 1 });
  if (existing.data.length > 0) {
    console.log(`price for ${plan.name}: already exists (${existing.data[0].id})`);
    return;
  }
  const product = await stripe.products.create({ name: `Stockroom sales assistant - ${plan.name}` });
  const price = await stripe.prices.create({
    product: product.id,
    unit_amount: plan.amountCents,
    currency: "usd",
    recurring: { interval: "month" },
    lookup_key: plan.lookupKey,
  });
  console.log(`price for ${plan.name}: created ${price.id} (product ${product.id})`);
}

async function ensureWebhook(stripe, url) {
  const existing = await stripe.webhookEndpoints.list({ limit: 100 });
  const match = existing.data.find((e) => e.url === url);
  if (match) {
    console.log(`webhook for ${url}: already exists (${match.id}) -- its signing secret isn't retrievable again; if you've lost it, delete this endpoint in the Stripe dashboard and rerun this script.`);
    return;
  }
  const endpoint = await stripe.webhookEndpoints.create({
    url,
    enabled_events: ["checkout.session.completed", "customer.subscription.updated", "customer.subscription.deleted"],
  });
  console.log(`webhook for ${url}: created ${endpoint.id}`);
  console.log(`  STRIPE_WEBHOOK_SECRET=${endpoint.secret}`);
}

async function main() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    console.error("Set STRIPE_SECRET_KEY (run with: node --env-file=.dev.vars db/stripe-setup.mjs)");
    process.exit(1);
  }
  if (!key.startsWith("sk_test_")) {
    console.error("STRIPE_SECRET_KEY doesn't look like a test-mode key (sk_test_...) -- refusing to run against what might be a live account.");
    process.exit(1);
  }
  const stripe = new Stripe(key);

  for (const plan of PLANS) await ensurePrice(stripe, plan);

  const urls = process.argv.slice(2);
  if (urls.length === 0) {
    console.log("\nNo webhook URL(s) given. Rerun as:");
    console.log("  node --env-file=.dev.vars db/stripe-setup.mjs <staging-url>/webhooks/stripe <production-url>/webhooks/stripe");
    return;
  }
  for (const url of urls) await ensureWebhook(stripe, url);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
