// Search by meaning: cited passages, or an honest abstention
// (book lessons 19.13 to 19.16).
//
// Three tools sit on this service:
// - search_sales_policy: embed the question, find the three nearest
//   passages in the signed-in company's own policy documents, and
//   return each with its document, line and similarity so the model
//   can cite it. Below the threshold it returns no passages and
//   abstained: true, with a message telling the model to say the
//   policies do not cover it. The closest wrong rule is worse than
//   no rule: it can cost a client real money.
// - find_products: the same search over product descriptions, so
//   "something for washing clothes" finds the detergent even though
//   the catalog never uses those words. Descriptions are embedded
//   lazily on first use and cached in the database.
// - add_policy_document (admin only): split a document into one
//   passage per rule, embed every passage, and replace the previous
//   version of that document in one transaction.
//
// Tenancy is the same as every other step: the company comes from
// the tenant context, never from a tool argument; every query runs
// through the tenant data layer (the router picked the database,
// forTenant set the company for the transaction), and the SQL also
// filters org_id = $1. Two guards, in case one ever has a bug. The
// passages table itself is under forced row-level security
// (migration 0007), so even a query with its WHERE clause removed
// cannot reach another company's passages.
//
// The store is an interface, like the settings cache in step 07:
// the SQL store below is what production runs; the in-memory store
// exists for the retrieval tests and the eval, which run with the
// deterministic test embedder and no database. The service logic
// (splitting, threshold, abstention, admin gate, replacement) is
// the same code in both.

import { cosineSimilarity, vectorLiteral, type Embedder } from "./embed";
import { num } from "./db";
import { requireAdmin, type TenantContext } from "./tenant-context";
import type { TenantDataLayer } from "./router";

export interface CitedPassage {
  document: string;
  line: number;
  content: string;
  similarity: number;
}

export interface PolicySearchResult {
  abstained: boolean;
  threshold: number;
  passages: CitedPassage[];
  message: string;
}

export interface ProductHit {
  product_id: string;
  name: string;
  description: string;
  unit_price: number;
  similarity: number;
}

export interface ProductSearchResult {
  abstained: boolean;
  threshold: number;
  products: ProductHit[];
  message: string;
}

export interface PassageInput {
  line: number;
  content: string;
  embedding: number[];
}

export interface ProductRow {
  product_id: string;
  name: string;
  category: string;
  unit_price: number;
  description: string | null;
  embedding: number[] | null;
}

export interface RetrievalStore {
  /** The nearest passages for this company only, best first. */
  searchPassages(orgId: string, queryVector: number[], limit: number): Promise<CitedPassage[]>;
  /** Replace one document and all its passages, atomically. */
  replaceDocument(orgId: string, title: string, passages: PassageInput[]): Promise<void>;
  /** Every product in this company, with any cached description embedding. */
  listProducts(orgId: string): Promise<ProductRow[]>;
  /** Cache one product's description and its embedding. */
  saveProductEmbedding(
    orgId: string,
    productId: string,
    description: string,
    embedding: number[]
  ): Promise<void>;
  /** The nearest products for this company only, best first. */
  searchProducts(orgId: string, queryVector: number[], limit: number): Promise<ProductHit[]>;
}

// ---- Splitting a document into passages ----
//
// One passage per rule. A line that starts with a number ("3. ...")
// keeps that number as its line, so citations match the document a
// person reads. Unnumbered non-empty lines are numbered in order.
// Blank lines and markdown headings are skipped: they are layout,
// not rules.

export const MAX_DOCUMENT_CHARS = 20000;
export const MAX_PASSAGES = 100;

export class RetrievalValidationError extends Error {}

export function splitPassages(text: string): { line: number; content: string }[] {
  const passages: { line: number; content: string }[] = [];
  let nextLine = 1;
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const numbered = trimmed.match(/^(\d+)[.)]\s+(.*)$/);
    if (numbered) {
      const line = Number(numbered[1]);
      passages.push({ line, content: numbered[2].trim() });
      nextLine = Math.max(nextLine, line + 1);
    } else {
      passages.push({ line: nextLine, content: trimmed });
      nextLine += 1;
    }
  }
  return passages;
}

export function documentIdForTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "document";
}

