# Step 00 readiness check: my notes

## Tool versions
- node: v24.18.0
- npm: 11.6.3
- git: 2.44.0
- wrangler: 4.169.0 (installed through npx)

## The seven checks
| Check | Passed? | What I read or how I got there |
| --- | --- | --- |
| 1. Git and GitHub | Yes | Committed and pushed NOTES.md in GitHub Desktop; tagged step-00-done and pushed |
| 2. The terminal | Yes | Set and read an env var; a new window does not keep it |
| 3. Reading TypeScript | Yes, on second try | Re-took the test: 2.5 fails `.int()` so no fetch; without `await`, `res` is a Promise; a 404 returns `{ ok: false, message: "Stock service answered 404" }`. Lesson: read the exact code, not what similar code usually says |
| 4. HTTP, JSON and APIs | Yes, with help | Read status 200, content-type and default_branch from the GitHub API |
| 5. SQL basics | Yes, with help | Worked through the JOIN, WHERE and GROUP BY example step by step |
| 6. Keeping secrets safe | Yes, with help | .dev.vars is local, wrangler secret put is for deploy; rotate a leaked key first |
| 7. Working with Claude in a Claude project | Yes | Started the build-mcp-server skill and asked which deployment model fits a server Claude and ChatGPT reach over the internet; it answered a remote streamable-HTTP server (Cloudflare Workers), with no files edited |
