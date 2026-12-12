// The retrieval suite: search by meaning, citations, abstention and
// the company wall, with the deterministic test embedder and the
// in-memory store. No network, no database, same result every run.
//
// Run with: npm test (this suite runs after the tenancy suite)
//
// What it proves:
// - A policy question in the user's own words finds the right rule,
//   cited by document and line.
// - An off-topic question abstains instead of returning the closest
//   wrong rule.
// - One company's search never returns another company's passage,
//   even when both companies have a document with the same title
//   and the question matches the other company's wording better.
//   (Live, the same wall is forced row-level security plus the
//   org_id filter; here the store is keyed by company, so the
//   service logic is what is on trial.)
// - add_policy_document is admin only (member gets 403), replaces
//   the previous version, and refuses oversized documents.
// - find_products finds products by meaning, embeds descriptions
//   lazily and caches them, and abstains on a product the catalog
//   does not carry.
// - Every vector has 1,024 dimensions, and a bad embedder fails
//   loudly instead of storing a wrong-sized vector.
//
// Exit code: 0 only when every check passes.

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EMBEDDING_DIMENSIONS,
  testEmbedder,
  workersAiEmbedder,
  type Embedder,
} from "../../src/embed";
import {
  RetrievalValidationError,
  createRetrievalService,
  memoryRetrievalStore,
  splitPassages,
  type ProductRow,
} from "../../src/retrieval";
import { ForbiddenError, type TenantContext } from "../../src/tenant-context";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

function ctx(orgId: string, role: "admin" | "member"): TenantContext {
  return {
    orgId,
    orgName: `${orgId} company`,
    userId: `u-${orgId}`,
    userName: "Test User",
    userEmail: "test@example.com",
    role,
    tier: orgId === "org-enterprise" ? "enterprise" : "shared",
    bindingName: orgId === "org-enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE",
    requestId: "test",
  };
}

const PRODUCTS: ProductRow[] = [
  { product_id: "P1", name: "Wheat Flour 10kg", category: "Pantry", unit_price: 1100, description: null, embedding: null },
  { product_id: "P2", name: "Detergent 2kg", category: "Household", unit_price: 950, description: null, embedding: null },
  { product_id: "P3", name: "Shampoo 400ml", category: "Personal Care", unit_price: 650, description: null, embedding: null },
  { product_id: "P4", name: "Tea 500g", category: "Pantry", unit_price: 800, description: null, embedding: null },
];

