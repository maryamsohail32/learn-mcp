import { createMcpHandler } from "agents/mcp/server";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";

// Step 03: Resources and prompts, the other two MCP primitives.
//
// The step 02 notes tools stay exactly as they were. What is new is
// that the same notes are now reachable in all three ways MCP offers,
// and each way is controlled by a different party:
//
// - Tools (step 02): the MODEL chooses them, from their names,
//   descriptions and schemas.
// - Resources (new): each note is also published at a fixed address,
//   note://{id}. The APP or the USER chooses to attach one to the
//   conversation, for example "discuss this note" with the note itself
//   included, instead of hoping the model fetches it.
// - Prompts (new): one ready-made template, summarize_notes, that the
//   USER picks to start a task they repeat, instead of retyping the
//   same long instruction every week.
//
// The notes still live in Workers KV (bound as NOTES), never in the
// Worker's memory, and the factory still builds a fresh McpServer for
// every request.

type Note = {
  id: string;
  title: string;
  body: string;
  category: string;
  createdAt: string;
};

const NOTE_PREFIX = "note:";

function noteKey(id: string): string {
  return NOTE_PREFIX + id;
}

// A short summary of one note (no body), so list results stay small.
function summarize(note: Note) {
  return {
    id: note.id,
    title: note.title,
    category: note.category,
    createdAt: note.createdAt,
  };
}

function textResult(text: string, structured: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: structured,
  };
}

// Errors are written for the model, not just for humans: each one says
// what went wrong and what to do next, so the model can recover instead
// of giving up or guessing.
function errorResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    isError: true,
  };
}

async function loadAllNotes(notes: KVNamespace): Promise<Note[]> {
  const listed = await notes.list({ prefix: NOTE_PREFIX });
  const all: Note[] = [];
  for (const key of listed.keys) {
    const raw = await notes.get(key.name);
    if (raw) all.push(JSON.parse(raw) as Note);
  }
  all.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return all;
}

