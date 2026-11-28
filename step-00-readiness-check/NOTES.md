# Step 00: Readiness Check - My Notes

## Tool versions (checked 27 Nov 2026)
- Node: v24.14.1
- npm: 11.11.0
- Git: 2.53.0.windows.1
- Wrangler: 4.169.0

## The seven checks
| Check | Passed? | What I read / notes |
|---|---|---|
| 1. Git and GitHub | Yes | Forked panaversity/learn-mcp and cloned it with GitHub Desktop. This NOTES.md commit, the step-00-done tag and the push are also done by me. |
| 2. Terminal | Yes | Ran the version commands in PowerShell, used cd to enter the repo folder, and set an environment variable. I learned an environment variable belongs to the terminal window, not to the folder. |
| 3. Reading TypeScript | Yes | Re-took the checkStock test after reading it line by line, and passed: I can follow its three gates (schema check with safeParse, the res.ok status check, and the onHand comparison) and explain that await waits for the fetch response because the next lines need it. |
| 4. HTTP and JSON | Yes | Ran curl.exe -i on the GitHub API: status 200, content-type application/json, default_branch main. A repo that does not exist gives 404. |
| 5. SQL basics | Yes | Worked the JOIN, WHERE and GROUP BY example by hand, step by step: one row, Karachi Foods, 500. customers.id is a primary key and orders.customer_id is a foreign key. |
| 6. Keeping secrets safe | Yes | Found .dev.vars in .gitignore (lines 11 to 13). Local secrets live in .dev.vars, deployed secrets are set with wrangler secret put. If a real key is ever pushed, rotate it first: make a new key and revoke the old one. Deleting the commit is not enough. |
| 7. Working with an AI partner | Yes | I work with Muse in chat under one rule: the AI never commits or pushes. I run every command myself, and I make every commit and push myself in GitHub Desktop. |
