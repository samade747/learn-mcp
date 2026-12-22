-- HNSW indexes for the vector columns, cosine distance (matching the
-- `<=>` operator both search_sales_policy and find_products already use).
-- At this bootcamp's data size (tens of passages per company) the
-- planner still prefers a plain sort after the org_id filter — see
-- NOTES.md's EXPLAIN output — so these indexes cost a little write
-- overhead now for no read benefit yet. They start to matter once a
-- single company's own passage/product count reaches the thousands,
-- where a full sort over every one of that company's rows gets slow
-- enough that an approximate nearest-neighbour index wins; EXPLAIN is
-- the way to tell, not a guess at a row count.
CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw ON products USING hnsw (description_embedding vector_cosine_ops);
