-- Flat Month 1 Band + running-balance delivery migration.
-- Run once in Neon after taking a database backup.
BEGIN;

ALTER TABLE slots ADD COLUMN IF NOT EXISTS delivery_month integer;
ALTER TABLE slots DROP CONSTRAINT IF EXISTS slots_delivery_month_check;
ALTER TABLE slots ADD CONSTRAINT slots_delivery_month_check
  CHECK (delivery_month IS NULL OR delivery_month BETWEEN 1 AND 100);

WITH tier_anchors(tier,d1,m1,d50,m50,d100,m100) AS (
  VALUES
    (150000,37500,1800,26364,1243,15000,675),
    (200000,50000,2400,35152,1658,20000,900),
    (250000,62500,3000,43940,2072,25000,1125)
),
base AS (
  SELECT a.tier,n AS slot_number,
    CASE WHEN n<50 THEN ceil((a.d1::numeric*49+(a.d50-a.d1)::numeric*(n-1))/49)
         ELSE ceil((a.d50::numeric*50+(a.d100-a.d50)::numeric*(n-50))/50) END::integer AS deposit_raw,
    CASE WHEN n<50 THEN ceil((a.m1::numeric*49+(a.m50-a.m1)::numeric*(n-1))/49)
         ELSE ceil((a.m50::numeric*50+(a.m100-a.m50)::numeric*(n-50))/50) END::integer AS monthly_raw
  FROM tier_anchors a CROSS JOIN generate_series(1,100) n
),
band_averages AS (
  SELECT tier,ceil(sum(deposit_raw)::numeric/18)::integer AS band_deposit,
              ceil(sum(monthly_raw)::numeric/18)::integer AS band_monthly
  FROM base WHERE slot_number<=18 GROUP BY tier
),
slot_values AS (
  SELECT b.tier,b.slot_number,
    CASE WHEN b.slot_number<=18 THEN av.band_deposit ELSE b.deposit_raw END AS deposit_amount,
    CASE WHEN b.slot_number<=18 THEN av.band_monthly ELSE b.monthly_raw END AS monthly_amount
  FROM base b JOIN band_averages av USING(tier)
),
tier_totals AS (
  SELECT tier,sum(deposit_amount)::bigint AS total_deposits,
         sum(monthly_amount)::bigint AS monthly_pool
  FROM slot_values GROUP BY tier
),
delivery AS (
  SELECT s.tier,s.slot_number,s.deposit_amount,s.monthly_amount,
    GREATEST(1,ceil((s.slot_number::numeric*s.tier-t.total_deposits)::numeric/
                    NULLIF(t.monthly_pool,0)))::integer AS delivery_month
  FROM slot_values s JOIN tier_totals t USING(tier)
)
UPDATE slots target
SET deposit_amount=d.deposit_amount,
    monthly_amount=d.monthly_amount,
    total_amount=d.deposit_amount+d.monthly_amount*100,
    delivery_month=d.delivery_month
FROM delivery d
WHERE target.cohort_number=1
  AND target.tier=d.tier
  AND target.slot_number=d.slot_number;

DO $$
DECLARE bad_count integer;
BEGIN
  SELECT count(*) INTO bad_count
  FROM (
    SELECT tier
    FROM slots
    WHERE cohort_number=1 AND tier IN (150000,200000,250000)
    GROUP BY tier
    HAVING count(*)<>100 OR count(delivery_month)<>100
       OR min(delivery_month)<>1 OR max(delivery_month)>100
  ) q;
  IF bad_count<>0 THEN
    RAISE EXCEPTION 'Schedule migration validation failed for % tier(s)',bad_count;
  END IF;

  IF (SELECT count(*) FROM slots WHERE cohort_number=1 AND tier IN (150000,200000,250000))<>300 THEN
    RAISE EXCEPTION 'Expected exactly 300 Cohort 1 slots';
  END IF;

  IF EXISTS (
    SELECT 1 FROM slots WHERE cohort_number=1 AND tier IN (150000,200000,250000)
    GROUP BY tier HAVING count(*) FILTER (WHERE delivery_month=1)<>18
  ) THEN
    RAISE EXCEPTION 'Month 1 must deliver exactly 18 slots in every tier';
  END IF;

  IF EXISTS (
    SELECT 1 FROM (SELECT tier, sum(deposit_amount)::bigint AS deposits,
      sum(monthly_amount)::bigint AS pool,
      sum(deposit_amount)::bigint+100*sum(monthly_amount)::bigint-100*tier AS surplus
      FROM slots WHERE cohort_number=1 AND tier IN (150000,200000,250000) GROUP BY tier) v
    WHERE (tier=150000 AND (deposits<>2625071 OR pool<>123792 OR surplus<>4271))
       OR (tier=200000 AND (deposits<>3500081 OR pool<>165072 OR surplus<>7281))
       OR (tier=250000 AND (deposits<>4375076 OR pool<>206309 OR surplus<>5976))
  ) THEN
    RAISE EXCEPTION 'Internal funding totals do not match verified tier targets';
  END IF;
END $$;

COMMIT;

-- Internal verification (run after migration; do not publish these ledger figures).
SELECT tier,
       sum(deposit_amount) AS total_deposits,
       sum(monthly_amount) AS monthly_pool,
       sum(deposit_amount)+100*sum(monthly_amount)-100*tier AS closing_surplus,
       count(*) FILTER (WHERE delivery_month=1) AS month_1_deliveries,
       count(DISTINCT delivery_month) AS months_with_deliveries,
       array_agg(DISTINCT delivery_month ORDER BY delivery_month) AS delivery_months
FROM slots
WHERE cohort_number=1 AND tier IN (150000,200000,250000)
GROUP BY tier ORDER BY tier;
