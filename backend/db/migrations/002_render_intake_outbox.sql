-- Durable Vercel-to-Render application intake handoff.
-- Apply after 001_sequential_admin_cohorts.sql.
BEGIN;
CREATE TABLE IF NOT EXISTS render_handoff_outbox (
  id bigserial PRIMARY KEY,
  application_id uuid NOT NULL UNIQUE REFERENCES applications(id) ON DELETE CASCADE,
  event_type text NOT NULL DEFAULT 'application_submitted' CHECK (event_type='application_submitted'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','processed','failed')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
CREATE INDEX IF NOT EXISTS render_handoff_pending_idx
  ON render_handoff_outbox(status,created_at) WHERE status IN ('pending','failed');
COMMIT;
