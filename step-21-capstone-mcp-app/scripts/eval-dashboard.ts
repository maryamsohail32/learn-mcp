// Step 19 free dashboard intent eval: checks the server-side
// question to view mapping against 20 realistic prompts. It does
// not call a paid model; the manual Claude and ChatGPT pass is
// the real-model evidence, recorded in NOTES.md.
import { readFileSync } from "node:fs";
import { viewForQuestion } from "../src/dashboard";

const dataset = JSON.parse(
  readFileSync(new URL("../evals/dashboard-intents.json", import.meta.url), "utf8")
) as { prompts: { id: number; prompt: string; expected_view: string }[] };
let passed = 0;
for (const row of dataset.prompts) {
  const got = viewForQuestion(row.prompt);
  const ok = got === row.expected_view;
  if (ok) passed++;
  console.log(`${ok ? "PASS" : "FAIL"}  #${row.id} "${row.prompt}" -> ${got} (expected ${row.expected_view})`);
}
console.log(`\nDashboard intent eval: ${passed}/${dataset.prompts.length} passed.`);
process.exit(passed === dataset.prompts.length ? 0 : 1);
