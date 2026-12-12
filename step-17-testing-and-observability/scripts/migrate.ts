// Migration runner for the Neon database.
//
// Run with: npm run db:migrate
//
// It reads the numbered files in db/migrations/ in order, runs each
// one once, and records it in the schema_migrations table, so running
// it again is safe: finished files are skipped. A file that fails is
// NOT recorded, so the next run retries it.
//
// The connection string comes from DATABASE_URL in .dev.vars (local
// runs) or from the environment. It is never read from the code and
// never printed.
//
// One Neon detail: the HTTP driver runs one statement per call, so
// each migration file is split into single statements first. The
// splitter understands single-quoted strings (with '' escapes),
// double-quoted identifiers, line comments and block comments, so a
// semicolon inside a product name or a comment never splits a
// statement in the wrong place.

import { neon } from "@neondatabase/serverless";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { SqlAdapter } from "../src/db";
import { num } from "../src/db";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");
const DEV_VARS = join(dirname(fileURLToPath(import.meta.url)), "..", ".dev.vars");

function loadDevVars(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

// Split one SQL file into single statements. A semicolon only ends a
// statement when it is not inside a string, an identifier or a comment.
export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (inLineComment) {
      current += ch;
      if (ch === "\n") inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      current += ch;
      if (ch === "*" && next === "/") {
        current += next;
        i += 2;
        inBlockComment = false;
        continue;
      }
      i++;
      continue;
    }
    if (inSingle) {
      current += ch;
      if (ch === "'") {
        if (next === "'") {
          current += next;
          i += 2;
          continue;
        }
        inSingle = false;
      }
      i++;
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === '"') inDouble = false;
      i++;
      continue;
    }
    if (ch === "-" && next === "-") {
      inLineComment = true;
      current += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      current += ch;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      i++;
      continue;
    }
    if (ch === ";") {
      const statement = current.trim();
      if (statement) statements.push(statement);
      current = "";
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  const rest = current.trim();
  if (rest) statements.push(rest);
  return statements;
}

// The runner core: apply every numbered file in migrationsDir once,
// in order, through any SqlAdapter, and record each one. Exported so
// the test harness can run the real runner against an in-memory
// database; the live run just passes the Neon adapter.
export async function runMigrations(
  sql: SqlAdapter,
  migrationsDir: string,
  log: (line: string) => void = () => {},
  // Migration versions to leave unapplied. Only the local test
  // suite uses this, to skip 0007_semantic_search: the embedded
  // Postgres binaries carry no pgvector extension, so that file
  // cannot run locally. Production never skips anything.
  skipVersions: string[] = []
): Promise<string[]> {
  // Check first, then create: CREATE TABLE IF NOT EXISTS on a table
  // that already exists is not portable across engines, so the runner
  // asks the catalog instead of relying on it.
  const existsRows = await sql.query(
    `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'schema_migrations'`
  );
  if (num(existsRows[0]?.n) === 0) {
    await sql.query(
      `CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL)`
    );
  }
  const appliedRows = await sql.query(`SELECT version FROM schema_migrations ORDER BY version`);
  const applied = new Set(appliedRows.map((r) => String(r.version)));

  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const newlyApplied: string[] = [];
  for (const file of files) {
    const version = file.replace(/\.sql$/, "");
    if (skipVersions.includes(version)) {
      log(`SKIP ${file} (skipped by caller)`);
      continue;
    }
    if (applied.has(version)) {
      log(`SKIP ${file} (already applied)`);
      continue;
    }
    const text = readFileSync(join(migrationsDir, file), "utf8");
    const statements = splitStatements(text);
    log(`RUN  ${file} (${statements.length} statements)`);
    for (const statement of statements) {
      try {
        await sql.query(statement);
      } catch (error) {
        console.error(`FAILED in ${file}, statement:\n${statement.slice(0, 300)}`);
        throw error;
      }
    }
    await sql.query(`INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)`, [
      version,
      new Date().toISOString(),
    ]);
    newlyApplied.push(version);
    log(`DONE ${file}`);
  }
  return newlyApplied;
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL ?? loadDevVars(DEV_VARS).DATABASE_URL;
  if (!databaseUrl) {
    console.error("DATABASE_URL is not set. Put it in .dev.vars (copy .dev.vars.example first) or export it.");
    process.exit(1);
  }
  const sql = neon(databaseUrl);
  const adapter: SqlAdapter = {
    async query(text: string, params: unknown[] = []) {
      const rows = await sql.query(text, params);
      return rows as Record<string, unknown>[];
    },
  };
  const applied = await runMigrations(adapter, MIGRATIONS_DIR, (line) => console.log(line));
  if (applied.length === 0) {
    console.log("No new migrations to apply.");
  } else {
    console.log(`Applied ${applied.length} migration(s): ${applied.join(", ")}`);
  }
  console.log("All migrations applied.");
}

// Run only when executed directly (npm run db:migrate). The test
// harness imports splitStatements from this file without running the
// migration.
const isMain =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
