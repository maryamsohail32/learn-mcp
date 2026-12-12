// Embeddings: turning text into numbers so search can work by
// meaning (book lessons 19.13 to 19.15, field guide F4).
//
// One model everywhere: @cf/baai/bge-m3 on Workers AI, through the
// AI binding. The question and the passages MUST be embedded by the
// same model, or their numbers live in different spaces and the
// similarity between them means nothing. Every vector is checked to
// have exactly 1,024 numbers, because the database column is
// vector(1024) and a wrong-sized vector would fail later, further
// from the cause.
//
// The test embedder is deterministic and needs no network: it hashes
// each word (with a small synonym map) into the same 1,024 slots.
// It exists for unit tests, CI and the retrieval eval, so those runs
// are repeatable. It is NOT the real model: its similarities are on
// a different scale, which is why each embedder carries its own
// recommended threshold. Production uses Workers AI unless the
// EMBEDDER variable is set to "test" on purpose.

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

export interface Embedder {
  readonly name: string;
  /** Lowest similarity this embedder's search accepts before abstaining. */
  readonly threshold: number;
  embed(texts: string[]): Promise<number[][]>;
}

function checkVectors(vectors: number[][], expectedCount: number, source: string): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error(
      `${source} returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${expectedCount} texts. Nothing was stored.`
    );
  }
  for (const vector of vectors) {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `${source} returned a vector with ${Array.isArray(vector) ? vector.length : "no"} numbers, expected ${EMBEDDING_DIMENSIONS}. Nothing was stored.`
      );
    }
    if (vector.some((n) => typeof n !== "number" || !Number.isFinite(n))) {
      throw new Error(`${source} returned a vector with a non-number in it. Nothing was stored.`);
    }
  }
  return vectors;
}

// The slice of the Workers AI binding this file uses. The generated
// Env type carries the full Ai type; this small shape keeps the
// helper testable with a fake binding.
export interface AiBinding {
  run(model: string, input: { text: string[] }): Promise<unknown>;
}

export function workersAiEmbedder(ai: AiBinding): Embedder {
  return {
    name: EMBEDDING_MODEL,
    // bge-m3 cosine similarities for a matching rule usually land
    // well above this; an unrelated question usually lands below.
    // The eval set is how this number gets checked, not guessed.
    threshold: 0.55,
    async embed(texts: string[]): Promise<number[][]> {
      if (texts.length === 0) return [];
      const result = (await ai.run(EMBEDDING_MODEL, { text: texts })) as {
        data?: number[][];
      };
      return checkVectors(result?.data ?? [], texts.length, EMBEDDING_MODEL);
    },
  };
}

// ---- The deterministic test embedder ----
//
// Bag of words with light stemming and a synonym map, hashed into
// 1,024 slots and normalized. Same text, same vector, every run, on
// every machine, with no network. Good enough to prove the search
// logic, the threshold and the abstention; not a measure of the
// real model's quality, and NOTES.md says so plainly.

const STOPWORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "do", "does", "did",
  "can", "could", "should", "would", "will", "what", "when", "where", "which", "who",
  "how", "why", "i", "we", "you", "they", "it", "its", "our", "your", "their", "my",
  "to", "of", "for", "in", "on", "at", "by", "with", "from", "and", "or", "if", "than",
  "then", "so", "as", "any", "anything", "something", "me", "us", "please", "tell",
]);

const SYNONYMS: Record<string, string> = {
  rebate: "discount",
  concession: "discount",
  refund: "return",
  refunds: "return",
  returns: "return",
  returned: "return",
  opened: "open",
  unopened: "sealed",
  sealed: "sealed",
  credit: "credit",
  payment: "pay",
  payments: "pay",
  pay: "pay",
  days: "day",
  weeks: "week",
  delivery: "deliver",
  deliver: "deliver",
  delivered: "deliver",
  shipping: "deliver",
  damaged: "damage",
  broken: "damage",
  expired: "expiry",
  expiry: "expiry",
  price: "price",
  prices: "price",
  quote: "price",
  quoted: "price",
  customer: "customer",
  customers: "customer",
  client: "customer",
  clients: "customer",
  order: "order",
  orders: "order",
  item: "item",
  items: "item",
  product: "product",
  products: "product",
  goods: "item",
  washing: "wash",
  wash: "wash",
  laundry: "wash",
  clothes: "cloth",
  clothing: "cloth",
  dishes: "dish",
  plates: "dish",
  hair: "hair",
  bathing: "bath",
  shower: "bath",
  cleaning: "clean",
  clean: "clean",
  floors: "floor",
  floor: "floor",
  sweet: "sugar",
  chai: "tea",
  noodles: "noodle",
  snack: "noodle",
  flour: "flour",
  atta: "flour",
  roti: "flour",
  rice: "rice",
  biryani: "rice",
  oil: "oil",
  frying: "oil",
};

function stem(word: string): string {
  if (SYNONYMS[word]) return SYNONYMS[word];
  if (word.endsWith("ing") && word.length > 5) word = word.slice(0, -3);
  else if (word.endsWith("ed") && word.length > 4) word = word.slice(0, -2);
  else if (word.endsWith("es") && word.length > 4) word = word.slice(0, -2);
  else if (word.endsWith("s") && word.length > 3) word = word.slice(0, -1);
  return SYNONYMS[word] ?? word;
}

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9% ]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w))
    .map(stem);
}

// A small stable string hash (FNV-1a). Deterministic across runs and
// machines, which is the whole point of a test embedder.
function hashWord(word: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    hash ^= word.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function testEmbedder(): Embedder {
  return {
    name: "test-embedder",
    // Bag-of-words cosines run lower than bge-m3 cosines. A matching
    // rule shares several content words with the question; an
    // off-topic question shares almost none.
    threshold: 0.18,
    async embed(texts: string[]): Promise<number[][]> {
      const vectors = texts.map((text) => {
        const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
        for (const token of tokenize(text)) {
          vector[hashWord(token) % EMBEDDING_DIMENSIONS] += 1;
        }
        const norm = Math.sqrt(vector.reduce((sum, n) => sum + n * n, 0));
        return norm === 0 ? vector : vector.map((n) => n / norm);
      });
      return checkVectors(vectors, texts.length, "test-embedder");
    },
  };
}

export interface EmbedderEnv {
  AI?: AiBinding;
  EMBEDDER?: string;
}

// Production: Workers AI through the AI binding. EMBEDDER=test picks
// the deterministic embedder (local dev and CI only). If neither is
// available, say so plainly instead of failing inside a tool call.
export function embedderFromEnv(env: EmbedderEnv): Embedder {
  if (env.EMBEDDER === "test") return testEmbedder();
  if (env.AI) return workersAiEmbedder(env.AI);
  throw new Error(
    "No embeddings model is configured. Add the AI binding to wrangler.jsonc (Workers AI, @cf/baai/bge-m3), or set EMBEDDER=test for local tests."
  );
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// pgvector's text form: [0.1,0.2,...]. Used as a query parameter
// cast to vector in SQL, never pasted into the SQL string.
export function vectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}
