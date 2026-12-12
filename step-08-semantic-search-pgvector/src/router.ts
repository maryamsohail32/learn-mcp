// The tenant router: the one place that turns a tenant context into
// the right database connection (book lessons 18.9 and 19.7).
//
// Two tiers, one data layer:
//
// - shared: many companies in one Neon database (the step-07 branch),
//   reached through the HYPERDRIVE binding, with row-level security
//   doing the separation inside the database (step 06's design).
// - enterprise: a company with its own Neon database (its own Neon
//   project), reached through the HYPERDRIVE_ENTERPRISE binding,
//   with the same migrations applied there, including the same
//   row-level security with that database's own connector role:
//   defense in depth, so even inside a dedicated database the rows
//   are guarded by org_id.
//
// The router is deliberately boring: a map from binding name to a
// connection pool, built once per request from the Worker's env.
// Tool code never sees it. Tools receive a TenantDataLayer and call
// run(); which database answers is the router's business alone. That
// is what "no tool code knows which tier it is using" means in
// practice: the tier appears in the tenant context (for honest
// answers like list_my_companies) and in this file, and nowhere in a
// tool's logic.
//
// Where a connection string comes from, per binding: the Hyperdrive
// binding first (production), then a plain URL variable as the
// local-dev fallback, because wrangler dev has no real Hyperdrive
// behind the binding (DATABASE_URL for the shared database,
// ENTERPRISE_DATABASE_URL for the dedicated one). A binding with
// neither is simply absent from the map, and the router says so
// plainly when a company routes to it.

import { createHyperdriveAdapter, type DbPool, type QueryClient } from "./db";
import { forTenant } from "./tenant";
import type { TenantContext } from "./tenant-context";

export const SHARED_BINDING = "HYPERDRIVE";
export const ENTERPRISE_BINDING = "HYPERDRIVE_ENTERPRISE";

// The subset of the Worker env the router reads. index.ts passes the
// real env; the test suite passes the same shape built from local
// connection strings.
export interface TenantEnv {
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
}

export type TenantPools = Record<string, DbPool>;

export function poolsFromEnv(env: TenantEnv): TenantPools {
  const pools: TenantPools = {};
  const shared = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
  if (shared) pools[SHARED_BINDING] = createHyperdriveAdapter(shared);
  const enterprise = env.HYPERDRIVE_ENTERPRISE?.connectionString ?? env.ENTERPRISE_DATABASE_URL;
  if (enterprise) pools[ENTERPRISE_BINDING] = createHyperdriveAdapter(enterprise);
  return pools;
}

// The data layer every tool uses. run() is forTenant on the routed
// pool: the router chose the database, forTenant sets the company
// for one transaction on it, and the tool's queries run. A tool
// cannot reach a database except through here.
export interface TenantDataLayer {
  readonly orgId: string;
  readonly tier: TenantContext["tier"];
  readonly bindingName: string;
  run<T>(fn: (tx: QueryClient) => Promise<T>): Promise<T>;
}

export function createTenantDataLayer(
  ctx: TenantContext,
  pools: TenantPools
): TenantDataLayer {
  const pool = pools[ctx.bindingName];
  if (!pool) {
    throw new Error(
      `No database connection for binding ${ctx.bindingName} (company ${ctx.orgName}, tier ${ctx.tier}). ` +
        "Create the Hyperdrive config for that binding and put its id in wrangler.jsonc, " +
        "or set the matching URL variable for local dev."
    );
  }
  return {
    orgId: ctx.orgId,
    tier: ctx.tier,
    bindingName: ctx.bindingName,
    run: (fn) => forTenant(pool, ctx.orgId, fn),
  };
}