// ---- Product descriptions ----
//
// The catalog rows carry a name, a category and a price, which is
// thin text to embed. The description says what the product is for,
// in the words a person might ask with. Known products get a written
// description; anything else falls back to its name and category, so
// a new catalog row still searches sensibly before anyone writes
// copy for it.

const PRODUCT_DESCRIPTIONS: Record<string, string> = {
  "Wheat Flour 10kg": "Wheat flour atta for roti, bread and baking. A 10kg bag of staple flour for daily cooking.",
  "Basmati Rice 5kg": "Basmati rice, long grain rice for biryani, pulao and everyday meals. A 5kg bag.",
  "Cooking Oil 1L": "Cooking oil for frying and everyday cooking in the kitchen. A 1 litre bottle.",
  "Sugar 5kg": "Sugar, a sweetener for chai, tea, desserts and baking. A 5kg bag.",
  "Tea 500g": "Tea leaves for making chai and hot tea drinks. A 500g pack.",
  "Soap Bar 4-pack": "Soap bars for bathing, shower and body washing. A pack of four bars for personal hygiene.",
  "Shampoo 400ml": "Shampoo for washing hair. A 400ml bottle for hair care.",
  "Detergent 2kg": "Laundry detergent powder for washing clothes. A 2kg pack for laundry.",
  "Dish Soap 1L": "Dish soap liquid for washing dishes, plates and kitchen utensils. A 1 litre bottle.",
  "Floor Cleaner 5L": "Floor cleaner liquid for cleaning and mopping floors. A 5 litre bottle.",
  "Instant Noodles 8-pack": "Instant noodles, a quick snack meal that cooks in minutes. A pack of eight.",
};

export function describeProduct(name: string, category: string): string {
  return PRODUCT_DESCRIPTIONS[name] ?? `${name}. A ${category} product in the catalog.`;
}

// ---- The service ----

export interface RetrievalService {
  searchSalesPolicy(ctx: TenantContext, question: string): Promise<PolicySearchResult>;
  findProducts(ctx: TenantContext, query: string): Promise<ProductSearchResult>;
  addPolicyDocument(
    ctx: TenantContext,
    input: { title: string; text: string }
  ): Promise<{ document: string; passages: number }>;
}

