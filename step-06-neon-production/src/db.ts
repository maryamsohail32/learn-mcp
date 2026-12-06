// The Neon connection for this Worker, through Cloudflare Hyperdrive.
//
// Step 05 reached Neon with the HTTP driver (@neondatabase/serverless):
// each query was one HTTPS request, which works from a Worker because
// Workers have no TCP sockets. Step 06 switches to the production
// shape: Hyperdrive pools Postgres connections for the Worker, and the
// Worker talks the normal Postgres wire protocol through the pg driver
// (node-postgres). Hyperdrive gives the Worker a connection string
// (env.HYPERDRIVE.connectionString); pg opens one client per request
// against it, and Hyperdrive reuses the real database connections
// behind the scenes. That is why a hundred short tool calls do not
// open a hundred connections to Neon.
//
// The local scripts (migrate, seed, data matrix) still run in Node,
// where TCP sockets exist, so they connect directly: migrate and seed
// keep the Neon HTTP driver, and the data matrix uses pg with the
// connector role's connection string. createNeonAdapter below is kept
// for those scripts.
//
// The connection string is never a var in wrangler.jsonc and never in
// git. The Worker gets it from the Hyperdrive binding; the scripts get
// theirs from .dev.vars. See .dev.vars.example.
//
// Two interfaces, one seam:
// - QueryClient: one method, query(text, params), with $1, $2
//   placeholders. Every sales query in src/sales.ts and src/orders.ts
//   takes this, so the same code runs inside a transaction or alone.
// - DbPool: query() for a single statement, plus withClient() which
//   hands out one dedicated client for a whole transaction. forTenant
//   (src/tenant.ts) is the only caller of withClient: it opens a
//   transaction, sets the company for that transaction only, runs the
//   tool's queries, and commits. A pooled connection never carries one
//   company's setting into another company's call.

import { Client } from "pg";
import { neon } from "@neondatabase/serverless";

export interface QueryClient {
  query(text: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
}

// SqlAdapter is the step 05 name for the same shape; kept so the older
// files keep compiling unchanged.
export type SqlAdapter = QueryClient;

export interface DbPool extends QueryClient {
  withClient<T>(fn: (client: QueryClient) => Promise<T>): Promise<T>;
}

function pgClient(connectionString: string): Client {
  return new Client({ connectionString });
}

// The pg adapter: one pg client per call, closed in a finally so a
// failed query never leaks a connection. It works with any Postgres
// connection string. In production the string comes from Hyperdrive
// (env.HYPERDRIVE.connectionString); in local dev it can be a plain
// DATABASE_URL instead. Same code, same transaction behaviour: only
// the string's source changes.
export function createPostgresAdapter(connectionString: string): DbPool {
  async function runWithClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const client = pgClient(connectionString);
    try {
      await client.connect();
      return await fn(client);
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  const adapter: QueryClient = {
    async query(text: string, params: unknown[] = []) {
      return runWithClient(async (client) => {
        const result = await client.query(text, params as never[]);
        return result.rows as Record<string, unknown>[];
      });
    },
  };

  return {
    ...adapter,
    async withClient<T>(fn: (client: QueryClient) => Promise<T>): Promise<T> {
      return runWithClient(async (client) => {
        const tx: QueryClient = {
          async query(text: string, params: unknown[] = []) {
            const result = await client.query(text, params as never[]);
            return result.rows as Record<string, unknown>[];
          },
        };
        return fn(tx);
      });
    },
  };
}

// The production name for the same adapter: the Worker reaches Neon
// through Hyperdrive, so index.ts asks for the Hyperdrive adapter.
export const createHyperdriveAdapter = createPostgresAdapter;

// The Neon HTTP driver, for local scripts only. The Worker never uses
// this: it goes through Hyperdrive.
export function createNeonAdapter(databaseUrl: string): SqlAdapter {
  const sql = neon(databaseUrl);
  return {
    async query(text: string, params: unknown[] = []) {
      const rows = await sql.query(text, params);
      return rows as Record<string, unknown>[];
    },
  };
}

// Numbers come back from Neon as strings for NUMERIC, and as numbers
// for INTEGER. Dates come back as strings. Every tool normalizes with
// these helpers so the model always sees plain JSON numbers.
export function num(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function rowsAsNumbers(
  rows: Record<string, unknown>[],
  numericKeys: string[]
): Record<string, unknown>[] {
  return rows.map((row) => {
    const out: Record<string, unknown> = { ...row };
    for (const key of numericKeys) {
      if (key in out) out[key] = num(out[key]);
    }
    return out;
  });
}
