# Testing: what runs where, and what each layer catches

| Layer | Command | Catches |
|---|---|---|
| Cross-tenant suite | part of `npm test` | Company isolation over real Postgres clusters, RLS, router, gates, migrations |
| Feature suites (retrieval, widgets, skills, user-state, queues, workflows, tasks, events, security, observability) | part of `npm test` | Each step's behaviour, including negative tests and refusal paths |
| Retrieval eval | `npm run eval:retrieval` | Policy search citations and abstention (step 08) |
| Tool-selection eval | `npm run eval:tools` | A reworded description that stops telling the model when to pick a tool |
| Manual client pass | evals/manual-results.md | What Claude and ChatGPT actually choose, live |
| CI | ci/step17-tests.yml | All of the above on every push, before a human merges |

The bootcamp README suggests Vitest inside the Workers runtime
and an automated eval through the Claude API MCP connector.
Two honest substitutions, both recorded in NOTES.md:

1. The suites run in plain Node against real embedded Postgres
   and the real MCP server over in-memory transport, which is
   how every step since 07 was proven. The Workers-runtime-only
   parts (Durable Object storage, Queue delivery, Workflow
   instances, Workers AI) are faked behind the shipped
   interfaces locally and proven live after each deploy.
   Adding Vitest plus the Workers pool now would re-platform
   ten passing suites for no new coverage of the logic.
2. The Claude API eval needs a paid Anthropic API key. This
   project is free-only, so the eval set runs deterministically
   (description coverage, registry and widget checks) and the
   real-model evidence is the manual pass in both clients,
   recorded per prompt. The same dataset can drive the API run
   unchanged if a key ever exists; nothing requires one.

Isolation is not a manual check: the cross-tenant suite is part
of `npm test`, and CI runs `npm test`, so a change that leaks
across companies fails before it ships.
