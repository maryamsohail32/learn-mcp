Live MCP URL: https://learn-mcp-step-03.maryamsohail.workers.dev/mcp

# Step 03: Resources and Prompts — My Notes

## What I built
I kept the step 02 notes tools exactly as they were, and added the same notes a second and third way:
- **Resources:** every note is now also a resource at `note://{id}`. The `resources/list` call returns all the notes, and `resources/read` returns one note's full text as plain text.
- **One prompt:** `summarize_notes`, with an optional `tag` argument, so I can ask for a summary of only the call notes, for example, without retyping the request.

## The three primitives, and who controls each
This is the idea of the whole step, in my own words:
- The **model** picks tools. It decides when to call list_notes or get_note.
- The **app or user** picks resources. I attach a note to the chat on purpose, because I want that exact note in the conversation.
- The **user** picks prompts. I choose summarize_notes from a menu when I want the weekly summary.

That is why a note is a tool, a resource and a prompt at the same time, and each one is right for a different moment. A tool is for work the model should do on its own. A resource is for data I want to hand over deliberately. A prompt is for a repeated task I want to start in one click.

## Decisions I made
- **Notes still live in the same KV namespace** as step 02, so the notes from step 02 are still there. Step 03 reads the same store, it does not start a new one.
- **The list-changed notification is a hint, not the data.** When a note is created or deleted, the server sends a `resources/list_changed` notification. On a stateless Worker this only reaches a client that is still connected to that same request's handler. A client that is not listening simply lists again next time. That is fine, because the notification only says "something changed", the data itself always comes from a fresh list call.
- **The prompt tells the model to use the tools, not to invent.** Its message says to load the notes with list_notes, read the important ones with get_note or as a note:// resource, and to say plainly if there are no notes instead of inventing any. This is the same honesty rule I learned in step 02: the proof is the note id, not a confident answer.

## Why prompts are rarely used today, and what replaced them
Prompts are still in the MCP spec and they are not deprecated, but most servers no longer ship procedures this way. A skill served over MCP (step 10) does the job better: the model loads it when it needs it, instead of the user having to pick from a menu, and it works the same across clients. The prompt stays useful for a one-off, user-chosen task like a weekly summary, which is exactly what I used it for here.

## How I tested it
- Typecheck passed.
- Local tests with direct MCP calls: resources/list returned the notes, resources/templates/list showed the `note://{id}` template, resources/read returned a note's full text, reading a missing note returned a clear error, prompts/list showed summarize_notes with its optional tag, and prompts/get returned the right instruction with and without a tag.
- Deployed to Cloudflare Workers. In the MCP Inspector (live URL): created two notes through the tools, then Resources showed the `note://{id}` template and `resources/read` on `note://8c7aafa7` returned the Fatima note in full; Prompts listed `summarize_notes` and `prompts/get` returned the right instruction with no tag, and with the tag `call` it changed to say "in the call category only".
- In Claude (claude.ai, Free): listing the notes through the connector worked, and the list itself caught a problem, my Inspector test had created the Ali note twice (ids `da1ca294` and `edba01f4`, 30 seconds apart), and Claude flagged the likely duplicate. Better still, the chat's + menu showed both primitives: under Plugins, "Add from learn-mcp-step-03" listed the **Summarize my notes** prompt and the **Account note** resources, one per saved note. I ran the prompt's text in the chat and the model returned the summary grouped by Call and Meeting, with an open follow-ups list, and it kept its inference separate from what the notes say ("Friday 4 December" was labelled its own inference, not a fact from the notes). I then attached the Fatima note from that same menu: it appeared in the chat as a card ("Meeting with Fatima at Lahore Mart, 5 lines, TXT"), and when I asked what the attached note says in one line, Claude answered from the attached note itself.
- In ChatGPT (Free): listing the notes through the plugin worked ("3 saved notes found"). Its + menu lists the server by name as a plugin to switch on, but unlike Claude it shows no prompt or resource entries there, so today ChatGPT reaches this server through its tools, while the prompt and the resources are verified in Claude and the Inspector. Inspector screenshots are `inspector.png` and `inspector-2.png`; Claude screenshots are `claude.png`, `claude-2.png` and `claude-3.png`; ChatGPT screenshots are `chatgpt.png` and `chatgpt-2.png`.

## Problems I faced
- **Claude Free allows only 1 custom connector.** Same limit as in step 02, so I rotated the single slot to this step's server, just like before.
