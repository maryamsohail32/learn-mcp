# Step 08: Search by Meaning with pgvector

Defence video: https://youtu.be/3yX2_4IN-E8

Live MCP URL: https://learn-mcp-step-08.maryamsohail.workers.dev/mcp

Defence video: TO ADD after recording (unlisted YouTube link goes
here, and the full spoken text goes in DEFENCE_VIDEO_TEXT.md in
this folder).

## What this step does

Until now my server answered questions from tables: orders,
customers, products, totals. Step 08 answers questions from each
company's own documents. A customer asks in their own words, like
"can I give a 12 percent discount to a regular customer", and the
server searches the company's sales policy by meaning, not by exact
words. It returns the closest rules with the document and line each
one came from, so the answer can be checked in seconds. When
nothing in the policy is close enough, the search abstains: it
returns no passages and tells the model to say the policies do not
cover it. That matters because the closest wrong rule is worse than
no rule. A discount that was never allowed costs real money.

Three tools join the twelve from step 07, fifteen in total:
search_sales_policy (read-only, cited passages or abstention),
find_products (read-only, catalog search by meaning), and
add_policy_document (admin only, loads a policy one rule per
passage). Everything else carries over unchanged: the same
accounts, the same two companies, the same D1 auth database, the
same two Neon databases behind the tenant router, and the same
row-level security. Step 08 is a new Worker, learn-mcp-step-08,
beside the step 07 one, and migration 0007 is additive only, so
the live step 07 server keeps working on the same databases while
this step is graded.

## Passages, embeddings and the same model rule

A policy document is split into passages, one passage per rule.
Each passage is stored with its document and its line number, which
is what makes a citation possible: the answer points at "Sales
Policy, line 1", not at a whole document. An embeddings model,
bge-m3 on Workers AI through the AI binding, turns each passage
into a list of 1,024 numbers. Texts with similar meaning get
similar numbers. The question is embedded by the same model, and
pgvector finds the passages whose numbers point closest to the
question's numbers. That closeness is cosine distance, written
with the operator <=>. Similarity in my tools is 1 minus that
distance, so 1 means identical meaning and 0 means unrelated.

The same model rule is the part I had to be careful about: if the
question and the passages were embedded by different models, their
numbers would live in different spaces and comparing them would
mean nothing. So there is one embed() helper, one model name in one
place, and every vector is checked to have exactly 1,024 numbers
before anything is stored. A wrong-sized vector fails loudly at
the door instead of failing later inside the database.

## Where the passages live, and the company wall

Passages live in Postgres, in the company's own database, under
the same rules as orders. Migration 0007 enables the pgvector
extension and adds policy_documents and policy_passages with
org_id in every key, forced row-level security, and policies with
both USING and WITH CHECK to the stockroom_app connector role.
The shared company's passages are rows in the shared database; the
enterprise company's passages are in its dedicated Neon project.
The tenant router from step 07 decides which database answers, and
the tool code never knows the tier.

My tenant-isolation decision in this step was to refuse a separate
vector database. A dedicated vector store would mean a second copy
of every company's documents and a second place to enforce who may
see what, and that second place is exactly where a leak would
happen. Inside Postgres, search inherits the walls that already
exist: the company comes from the verified token, never from a
tool argument (no tool accepts org_id or user_id, and a test
checks that), every query runs in the forTenant transaction with
the company set, the SQL also filters org_id, and forced row-level
security filters again underneath. Even a query with its WHERE
clause removed cannot reach another company's passages.

The two test companies prove it with the same document title. Both
loaded a "Sales Policy", but the shared company's discount limit
is 15 percent and the enterprise company's is 8 percent. The same
discount question asked as each company cites that company's own
line 1 with its own limit. Neither answer ever contains the other
company's number.

## Cite or abstain: the threshold

Search returns up to three passages, but only those at or above a
similarity threshold: 0.55 for bge-m3. Below that, the tool
returns abstained: true, no passages, and a message telling the
model to say the policies do not cover it and to ask a manager.
The message matters as much as the flag, because the model reads
the tool's text answer. An empty list with no instruction invites
the model to answer from memory, which is the failure this step
exists to prevent.

The threshold is a trade-off I can explain: too low and an
off-topic question gets the closest wrong rule with a confident
citation; too high and a real question in unusual words abstains
even though the policy covers it. The fixed question set below is
how the number gets checked instead of guessed.

## Products by meaning, lazily

find_products searches product descriptions the same way, so
"something for washing clothes" finds the detergent even though
the catalog never uses those words. The catalog rows only had a
name, a category and a price, which is thin text to embed, so each
product has a short written description of what it is for.
Migration 0007 adds description and description_embedding columns
to products. The embeddings are filled lazily: on the first
find_products call, any product without a cached embedding gets
one through the AI binding and the vector is stored, so later
searches are plain lookups. I chose lazy over a separate embed
script because it needs no API token on my laptop, it runs under
the same admin-free read path with the company's own rows only,
and a new catalog row becomes searchable on its own. The optional
npm run embed script only shows the splitting with the test
embedder; it stores nothing, and it says so.

