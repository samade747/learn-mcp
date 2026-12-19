-- start_sales_report (step 14) now takes a year range rather than a single
-- year, so a report can cover several calendar years in one run — which is
-- exactly the case that needs the new multi-year confirmation (a report
-- spanning more than one year moves start_sales_report into input_required
-- before the Workflow is even created). year becomes from_year, and
-- to_year joins it; a single-year report just has from_year = to_year.
ALTER TABLE reports RENAME COLUMN year TO from_year;
ALTER TABLE reports ADD COLUMN to_year integer;
UPDATE reports SET to_year = from_year WHERE to_year IS NULL;
ALTER TABLE reports ALTER COLUMN to_year SET NOT NULL;
ALTER TABLE reports ADD CONSTRAINT reports_year_range_chk CHECK (to_year >= from_year);