export function createRetrievalService(deps: {
  store: RetrievalStore;
  embedder: Embedder;
  threshold?: number;
}): RetrievalService {
  const { store, embedder } = deps;
  const threshold = deps.threshold ?? embedder.threshold;

  return {
    async searchSalesPolicy(ctx, question) {
      const trimmed = question?.trim();
      if (!trimmed) {
        throw new RetrievalValidationError("Ask a question about the sales policy, for example: can I give a 15 percent discount to a new customer?");
      }
      const [queryVector] = await embedder.embed([trimmed]);
      const nearest = await store.searchPassages(ctx.orgId, queryVector, 3);
      const passages = nearest.filter((p) => p.similarity >= threshold);
      if (passages.length === 0) {
        return {
          abstained: true,
          threshold,
          passages: [],
          message:
            `No passage in ${ctx.orgName}'s sales policy is close enough to this question ` +
            `(best similarity ${nearest.length ? nearest[0].similarity.toFixed(3) : "none"}, threshold ${threshold}). ` +
            "Say plainly that the policies do not cover this and the user should ask their manager. " +
            "Do not answer from memory and do not offer the closest rule instead.",
        };
      }
      return {
        abstained: false,
        threshold,
        passages,
        message:
          "Answer only from these passages and cite each one you use as document and line, " +
          "for example (Sales Policy, line 1). If the passages do not fully answer the question, say so.",
      };
    },

    async findProducts(ctx, query) {
      const trimmed = query?.trim();
      if (!trimmed) {
        throw new RetrievalValidationError("Say what the product is for, for example: something for washing clothes.");
      }
      // Lazy embedding: any product without a cached description
      // embedding gets one now, through the same embedder, and the
      // vector is stored so the next search is a plain lookup. This
      // is what makes find_products work on the existing catalog
      // with no separate embed script and no API token.
      const products = await store.listProducts(ctx.orgId);
      const missing = products.filter((p) => !p.embedding);
      if (missing.length > 0) {
        const descriptions = missing.map((p) => p.description ?? describeProduct(p.name, p.category));
        const vectors = await embedder.embed(descriptions);
        for (let i = 0; i < missing.length; i++) {
          await store.saveProductEmbedding(ctx.orgId, missing[i].product_id, descriptions[i], vectors[i]);
        }
      }
      const [queryVector] = await embedder.embed([trimmed]);
      const nearest = await store.searchProducts(ctx.orgId, queryVector, 3);
      const hits = nearest.filter((p) => p.similarity >= threshold);
      if (hits.length === 0) {
        return {
          abstained: true,
          threshold,
          products: [],
          message:
            `Nothing in ${ctx.orgName}'s catalog matches that by meaning ` +
            `(best similarity ${nearest.length ? nearest[0].similarity.toFixed(3) : "none"}, threshold ${threshold}). ` +
            "Say plainly that the catalog does not seem to carry it. Do not invent a product.",
        };
      }
      return {
        abstained: false,
        threshold,
        products: hits,
        message: "These are the closest products by meaning in this company's catalog. Name them with their prices; do not invent products that are not listed.",
      };
    },

    async addPolicyDocument(ctx, input) {
      requireAdmin(ctx, "add a policy document");
      const title = input.title?.trim();
      const text = input.text ?? "";
      if (!title || title.length > 120) {
        throw new RetrievalValidationError("Give the document a short title, for example: Sales Policy.");
      }
      if (!text.trim()) {
        throw new RetrievalValidationError("The document text is empty. Paste the policy rules, one numbered rule per line.");
      }
      if (text.length > MAX_DOCUMENT_CHARS) {
        throw new RetrievalValidationError(
          `That document is ${text.length} characters; the limit is ${MAX_DOCUMENT_CHARS}. Split it into shorter documents, one topic each. Nothing was stored.`
        );
      }
      const split = splitPassages(text);
      if (split.length === 0) {
        throw new RetrievalValidationError("No rules were found in that text. Put one numbered rule per line, for example: 1. Discounts up to 10 percent need no approval.");
      }
      if (split.length > MAX_PASSAGES) {
        throw new RetrievalValidationError(
          `That document splits into ${split.length} passages; the limit is ${MAX_PASSAGES}. Split it into shorter documents. Nothing was stored.`
        );
      }
      const vectors = await embedder.embed(split.map((p) => p.content));
      const passages: PassageInput[] = split.map((p, i) => ({ ...p, embedding: vectors[i] }));
      await store.replaceDocument(ctx.orgId, title, passages);
      return { document: title, passages: passages.length };
    },
  };
}

// ---- The SQL store (production) ----
//
// Every statement runs through the tenant data layer, so it runs in
// the routed database inside forTenant's transaction, with the
// company set from the verified token. The org_id filters stay in
// the SQL as the second guard. Similarity is 1 minus cosine
// distance: pgvector's <=> operator is cosine distance, so 1 is
// identical meaning and 0 is unrelated.

