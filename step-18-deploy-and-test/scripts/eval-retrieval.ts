// The retrieval eval (book lesson 19.16): a fixed question set that
// fails loudly when search gets worse.
//
// Run with: npm run eval:retrieval
//
// It loads each company's policy file into the in-memory store with
// the deterministic test embedder, asks the twelve questions in
// evals/retrieval.json (six per company: five the policy answers,
// one it does not), and reports found-in-the-top-three and correct
// abstentions. Exit code is non-zero if any answered question misses
// its expected line in the top three, or any off-topic question
// fails to abstain, so CI can gate on it.
//
// Honest scope: this measures the search logic (splitting,
// threshold, abstention, company scoping) with the test embedder,
// deterministically and with no network. It does not measure the
// live bge-m3 model's quality. That measurement is the live Claude
// and ChatGPT run recorded in NOTES.md, with the same questions.

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { testEmbedder } from "../src/embed";
import { createRetrievalService, memoryRetrievalStore } from "../src/retrieval";
import type { TenantContext } from "../src/tenant-context";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

interface EvalQuestion {
  question: string;
  expectLine: number | "abstain";
}
interface EvalCompany {
  company: string;
  policyFile: string;
  questions: EvalQuestion[];
}

function ctxFor(company: string): TenantContext {
  return {
    orgId: `eval-${company}`,
    orgName: `${company} company`,
    userId: "eval-user",
    userName: "Eval",
    userEmail: "eval@example.com",
    role: "admin",
    tier: company === "enterprise" ? "enterprise" : "shared",
    bindingName: company === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE",
    requestId: "eval",
  };
}

async function main(): Promise<void> {
  const spec = JSON.parse(readFileSync(join(ROOT, "evals", "retrieval.json"), "utf8")) as {
    document: string;
    companies: EvalCompany[];
  };
  const embedder = testEmbedder();
  const store = memoryRetrievalStore();
  const service = createRetrievalService({ store, embedder });

  let answeredTotal = 0;
  let answeredFound = 0;
  let abstainTotal = 0;
  let abstainCorrect = 0;

  for (const company of spec.companies) {
    const ctx = ctxFor(company.company);
    const text = readFileSync(join(ROOT, company.policyFile), "utf8");
    await service.addPolicyDocument(ctx, { title: spec.document, text });
    console.log(`\n== ${company.company} (${company.policyFile}) ==`);
    for (const q of company.questions) {
      const result = await service.searchSalesPolicy(ctx, q.question);
      if (q.expectLine === "abstain") {
        abstainTotal++;
        const ok = result.abstained;
        if (ok) abstainCorrect++;
        console.log(`${ok ? "PASS" : "FAIL"}  abstain: "${q.question}" (abstained: ${result.abstained})`);
      } else {
        answeredTotal++;
        const lines = result.passages.map((p) => p.line);
        const ok = !result.abstained && lines.includes(q.expectLine);
        if (ok) answeredFound++;
        console.log(
          `${ok ? "PASS" : "FAIL"}  line ${q.expectLine}: "${q.question}" ` +
            `(got lines ${lines.join(", ") || "none"}, similarities ${result.passages.map((p) => p.similarity.toFixed(3)).join(", ") || "none"})`
        );
      }
    }
  }

  console.log(
    `\nFound in top three: ${answeredFound}/${answeredTotal}. Correct abstentions: ${abstainCorrect}/${abstainTotal}. ` +
      `Threshold ${embedder.threshold} (${embedder.name}).`
  );
  if (answeredFound < answeredTotal || abstainCorrect < abstainTotal) {
    console.error("Retrieval eval FAILED: search got worse. Do not deploy until this passes.");
    process.exit(1);
  }
  console.log("Retrieval eval passed.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
