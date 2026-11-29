Live MCP URL: https://learn-mcp-step-01.maryamsohail.workers.dev/mcp

# Step 01: Hello World Remote MCP Server — My Notes

## What I built
My first remote MCP server, running on Cloudflare Workers. It has two tools:
- `greet` — takes a required `name` and returns a welcome message from Stockroom.
- `get_time` — takes an optional timezone and returns the current time for it. If no timezone is given, it uses UTC. If the timezone is wrong, it returns a clear error message instead of crashing.

## The most important idea I learned
The server is stateless. The handler is created once, but a fresh server object is made for every request inside a factory function. Nothing about one request is stored where another request could see it. I tested this by sending 20 greet calls at the same time with different names, and every call got back its own name. This matters because later steps will have different companies using the same server, and their data must never mix.

## How I tested it
- Typecheck passed (`wrangler types` and `tsc` reported no errors).
- Local test with MCP Inspector: both tools listed, greet and get_time worked, get_time with Asia/Karachi gave the correct Karachi time, a wrong timezone gave a clean error, and greet without a name was rejected by validation.
- Deployed with wrangler to my workers.dev subdomain.
- Connected the live server in the MCP Inspector again and ran both tools over the public internet.
- Connected it in Claude (custom connector, no sign-in) and in ChatGPT (custom MCP server). Both clients called the greet tool and returned my server's message. Screenshots are saved in this folder as `claude.png` and `chatgpt.png`.

## Decisions I made
- The server has no sign-in yet, on purpose. Step 01 is about a working remote server and two working tools. Authentication comes in a later step, and both Claude and ChatGPT showed "no sign-in" for this connector, which matches the design of this step.
- Tool inputs are checked with Zod schemas, so bad input is refused before my code runs.

## Problems I faced
- My first `npm install` failed because I ran it in the wrong folder. The error message itself showed the path npm was looking at, and reading it told me the problem. Lesson: read the error, it usually names the place it looked.
- The MCP Inspector on my PC has a new interface, so I added the server through its Add Servers form and chose Streamable HTTP with the /mcp URL.
