// ONLY for the Better Auth CLI (`npm run db:generate` / `npm run db:migrate:local`).
// The CLI runs in Node and cannot provide a real D1 binding, so this file
// builds the same auth config (src/auth.ts) against a local SQLite file
// instead. The schema it creates is exactly what the D1 migration file
// must contain. Do not import this file from src/index.ts.
import { DatabaseSync } from "node:sqlite";
import { Kysely } from "kysely";
import { NodeSqliteDialect } from "@better-auth/kysely-adapter/node-sqlite-dialect";
import { createAuth } from "./src/auth";

const db = new Kysely<any>({
  dialect: new NodeSqliteDialect({
    database: new DatabaseSync("./db/auth-local.db"),
  }),
});

export const auth = createAuth(
  db,
  "http://localhost:8787",
  "cli-only-dummy-secret-not-used-for-signing"
).auth;