export function sqlRetrievalStore(data: TenantDataLayer): RetrievalStore {
  return {
    async searchPassages(orgId, queryVector, limit) {
      const rows = await data.run((tx) =>
        tx.query(
          `SELECT d.title AS document, p.line AS line, p.content AS content,
                  1 - (p.embedding <=> $2::vector) AS similarity
           FROM policy_passages p
           JOIN policy_documents d
             ON d.org_id = p.org_id AND d.document_id = p.document_id
           WHERE p.org_id = $1
           ORDER BY p.embedding <=> $2::vector
           LIMIT $3`,
          [orgId, vectorLiteral(queryVector), limit]
        )
      );
      return rows.map((r) => ({
        document: String(r.document),
        line: num(r.line),
        content: String(r.content),
        similarity: num(r.similarity),
      }));
    },

    async replaceDocument(orgId, title, passages) {
      const documentId = documentIdForTitle(title);
      // One data.run call is one transaction: the old version and
      // the new one can never half-exist. A failure anywhere rolls
      // the whole replacement back and the old policy stays live.
      await data.run(async (tx) => {
        await tx.query(
          `DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`,
          [orgId, documentId]
        );
        await tx.query(
          `INSERT INTO policy_documents (org_id, document_id, title)
           VALUES ($1, $2, $3)
           ON CONFLICT (org_id, document_id)
           DO UPDATE SET title = EXCLUDED.title, updated_at = now()`,
          [orgId, documentId, title]
        );
        for (const passage of passages) {
          await tx.query(
            `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
             VALUES ($1, $2, $3, $4, $5::vector)`,
            [orgId, documentId, passage.line, passage.content, vectorLiteral(passage.embedding)]
          );
        }
      });
    },

    async listProducts(orgId) {
      const rows = await data.run((tx) =>
        tx.query(
          `SELECT p.product_id, p.name, c.name AS category, p.unit_price,
                  p.description, p.description_embedding
           FROM products p
           JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
           WHERE p.org_id = $1
           ORDER BY p.name`,
          [orgId]
        )
      );
      return rows.map((r) => ({
        product_id: String(r.product_id),
        name: String(r.name),
        category: String(r.category),
        unit_price: num(r.unit_price),
        description: r.description === null || r.description === undefined ? null : String(r.description),
        embedding: parseVector(r.description_embedding),
      }));
    },

    async saveProductEmbedding(orgId, productId, description, embedding) {
      await data.run((tx) =>
        tx.query(
          `UPDATE products SET description = $3, description_embedding = $4::vector
           WHERE org_id = $1 AND product_id = $2`,
          [orgId, productId, description, vectorLiteral(embedding)]
        )
      );
    },

    async searchProducts(orgId, queryVector, limit) {
      const rows = await data.run((tx) =>
        tx.query(
          `SELECT p.product_id, p.name, p.description, p.unit_price,
                  1 - (p.description_embedding <=> $2::vector) AS similarity
           FROM products p
           WHERE p.org_id = $1 AND p.description_embedding IS NOT NULL
           ORDER BY p.description_embedding <=> $2::vector
           LIMIT $3`,
          [orgId, vectorLiteral(queryVector), limit]
        )
      );
      return rows.map((r) => ({
        product_id: String(r.product_id),
        name: String(r.name),
        description: String(r.description ?? ""),
        unit_price: num(r.unit_price),
        similarity: num(r.similarity),
      }));
    },
  };
}

// pg returns a vector column as its text form, "[0.1,0.2,...]".
function parseVector(value: unknown): number[] | null {
  if (Array.isArray(value)) return value.map(Number);
  if (typeof value !== "string" || !value.startsWith("[")) return null;
  const parsed = value.slice(1, -1).split(",").map(Number);
  return parsed.every((n) => Number.isFinite(n)) ? parsed : null;
}

// ---- The in-memory store (tests and the eval only) ----
//
// Same interface, same org scoping, cosine computed in code. It
// proves the service logic with no database and no network. It does
// not prove the SQL or pgvector; NOTES.md states that plainly.

export function memoryRetrievalStore(): RetrievalStore & {
  seedProducts(orgId: string, products: ProductRow[]): void;
} {
  const documents = new Map<string, Map<string, { title: string; passages: PassageInput[] }>>();
  const productsByOrg = new Map<string, ProductRow[]>();

  return {
    async searchPassages(orgId, queryVector, limit) {
      const docs = documents.get(orgId);
      if (!docs) return [];
      const hits: CitedPassage[] = [];
      for (const doc of docs.values()) {
        for (const passage of doc.passages) {
          hits.push({
            document: doc.title,
            line: passage.line,
            content: passage.content,
            similarity: cosineSimilarity(queryVector, passage.embedding),
          });
        }
      }
      return hits.sort((a, b) => b.similarity - a.similarity).slice(0, limit);
    },
    async replaceDocument(orgId, title, passages) {
      if (!documents.has(orgId)) documents.set(orgId, new Map());
      documents.get(orgId)!.set(documentIdForTitle(title), { title, passages });
    },
    async listProducts(orgId) {
      return (productsByOrg.get(orgId) ?? []).map((p) => ({ ...p }));
    },
    async saveProductEmbedding(orgId, productId, description, embedding) {
      const product = (productsByOrg.get(orgId) ?? []).find((p) => p.product_id === productId);
      if (product) {
        product.description = description;
        product.embedding = embedding;
      }
    },
    async searchProducts(orgId, queryVector, limit) {
      return (productsByOrg.get(orgId) ?? [])
        .filter((p) => p.embedding)
        .map((p) => ({
          product_id: p.product_id,
          name: p.name,
          description: p.description ?? "",
          unit_price: p.unit_price,
          similarity: cosineSimilarity(queryVector, p.embedding!),
        }))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, limit);
    },
    seedProducts(orgId, products) {
      productsByOrg.set(orgId, products.map((p) => ({ ...p })));
    },
  };
}
