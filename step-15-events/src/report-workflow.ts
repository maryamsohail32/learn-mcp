// The Cloudflare Workflow class for step 13: generate-sales-report.
//
// This file is deliberately thin. It extends WorkflowEntrypoint
// from cloudflare:workers, which only exists inside the Workers
// runtime, so it is kept apart from src/reports.ts: the report
// logic there runs unchanged in the local Node test suite with a
// fake step runner, while this class is what wrangler binds in the
// deployed Worker (binding GENERATE_SALES_REPORT, class
// GenerateSalesReportWorkflow, exported from src/worker.ts, the
// Worker entry point).
//
// Each step.do call is a named durable step: Cloudflare saves its
// result, retries it if it fails (3 retries, exponential backoff
// from 5 seconds, 5 minute timeout per attempt), and resumes the
// job where it left off after a crash or redeploy instead of
// starting again. That is why every step in src/reports.ts is
// written to be safe to run twice. step.waitForEvent pauses the
// instance for the admin approval: while it waits it uses no CPU,
// and approve_report sends the event that wakes it.

import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { createAuthFromEnv, type AuthEnv } from "./auth";
import { poolsFromEnv, type TenantEnv } from "./router";
import { createMembershipStore } from "./tenant-context";
import {
  runGenerateSalesReport,
  type ReportParams,
  type ReportRunOutcome,
  type ReportStepRunner,
} from "./reports";

export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(
    event: Readonly<WorkflowEvent<ReportParams>>,
    step: WorkflowStep
  ): Promise<ReportRunOutcome> {
    const env = this.env;
    const { db } = createAuthFromEnv(env as unknown as AuthEnv);
    const store = createMembershipStore(db);
    const pools = poolsFromEnv(env as unknown as TenantEnv);

    // The casts are honest: every step result and the approval
    // payload in src/reports.ts are plain JSON by design (that is
    // what makes them safe for Cloudflare to store between steps),
    // but the generic runner shape cannot prove serializability to
    // the WorkflowStep types.
    const runner: ReportStepRunner = {
      do: async (name, fn) =>
        step.do(
          name,
          {
            retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
            timeout: "5 minutes",
          },
          fn as () => Promise<never>
        ),
      waitForEvent: async (name, options) =>
        step.waitForEvent(name, {
          type: options.type,
          timeout: options.timeout as `${number} days`,
        }) as unknown as Promise<{ payload: never }>,
    };

    return runGenerateSalesReport({ store, pools }, event.payload, runner);
  }
}
