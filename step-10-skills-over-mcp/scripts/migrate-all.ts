// Migrate EVERY tenant database (step 08).
//
// Run with: npm run db:migrate:all
//
// One deployment, two kinds of database: the shared Neon database
// and each dedicated enterprise database. Every one of them must
// carry the same numbered migrations, or the same tool code would
// meet different schemas behind the tenant router. This script is
// the one place that keeps them in step: it runs the real migration
// runner (scripts/migrate.ts) against every tenant database it is
// told about.
//
// Which databases: the ones with a connection string in .dev.vars
// (or the environment):
//   DATABASE_URL              the shared database, owner role.
//   ENTERPRISE_DATABASE_URL   the dedicated enterprise database,
//                             owner role.
// Add a line per future dedicated database and this script covers
// it too; the runner skips files already applied, so re-running is
// safe.
//
// The connector-role ordering problem, handled honestly: migration
// 0005 (and 0006) create policies TO the stockroom_app role, so the
// role must exist before they run. On a brand-new dedicated
// database the tables do not exist yet either, so
// db/connector-role.sql (which grants on the tables) can only run
// AFTER migrations 0001 to 0004. For a database where the role is
// missing, this script therefore applies only 0001 to 0004, then
// prints exactly what to do next (run db/connector-role.sql in that
// database's SQL Editor, then run this script again) instead of
// dying halfway with a raw policy error. The shared database, which
// already has the role, is migrated in full in the same run.
//
// Connections here use the pg driver (not the Neon HTTP driver the
// single-database runner uses): one code path must cover every
// tenant database, and pg speaks to all of them, Neon included.

import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createPostgresAdapter } from "../src/db";
import { runMigrations } from "./migrate";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS_DIR = join(ROOT, "db", "migrations");
const DEV_VARS = join(ROOT, ".dev.vars");

// Migrations that need the connector role to exist first: the ones
// that create policies TO stockroom_app.
const ROLE_REQUIRED_FROM = "0005";

export interface TenantDatabaseTarget {
  name: string;
  url: string;
}

export interface MigrateAllResult {
  name: string;
  applied: string[];
  roleMissing: boolean;
}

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

// A migrations directory holding only the files before the
// role-required ones, for a database whose connector role does not
// exist yet.
function preRoleDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "step07-mig-prerole-"));
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
    if (file.slice(0, 4) < ROLE_REQUIRED_FROM) {
      copyFileSync(join(MIGRATIONS_DIR, file), join(dir, file));
    }
  }
  return dir;
}

export async function migrateAll(
  targets: TenantDatabaseTarget[],
  log: (line: string) => void = () => {},
  skipVersions: string[] = []
): Promise<MigrateAllResult[]> {
  const results: MigrateAllResult[] = [];
  for (const target of targets) {
    const sql = createPostgresAdapter(target.url);
    const roleRows = await sql.query(
      `SELECT COUNT(*) AS n FROM pg_roles WHERE rolname = 'stockroom_app'`
    );
    const roleExists = Number(roleRows[0]?.n ?? 0) > 0;
    log(`== ${target.name}: connector role ${roleExists ? "exists" : "MISSING"}`);
    const applied = await runMigrations(
      sql,
      roleExists ? MIGRATIONS_DIR : preRoleDir(),
      (line) => log(`   ${line}`),
      skipVersions
    );
    results.push({ name: target.name, applied, roleMissing: !roleExists });
    if (!roleExists) {
      log(
        `   NEXT STEP for ${target.name}: run db/connector-role.sql in this database's SQL Editor ` +
          `(replace CHANGE_ME with that database's own connector password first), then run npm run db:migrate:all again.`
      );
    }
  }
  return results;
}

async function main() {
  const vars = { ...loadDevVars(DEV_VARS), ...process.env } as Record<string, string>;
  const targets: TenantDatabaseTarget[] = [];
  if (vars.DATABASE_URL) targets.push({ name: "shared", url: vars.DATABASE_URL });
  if (vars.ENTERPRISE_DATABASE_URL) {
    targets.push({ name: "enterprise", url: vars.ENTERPRISE_DATABASE_URL });
  }
  if (targets.length === 0) {
    console.error(
      "No tenant databases configured. Put DATABASE_URL (shared) and ENTERPRISE_DATABASE_URL (enterprise) in .dev.vars, owner role strings, or export them."
    );
    process.exit(1);
  }
  const results = await migrateAll(targets, (line) => console.log(line));
  for (const r of results) {
    console.log(
      `${r.name}: ${r.applied.length > 0 ? `applied ${r.applied.join(", ")}` : "nothing new to apply"}` +
        (r.roleMissing ? " (connector role still missing: see the NEXT STEP line above)" : "")
    );
  }
  if (results.some((r) => r.roleMissing)) {
    console.log("One or more databases still need the connector role. Follow the NEXT STEP lines, then run this again.");
    process.exit(2);
  }
  console.log("All tenant databases migrated.");
}

const isMain =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
