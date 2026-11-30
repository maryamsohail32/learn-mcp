# Step 04: Auth with Better Auth and D1

Live MCP URL: https://learn-mcp-step-04.maryamsohail.workers.dev/mcp

Defence video: (paste the link here after recording)

## What this step does

Before this step, anyone with the URL could use my notes server. Now only
signed-in users can use it. I sign in with an email and password on a page
the Worker itself serves, then Claude or ChatGPT does an OAuth login and gets
a token. The token is checked on every single request to /mcp.

Every user belongs to a company (a tenant). The first time I signed in, the
server made a personal company for me and made me its admin. My notes live
in Workers KV, but the key now starts with my company and my user id:
org:<orgId>:user:<userId>:note:<noteId>. So even if two users somehow had
the same note id, they would never see each other's notes, because the key
is different.

## Tools in this step

The four notes tools from step 03 are still there: list_notes, get_note,
create_note, delete_note. They all work the same way, but now they only
see the signed-in user's own notes.

New tool: list_company_members. Only an admin of the company can use it.
If a normal member tries, the server answers with a plain error: only an
admin can list members, you are a member, not an admin (403). It never
returns an empty list to hide the rule, it says the rule out loud.

## How sign-in works (in my own words)

1. I open the server's sign-in page and sign up with my email and password.
   The password is stored as a hash by Better Auth, never in plain text.
2. When Claude connects, it starts OAuth: it registers itself as a client,
   sends me to the sign-in page, then to a consent page that asks "do you
   allow this app to use your notes?" I click Allow.
3. The server gives Claude a short-lived access token. Every /mcp request
   carries that token. The server checks the token's signature, who issued
   it, who it is for (the /mcp URL), and whether it expired.
4. From the token the server only takes my user id. My name, my company
   and my role are read fresh from the D1 database on every request, never
   from the token and never from anything the client sends. That is the
   tenant-isolation decision: the database is the truth, the token is only
   the proof of who I am.

## The two hard problems in this step, and how they were fixed

Problem 1: the Worker crashed at startup with "ZodLazy is not a
constructor". The newest zod (4.6.7) breaks when Cloudflare bundles it:
the MCP SDK builds a schema with z.lazy at the top of its own file, but
zod 4.6 only creates the ZodLazy class when its own file runs, and the
SDK file runs first. The fix was to pin zod to 4.5.4, with an npm
"overrides" entry so every package uses the same copy. I first tried
4.2.1, but that broke Better Auth, because Better Auth calls z.validate
and 4.2.1 does not have it. 4.5.4 is the version that has both: it boots,
and Better Auth works. Lesson: one library, one version, pinned on
purpose, and the lockfile proves it.

Problem 2: the server only speaks protocol revision 2026-07-28, and a
plain `initialize` request is rejected even when it names that version.
In this profile every request must carry a small envelope in `_meta`
with the protocol version and the client capabilities, plus the
MCP-Protocol-Version and Mcp-Method headers, and tools/call also needs
a Mcp-Name header. The opening call is server/discover, not initialize.
Claude, ChatGPT and the Inspector already speak this profile, so they
work; a raw curl test has to send the envelope or it gets an error.

## How I tested it (local, before deploy)

- No token on /mcp gives a 401 with a WWW-Authenticate header.
- The OAuth discovery documents answer correctly.
- Full flow with two test users: sign up, register a client, sign in,
  consent, get a token, use the tools. User 1's list never shows user 2's
  notes, and user 1 asking for user 2's note id gets "not found".
- A user demoted to member gets the 403-style error from
  list_company_members, while the same user as admin could list members.

## Client findings (live, after deploy)

Claude: I rotated my single free-plan connector slot to step-04. Claude registered itself with a Client ID Metadata Document (its client_id was a URL on claude.ai, exactly the method the current spec prefers). It sent me to my own server's sign-in page, I created my account there, consented, and the connector connected. First list came back empty, which is the isolation working: this new user has no notes yet, and none of my step 01-03 notes leak into it. I then created a note (id 977df75f) and listed again to see only it. list_company_members showed one member, me, as admin of my personal company.

ChatGPT: my first attempt failed with "The MCP server denied access", because I had left Authentication on "No authentication", which was correct for steps 01-03 but wrong now: the server refuses unsigned requests on purpose. Changing Authentication to OAuth started the proper sign-in flow with the same account. After that, listing showed the very note I had created in Claude (id 977df75f), which proves both clients act on the same account and the same notes, and list_company_members showed "Maryam's company", one member, Admin.

One browser note: Chrome once showed "This site can't be reached, ERR_QUIC_PROTOCOL_ERROR" on the authorize URL. The server was fine; the same page loaded at once in Edge. A browser network quirk, not a server fault, and worth recording so a screenshot of it is never mistaken for downtime.

## What I did not do

- SSO (step 9 of the README) is skipped for now. It would let a company
  bring its own identity provider. That is different from Enterprise-
  Managed Authorization, which is about the MCP authorization server
  accepting an ID-JAG from an enterprise. I will add SSO only if steps
  1-8 are solid and time remains.
- The database holds auth data only (users, sessions, companies,
  members, OAuth clients and tokens). Notes stay in KV. Auth stays in
  D1 in step 05 too.

## Files

- src/auth.ts: Better Auth setup (email + password, JWT plugin,
  organization plugin, MCP OAuth provider, CIMD).
- src/org.ts: make a personal company on first sign-in; look up the
  caller's company and role from D1 on every request.
- src/index.ts: routes, the /mcp auth wrapper, the five tools.
- src/pages.ts: the sign-in and consent pages.
- src/oauth-network.ts: the small fetch used to check a client's
  metadata document (HTTPS only, no redirects, no private addresses).
- db/migrations/0001_auth.sql: the 15 D1 tables Better Auth needs.
