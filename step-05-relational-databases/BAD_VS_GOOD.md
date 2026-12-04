# Bad design vs good design: one sales database, two ways

Step 05 asks for a deliberately badly designed tool next to the real
one. The bad version lives in `src/bad-tool.ts` (one tool called
`run_sql`). The good version is the live toolset in `src/index.ts`
(`describe_schema`, `answer_business_question`, `compare_designs`).
This file explains the difference and why the good version is the only
one that can be trusted with a business database.

## The model never reads the code

The model chooses a tool using only three things: the tool's name, its
description, and its input schema. It never sees the function body. So
tool design is not decoration, it is the whole interface. With a
database behind the tool, the design is also the whole security model.

## Side by side

| Part | Bad: `run_sql` | Good: the three sales tools |
| --- | --- | --- |
| What the model sends | Any SQL string it invents | One name from an enum of ten questions |
| Who writes the SQL | The model, on every call | Me, once, reviewed, in `src/sales.ts` |
| Tenant scope | Nothing forces `org_id = your company` | Every query has `org_id = $1`, the company from D1 |
| Writes | The same tool can SELECT, UPDATE, DELETE or DROP | All three tools are read-only, and the SQL proves it |
| Safety hints | Claims `readOnlyHint` while it can delete | `readOnlyHint` is true, because the queries really are reads |
| Wrong answers | A misremembered column name fails, or worse, returns the wrong rows | A wrong question name is refused by the enum before any code runs |
| Errors | Raw Postgres errors, including table and constraint names | Says what is missing and what to do next |
| Testing | Nothing fixed to test | Every question has one fixed query, so every answer can be checked |

## Why the good version wins in practice

1. **The model cannot read another company's data.** In the good
   version the company id comes from the verified token and the D1
   lookup, never from a tool argument, and it is the only parameter
   the SQL takes. In the bad version the model writes the WHERE clause
   itself, so one missing condition leaks every tenant's sales.
2. **The model cannot delete or change anything.** There is no UPDATE,
   DELETE or DROP anywhere in `src/sales.ts`. A tool that cannot write
   needs no trust, and a host that sees `readOnlyHint` is told the
   truth.
3. **A wrong question fails loudly, not silently.** If the model asks
   for a question that does not exist, the enum refuses it. If it
   writes bad SQL, the database either refuses it or, worse, returns
   plausible-looking wrong rows that nobody checks.
4. **Every answer is testable.** The ten questions are ten fixed
   strings, so I ran each one against the real data and wrote the
   results in NOTES.md. A tool whose behavior is "whatever the model
   writes" has no behavior to test.
5. **The schema stays private.** The bad tool's raw errors teach an
   attacker the table and column names. The good tools return only the
   rows the question asks for.

## The one-line lesson

Never let the model write the query. Let it choose the question, and
let the code you reviewed run the query.
