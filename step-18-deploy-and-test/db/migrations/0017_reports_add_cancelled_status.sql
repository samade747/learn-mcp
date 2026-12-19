-- cancel_report (step 14) needs a status distinct from "refused": refused
-- means the server itself stopped the run (an authority recheck failed, or
-- nobody approved in time); cancelled means the caller asked to stop it.
ALTER TABLE reports DROP CONSTRAINT reports_status_check;
ALTER TABLE reports ADD CONSTRAINT reports_status_check
  CHECK (status IN ('processing', 'awaiting_approval', 'published', 'refused', 'cancelled'));
