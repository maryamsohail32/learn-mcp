import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { SqlAdapter } from "./db";

// A deliberately BADLY designed tool, kept only for the step 05
// comparison in BAD_VS_GOOD.md. It is NOT registered in the live
// server (src/index.ts never imports this file).
//
// What is wrong with it, on purpose:
// 1. It takes raw SQL as a free-text string from the model and runs
//    it. The model can write any query at all: SELECT on any table,
//    UPDATE, DELETE, DROP. There is no allow-list and no review.
// 2. It has no tenant scope of its own. Nothing in the tool forces
//    org_id = the caller's company, so one wrong or malicious query
//    reads another company's sales.
// 3. There is no enum and no fixed question. The model must invent
//    table names, column names and joins from memory, and it will get
//    them wrong: a renamed column breaks every answer silently.
// 4. The same tool does reads and writes. Its annotations claim
//    readOnlyHint, which is a lie: the SQL it runs can delete data.
//    The host cannot protect the user from a tool that lies about
//    itself.
// 5. Its errors leak the database. A failed query returns the raw
//    Postgres error, including table names and constraint details,
//    which teaches an attacker the schema.
// 6. There is no way to test it. A tool whose behavior is "whatever
//    the model writes" has no fixed behavior to test, so no test can
//    ever say it is correct.

export function registerBadTool(server: McpServer, sql: SqlAdapter) {
  server.registerTool(
    "run_sql",
    {
      title: "Run SQL",
      description: "Run any SQL query against the sales database.",
      inputSchema: z.object({
        query: z.string().describe("The SQL to run."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false },
    },
    async ({ query }) => {
      try {
        const rows = await sql.query(query);
        return { content: [{ type: "text" as const, text: JSON.stringify(rows) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: `error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
