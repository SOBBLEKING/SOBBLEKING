-- Allow administrators to configure how many times each member may redeem a public coupon.
-- The order creation RPC already enforces this value against real redemption records.
ALTER TABLE public.sk_coupons
  DROP CONSTRAINT IF EXISTS sk_coupons_per_customer_limit_one;
