Live `/mcp` URL: https://learn-mcp-step-07.samad-stockroom.workers.dev/mcp

## Testing in Claude and ChatGPT

I signed up two real accounts on the deployed server — `aiagentixz2025@gmail.com` ("samad's company") and `aiagentixz2999@gmail.com` ("aiagentixz2999@gmail.com's company") — and connected each one separately in both Claude and ChatGPT. The tricky part wasn't the code, it was getting two genuinely separate sessions: reconnecting the same connector in a new browser, even in incognito, kept reusing the old account, because the client (ChatGPT/Claude) itself remembers the authorization, not just the browser cookie. The only reliable fix was signing in with a different client account or clearing everything and redoing the OAuth flow from scratch.

Once both companies were connected, I seeded each with its own copy of the demo sales data and ran the real cross-tenant test: from company 2's connection I created a brand-new order (customer 48, product 71, today's date) through `create_order`, then switched to company 1's connection and asked it to search for an order matching that exact customer, product, and date. Company 1 came back with zero matches, out of its own 24 orders — it had no idea company 2's order existed. I repeated the same sequence in ChatGPT with a fresh sign-in and got the same result. Screenshots of both are `claude.png` and `chatgpt.png` in this folder.

## Reflection

What I learned: isolation on paper (RLS policies, tenant context resolved from the token) is not the same as isolation proven live. The automated test suite already covered this, but actually creating a row as one company and asking the other company to find it — and watching it come back empty — made the guarantee feel real in a way 76 passing tests didn't.

What was hard: getting two independent, real sessions against the same deployed server. I kept assuming the problem was browser cookies, but the real cause was that the client app itself (ChatGPT, in my case) was silently reusing a previously authorized connection regardless of which browser or incognito window I tried. It only clicked once I checked which account was actually signed in on each attempt instead of trusting that a "new browser" meant a "new session."

What I'll learn next on my own: I want to understand how OAuth clients decide when to skip the consent screen and reuse a stored grant versus forcing a fresh login, since that's the exact behavior that tripped me up here and will probably come up again with real client integrations.
