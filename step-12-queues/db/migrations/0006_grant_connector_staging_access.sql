-- compare_designs reads staging.flat_sales (the shared demo spreadsheet,
-- not tenant data) to show the anomalies normalization fixed. 0005 only
-- granted app_connector access to the public schema's business tables.
GRANT USAGE ON SCHEMA staging TO app_connector;
GRANT SELECT ON staging.flat_sales TO app_connector;
