import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Step 02: Designing good tools.
//
// The demo tools from step 01 are replaced by a small notes toolset for
// Stockroom's sales reps: list_notes, get_note, create_note, delete_note.
//
// The most important design decision in this step: the notes live in
// Cloudflare Workers KV (bound here as NOTES), NOT in the Worker's
// memory. Cloudflare can run many copies of this Worker, and a different
// copy can answer the next request. Anything kept in a variable would
// vanish or be invisible to the other copies. KV is a shared store that
// every copy can read and write, so a note created by one copy can be
// read by any other. KV is eventually consistent (a change can take up
// to a minute to appear everywhere), which is fine for notes.
//
// The factory still builds a fresh McpServer for every request, and
// nothing about a request is kept between requests. The only shared
// thing is the KV store itself, which is designed to be shared.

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

function buildServer(notes: KVNamespace): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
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
      const listed = await notes.list({ prefix: NOTE_PREFIX });
      const all: Note[] = [];
      for (const key of listed.keys) {
        const raw = await notes.get(key.name);
        if (raw) all.push(JSON.parse(raw) as Note);
      }
      all.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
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
      return textResult(`Deleted note ${id}.`, { deleted: true, id });
    }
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
