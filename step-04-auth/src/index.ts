// NOTE: zod must be the first import. The MCP SDK defines a lazy
// schema (JSONValueSchema) at module top level, and zod v4's classic
// schemas only assign their classes (ZodLazy, ...) when that module
// initializes. If the MCP SDK's module evaluates first, the worker
// crashes at startup with "ZodLazy is not a constructor". Importing
// zod first forces its module to initialize before the SDK's.
import { z } from "zod";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createAuthFromEnv, type AuthEnv } from "./auth";
import { resolveIdentity, type Identity } from "./org";
import { CONSENT_PAGE, SIGN_IN_PAGE } from "./pages";
import type { Kysely } from "kysely";

// Step 04: Adding authorization with Better Auth and D1.
//
// Everything from step 03 is still here (the notes tools, the note://
// resources, the summarize_notes prompt), but two things changed:
//
// 1. Nobody reaches /mcp without signing in. The route is wrapped with
//    requireMcpAuth, which checks the bearer token against Better Auth's
//    signing keys (signature, issuer, audience, expiry). No token means
//    a JSON-RPC 401 with a WWW-Authenticate header that carries the
//    discovery info, so Claude and ChatGPT know where to send the user
//    to sign in. That sign-in is the OAuth flow in src/auth.ts.
// 2. Notes are per-user now. Every KV key is prefixed with the company
//    and the user (org:<orgId>:user:<userId>:note:<noteId>), and the
//    org id, user id and role come from the verified token, never from a
//    tool argument. The membership (and role) is looked up in D1 on
//    every request, so a role change takes effect immediately.
//
// The factory still builds a fresh McpServer for every request, and the
// only shared things are the KV store and the D1 database, both designed
// to be shared.

type Note = {
  id: string;
  title: string;
  body: string;
  category: string;
  createdAt: string;
};

// The signed-in caller's identity, resolved in fetch() and closed over
// by the factory, exactly like env was in steps 02 and 03.
function noteKey(identity: Identity, id: string): string {
  return `org:${identity.orgId}:user:${identity.userId}:note:${id}`;
}

function notePrefix(identity: Identity): string {
  return `org:${identity.orgId}:user:${identity.userId}:note:`;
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

async function loadAllNotes(notes: KVNamespace, identity: Identity): Promise<Note[]> {
  const listed = await notes.list({ prefix: notePrefix(identity) });
  const all: Note[] = [];
  for (const key of listed.keys) {
    const raw = await notes.get(key.name);
    if (raw) all.push(JSON.parse(raw) as Note);
  }
  all.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return all;
}

function buildServer(
  notes: KVNamespace,
  db: Kysely<any>,
  identity: Identity
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "1.0.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List all saved account notes for Stockroom's customers, newest first. " +
        "Returns only the id, title, category and creation time of each note, not the full text. " +
        "Use this when the user asks what notes exist, or before get_note when you do not know a note's id. " +
        "Only the signed-in user's own notes are ever listed.",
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
      const all = await loadAllNotes(notes, identity);
      const filtered = category ? all.filter((n) => n.category === category) : all;
      const summaries = filtered.map(summarize);
      const text =
        summaries.length === 0
          ? "You have no saved notes" + (category ? ` in the "${category}" category` : "") + "."
          : `You have ${summaries.length} saved note${summaries.length === 1 ? "" : "s"}: ` +
            summaries.map((s) => `"${s.title}" (${s.category}, id ${s.id})`).join("; ") +
            ".";
      return textResult(text, { count: summaries.length, notes: summaries });
    }
  );

  server.registerTool(
    "get_note",
    {
      title: "Get one note",
      description:
        "Get the full text of one saved note by its id. Use list_notes first if you do not know the id. " +
        "Returns an error if no note has that id. A note that belongs to someone else is never returned.",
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
      const raw = await notes.get(noteKey(identity, id));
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
        "Use this when the user wants to record something to remember later. Returns the new note's id. " +
        "The note is saved under the signed-in user's own account only.",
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
      await notes.put(noteKey(identity, note.id), JSON.stringify(note));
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
      const existing = await notes.get(noteKey(identity, id));
      if (!existing) {
        return errorResult(
          `Note not found: there is no note with id "${id}", so nothing was deleted. Use list_notes to see the notes that exist.`
        );
      }
      await notes.delete(noteKey(identity, id));
      try {
        server.sendResourceListChanged();
      } catch {
        // No listening client on this request's server instance.
      }
      return textResult(`Deleted note ${id}.`, { deleted: true, id });
    }
  );

  // ---- The admin-only tool: the role check, in one place ----
  //
  // A member who calls this gets a plain 403-style error, not a silent
  // empty list: pretending there are no members would be a lie, and a
  // lie is worse than a refusal. Only an admin of the caller's own
  // company is ever listed, and only that company's members.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the members of the signed-in user's own company, with their name, email and role. " +
        "Admin only: a member (not an admin) gets a clear refusal instead. Use it when an admin asks who is in their company.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        company: z.string(),
        count: z.number(),
        members: z.array(
          z.object({
            name: z.string(),
            email: z.string(),
            role: z.string(),
          })
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      if (identity.role !== "admin") {
        return errorResult(
          `Only an admin of your company can list its members. You are a member, not an admin, so this request is refused (403). Ask an admin of ${identity.orgName} if you need the list.`
        );
      }
      const rows = await db
        .selectFrom("member as m")
        .innerJoin("user as u", "u.id", "m.userId")
        .select(["u.name as name", "u.email as email", "m.role as role"])
        .where("m.organizationId", "=", identity.orgId)
        .orderBy("m.createdAt", "asc")
        .execute();
      const members = rows.map((r) => ({
        name: String(r.name ?? ""),
        email: String(r.email ?? ""),
        role: String(r.role ?? ""),
      }));
      const text =
        members.length === 0
          ? `${identity.orgName} has no members listed.`
          : `${identity.orgName} has ${members.length} member${members.length === 1 ? "" : "s"}: ` +
            members.map((m) => `${m.name} (${m.email}, ${m.role})`).join("; ") +
            ".";
      return textResult(text, { company: identity.orgName, count: members.length, members });
    }
  );

  // ---- Resources: the same notes, at fixed addresses ----
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const all = await loadAllNotes(notes, identity);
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
      const raw = await notes.get(noteKey(identity, String(id)));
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

