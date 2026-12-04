# Step 04 Defence Video: Full Text

Video: https://youtu.be/yuAIsw3uOWM
Duration: 4 minutes 5 seconds

This is the complete spoken text of my Step 04 defence video, in
order. The video itself is linked above; this file exists so the
words can be read quickly, and so my script and the recording can
be checked against each other.

## Hook

Imagine fifty small companies using one notes server. If one company ever sees another company's notes, that business is finished. I am Maryam Sohail Ahmed, and in step 4, I added sign-in to make sure that can never happen.

## Introduction

Assalamu alaikum. This is step 4 of my Stockroom notes server. Stockroom serves many small companies on one server, so one company's data must never leak into another's. In this step, I added sign-in to the server. Before this step, anyone with the URL could use my notes. Now, only a signed-in user can use them, and every user belongs to a company. My code, my tests, and this commit are all in my own fork.

## 1 - The fix: sign-in

Here is the sign-in page of my server. I created my account on my own server. If a client tries to connect without signing in, the server refuses it. This refusal is the security working, not an error. Claude asked me to sign in first, and I allowed it. Now I ask Claude to create a note, and the note is saved through my server. When I signed in for the first time, my list was empty, even though my older test notes existed. A new user sees nothing that is not theirs. And the same note I created in Claude also appears in ChatGPT, because both clients use the same account on my server.

## 2 - The decision: isolation

Now, the most important decision of this step. The token only proves who I am. It does not carry my company or my role. On every request, the server reads my company and my role fresh from the database. It never trusts anything the client sends. My notes are stored under a key that starts with my company and my user ID, so the isolation is inside the storage key itself, not only in the code. I tested this with two accounts. The second user's list was empty, and when one user asked for another user's note by its ID, the server said: not found. I also know the limit of a token. If a valid token is stolen, it works until it expires. That is why my tokens are short-lived; they work only on this server, and a session can be revoked.

## 3 - The proof: admin only

I also added one admin-only tool: list_company_members. Only an admin can see the members of a company. I tested it by changing a user to a normal member in the database. Then the same tool answered: only an admin can list members. You are a member, not an admin. The server refuses out loud. It does not hide the rule behind an empty list. And because the role is read fresh from the database, the change worked at once, without waiting for any token to expire.

## 4 - The hard part: a broken tool

This step also had one hard problem. The Worker crashed at startup with this error: ZodLazy is not a constructor. The newest zod, version 4.6.7, breaks when Cloudflare bundles it with the MCP SDK. I pinned zod to version 4.5.4, with an overrides entry, so every package uses the same copy. I tried 4.2.1 first, but that broke Better Auth. Version 4.5.4 is the one that boots and works, and the lockfile proves every install gets the same version. That was step 4: sign-in with Better Auth, users and companies in D1, notes in KV, isolated by company and user. Next, this same signed-in server gets a real relational database in step 5.
