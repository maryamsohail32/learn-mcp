// forTenant: one company, one transaction, nothing shared.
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
// the verified token (resolved in D1 in src/index.ts), never from a
// tool argument, so a model can never ask to be another company.
//
// Every tool in this step runs inside forTenant. The row-level
// security policies (db/migrations/0005_rls.sql) read the same
// setting, so the database itself filters every query to this
// company's rows. The org_id = $1 filters in the SQL stay as well:
// two guards, in case one of them ever has a bug.
//
// If anything inside fails, the transaction rolls back, so a
// half-finished write (an order without its items, for example) can
// never be left behind.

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
