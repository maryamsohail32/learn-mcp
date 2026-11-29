import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// This factory runs once for every request. It builds a brand new
// McpServer, registers the tools on it, and returns it. Nothing about
// a request is stored outside this function, so two requests can
// never see each other's data.
function buildServer() {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Greet a person by name. Use this when someone wants a friendly greeting for a named person.",
      inputSchema: z.object({
        name: z
          .string()
          .min(1)
          .describe("The name of the person to greet, for example: Maryam"),
      }),
    },
    async ({ name }) => {
      return {
        content: [
          {
            type: "text",
            text: `Hello, ${name}! Welcome to Stockroom's first MCP server.`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time. Use this when someone asks what time or date it is. An optional IANA timezone can be given, for example Asia/Karachi or Europe/London. Without one, UTC is used.",
      inputSchema: z.object({
        timezone: z
          .string()
          .optional()
          .describe(
            "Optional IANA timezone name, for example: Asia/Karachi. Defaults to UTC.",
          ),
      }),
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      try {
        const now = new Intl.DateTimeFormat("en-GB", {
          timeZone: tz,
          dateStyle: "full",
          timeStyle: "long",
        }).format(new Date());
        return {
          content: [{ type: "text", text: `The current time in ${tz} is ${now}.` }],
        };
      } catch {
        return {
          content: [
            {
              type: "text",
              text: `"${tz}" is not a valid IANA timezone. Try a name like Asia/Karachi, Europe/London or America/New_York.`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  return server;
}

// The handler is created once, when the Worker starts. It keeps no
// request state: for every request it calls buildServer() above,
// which makes a fresh McpServer for that request only.
const handler = createMcpHandler(buildServer, { route: "/mcp" });

export default {
  fetch: handler,
};