function buildServer(notes: KVNamespace): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "1.0.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List all saved account notes for Stockroom's customers, newest first. " +
        "Returns only the id, title, category and creation time of each note, not the full text. " +
        "Use this when the user asks what notes exist, or before get_note when you do not know a note's id.",
      inputSchema: z.object({
        category: z
          .enum(["call", "meeting", "request", "follow-up", "general"])
          .optional()
          .describe("Only list notes in this category. Omit to list all notes."),
      }),
      outputSchema: z.object({
        count: z.number(),
        notes: z.array(
          z.object({
            id: z.string(),
            title: z.string(),
            category: z.string(),
            createdAt: z.string(),
          })
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ category }) => {
      const all = await loadAllNotes(notes);
      const filtered = category ? all.filter((n) => n.category === category) : all;
      const summaries = filtered.map(summarize);
      const text =
        summaries.length === 0
          ? "No notes found. Use create_note to add the first one."
          : summaries.map((n) => `- [${n.id}] ${n.title} (${n.category}, ${n.createdAt})`).join("\n");
      return textResult(text, { count: summaries.length, notes: summaries });
    }
  );

  server.registerTool(
    "get_note",
    {
      title: "Get one note",
      description:
        "Get the full text of one saved note by its id. Use list_notes first if you do not know the id. " +
        "Returns an error if no note has that id.",
      inputSchema: z.object({
        id: z.string().min(1).describe("The note id, as returned by list_notes or create_note."),
      }),
      outputSchema: z.object({
        id: z.string(),
        title: z.string(),
        body: z.string(),
        category: z.string(),
        createdAt: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ id }) => {
      const raw = await notes.get(noteKey(id));
      if (!raw) {
        return errorResult(
          `Note not found: there is no note with id "${id}". Use list_notes to see the notes that exist, then try again with one of those ids.`
        );
      }
      const note = JSON.parse(raw) as Note;
      return textResult(`${note.title}\n\n${note.body}`, { ...note });
    }
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new account note about a Stockroom customer, for example a call summary or a request the customer made. " +
        "Use this when the user wants to record something to remember later. Returns the new note's id.",
      inputSchema: z.object({
        title: z
          .string()
          .min(1, "Title must not be empty.")
          .max(120, "Title must be 120 characters or fewer.")
          .describe("A short title for the note, for example: Call with Ali at Karachi Foods."),
        body: z
          .string()
          .min(1, "Body must not be empty.")
          .max(5000, "Body must be 5000 characters or fewer.")
          .describe("The full note text: what happened, what was agreed, and any follow-up."),
        category: z
          .enum(["call", "meeting", "request", "follow-up", "general"])
          .default("general")
          .describe("What kind of note this is. Defaults to general."),
      }),
      outputSchema: z.object({
        id: z.string(),
        title: z.string(),
        category: z.string(),
        createdAt: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ title, body, category }) => {
      const note: Note = {
        id: crypto.randomUUID().slice(0, 8),
        title,
        body,
        category,
        createdAt: new Date().toISOString(),
      };
      await notes.put(noteKey(note.id), JSON.stringify(note));
      // Tell any listening client that the resource list changed, now
      // that a new note exists. On a stateless Worker this only reaches
      // clients holding an open listen stream on this handler, which is
      // fine for this step: clients that reconnect simply list again.
      try {
        server.sendResourceListChanged();
      } catch {
        // No listening client on this request's server instance.
      }
      return textResult(`Saved note "${note.title}" with id ${note.id}.`, {
        id: note.id,
        title: note.title,
        category: note.category,
        createdAt: note.createdAt,
      });
    }
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one saved note by its id. This cannot be undone. " +
        "Use list_notes or get_note first to be sure of the id, and only delete when the user clearly asks to remove a note.",
      inputSchema: z.object({
        id: z.string().min(1).describe("The note id to delete, as returned by list_notes."),
      }),
      outputSchema: z.object({
        deleted: z.boolean(),
        id: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id }) => {
      const existing = await notes.get(noteKey(id));
      if (!existing) {
        return errorResult(
          `Note not found: there is no note with id "${id}", so nothing was deleted. Use list_notes to see the notes that exist.`
        );
      }
      await notes.delete(noteKey(id));
      try {
        server.sendResourceListChanged();
      } catch {
        // No listening client on this request's server instance.
      }
      return textResult(`Deleted note ${id}.`, { deleted: true, id });
    }
  );

  // ---- Resources: the same notes, at fixed addresses ----
  //
  // A resource template, note://{id}, covers every note. The template's
  // list callback is what resources/list returns, so a client can show
  // the user every note and let them attach one on purpose. Reading a
  // resource returns the note's text as plain text content.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const all = await loadAllNotes(notes);
        return {
          resources: all.map((n) => ({
            uri: `note://${n.id}`,
            name: n.title,
            description: `Account note (${n.category}), created ${n.createdAt}`,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Account note",
      description:
        "One saved Stockroom account note, readable at note://{id}. Attach a note as a resource when you want that exact note in the conversation.",
      mimeType: "text/plain",
    },
    async (uri, { id }) => {
      const raw = await notes.get(noteKey(String(id)));
      if (!raw) {
        throw new Error(
          `Note not found: there is no note with id "${id}". Use list_notes to see the notes that exist.`
        );
      }
      const note = JSON.parse(raw) as Note;
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: `${note.title}\nCategory: ${note.category}\nCreated: ${note.createdAt}\n\n${note.body}`,
          },
        ],
      };
    }
  );

  // ---- One prompt: a repeated task the user picks ----
  //
  // summarize_notes is a ready-made instruction for the weekly summary
  // a manager asks for again and again. The user picks it; the model
  // does not. Its message tells the model to work through the notes
  // tools and resources rather than inventing anything.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description:
        "Prepare a short summary of the saved account notes, grouped by category, with the follow-ups listed. Pick a category (the prompt's tag) to summarize only that kind of note.",
      argsSchema: z.object({
        tag: z
          .string()
          .optional()
          .describe("Optional category to limit the summary to, for example: call. Omit to summarize all notes."),
      }),
    },
    ({ tag }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              `Use the list_notes tool to load the saved account notes${tag ? ` in the "${tag}" category only` : ""}. ` +
              "For any note whose full text matters, read it with get_note or as a note:// resource. " +
              "Then write a short summary grouped by category. For each note give one line: the customer, what they asked for, and the follow-up with its deadline if it has one. " +
              "End with a separate list of open follow-ups. Use only what the notes actually say, and if there are no notes, say so plainly instead of inventing any.",
          },
        },
      ],
    })
  );

  return server;
}

// The KV binding arrives with each request's env, so the handler is
// built inside fetch, where env is available, and the factory closes
// over the NOTES store. The factory still runs once per request and
// builds a fresh McpServer every time.
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const handler = createMcpHandler(() => buildServer(env.NOTES), { route: "/mcp" });
    return handler(request, env, ctx);
  },
};
