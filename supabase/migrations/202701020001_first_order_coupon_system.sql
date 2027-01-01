-- SOBBLEKING first-order coupon system: one-time issuance, manual redemption only.
alter table public.sk_member_coupons
  drop constraint if exists sk_member_coupons_source_type_check;
alter table public.sk_member_coupons
  add constraint sk_member_coupons_source_type_check
  check (source_type = any (array[
    'referral_new_customer','referral_milestone','admin','first_order'
  ]::text[]));

alter table public.sk_member_coupons
  drop constraint if exists sk_member_coupons_first_order_contract_check;
alter table public.sk_member_coupons
  add constraint sk_member_coupons_first_order_contract_check
  check (
    source_type <> 'first_order'
    or (
      code ~ '^SKN[0-9]{8}$'
      and discount_type = 'fixed'
      and discount_value = 50
      and min_order_amount = 500
    )
  );

-- The generated SKN codes must be unique across both coupon tables.
-- Existing legacy codes are deliberately left untouched.
create unique index if not exists sk_member_coupons_skn_code_unique
  on public.sk_member_coupons (upper(code))
  where upper(code) ~ '^SKN[0-9]{8}$';
create unique index if not exists sk_coupons_skn_code_unique
  on public.sk_coupons (upper(code))
  where upper(code) ~ '^SKN[0-9]{8}$';

create or replace function public.sk_guard_skn_coupon_code()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code text := pg_catalog.upper(pg_catalog.btrim(coalesce(new.code, '')));
begin
  if v_code ~ '^SKN[0-9]{8}$' then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_code, 0));
    if tg_table_name = 'sk_member_coupons' then
      if exists (
        select 1 from public.sk_member_coupons x
        where pg_catalog.upper(x.code) = v_code and x.id is distinct from new.id
      ) or exists (
        select 1 from public.sk_coupons x
        where pg_catalog.upper(x.code) = v_code
      ) then
        raise exception 'coupon_code_duplicate' using errcode = '23505';
      end if;
    else
      if exists (
        select 1 from public.sk_coupons x
        where pg_catalog.upper(x.code) = v_code and x.id is distinct from new.id
      ) or exists (
        select 1 from public.sk_member_coupons x
        where pg_catalog.upper(x.code) = v_code
      ) then
        raise exception 'coupon_code_duplicate' using errcode = '23505';
      end if;
    end if;
    new.code := v_code;
  end if;
  return new;
end;
$$;

revoke all on function public.sk_guard_skn_coupon_code() from public, anon, authenticated;
grant execute on function public.sk_guard_skn_coupon_code() to service_role;
drop trigger if exists sk_member_coupons_skn_code_guard on public.sk_member_coupons;
create trigger sk_member_coupons_skn_code_guard
  before insert or update of code on public.sk_member_coupons
  for each row execute function public.sk_guard_skn_coupon_code();
drop trigger if exists sk_coupons_skn_code_guard on public.sk_coupons;
create trigger sk_coupons_skn_code_guard
  before insert or update of code on public.sk_coupons
  for each row execute function public.sk_guard_skn_coupon_code();

create unique index if not exists sk_member_coupons_one_first_order_per_customer
  on public.sk_member_coupons (customer_id)
  where source_type = 'first_order';

create or replace function public.sk_issue_first_order_coupon(p_customer_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing_code text;
  v_code text;
  v_attempt integer;
begin
  if p_customer_id is null then
    raise exception 'customer_id_required';
  end if;

  -- Serialise repeat logins and concurrent issue attempts for the same member.
  perform 1 from public.customers where id = p_customer_id for update;
  if not found then
    raise exception 'customer_not_found';
  end if;

  select code into v_existing_code
  from public.sk_member_coupons
  where customer_id = p_customer_id and source_type = 'first_order'
  order by issued_at desc
  limit 1;
  if found then
    return v_existing_code;
  end if;

  -- Any historical order row, including cancelled orders, makes the member ineligible.
  if exists (select 1 from public.sk_orders where customer_id = p_customer_id) then
    return null;
  end if;

  for v_attempt in 1..200 loop
    v_code := 'SKN' || pg_catalog.lpad(
      pg_catalog.floor(pg_catalog.random() * 100000000)::bigint::text, 8, '0'
    );
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_code, 0));

    if not exists (
      select 1 from public.sk_member_coupons where pg_catalog.upper(code) = v_code
    ) and not exists (
      select 1 from public.sk_coupons where pg_catalog.upper(code) = v_code
    ) then
      insert into public.sk_member_coupons (
        customer_id, code, title, discount_type, discount_value,
        min_order_amount, source_type, issued_at, starts_at, expires_at,
        status, created_by
      ) values (
        p_customer_id, v_code, '首購優惠券', 'fixed', 50,
        500, 'first_order', pg_catalog.now(), pg_catalog.now(), null,
        'available', 'system:first_order'
      );
      return v_code;
    end if;
  end loop;

  raise exception 'coupon_code_generation_exhausted';
