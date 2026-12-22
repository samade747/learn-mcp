import { DurableObject } from "cloudflare:workers";

export interface UsageResult {
  allowed: boolean;
  used: number;
  limit: number;
  month: string;
}

interface UsageState {
  month: string;
  count: number;
}

function currentMonthKey(): string {
  return new Date().toISOString().slice(0, 7); // "YYYY-MM"
}

/**
 * One per company (named `org:<orgId>` by src/tenant.ts's tenantKey with
 * no extra parts -- company-wide, never per user, the same reason
 * CompanyEvents isn't per user either), counting this company's tool
 * calls against its plan's monthly limit (this step's prompt 4). Like
 * UserState's own rate-limit counter, every method here runs to
 * completion before the next request's call into this same object
 * starts (the Durable Object input gate), so checkAndIncrement's
 * read-then-write is exact even under many concurrent calls -- the thing
 * prompt 5's own "twenty calls at once can't go past the limit" test
 * exists to prove.
 */
export class CompanyBilling extends DurableObject {
  async checkAndIncrement(limit: number): Promise<UsageResult> {
    const month = currentMonthKey();
    const state = (await this.ctx.storage.get<UsageState>("usage")) ?? { month, count: 0 };
    const current = state.month === month ? state : { month, count: 0 };
    if (current.count >= limit) {
      return { allowed: false, used: current.count, limit, month };
    }
    current.count += 1;
    await this.ctx.storage.put("usage", current);
    return { allowed: true, used: current.count, limit, month };
  }

  async getUsage(): Promise<{ used: number; month: string }> {
    const month = currentMonthKey();
    const state = (await this.ctx.storage.get<UsageState>("usage")) ?? { month, count: 0 };
    return { used: state.month === month ? state.count : 0, month };
  }
}