## Measuring retrieval, honestly

evals/retrieval.json holds twelve questions, six per company: five
the policy answers, each with the expected line, and one off-topic
question that must abstain. npm run eval:retrieval loads both
policy files, asks all twelve, and reports found-in-the-top-three
and correct abstentions. It exits non-zero if either drops, so a
change that makes search worse fails before a user sees a wrong
citation.

What was measured where, plainly:

- Locally, with the deterministic test embedder (a hashing
  bag-of-words embedder with a synonym map, no network): found in
  top three 10/10, correct abstentions 2/2, threshold 0.18 on that
  embedder's scale. This proves the search logic, the splitting,
  the threshold and the abstention are wired correctly and repeat
  exactly. It does not measure bge-m3 quality.
- The retrieval suite (npm test, second half) passes 17/17 checks
  with the same test embedder and an in-memory store: citations,
  both companies' different discount limits, cross-company search
  never returning the other company's passage, abstention, the
  member 403 on add_policy_document, oversized document refusal,
  replacement of a previous version, find_products by meaning with
  lazy caching, and wrong-sized vectors refused.
- The step 07 tenancy suite still passes 48/48, now with exactly
  15 tools and still no org_id or user_id input anywhere.
- What local testing could NOT do: the embedded Postgres binaries
  carry no pgvector extension, so migration 0007 is skipped in the
  local suite (the runner takes an explicit skip list for this,
  and production never skips). The SQL store's pgvector queries
  and the live Workers AI binding are therefore only proven by the
  live run below, not by the local suites. I would rather write
  that here than claim a test I did not run.

## Indexes and cost

Migration 0007 adds HNSW indexes on both embedding columns. At
this size, eight passages and eleven products, Postgres would scan
the table happily without them; the index starts to matter when a
company has thousands of passages and the scan becomes the slow
part. The shape is right now so it does not need a redesign later.
Storage is small: 1,024 numbers per passage is about 4 KB, so a
thousand passages are about 4 MB. Embedding cost is one Workers AI
call per document load and one per question, well inside the free
allowance at this scale.

## Live results (12 Dec 2026, my own PC and accounts)

- [x] db:migrate:all: 0007_semantic_search applied on the shared
      database and on the enterprise database, 19 statements each,
      everything before it SKIP. pgvector enabled on both Neon
      databases. The step 07 server keeps working on the same
      databases, migration 0007 is additive only.
- [x] npm test on my own PC: tenancy suite 48 checks, 48 passed,
      0 failed. Retrieval suite 17 checks, 17 passed, 0 failed.
      Typecheck clean, AI binding in the generated Env.
- [x] npm run eval:retrieval on my own PC: found in top three
      10/10, correct abstentions 2/2, threshold 0.18 on the test
      embedder. The live bge-m3 threshold is 0.55 and the live
      questions below behaved correctly at that setting, so I did
      not need to tune it.
- [x] Deployed learn-mcp-step-08 to my Cloudflare account with
      the AI binding. One real fault on the way: the Claude
      connector would not connect because step 08 first had a
      different BETTER_AUTH_SECRET from step 07 while both share
      one auth database, so the token endpoint could not decrypt
      the stored JWKS private key. wrangler tail showed the exact
      Better Auth error. Setting step 08 to the same secret as
      step 07 fixed it with no redeploy.
- [x] Claude, my company (shared tier): add_policy_document
      loaded the shared Sales Policy, 8 passages, embedded live
      through Workers AI bge-m3. The 12 percent discount question
      cited Sales Policy line 1: manager approval above 10
      percent, never above the 15 percent cap. The office wifi
      question abstained: the policy does not cover it, ask your
      manager, nothing invented. find_products for washing
      clothes returned Detergent 2kg at 540 PKR by meaning.
- [x] Claude, the enterprise account: add_policy_document loaded
      the enterprise Sales Policy, 8 passages, into its dedicated
      database. The same 12 percent discount question cited the
      enterprise line 1: approval above 5 percent, never above
      the 8 percent cap. The shared company's 15 percent never
      appeared. Same question, same document title, each company
      got only its own rule.
- [x] ChatGPT: the opened flour question cited Sales Policy
      line 4 (opened food items cannot be returned unless damaged
      or expired) and line 3, and the health insurance question
      abstained and pointed to a manager or HR. Matching Claude.
- [x] Screenshots saved: claude.png (cited discount answer) and
      chatgpt.png (cited answer and abstention) in the step
      folder, more proof in the screenshots folder.
- [x] Defence video recorded in my own voice, link added at the
      top of these notes, spoken text in DEFENCE_VIDEO_TEXT.md.