end;
$$;

revoke all on function public.sk_issue_first_order_coupon(uuid) from public, anon, authenticated;
grant execute on function public.sk_issue_first_order_coupon(uuid) to service_role;

-- Backfill only existing members with no order rows at all. Safe to rerun.
do $$
declare
  v_customer record;
begin
  for v_customer in
    select c.id
    from public.customers c
    where not exists (
      select 1 from public.sk_orders o where o.customer_id = c.id
    )
    and not exists (
      select 1 from public.sk_member_coupons mc
      where mc.customer_id = c.id and mc.source_type = 'first_order'
    )
    order by c.id
  loop
    perform public.sk_issue_first_order_coupon(v_customer.id);
  end loop;
end;
$$;

-- Remove the legacy automatic first-order discount from the order RPC.
-- Keep the customer row lock and all manually-entered coupon validation/redemption logic.
do $migration$
declare
  v_definition text;
begin
  v_definition := pg_catalog.pg_get_functiondef(
    'public.sk_create_order_v2(uuid,jsonb,text,uuid,text,text,boolean,text,numeric,numeric,text)'::regprocedure
  );

  if pg_catalog.strpos('v_first_order_discount' in v_definition) = 0
     or pg_catalog.strpos('new_customer_discount' in v_definition) = 0 then
    raise exception 'unexpected_sk_create_order_v2_definition';
  end if;

  v_definition := replace(
    v_definition,
    $vars$  v_first_order_discount integer := 0;
  v_first_order_eligible boolean := false;
$vars$,
    ''
  );

  v_definition := replace(
    v_definition,
    $elig$  -- Serialize a member's first-order eligibility check to prevent parallel first orders.
  perform 1 from public.customers where id = p_customer_id for update;
  if not found then raise exception 'customer_not_found'; end if;
  select not exists (
    select 1 from public.sk_orders where customer_id = p_customer_id
  ) into v_first_order_eligible;
  if v_first_order_eligible and v_coupon_code is null then
    select coalesce((select new_customer_discount from public.sk_referral_settings where id = true), 50)
      into v_first_order_discount;
    v_first_order_discount := greatest(0, coalesce(v_first_order_discount, 0));
  end if;

$elig$,
    $lock$  -- Lock the customer row while validating and consuming a manually entered coupon.
  perform 1 from public.customers where id = p_customer_id for update;
  if not found then raise exception 'customer_not_found'; end if;

$lock$
  );

  v_definition := replace(
    v_definition,
    $auto$  if v_coupon_code is null and v_first_order_discount > 0 and v_total >= 500 then
    v_coupon_discount := least(v_first_order_discount, v_total)::integer;
    v_total := v_total - v_coupon_discount;
  end if;
$auto$,
    ''
  );

  v_definition := replace(
    v_definition,
    $resp$    'first_order_discount', (v_first_order_discount > 0 and v_coupon_code is null),
$resp$,
    $resp$    'first_order_discount', false,
$resp$
  );

  if pg_catalog.strpos('v_first_order_discount' in v_definition) > 0
     or pg_catalog.strpos('v_first_order_eligible' in v_definition) > 0
     or pg_catalog.strpos('new_customer_discount' in v_definition) > 0 then
    raise exception 'automatic_first_order_discount_removal_incomplete';
  end if;

  execute v_definition;
end;
$migration$;
