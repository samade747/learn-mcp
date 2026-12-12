Live `/mcp` URL: https://learn-mcp-step-08.samad-stockroom.workers.dev/mcp

## Retrieval numbers

`npm run eval:retrieval` against the test embedder (what CI runs, `evals/retrieval-baseline.json`):
- found in top 3: 9/10 (90%)
- abstentions correct: 2/2 (100%)

The one miss is a real limit of the deterministic test embedder (a hashing
trick, not a real model) rather than a ranking bug: the question "Can a
sales rep approve a 15% discount without a manager?" doesn't share enough
words with line 2's "Discounts between 10% and 20% require manager
approval" to hash into similar buckets, so it misses the top 3 under that
embedder specifically.

Against the real `bge-m3` model (`EMBEDDINGS_MODE=real npm run
eval:retrieval`), used by the deployed server: found in top 3 10/10
(100%), abstentions correct 2/2 (100%).

## Tuning SIMILARITY_THRESHOLD

Started at a placeholder of 0.5. Checked real similarity scores for every
question in `evals/retrieval.json`:
- Answerable questions scored 0.69–0.83.
- Questions the policies don't cover scored 0.55–0.57.

0.5 sat below both groups, so the abstain-only questions never abstained
(0/2 correct). Raised the threshold to 0.6, which sits cleanly between the
two groups — re-ran the eval and got 100%/100% against the real model,
with no change to the test-mode numbers above (the test embedder's low
scores were already below 0.5 and 0.6 alike).

## EXPLAIN and the HNSW index

At this bootcamp's data size (8 policy passages per company), `EXPLAIN`
shows the planner still prefers a plain sort after the `org_id` filter —
an HNSW index exists (`0011_add_vector_indexes.sql`) but isn't used yet.
It starts to matter once a single company's own passage/product count
reaches the thousands, where sorting every one of that company's rows
gets slow enough that an approximate nearest-neighbour index wins.
Estimated storage: 1,000 bge-m3 passages at 1,024 floats (4 bytes each)
each is roughly 4 MB before indexing, plus whatever the HNSW index adds
on top once it's actually built up at that size. Workers AI bills bge-m3
per input token, so the exact embedding cost for 1,000 short policy
passages is worth checking against Cloudflare's current pricing page
rather than quoting a number here that could go stale.

## Testing in Claude and ChatGPT

Signed in as two real companies — `aiagentixz2025@gmail.com`'s company
(Company 1: 10%/20% discount tiers, 30-day returns, net-15/net-30) and
`aiagentixz2999@gmail.com`'s company (Company 2: 5%/15% discount tiers,
45-day returns, net-30/net-60) — each seeded with its own products and
sales policy. Ran all four tests from the step README in both clients:

1. **A policy question in my own words** ("If a customer wants a 15%
   discount, can my sales rep just approve it, or does it need sign-off
   from someone else?") came back with a confident, cited answer in both
   clients — `claude.png`, `chatgpt.png`.
2. **A question the policies don't answer** ("Do we offer a loyalty
   rewards program with points for repeat customers?") correctly
   abstained in both clients instead of guessing — `claude-abstain-and-
   product.png`, `chatgpt-abstain-and-product.png`.
3. **A product search by meaning** ("something that would help someone
   work on a laptop more comfortably, like raising it up to eye level")
   found the Laptop Stand by its description in both clients, without the
   question ever naming the product — same two screenshots, plus
   `claude-product-search-detail.png` for the full similarity ranking.
4. **The same policy question asked by each company** got each company's
   own numbers, with no leakage of the other company's figures —
   `claude-tenant-isolation.png`, `chatgpt-tenant-isolation.png`.

A real gap this surfaced: `find_products` has no similarity threshold —
unlike `search_sales_policy`, it always returns its top 5 matches no
matter how distant they are. Asking it for something this company doesn't
sell (Claude's own suggested test: "something for keeping vaccines cold")
would return five unrelated office products dressed up as a match instead
of admitting nothing fits. Left as-is for this step since the prompt only
asked for policy search to abstain, but it's the next thing I'd fix —
probably the same 0.6-style threshold, tuned against its own question set
rather than reusing the policy one.

Another real gap this surfaced: migration `0010_create_policy_passages.sql`
added the `description`/`description_embedding` columns on `products` but
never actually wrote the "one plain sentence per sample product" data
asked for — `find_products` had nothing to search until I added
`0012_add_product_descriptions.sql` and a new `db/embed-products.mjs`
script to backfill it, and reseeded both real companies' products through
it.

Also worth recording: asking all three topics (discounts, returns,
payment terms) in a single question only surfaces one passage per topic
and drops others (Company 1's rep-level 10% limit and its net-30 tier for
established customers both got left out of the combined answer, though
both came back when asked separately) — a direct consequence of
`LIMIT 3` in `searchSalesPolicy`. Not fixed here, since the eval's
question set treats each topic separately and the number only matters for
compound questions like this one, but worth remembering if this gets
reused with a real, bigger policy document.

## Reflection

What I learned: the threshold isn't something you can reason your way to
in advance — I started with a placeholder of 0.5, and it was wrong in a
way that only showed up once I actually measured real similarity scores
against real questions (answerable ones clustered at 0.69–0.83, the ones
the policy doesn't cover at 0.55–0.57). I also didn't expect tenant
isolation for search to be "free": `search_sales_policy` and
`find_products` needed zero new isolation code at all, because they go
through the exact same `forTenant`/RLS machinery every other tool already
uses. The isolation guarantee came from reusing the table pattern, not
from writing anything new.

What was hard: getting the two real companies set up for live testing.
I assumed the internal test fixtures (`org-demo-stockroom`,
`org-enterprise-acme`) were what I'd sign in as, but those only exist for
the automated test suite — a real signed-in account gets its own random
org id from Better Auth, and none of the demo data exists under that id
until you seed it yourself. It took a few wrong turns (and some confusing
"duplicate" product counts that turned out to be my own queries ignoring
row-level security because the owner connection bypasses it) before the
two companies' data was actually right.

What I'll learn next on my own: I want to add a similarity threshold to
`find_products` the same way `search_sales_policy` has one — right now it
always returns its top 5 matches even when nothing is actually close, and
I'd want to build a small question set for it the way `evals/retrieval.json`
exists for policy search, rather than guessing a number.
