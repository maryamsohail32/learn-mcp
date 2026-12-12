// Tenant plumbing: forTenant (one company, one transaction) and the
// tenant-scoped helpers every later step reuses.
//
// ---- forTenant (from step 06, unchanged) ----
//
// Book lesson 19.9: a pooled connection must never carry one
// company's setting into another company's call. The fix is to set
// the company inside the transaction, and only for that transaction:
//
//   BEGIN;
//   SELECT set_config('app.tenant_id', $1, true);
//   ... the tool's queries ...
//   COMMIT;
//
// The third argument, true, makes the setting local to the
// transaction: Postgres throws it away at COMMIT or ROLLBACK, so the
// connection goes back to the pool clean. The company id comes from
// the tenant context (src/tenant-context.ts), which is resolved from
// the verified token, never from a tool argument, so a model can
// never ask to be another company.
//
// Every data tool in this step runs inside forTenant, through the
// tenant router (src/router.ts), which picks the right database for
// the company first. The row-level security policies
// (db/migrations/0005_rls.sql) read the same setting, so the database
// itself filters every query to this company's rows. The org_id = $1
// filters in the SQL stay as well: two guards, in case one of them
// ever has a bug.
//
// If anything inside fails, the transaction rolls back, so a
// half-finished write (an order without its items, for example) can
// never be left behind.
//
// ---- The tenant-scoped helpers (new in step 07) ----
//
// Lesson 18.12: the company must be carried by everything the server
// stores or sends, not just by database rows. KV keys, Durable
// Object names, queue messages, Workflow params, tasks and events
// all need the company inside the name or the payload, or two
// companies can collide there even while their rows stay apart.
// These three helpers are the only way this server builds such
// names and payloads, so the company can never be forgotten:
//
// - tenantKey(ctx, ...parts): a KV key like "org:<orgId>:settings".
// - tenantObjectName(ctx, ...parts): a Durable Object name like
//   "org:<orgId>:user:<userId>" (step 11). Step 07 sketched this
//   helper with dashes before any object existed; step 11 uses the
//   colon form the submission checklist names, and since no object
//   was ever created under a dash name, nothing needs migrating.
// - TenantEnvelope: the { orgId, userId, requestId } carried with
//   every background message, Workflow run, task and event, and
//   re-checked with envelopeMatchesContext when it is handled, so a
//   message written for one company can never be handled as another.
//
// A part may not be empty and may not contain the separator: a part
// like "x:settings" could smuggle a second company's key shape into
// this company's namespace, so the helpers refuse it loudly instead
// of building a dangerous key.

import type { DbPool, QueryClient } from "./db";

export async function forTenant<T>(
  pool: DbPool,
  orgId: string,
  fn: (tx: QueryClient) => Promise<T>
): Promise<T> {
  return pool.withClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
}

// The helpers only need the company id (and, for the envelope, the
// user and request ids), so they take a small structural type: the
// full TenantContext from src/tenant-context.ts satisfies it, and a
// test can build a two-field object instead of a whole context.
export interface TenantScope {
  orgId: string;
}

function checkParts(parts: string[], separator: string): void {
  for (const part of parts) {
    if (!part || part.includes(separator)) {
      throw new Error(
        `Bad tenant key part "${part}": parts must be non-empty and may not contain "${separator}". ` +
          "A part with a separator could build another company's key by accident."
      );
    }
  }
}

/** A Workers KV key that starts with the company: org:<orgId>:<parts joined by ":">. */
export function tenantKey(ctx: TenantScope, ...parts: string[]): string {
  checkParts(parts, ":");
  return ["org", ctx.orgId, ...parts].join(":");
}

/** A Durable Object name that starts with the company: org:<orgId>[:<parts joined by ":">]. */
export function tenantObjectName(ctx: TenantScope, ...parts: string[]): string {
  checkParts([ctx.orgId, ...parts], ":");
  return ["org", ctx.orgId, ...parts].join(":");
}

// The tenant envelope: the company, the user and the request carried
// with every queue message, Workflow run, task and event (lesson
// 18.12). When the message is handled, the handler rebuilds its
// tenant context and calls envelopeMatchesContext before touching
// any data: a mismatch means the message was written for another
// company (or forged), and it must be refused, never handled.
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export function makeEnvelope(ctx: {
  orgId: string;
  userId: string;
  requestId: string;
}): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

export function envelopeMatchesContext(
  envelope: TenantEnvelope,
  ctx: { orgId: string; userId: string }
): boolean {
  return envelope.orgId === ctx.orgId && envelope.userId === ctx.userId;
}
