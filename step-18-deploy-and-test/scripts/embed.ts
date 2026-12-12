// Optional, test-embedder only: show how the two policy files split
// into passages and embed, with no network and no database.
//
// Run with: npm run embed
//
// This script deliberately does NOT load anything into Neon and
// needs no API token. The live policies are loaded through the
// add_policy_document tool in Claude, as each company's admin, so
// the passages are embedded by the Worker's AI binding with the
// real bge-m3 model and stored under that company's row-level
// security. Loading them from a laptop script would need a
// Cloudflare API token and would bypass the admin gate the tool
// exists to prove.

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { EMBEDDING_DIMENSIONS, testEmbedder } from "../src/embed";
import { splitPassages } from "../src/retrieval";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

async function main(): Promise<void> {
  const embedder = testEmbedder();
  for (const file of ["policies/shared-sales-policy.txt", "policies/enterprise-sales-policy.txt"]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    const passages = splitPassages(text);
    const vectors = await embedder.embed(passages.map((p) => p.content));
    console.log(`${file}: ${passages.length} passages, each embedded to ${vectors[0]?.length} numbers (expected ${EMBEDDING_DIMENSIONS}).`);
    for (const passage of passages) {
      console.log(`  line ${passage.line}: ${passage.content.slice(0, 80)}...`);
    }
  }
  console.log("\nNothing was stored. Load the live policies with add_policy_document in Claude, as each company's admin.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