async function main(): Promise<void> {
  console.log("== Retrieval suite: citations, abstention, company wall ==");
  const embedder = testEmbedder();
  const store = memoryRetrievalStore();
  const service = createRetrievalService({ store, embedder });
  const sharedAdmin = ctx("org-shared", "admin");
  const enterpriseAdmin = ctx("org-enterprise", "admin");
  const sharedMember = ctx("org-shared", "member");

  const sharedPolicy = readFileSync(join(ROOT, "policies", "shared-sales-policy.txt"), "utf8");
  const enterprisePolicy = readFileSync(join(ROOT, "policies", "enterprise-sales-policy.txt"), "utf8");

  // Splitting: one passage per numbered rule, line numbers kept.
  const split = splitPassages(sharedPolicy);
  check("policy splits into 8 passages, lines 1 to 8",
    split.length === 8 && split[0].line === 1 && split[7].line === 8,
    `${split.length} passages`);

  // Dimensions: every vector the test embedder makes is 1,024 long.
  const [vector] = await embedder.embed(["discount rules"]);
  check("test embedder vectors have 1,024 dimensions", vector.length === EMBEDDING_DIMENSIONS);

  // A bad Workers AI response fails loudly, never stores.
  const badAi = workersAiEmbedder({ run: async () => ({ data: [[0.1, 0.2]] }) });
  let badThrew = false;
  try {
    await badAi.embed(["hello"]);
  } catch {
    badThrew = true;
  }
  check("a wrong-sized Workers AI vector is refused loudly", badThrew);

  // Load both policies under the same title, different companies.
  const addedShared = await service.addPolicyDocument(sharedAdmin, { title: "Sales Policy", text: sharedPolicy });
  const addedEnt = await service.addPolicyDocument(enterpriseAdmin, { title: "Sales Policy", text: enterprisePolicy });
  check("admin adds the shared policy, 8 passages", addedShared.passages === 8);
  check("admin adds the enterprise policy, 8 passages", addedEnt.passages === 8);

  // The same discount question, two companies, two different rules.
  const discountShared = await service.searchSalesPolicy(sharedAdmin, "Can I give a 12 percent discount to a regular customer?");
  check("shared discount question cites Sales Policy line 1 (10 percent, max 15)",
    !discountShared.abstained && discountShared.passages[0]?.line === 1 &&
      discountShared.passages[0]?.content.includes("15 percent"),
    discountShared.passages.map((p) => `line ${p.line} ${p.similarity.toFixed(3)}`).join(", "));
  const discountEnt = await service.searchSalesPolicy(enterpriseAdmin, "Can I give a 12 percent discount to a regular customer?");
  check("enterprise discount question cites its own line 1 (5 percent, max 8), never the shared rule",
    !discountEnt.abstained && discountEnt.passages[0]?.line === 1 &&
      discountEnt.passages[0]?.content.includes("8 percent") &&
      discountEnt.passages.every((p) => !p.content.includes("15 percent")),
    discountEnt.passages.map((p) => `line ${p.line} ${p.similarity.toFixed(3)}`).join(", "));

  // Cross-tenant: a question worded like the shared delivery rule
  // (free above 20,000) asked as enterprise must not return the
  // shared passage with 20,000 in it.
  const deliveryEnt = await service.searchSalesPolicy(enterpriseAdmin, "Is delivery free on orders above 20,000 PKR in Karachi?");
  check("enterprise search never returns the shared company's passage",
    deliveryEnt.passages.every((p) => !p.content.includes("20,000")),
    deliveryEnt.passages.map((p) => `line ${p.line}`).join(", ") || "abstained");

  // Abstention: off-topic questions get no passages, in both companies.
  const wifi = await service.searchSalesPolicy(sharedAdmin, "What is the office wifi password?");
  check("off-topic question abstains with no passages",
    wifi.abstained && wifi.passages.length === 0 && wifi.message.includes("do not cover"));
  const insurance = await service.searchSalesPolicy(enterpriseAdmin, "Do we offer health insurance to employees?");
  check("enterprise off-topic question abstains too", insurance.abstained && insurance.passages.length === 0);

  // Member gate: a member cannot add or replace a policy document.
  let memberRefused = false;
  try {
    await service.addPolicyDocument(sharedMember, { title: "Sales Policy", text: sharedPolicy });
  } catch (error) {
    memberRefused = error instanceof ForbiddenError && error.message.includes("403");
  }
  check("a member calling add_policy_document is refused (403)", memberRefused);

  // Oversized document refused, nothing stored.
  let oversizedRefused = false;
  try {
    await service.addPolicyDocument(sharedAdmin, { title: "Huge", text: "1. " + "x".repeat(21000) });
  } catch (error) {
    oversizedRefused = error instanceof RetrievalValidationError;
  }
  check("an oversized document is refused with a clear error", oversizedRefused);

  // Replacement: adding the same title again replaces the old rules.
  const updated = sharedPolicy.replace("exceed 15 percent", "exceed 12 percent");
  await service.addPolicyDocument(sharedAdmin, { title: "Sales Policy", text: updated });
  const afterReplace = await service.searchSalesPolicy(sharedAdmin, "What is the maximum discount ever allowed?");
  check("re-adding a document replaces the previous version",
    afterReplace.passages.every((p) => !p.content.includes("15 percent")) &&
      afterReplace.passages.some((p) => p.content.includes("12 percent")),
    afterReplace.passages.map((p) => `line ${p.line}`).join(", "));

  // Products by meaning, with lazy embedding and caching.
  store.seedProducts("org-shared", PRODUCTS);
  const laundry = await service.findProducts(sharedAdmin, "something for washing clothes");
  check("find_products finds detergent by meaning",
    !laundry.abstained && laundry.products[0]?.name === "Detergent 2kg",
    laundry.products.map((p) => `${p.name} ${p.similarity.toFixed(3)}`).join(", "));
  const cached = await store.listProducts("org-shared");
  check("product descriptions were embedded lazily and cached",
    cached.every((p) => p.embedding !== null && p.description !== null));
  const cold = await service.findProducts(sharedAdmin, "something for keeping vaccines cold");
  check("find_products abstains on a product the catalog does not carry",
    cold.abstained && cold.products.length === 0,
    cold.message.slice(0, 80));

  // The other company has no products seeded here: its search must
  // not borrow the shared catalog.
  const entProducts = await service.findProducts(enterpriseAdmin, "something for washing clothes");
  check("enterprise product search never returns the shared catalog",
    entProducts.abstained && entProducts.products.length === 0);

  console.log(`\n${passed + failed} checks, ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    console.log("Retrieval does NOT cite and abstain correctly yet. Do not deploy until every check passes.");
    process.exit(1);
  }
  console.log("Search cites its source, abstains when it should, and stays inside the company.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
