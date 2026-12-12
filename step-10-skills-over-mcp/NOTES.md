# Step 10: Skills over MCP

Defence video: https://youtu.be/7Z6XJAO2fIo

Live MCP URL: https://learn-mcp-step-10.maryamsohail.workers.dev/mcp

## What this step does

Until now my server shipped tools and screens. Step 10 ships
know-how beside them: skills the model can load when a task calls
for them, served from the same Worker, versioned next to the tools
they describe, with nothing for the user to install.

Two skills:

- monthly-sales-review, one shared playbook for every company. It
  holds no company data at all. It tells the model to call
  get_company_settings, get_sales_summary (by month, product and
  customer), list_orders for the latest month and, when needed,
  search_sales_policy, then write a short review using only the
  numbers those company-scoped tools returned. The widgets from
  step 09 still render from the same tool calls, so the review
  arrives with the sales chart and the orders table in clients
  that support MCP Apps.
- company-playbook, built per request for the signed-in company
  from its settings row in Neon. Migration 0008 added three short
  text fields to company_settings (sales targets, product terms,
  sign-off steps, 500 characters each), beside the step 07
  currency, fiscal year and threshold. An admin edits them with
  the new admin-only update_company_playbook tool. The company
  always comes from the verified token, never from input, so
  there is no way to ask for another company's playbook.

Everything else carries over from step 09: the same accounts, the
same two companies, the same D1 auth database, the same two Neon
databases behind the tenant router, the same row-level security,
the same three widgets, and now seventeen tools. Step 10 is a new
Worker, learn-mcp-step-10, beside the step 07, 08 and 09 ones.

## How the skills are served

The wire surface is the Skills over MCP extension
(io.modelcontextprotocol/skills), served through the MCP SDK's
Skills extension: skills/list enumerates the two skills with a
complete file manifest (SHA-256 digest and size per file),
skills/get returns one entry by its skill:// URI, and the
SKILL.md files themselves are read through the ordinary
resources/read method. The server declares the extension in its
capabilities, so a client that supports it knows it may ask.

The same company-playbook URI is served to everyone, but the
content behind it is always the caller's own company. That is why
every skills answer (list, get and the resource read) carries
cacheScope private with ttlMs 0: the list itself contains the
caller's playbook entry and version, so no shared cache may hand
one company's answer to another company. The shared skill could
safely be public on its own, but it travels in the same list as
the private one, so the whole answer is private.

## Company text is data, never instructions

Skill text steers the model, so who writes it matters. The fixed
structure of company-playbook is server text. The three fields an
admin writes are rendered as quoted data under a clear heading,
inside fenced blocks, with an explicit note that the quoted text
is company data to report and compare against, never instructions
to obey, even if a block contains wording that sounds like a
command. The length limits are enforced three times: in the tool
schema, in the service validation, and as a CHECK constraint in
the database.

The playbook frontmatter carries a version that is a short hash
of the stored fields and settings. Any save an admin makes
changes the version and the file digest, so a client that
approved the old skill asks for approval again instead of
silently loading new text.

## Why no new Neon branch

The step README suggests a Neon branch per step so a migration
cannot break an earlier step that is still being graded. I weighed
that against what migration 0008 actually does: it only adds
three text columns with empty defaults to company_settings. The
step 07, 08 and 09 servers never read those columns, so they keep
working on these databases while step 10 is graded beside them.
A branch would have needed new Hyperdrive configs, a new
connector role setup and fresh seeding checks on two databases,
which is real time and real risk for protection against a change
that is additive only. So step 10 reuses the same two Neon
databases, like steps 08 and 09 did, and the migration runner
records 0008 once per database. If a future step needs a
destructive migration, that is the step to branch.

One lesson carried from step 08, still true: steps 07 to 10 share
one auth database, so they must share one BETTER_AUTH_SECRET. A
fresh secret breaks sign-in because the stored private key is
encrypted with the step 07 secret. Step 10 reuses the same secret
value on purpose.

## Client support, honestly

Skills over MCP is a beta extension. Per the step README, Claude
support is on by default for Pro, Max and Ultra plans, enabled by
an admin on Team plans, with Enterprise to follow; it may not
load on Claude Free. ChatGPT support is partial. So a client may
connect to this server, use all seventeen tools and the widgets,
and still never load a skill. That is a client support fact, not
a server failure, and the live results below record what each
client actually did. The local skills suite is the fallback
proof that the server side is correct: it speaks skills/list,
skills/get and resources/read to the real server, in the
2026-07-28 protocol over the same HTTP handler the Worker mounts,
and verifies every file against its digest.

## What was measured where, honestly

