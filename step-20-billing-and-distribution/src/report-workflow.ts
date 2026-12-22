import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { forTenant, type DbEnv } from "./db";
import { getTierAndBinding, type TenantEnv } from "./tenant";
import { withSpan } from "./observability";
import { computeSummaries, fetchYearRangeOrders, markReportStep, publishReport, refuseReportForPlan, saveReportSummary, startReport } from "./reports";

/**
 * The tenant envelope (AGENTS.md: "Every queue message, Workflow run, task
 * and event carries the tenant envelope") plus this run's own id and the
 * calendar-year range to report on. Workflow params are serialized to JSON
 * and can be read back long after the run started, so this must stay plain
 * data — never a live object like a database client. The multi-year
 * confirmation (step 14's elicitation) already happened in
 * start_sales_report before this run is even created, so fromYear/toYear
 * here are always already confirmed.
 */
export interface SalesReportParams {
  orgId: string;
  userId: string;
  requestId: string;
  reportId: string;
  fromYear: number;
  toYear: number;
}

/** Sent by approve_report through instance.sendEvent(). */
export interface ReportApprovedPayload {
  approverUserId: string;
}

type Env = TenantEnv & DbEnv;

/**
 * Builds a year-end sales report in durable steps: each step.do's result is
 * saved by the Workflows engine, so a crash or redeploy resumes from the
 * last finished step instead of starting over. Each step opens its own
 * connection through forTenant rather than holding one open across steps —
 * a Workflow instance can be paused for hours (see the waitForEvent step
 * below), far longer than any database connection should be kept alive.
 * forTenant (not withTenantConnection, step 12's queue consumer uses that
 * one instead) is the right choice here because every step below does
 * exactly one unit of work in exactly one transaction; withTenantConnection
 * is only for a function that needs several short transactions of its own,
 * which none of these do.
 */
export class SalesReportWorkflow extends WorkflowEntrypoint<Env, SalesReportParams> {
  async run(event: WorkflowEvent<SalesReportParams>, step: WorkflowStep) {
    // One span per *invocation* of run(), not per full report: the engine
    // re-runs this method from the top on every resume after a pause or a
    // crash (step.do's own memoization is what skips the already-finished
    // steps), so a run that waited for approval shows up as more than one
    // short span rather than one long one. Cloudflare's own Workflows
    // dashboard is the place to see a report's true end-to-end duration
    // across a pause — see OBSERVABILITY.md.
    return withSpan("workflow.sales_report", { reportId: event.payload.reportId, orgId: event.payload.orgId }, () => runReport(event, step, this.env));
  }
}

async function runReport(event: WorkflowEvent<SalesReportParams>, step: WorkflowStep, env: Env) {
  const { orgId, userId, reportId, fromYear, toYear } = event.payload;

  // Looked up once and reused by every later step: a company's tier
  // (shared vs. its own dedicated database) doesn't change mid-run, and
  // re-deriving it each time would be one more Neon round trip per step
  // for no benefit.
  const { databaseBinding } = await step.do("resolve-tenant", () => getTierAndBinding(env, orgId));
  const route = { orgId, databaseBinding };

  // Idempotent: ON CONFLICT DO NOTHING (see reports.ts) means a retry of
  // this step after a crash never resets a report that later steps have
  // already moved forward.
  await step.do("start-report", () => forTenant(env, route, (client) => startReport(client, orgId, reportId, fromYear, toYear, userId)));

  // Idempotent: a plain SELECT. Re-running it after a crash just reads
  // the same rows again — nothing it does has a side effect.
  const lines = await step.do("fetch-orders", () => forTenant(env, route, (client) => fetchYearRangeOrders(client, orgId, fromYear, toYear)));
  await step.do("mark-fetched", () => forTenant(env, route, (client) => markReportStep(client, orgId, reportId, "fetched_orders")));

  // Idempotent: a pure function of its input, no I/O, so retrying it
  // always produces the exact same summary.
  const summary = await step.do("compute-summary", async () => computeSummaries(lines));
  await step.do("mark-summarized", () => forTenant(env, route, (client) => markReportStep(client, orgId, reportId, "computed_summary")));

  // Idempotent: a plain UPDATE to the same values every time.
  await step.do("save-summary", () => forTenant(env, route, (client) => saveReportSummary(client, orgId, reportId, summary)));

  // The instance now sits paused, using no CPU, until approve_report
  // sends a "report-approved" event or 24 hours pass — whichever comes
  // first. A paused instance's state (every step result so far) is
  // durably saved, so this survives a Worker redeploy exactly like any
  // other wait.
  const approval = await step
    .waitForEvent<ReportApprovedPayload>("wait-for-approval", { type: "report-approved", timeout: "24 hours" })
    .catch(() => null);

  // Prompt 5: a plan cancelled while this run sat waiting for approval
  // must stop the report right here, at this run's next check, rather
  // than publishing on a plan the company no longer has. company_plan
  // lives only in the shared database (NOTES.md), never the dedicated
  // one `route` may point at for an enterprise-tier company, so this is
  // always its own HYPERDRIVE-scoped read, independent of `route`.
  const planStatus = await step.do("check-plan-status", () =>
    forTenant(env, { orgId, databaseBinding: "HYPERDRIVE" }, async (client) => {
      const { rows } = await client.query<{ status: string }>("SELECT status FROM company_plan WHERE org_id = $1", [orgId]);
      return rows[0]?.status ?? "active";
    })
  );
  if (planStatus !== "active") {
    await step.do("refuse-for-plan", () => forTenant(env, route, (client) => refuseReportForPlan(client, orgId, reportId, planStatus)));
    return;
  }

  // The publish step always re-checks authority itself (see
  // publishReport's doc comment) rather than trusting anything captured
  // earlier in this run or in the event payload, so it's safe to retry
  // and safe against a stale approval.
  await step.do("publish-report", () =>
    forTenant(env, route, (client) => publishReport(client, env.AUTH_DB, orgId, reportId, approval?.payload.approverUserId ?? null, userId))
  );
}
