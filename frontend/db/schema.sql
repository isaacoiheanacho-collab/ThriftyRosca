-- Thrifty ROSCA applications and administration
-- Run once in the Neon SQL Editor. Each tier has its own Cohort 1 of 100 slots.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE SEQUENCE IF NOT EXISTS application_number_seq START 1;

CREATE TABLE IF NOT EXISTS admin_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin','super_admin')),
  batch_index integer UNIQUE,
  max_capacity integer NOT NULL DEFAULT 1000 CHECK (max_capacity = 1000),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((role='super_admin' AND batch_index IS NULL) OR (role='admin' AND batch_index > 0))
);

CREATE TABLE IF NOT EXISTS slots (
  id bigserial PRIMARY KEY,
  cohort_number integer NOT NULL DEFAULT 1 CHECK (cohort_number > 0),
  tier integer NOT NULL CHECK (tier IN (150000,200000,250000)),
  slot_number integer NOT NULL CHECK (slot_number BETWEEN 1 AND 100),
  band text NOT NULL CHECK (band IN ('top','middle','entry')),
  deposit_amount integer NOT NULL CHECK (deposit_amount >= 0),
  monthly_amount integer NOT NULL CHECK (monthly_amount >= 0),
  total_amount bigint NOT NULL CHECK (total_amount >= 0),
  delivery_month integer CHECK (delivery_month IS NULL OR delivery_month BETWEEN 1 AND 100),
  status text NOT NULL DEFAULT 'available' CHECK (status IN ('available','pending_review','reserved','locked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(cohort_number,tier,slot_number)
);
CREATE INDEX IF NOT EXISTS slots_available_idx ON slots(tier,cohort_number,band,status,slot_number);

CREATE TABLE IF NOT EXISTS applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_number bigint NOT NULL UNIQUE DEFAULT nextval('application_number_seq'),
  first_name text NOT NULL,
  last_name text NOT NULL,
  date_of_birth date,
  email text NOT NULL,
  phone text NOT NULL,
  address_line1 text NOT NULL,
  address_line2 text,
  city text NOT NULL,
  postcode text NOT NULL,
  tier integer NOT NULL CHECK (tier IN (150000,200000,250000)),
  net_monthly_income integer NOT NULL CHECK (net_monthly_income >= 0),
  current_rent integer NOT NULL CHECK (current_rent >= 0),
  available_deposit integer CHECK (available_deposit IS NULL OR available_deposit >= 0),
  calculated_band text NOT NULL CHECK (calculated_band IN ('top','middle','entry')),
  selected_slot_id bigint REFERENCES slots(id),
  assigned_admin_id uuid REFERENCES admin_users(id),
  fcfs_timestamp timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','under_review','approved','rejected','waitlisted','documents_requested')),
  internal_notes text,
  declaration_company boolean NOT NULL,
  declaration_lock boolean NOT NULL,
  declaration_formation boolean NOT NULL,
  declaration_reservation_fee boolean NOT NULL,
  gdpr_consent boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS applications_admin_idx ON applications(assigned_admin_id,created_at DESC);
CREATE INDEX IF NOT EXISTS applications_status_idx ON applications(status,created_at DESC);
CREATE INDEX IF NOT EXISTS applications_email_idx ON applications(lower(email));

CREATE TABLE IF NOT EXISTS application_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  doc_type text NOT NULL CHECK (doc_type IN ('photo_id','proof_address','income_evidence','deposit_evidence','surety_status')),
  original_name text NOT NULL,
  storage_key text NOT NULL UNIQUE,
  mime_type text NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
  uploaded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS application_documents_app_idx ON application_documents(application_id);

CREATE TABLE IF NOT EXISTS audit_logs (
  id bigserial PRIMARY KEY,
  actor_admin_id uuid REFERENCES admin_users(id),
  action text NOT NULL,
  target_type text NOT NULL,
  target_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Published Month 1 Band and running-balance schedule.
WITH tier_anchors(tier,d1,m1,d50,m50,d100,m100) AS (
 VALUES
 (150000,37500,1800,26364,1243,15000,675),
 (200000,50000,35152,1658,20000,900),
 (250000,62500,43940,2072,25000,1125)
), base AS (
 SELECT a.tier,n AS slot_number,
  CASE WHEN n<50 THEN ceil((a.d1::numeric*49+(a.d50-a.d1)::numeric*(n-1))/49)
       ELSE ceil((a.d50::numeric*50+(a.d100-a.d50)::numeric*(n-50))/50) END::integer AS deposit_raw,
  CASE WHEN n<50 THEN ceil((a.m1::numeric*49+(a.m50-a.m1)::numeric*(n-1))/49)
       ELSE ceil((a.m50::numeric*50+(a.m100-a.m50)::numeric*(n-50))/50) END::integer AS monthly_raw
 FROM tier_anchors a CROSS JOIN generate_series(1,100) n
), band_avg AS (
 SELECT tier,ceil(sum(deposit_raw)::numeric/18)::integer AS band_deposit,
             ceil(sum(monthly_raw)::numeric/18)::integer AS band_monthly
 FROM base WHERE slot_number<=18 GROUP BY tier
), slot_values AS (
 SELECT b.tier,b.slot_number,
  CASE WHEN b.slot_number<=18 THEN a.band_deposit ELSE b.deposit_raw END AS deposit_amount,
  CASE WHEN b.slot_number<=18 THEN a.band_monthly ELSE b.monthly_raw END AS monthly_amount
 FROM base b JOIN band_avg a USING(tier)
), totals AS (
 SELECT tier,sum(deposit_amount)::bigint AS deposits,sum(monthly_amount)::bigint AS pool
 FROM slot_values GROUP BY tier
), calculated AS (
 SELECT s.*,
  GREATEST(1,ceil((s.slot_number::numeric*s.tier-t.deposits)::numeric/NULLIF(t.pool,0)))::integer AS delivery_month
 FROM slot_values s JOIN totals t USING(tier)
)
INSERT INTO slots(cohort_number,tier,slot_number,band,deposit_amount,monthly_amount,total_amount,delivery_month)
SELECT 1,tier,slot_number,
 CASE WHEN slot_number<=30 THEN 'top' WHEN slot_number<=70 THEN 'middle' ELSE 'entry' END,
 deposit_amount,monthly_amount,deposit_amount+monthly_amount*100,delivery_month
FROM calculated
ON CONFLICT(cohort_number,tier,slot_number) DO NOTHING;

-- Income benchmarks are taken from the live Explorer's illustrative thresholds:
-- Top >= £3,627 net/month; Middle >= £2,748; Entry >= £2,129.
