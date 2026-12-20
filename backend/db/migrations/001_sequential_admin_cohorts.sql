-- Sequential Cohort Admin allocation and cohort membership foundation.
-- Apply to the existing Neon database after reviewing the backup.
-- Existing application and document records are preserved.

BEGIN;

ALTER TABLE admin_users
  ADD COLUMN IF NOT EXISTS allocation_order integer;

WITH ordered_admins AS (
  SELECT id, row_number() OVER (ORDER BY COALESCE(batch_index, 2147483647), created_at, id)::integer AS allocation_order
  FROM admin_users
  WHERE role = 'admin'
)
UPDATE admin_users a
SET allocation_order = o.allocation_order
FROM ordered_admins o
WHERE a.id = o.id
  AND a.allocation_order IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS admin_users_allocation_order_uidx
  ON admin_users(allocation_order)
  WHERE role = 'admin' AND allocation_order IS NOT NULL;

ALTER TABLE admin_users
  ADD CONSTRAINT admin_users_allocation_order_check
  CHECK (
    (role = 'super_admin' AND allocation_order IS NULL)
    OR (role = 'admin' AND allocation_order IS NOT NULL AND allocation_order > 0)
  ) NOT VALID;

ALTER TABLE admin_users VALIDATE CONSTRAINT admin_users_allocation_order_check;

CREATE TABLE IF NOT EXISTS cohorts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id uuid NOT NULL REFERENCES admin_users(id),
  admin_cohort_number integer NOT NULL CHECK (admin_cohort_number BETWEEN 1 AND 10),
  tier integer NOT NULL CHECK (tier IN (150000, 200000, 250000)),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'full', 'closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (admin_id, admin_cohort_number)
);

CREATE INDEX IF NOT EXISTS cohorts_admin_status_idx
  ON cohorts(admin_id, status, admin_cohort_number);

CREATE TABLE IF NOT EXISTS cohort_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cohort_id uuid NOT NULL REFERENCES cohorts(id),
  application_id uuid NOT NULL UNIQUE REFERENCES applications(id),
  admitted_by_admin_id uuid NOT NULL REFERENCES admin_users(id),
  admitted_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS cohort_members_cohort_idx
  ON cohort_members(cohort_id, admitted_at);

-- Allocate new applications to the earliest active Cohort Admin who has
-- fewer than 1,000 admitted members. Application volume/rejections do not
-- consume cohort capacity. The advisory lock serializes concurrent allocations.
CREATE OR REPLACE FUNCTION assign_application_to_active_admin(p_application_id uuid)
RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_admin_id uuid;
  v_member_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('thriftyrosca:sequential-admin-allocation'));

  SELECT a.id,
         COALESCE((
           SELECT count(*)::integer
           FROM cohort_members cm
           JOIN cohorts c ON c.id = cm.cohort_id
           WHERE c.admin_id = a.id
         ), 0)
    INTO v_admin_id, v_member_count
  FROM admin_users a
  WHERE a.role = 'admin'
    AND a.active = true
  ORDER BY a.allocation_order ASC, a.created_at ASC, a.id ASC
  FOR UPDATE
  LIMIT 1;

  IF v_admin_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Advance only after 1,000 actual cohort admissions.
  IF v_member_count >= 1000 THEN
    SELECT a.id
      INTO v_admin_id
    FROM admin_users a
    WHERE a.role = 'admin'
      AND a.active = true
      AND a.allocation_order > (
        SELECT current_admin.allocation_order
        FROM admin_users current_admin
        WHERE current_admin.id = (
          SELECT first_admin.id
          FROM admin_users first_admin
          WHERE first_admin.role = 'admin' AND first_admin.active = true
          ORDER BY first_admin.allocation_order, first_admin.created_at, first_admin.id
          LIMIT 1
        )
      )
      AND COALESCE((
        SELECT count(*)::integer
        FROM cohort_members cm
        JOIN cohorts c ON c.id = cm.cohort_id
        WHERE c.admin_id = a.id
      ), 0) < 1000
    ORDER BY a.allocation_order ASC, a.created_at ASC, a.id ASC
    LIMIT 1;
  END IF;

  IF v_admin_id IS NOT NULL THEN
    UPDATE applications
       SET assigned_admin_id = v_admin_id,
           updated_at = now()
     WHERE id = p_application_id;
  END IF;

  RETURN v_admin_id;
END;
$$;

-- Admit an approved application to the next available cohort belonging to
-- its assigned administrator. A cohort has at most 100 members and an
-- administrator can own at most 10 cohorts in total.
CREATE OR REPLACE FUNCTION admit_application_to_admin_cohort(
  p_application_id uuid,
  p_actor_admin_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_admin_id uuid;
  v_tier integer;
  v_cohort_id uuid;
  v_cohort_number integer;
  v_count integer;
BEGIN
  SELECT assigned_admin_id, tier
    INTO v_admin_id, v_tier
  FROM applications
  WHERE id = p_application_id
    AND status = 'approved'
  FOR UPDATE;

  IF v_admin_id IS NULL THEN
    RAISE EXCEPTION 'Application must be approved and assigned before cohort admission';
  END IF;

  IF v_admin_id <> p_actor_admin_id THEN
    RAISE EXCEPTION 'Only the assigned Cohort Admin can admit this application';
  END IF;

  PERFORM 1 FROM admin_users WHERE id = v_admin_id AND role = 'admin' AND active = true FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Assigned Cohort Admin is not active';
  END IF;

  SELECT c.id
    INTO v_cohort_id
  FROM cohorts c
  WHERE c.admin_id = v_admin_id
    AND c.tier = v_tier
    AND c.status = 'open'
  ORDER BY c.admin_cohort_number
  LIMIT 1
  FOR UPDATE;

  IF v_cohort_id IS NOT NULL THEN
    SELECT count(*)::integer INTO v_count
    FROM cohort_members
    WHERE cohort_id = v_cohort_id;
    IF v_count >= 100 THEN
      UPDATE cohorts SET status = 'full', updated_at = now() WHERE id = v_cohort_id;
      v_cohort_id := NULL;
    END IF;
  END IF;

  IF v_cohort_id IS NULL THEN
    SELECT COALESCE(max(admin_cohort_number), 0) + 1
      INTO v_cohort_number
    FROM cohorts
    WHERE admin_id = v_admin_id;

    IF v_cohort_number > 10 THEN
      RAISE EXCEPTION 'Cohort Admin has reached the 10-cohort capacity';
    END IF;

    INSERT INTO cohorts(admin_id, admin_cohort_number, tier)
    VALUES (v_admin_id, v_cohort_number, v_tier)
    RETURNING id INTO v_cohort_id;
  END IF;

  INSERT INTO cohort_members(cohort_id, application_id, admitted_by_admin_id)
  VALUES (v_cohort_id, p_application_id, p_actor_admin_id);

  UPDATE cohorts c
     SET status = CASE
       WHEN (SELECT count(*) FROM cohort_members cm WHERE cm.cohort_id = c.id) >= 100 THEN 'full'
       ELSE 'open'
     END,
     updated_at = now()
   WHERE c.id = v_cohort_id;

  RETURN v_cohort_id;
END;
$$;

COMMIT;
