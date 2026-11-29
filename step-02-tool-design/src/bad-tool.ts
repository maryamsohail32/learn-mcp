import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// A deliberately BADLY designed tool, kept only for the step 02
// comparison in BAD_VS_GOOD.md. It is NOT registered in the live
// server (src/index.ts never imports this file).
//
// What is wrong with it, on purpose:
// 1. The name "do_stuff" says nothing. The model cannot tell what it
//    does, so it will call it at the wrong times or not at all.
// 2. There is no description, so the model has nothing to decide with.
// 3. One tool does four different jobs (list, get, create, delete)
//    chosen by a free-text "action" string. The model can misspell it,
//    and nothing validates it.
// 4. Every field is an optional string. Nothing is required, nothing
//    has limits, and there is no enum, so bad input gets in.
// 5. No annotations, so the host cannot know this tool can delete data
//    and cannot warn the user.
// 6. It returns one unclear shape for every action, and its errors are
//    a bare "error" with no next step for the model to follow.

export function registerBadTool(server: McpServer, notes: KVNamespace) {
  server.registerTool(
    "do_stuff",
    {
      title: "Stuff",
      description: "",
      inputSchema: z.object({
        action: z.string().optional(),
        id: z.string().optional(),
        text: z.string().optional(),
        more: z.string().optional(),
      }),
    },
    async ({ action, id, text }) => {
      try {
        if (action === "list") {
          const listed = await notes.list({ prefix: "note:" });
          return { content: [{ type: "text" as const, text: JSON.stringify(listed.keys) }] };
        }
        if (action === "get") {
          const raw = await notes.get("note:" + id);
          return { content: [{ type: "text" as const, text: raw ?? "error" }] };
        }
        if (action === "add") {
          const newId = Math.random().toString(36).slice(2, 10);
          await notes.put("note:" + newId, text ?? "");
          return { content: [{ type: "text" as const, text: "ok" }] };
        }
        if (action === "del") {
          await notes.delete("note:" + id);
          return { content: [{ type: "text" as const, text: "ok" }] };
        }
        return { content: [{ type: "text" as const, text: "error" }] };
      } catch {
        return { content: [{ type: "text" as const, text: "error" }] };
      }
    }
  );
}
