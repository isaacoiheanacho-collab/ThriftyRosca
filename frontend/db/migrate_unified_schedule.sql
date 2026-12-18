-- Thrifty ROSCA unified deposit/monthly schedule migration
-- Run once in Neon SQL Editor after deploying the matching application code.
-- Updates the existing Cohort 1 rows in place; it does not drop or recreate tables.
BEGIN;
DO $$
DECLARE updated_count integer;
BEGIN
  WITH tier_anchors(tier,d1,m1,d50,m50,d100,m100) AS (
    VALUES
      (150000,37500,1800,26364,1243,15000,675),
      (200000,50000,2400,35152,1658,20000,900),
      (250000,62500,3000,43940,2072,25000,1125)
  ),
  nums AS (SELECT generate_series(1,100) AS n),
  calculated AS (
    SELECT a.tier,n.n,
      CASE WHEN n.n=1 THEN a.d1 WHEN n.n=50 THEN a.d50 WHEN n.n=100 THEN a.d100
           WHEN n.n<50 THEN round(a.d1+(a.d50-a.d1)*(n.n-1)::numeric/49)
           ELSE round(a.d50+(a.d100-a.d50)*(n.n-50)::numeric/50) END::integer AS deposit,
      CASE WHEN n.n=1 THEN a.m1 WHEN n.n=50 THEN a.m50 WHEN n.n=100 THEN a.m100
           WHEN n.n<50 THEN round(a.m1+(a.m50-a.m1)*(n.n-1)::numeric/49)
           ELSE round(a.m50+(a.m100-a.m50)*(n.n-50)::numeric/50) END::integer AS monthly
    FROM tier_anchors a CROSS JOIN nums n
  )
  UPDATE slots AS s
  SET deposit_amount=c.deposit, monthly_amount=c.monthly,
      total_amount=c.deposit+(c.monthly*100)
  FROM calculated AS c
  WHERE s.cohort_number=1 AND s.tier=c.tier AND s.slot_number=c.n;
  GET DIAGNOSTICS updated_count = ROW_COUNT;
  IF updated_count <> 300 THEN
    RAISE EXCEPTION 'Expected to update 300 Cohort 1 slots; updated % rows. Transaction will roll back.', updated_count;
  END IF;
END $$;
ALTER TABLE applications ALTER COLUMN available_deposit DROP NOT NULL;
SELECT tier,count(*) AS slot_count,sum(deposit_amount) AS total_deposits,
       sum(monthly_amount) AS monthly_contribution_pool,
       sum(deposit_amount)+100*sum(monthly_amount) AS "100_month_total",
       max(tier)*100 AS "100_property_target",
       (sum(deposit_amount)+100*sum(monthly_amount))-max(tier)*100 AS difference
FROM slots WHERE cohort_number=1 GROUP BY tier ORDER BY tier;
COMMIT;