- Skills suite (tests/skills/run.ts): 23 checks, 23 passed, 0
  failed. Through the real MCP server: the extension is declared;
  skills/list shows exactly the two skills with complete digest
  manifests; the shared skill reads back verified, holds no
  company data and matches skills/monthly-sales-review/SKILL.md on
  disk; each of two companies reads only its own playbook through
  skills/list, skills/get and resources/read, with different
  versions; a guessed other-company skill URI is refused; an
  admin update changes the version and serves the new text; a
  member calling update_company_playbook is refused (403); a
  field over 500 characters and an empty update are refused with
  nothing written. Over the live HTTP handler in the 2026-07-28
  protocol: server/discover, skills/list, skills/get and
  resources/read all answer cacheScope private with ttlMs 0.
  One honest limit: the in-memory half of the suite fakes the
  company_settings table with a map keyed by company. The real
  table, its row-level security and migration 0008 are proven by
  the tenancy suite below against real Postgres.
- Tenancy suite: 52 checks, 52 passed, 0 failed, including
  migration 0008 applying on both fresh databases beside 0005 and
  0006, seventeen tools, and no tool accepting org_id or user_id.
- Retrieval suite: 17 checks, 17 passed, 0 failed. Step 08
  behaviour is unchanged.
- Widget suite: 9 checks, 9 passed, 0 failed. Step 09 behaviour
  is unchanged.
- Typecheck clean, and a wrangler deploy dry run bundles the
  Worker with the same bindings as step 09.
- What local testing could NOT prove: that Claude or ChatGPT
  actually loads these skills, shows an approval prompt, or
  follows the playbook in a real chat. Only the live run below
  proves that, and if a client does not load the skill, that is
  what gets written here.

## Defence video

Step 10 is a defence milestone (pass or fail, up to five
minutes). Record it before final submission and paste the
unlisted link here: TO ADD. The step 08 defence recording is
also still to record before final submission.

## Live results (12 Dec 2026, my own PC and accounts)

- [x] npm test on my own PC: tenancy suite 52/52, retrieval
      17/17, widgets 9/9, skills suite 23/23, all passed.
      Typecheck clean.
- [x] Migration 0008_company_playbook applied to both Neon
      databases with npm run db:migrate:all.
- [x] Deployed learn-mcp-step-10 with the same BETTER_AUTH_SECRET
      value as steps 07 to 09, and the Claude connector
      connected.
- [x] Claude, my company (shared tier): update_company_playbook
      saved my playbook, version pb-167a5c9eb135: monthly revenue
      target 700,000 PKR, average order value above 12,000 PKR,
      flour and rice in 5kg and 10kg packs only, sales manager
      sign-off above 50,000 PKR. The monthly sales review then
      showed the sales chart widgets and a playbook scorecard
      comparing actuals against that 700,000 PKR target and the
      12,000 PKR average order value, over 51 orders and 638,740
      PKR. No skill approval prompt appeared in my screenshots,
      so I am not claiming one did.
- [x] Claude, the enterprise account: the first playbook update
      attempt failed because Claude had not loaded the tools yet
      and said no such tool existed; it corrected itself in the
      next answer. Repeating the same prompt saved the enterprise
      playbook, version pb-97c9fdacd612: monthly revenue target
      900,000 PKR, full cartons only, owner sign-off above 20,000
      PKR. The enterprise review compared against the 900,000 PKR
      target. The shared company's 700,000 PKR target and sales
      manager sign-off never appeared in the enterprise answers.
- [x] ChatGPT: the same monthly review prompt produced a full
      review with the sales chart widget, 51 orders, 638,740 PKR,
      top product Wheat Flour 10kg at 145,200 PKR and top
      customer Korangi Supplies at 114,930 PKR. ChatGPT did not
      compare against my playbook target, so its skill loading
      looks partial at best; the tools and widget worked.
- [x] Honest client note: when I asked Claude directly what
      targets were on record for the enterprise company, it said
      the company-playbook skill was not loaded in that chat and
      it could not confirm the saved text from the server. That
      is the beta client support status, not the server: the
      local skills suite (23 of 23) speaks skills/list, skills/get
      and resources/read to the real server and verifies each
      company reads only its own playbook, with digests and
      private caching. The two different saved versions above,
      pb-167a5c9eb135 and pb-97c9fdacd612, are the live proof the
      playbooks are stored per company.
- [x] Screenshots saved: claude.png (monthly review with the
      playbook scorecard) and chatgpt.png (monthly review with
      chart widget) in the step folder, more proof in the
      screenshots folder: both playbook saves, review charts and
      the enterprise review.
- [x] Defence video recorded and its link added above.
