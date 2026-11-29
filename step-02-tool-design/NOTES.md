Live MCP URL: https://learn-mcp-step-02.maryamsohail.workers.dev/mcp

# Step 02: Designing Good Tools — My Notes

## What I built
I replaced the step 01 demo tools with a notes toolset for Stockroom's sales reps:
- `list_notes` — lists note summaries (id, title, category, time), with an optional category filter
- `get_note` — returns the full text of one note by id
- `create_note` — saves a new note (title up to 120 characters, body up to 5000, category from a fixed list)
- `delete_note` — permanently deletes one note by id

## Where the notes live, and why
The notes are stored in Cloudflare Workers KV (namespace NOTES), not in the Worker's memory. Cloudflare can run many copies of my Worker, and a different copy can answer the next request. A note kept in a variable would be invisible to the other copies and could vanish. KV is shared by every copy. It is eventually consistent, so a new note can take up to a minute to appear everywhere, which is acceptable for notes.

## Design decisions
- **One tool per job.** The model picks tools from their names, descriptions and schemas only, it never reads my code. So each tool does exactly one thing and its description says when to use it and what it returns.
- **Tight schemas.** Required fields, length limits, and an enum for category, so bad calls fail at validation before my code runs.
- **Structured output.** Every tool returns a short human-readable sentence plus structured content with named fields.
- **Annotations.** The read tools carry `readOnlyHint`, and `delete_note` carries `destructiveHint`. This is not decoration: when I connected the server, Claude itself grouped my tools into "Read-only tools" (get_note, list_notes) and "Write/delete tools" (create_note, delete_note) on the connector page.
- **Errors that help the model recover.** Asking for a missing note returns: there is no note with that id, use list_notes to see the notes that exist. The model can fix its own next call instead of giving up.
- I also wrote a deliberately bad version of the toolset in `src/bad-tool.ts` (one vague `do_stuff` tool, no description, all inputs optional strings, no annotations, errors that just say "error") and compared the two in `BAD_VS_GOOD.md`.

## How I tested it
- Typecheck passed. Local tests: all four tools worked, a wrong category was rejected by the schema, a missing note returned the recoverable error, and deleting twice gave a clear "nothing was deleted" error.
- Deployed to Cloudflare Workers with the KV namespace bound as NOTES.
- Claude: ran five prompts (save, list, read, delete, list by category) and the model chose the correct tool every time, including filtering by category and reporting correctly after the delete.
- ChatGPT: see the lesson below. After connecting the server properly, save, list (with the real note id), read and delete all worked through the tools.

## Problems I faced
- **Claude Free allows only 1 custom connector.** The "Add custom connector" option was greyed out with the message "Free plan allows 1 custom connector. Upgrade for more." So I cannot keep every step's connector installed at once. My fix: rotate the single slot, pointing it at the current step's server. Each step's proof is its live server, its screenshots and these notes, not a permanently installed connector.
- **ChatGPT answered from its own Memory instead of my server.** In my first ChatGPT test, "save a note" was stored in ChatGPT's built-in Memory (the reply said "Memory updated", and for delete it told me to go to Settings, Personalization, Memory). It even invented a deadline date my server never returns. The lesson I take from this: always check *where* an answer came from. The proof that the real tool ran is the note id in the reply and the server's name, not a confident-looking answer. Naming the plugin in the prompt ("Use learn-mcp-step-02 to...") made ChatGPT call the actual tools.
