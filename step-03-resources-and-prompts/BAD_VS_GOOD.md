# Bad design vs good design: one notes toolset, two ways

Step 02 asks for a deliberately badly designed tool next to the real one.
The bad version lives in `src/bad-tool.ts` (one tool called `do_stuff`).
The good version is the live toolset in `src/index.ts` (`list_notes`,
`get_note`, `create_note`, `delete_note`). This file explains the
difference and why the good version gets called correctly more often.

## The model never reads the code

The model chooses a tool using only three things: the tool's name, its
description, and its input schema. It never sees the function body. So
tool design is not decoration, it is the whole interface.

## Side by side

| Part | Bad: `do_stuff` | Good: the four notes tools |
| --- | --- | --- |
| Name | `do_stuff` could mean anything | `create_note`, `delete_note` say exactly what happens |
| Description | Empty | Says what the tool does, when to use it, and what it returns |
| Number of tools | One tool, four jobs, chosen by a free-text `action` | One tool per job, so there is nothing to guess |
| Inputs | All optional strings, no limits | Required fields, length limits, an enum for category |
| Safety hints | None, even though it can delete | `readOnlyHint` on reads, `destructiveHint` on delete, so the host can warn before deleting |
| Output | Raw JSON dumps and a bare "ok" | A short human sentence plus structured content with named fields |
| Errors | The single word "error" | Says what is missing and which tool to call next |

## Why the good version wins in practice

1. **Right tool, first try.** When a user says "save a note about my
   call with Ali", the model can match that sentence to `create_note`
   from its name and description alone. With `do_stuff` it must also
   invent the correct `action` string, and "add", "create" and "new"
   are all plausible guesses, two of which fail.
2. **Bad input fails early and clearly.** In the good version, an empty
   title or an unknown category is refused by the schema before any
   code runs, and the refusal says what to fix. In the bad version the
   same mistakes sail through and corrupt the stored data.
3. **The host can protect the user.** Because `delete_note` carries
   `destructiveHint`, Claude and ChatGPT know it destroys data and can
   ask for confirmation. `do_stuff` gives them no way to know.
4. **Errors the model can act on.** "Note not found, use list_notes to
   see the notes that exist" lets the model recover in the same
   conversation. "error" ends the conversation.

## The one-line lesson

A tool is a promise written for a reader who can only see the cover:
name it honestly, describe it fully, guard its inputs, and make its
failures useful.
