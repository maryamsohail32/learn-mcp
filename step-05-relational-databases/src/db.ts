// The Neon connection for this Worker.
//
// Why this driver: Cloudflare Workers have no TCP sockets, so the
// normal Postgres drivers (node-postgres, pg) cannot connect. Neon
// offers an HTTP driver (@neondatabase/serverless) that sends each
// query as one HTTPS request, which works fine from a Worker. There is
// no connection pool to manage: every query is one HTTP call, and the
// driver keeps nothing between requests.
//
// The connection string is a Wrangler secret (DATABASE_URL), never a
// var in wrangler.jsonc and never in git. Locally it comes from
// .dev.vars. See .dev.vars.example.
//
// The SqlAdapter interface is the seam every other file uses: one
// method, query(text, params), which takes a SQL string with $1, $2
// placeholders and an array of parameters. The Worker builds it from
// the Neon driver; tests build the same interface over an in-memory
// Postgres. No file outside this one knows which driver is behind it.

import { neon } from "@neondatabase/serverless";

export interface SqlAdapter {
  query(text: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
}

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