// The Worker routes, in order:
// - /sign-in and /consent: the HTML pages the OAuth flow redirects to.
// - /api/auth/* and /.well-known/*: Better Auth's own handler, which
//   serves sign-in, sign-up, the OAuth authorize/token/userinfo
//   endpoints, and the discovery metadata documents.
// - /mcp: the notes server, behind requireMcpAuth. The verified token's
//   subject is the user id; the company and role are looked up in D1 on
//   every request, never trusted from the client.
// - anything else: 404.
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);

    if (url.pathname === "/sign-in") {
      return new Response(SIGN_IN_PAGE, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (url.pathname === "/consent") {
      return new Response(CONSENT_PAGE, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    // wrangler types only knows bindings and vars; the secret arrives
    // from .dev.vars locally and `wrangler secret put` in production,
    // so it is not in the generated Env type. The cast is honest about
    // that: the value must exist at runtime or auth creation throws.
    const authEnv = env as unknown as AuthEnv;
    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
      const { auth } = createAuthFromEnv(authEnv);
      return auth.handler(request);
    }

    if (url.pathname === "/mcp") {
      const { auth, db } = createAuthFromEnv(authEnv);
      const resource = `${env.BETTER_AUTH_URL.replace(/\/$/, "")}/mcp`;
      const protectedFetch = requireMcpAuth(
        auth,
        async (req, claims) => {
          const userId = String(claims.sub ?? "");
          if (!userId) {
            return new Response(JSON.stringify({ error: "invalid_token" }), {
              status: 401,
              headers: { "content-type": "application/json" },
            });
          }
          // The token proves who is calling. The name and email come
          // from D1, not from the token, so a stale claim can never
          // invent a person.
          const userRow = await db
            .selectFrom("user")
            .select(["name", "email"])
            .where("id", "=", userId)
            .executeTakeFirst();
          const identity = await resolveIdentity(
            db,
            userId,
            String(userRow?.name ?? ""),
            String(userRow?.email ?? "")
          );
          const handler = createMcpHandler(() => buildServer(env.NOTES, db, identity), {
            route: "/mcp",
            legacy: "reject",
            authContext: { props: { userId, orgId: identity.orgId, role: identity.role } },
          });
          return handler(req, env, ctx);
        },
        { resource }
      );
      return protectedFetch(request);
    }

    return new Response("Not found", { status: 404 });
  },
};
