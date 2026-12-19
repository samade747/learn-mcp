import { DurableObject } from "cloudflare:workers";
import type { EventType, OutboxEvent } from "./events";

export interface EventSubscription {
  eventTypes: EventType[];
  webhookUrl: string | null;
  updatedAt: number;
}

/**
 * One per company (named by tenantKey(identity) — "org:<orgId>", never
 * per user), holding every member's event subscriptions. The step 15
 * README's own trade-off question: this server picks one Durable Object
 * per company over one per user (step 11's UserState) because both this
 * step's events are company-wide — sales.threshold_reached in particular
 * has no single "owning" user — and a company-wide event needs exactly
 * one place to fan out to every subscriber, not a search across every
 * member's own object. The cost is that this object holds every member's
 * subscription, not just one person's, same as any other company-wide
 * Durable Object this server already keeps (none yet before this step).
 */
export class CompanyEvents extends DurableObject {
  async subscribe(userId: string, eventTypes: EventType[], webhookUrl: string | null): Promise<void> {
    const subs = (await this.ctx.storage.get<Record<string, EventSubscription>>("subscriptions")) ?? {};
    subs[userId] = { eventTypes, webhookUrl, updatedAt: Date.now() };
    await this.ctx.storage.put("subscriptions", subs);
  }

  async unsubscribe(userId: string): Promise<void> {
    const subs = (await this.ctx.storage.get<Record<string, EventSubscription>>("subscriptions")) ?? {};
    delete subs[userId];
    await this.ctx.storage.put("subscriptions", subs);
  }

  async listSubscriptions(): Promise<Record<string, EventSubscription>> {
    return (await this.ctx.storage.get<Record<string, EventSubscription>>("subscriptions")) ?? {};
  }
}

/**
 * Every webhook URL a company registers is checked here before it's ever
 * stored or called (step 15 README: "check each URL yourself ... rather
 * than relying on the platform to block internal addresses"). Workers has
 * no local DNS resolver to check where a hostname actually points, so
 * this is a best-effort syntactic check: https only, and the literal
 * host/IP isn't one of the well-known private, loopback or link-local
 * ranges. It cannot catch a public hostname that resolves to a private
 * address (DNS rebinding) — NOTES.md records this as this step's known
 * limit, not a solved problem.
 */
export function validateWebhookUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "Not a valid URL.";
  }
  if (url.protocol !== "https:") return "Webhook URLs must use https.";
  // Prompt 7's own risk review: a URL can carry userinfo
  // (https://user:pass@host/...) that some HTTP clients and some of this
  // URL's own future readers (a log line, a support ticket) would treat
  // very differently from the host that actually receives the request —
  // never a legitimate shape for a webhook target.
  if (url.username || url.password) return "Webhook URLs can't include a username or password.";

  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    return "Webhook URLs can't point at a local address.";
  }
  // A bare number (decimal or octal IPv4 obfuscation, e.g. 2130706433 for
  // 127.0.0.1) is never a real hostname either — rejected outright rather
  // than decoded, since decoding every historical IP-literal format
  // correctly is its own source of bugs.
  if (/^\d+$/.test(host)) return "Webhook URLs can't point at a private or loopback address.";
  if (isPrivateOrLoopbackLiteral(host)) {
    return "Webhook URLs can't point at a private or loopback address.";
  }
  return null;
}

function isPrivateOrLoopbackLiteral(host: string): boolean {
  // IPv4 literal?
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 127) return true; // loopback
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 169 && b === 254) return true; // link-local
    if (a === 0) return true;
    return false;
  }
  // IPv6 loopback/unique-local/link-local literals.
  if (host === "::1" || host === "[::1]") return true;
  if (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80")) return true;
  if (host.startsWith("[fc") || host.startsWith("[fd") || host.startsWith("[fe80")) return true;
  // An IPv4-mapped IPv6 literal wrapping a private/loopback address. The
  // URL parser normalizes the embedded IPv4 part into two hex groups
  // (::ffff:127.0.0.1 becomes [::ffff:7f00:1], not [::ffff:127.0.0.1]) —
  // converted back to dotted decimal and checked against the same IPv4
  // ranges above, rather than duplicating them, so the two can't drift apart.
  const mappedMatch = host.match(/^\[?::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]?$/i);
  if (mappedMatch) {
    const high = parseInt(mappedMatch[1]!, 16);
    const low = parseInt(mappedMatch[2]!, 16);
    const dotted = [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
    if (isPrivateOrLoopbackLiteral(dotted)) return true;
  }
  return false;
}

/**
 * Delivers one event to one subscriber's webhook: no redirects followed
 * (a 3xx is treated as a failure, not chased — the same README
 * instruction as validateWebhookUrl, applied at call time since a
 * redirect could point anywhere), a short timeout, and the event's own id
 * in a header so a receiver that gets it twice (queue retry, or this
 * step's own outbox sweep re-enqueuing a stuck event) can deduplicate.
 */
export async function deliverWebhook(webhookUrl: string, orgId: string, event: OutboxEvent): Promise<void> {
  const res = await fetch(webhookUrl, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/json", "X-Event-Id": event.eventId },
    body: JSON.stringify({ orgId, eventId: event.eventId, type: event.type, payload: event.payload, createdAt: event.createdAt }),
    signal: AbortSignal.timeout(5000),
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`Webhook ${webhookUrl} returned a redirect (${res.status}), which is never followed.`);
  }
  if (!res.ok) {
    throw new Error(`Webhook ${webhookUrl} returned ${res.status}.`);
  }
}
