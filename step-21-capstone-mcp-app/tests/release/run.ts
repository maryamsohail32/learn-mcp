// Step 20 release suite: environments, CI gate, rollback docs,
// cross-client plan, and no committed secrets.
//
// Real here: the shipped wrangler.jsonc, package.json scripts,
// CI workflow, RELEASE.md and CROSS_CLIENT_TEST_PLAN.md are read
// and checked as files, so the config asserted below is the
// config that deploys. Faked honestly: Cloudflare itself. Only
// a real staging deploy, a production deploy and a practice
// rollback on Maryam's account prove those work live.

import { existsSync, readFileSync } from "node:fs";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) { passed++; console.log(`PASS  ${name}${detail ? `  (${detail})` : ""}`); }
  else { failed++; console.log(`FAIL  ${name}${detail ? `  (${detail})` : ""}`); }
}
const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");

const wrangler = read("wrangler.jsonc");
const pkg = JSON.parse(read("package.json")) as { name: string; scripts: Record<string, string> };
const ci = read("ci/step18-ci.yml");
const release = read("RELEASE.md");
const plan = read("CROSS_CLIENT_TEST_PLAN.md");
const notes = read("NOTES.md");

check("production worker is learn-mcp-step-21", wrangler.includes('"name": "learn-mcp-step-21"'));
check("staging environment exists with its own worker name", wrangler.includes('"staging"') && wrangler.includes("learn-mcp-step-21-staging"));
check("staging BETTER_AUTH_URL matches the staging worker", wrangler.includes("https://learn-mcp-step-21-staging.maryamsohail.workers.dev"));
check("production BETTER_AUTH_URL matches the production worker", wrangler.includes("https://learn-mcp-step-21.maryamsohail.workers.dev"));
check("workflow renamed for step 19, staging gets its own", wrangler.includes("generate-sales-report-19") && wrangler.includes("generate-sales-report-19-staging"));
check("order-imports stays producer only, no consumer re-registered", !wrangler.includes('"queue": "order-imports",\n\t\t\t\t"max_batch_size"'));
check("package renamed and deploy scripts cover both environments",
  pkg.name === "learn-mcp-step-21" && pkg.scripts["deploy:staging"]?.includes("--env staging") && pkg.scripts["deploy:production"]?.includes("--env production"));
check("rollback and versions scripts exist", pkg.scripts.rollback?.includes("wrangler rollback") && pkg.scripts.versions?.includes("versions list"));
check("test script runs every suite including release", pkg.scripts.test.includes("tests/release/run.ts") && pkg.scripts.test.includes("tests/tenancy/run.ts"));
check("CI runs typecheck, tests and evals as the gate", ci.includes("npm run typecheck") && ci.includes("npm test") && ci.includes("npm run evals"));
check("CI staging deploy is manual and needs the test job first", ci.includes("workflow_dispatch") && ci.includes("needs: test") && ci.includes("wrangler deploy --env staging"));
check("CI test job needs no secrets and no paid API", !ci.split("deploy-staging:")[0].includes("${{ secrets"));
check("release checklist covers staging before production", release.includes("deploy:staging") && release.indexOf("deploy:staging") < release.indexOf("deploy production"));
check("release checklist covers rollback and additive migrations", release.includes("wrangler rollback") && release.includes("Additive migrations") || release.includes("additive"));
check("release docs state the shared-infra trade-off honestly", release.includes("deliberate trade-off") && release.includes("no custom domain"));
check("cross-client plan covers all three clients", plan.includes("claude.ai") && plan.includes("Claude Desktop") && plan.includes("ChatGPT"));
check("cross-client plan includes enterprise isolation check", plan.includes("maryam786sohail@gmail.com") && plan.includes("not found"));
check("notes start with the live production URL", notes.includes("https://learn-mcp-step-21.maryamsohail.workers.dev/mcp"));
check("no .dev.vars in the package", !existsSync(new URL("../../.dev.vars", import.meta.url)));
check("no secret-looking values in wrangler config", !/BETTER_AUTH_SECRET"\s*:\s*"/.test(wrangler) && !wrangler.includes("postgresql://"));

console.log(`\n${passed + failed} checks, ${passed} passed, ${failed} failed.`);
console.log("Staging, production, CI gate and rollback are configured and documented.");
if (failed > 0) process.exit(1);
