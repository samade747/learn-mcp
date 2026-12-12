-- One plain sentence per sample product (prompt 3 asked for this alongside
-- the description/description_embedding columns in 0010, but only the
-- columns were added there). find_products has nothing to search by
-- meaning until these are set; db/embed-products.mjs fills
-- description_embedding from this text afterward, the same way
-- db/embed.mjs fills policy_passages.embedding from the policy text files.
UPDATE products SET description = 'An adjustable desk lamp with a flexible neck for focused task lighting.' WHERE name = 'Desk Lamp';
UPDATE products SET description = 'A lockable steel filing cabinet with multiple drawers for paper storage.' WHERE name = 'Filing Cabinet';
UPDATE products SET description = 'An ergonomic office chair with lumbar support and adjustable height.' WHERE name = 'Office Chair';
UPDATE products SET description = 'A height-adjustable standing desk that converts between sitting and standing.' WHERE name = 'Standing Desk';
UPDATE products SET description = 'A ream of plain white A4 printer and copier paper.' WHERE name = 'A4 Paper Ream';
UPDATE products SET description = 'A pack of ten smooth-writing gel ink pens in assorted colors.' WHERE name = 'Gel Pens (Pack of 10)';
UPDATE products SET description = 'A desktop stapler for binding small stacks of paper together.' WHERE name = 'Stapler';
UPDATE products SET description = 'An aluminum stand that raises a laptop to eye level for better posture.' WHERE name = 'Laptop Stand';
UPDATE products SET description = 'A compact hub that adds extra USB, HDMI and card-reader ports to a laptop.' WHERE name = 'USB-C Hub';
UPDATE products SET description = 'A wireless optical mouse with a rechargeable battery.' WHERE name = 'Wireless Mouse';
