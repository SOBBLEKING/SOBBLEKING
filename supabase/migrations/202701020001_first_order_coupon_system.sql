-- SOBBLEKING first-order coupon issuance and manual redemption
alter table public.sk_member_coupons drop constraint if exists sk_member_coupons_source_type_check;
alter table public.sk_member_coupons add constraint sk_member_coupons_source_type_check
 check (source_type = any (array['referral_new_customer','referral_milestone','admin','first_order']::text[]));
alter table public.sk_member_coupons add constraint sk_member_coupons_first_order_contract_check
 check (source_type <> 'first_order' or
   (code ~ '^SKN[0-9]{8}
create or replace function public.sk_guard_global_coupon_code()
returns trigger language plpgsql security definer set search_path=public as $$
declare v_code text;
begin
 v_code:=upper(trim(coalesce(new.code,'')));
 if v_code='' then raise exception 'coupon_code_required'; end if;
 perform pg_advisory_xact_lock(hashtextextended(v_code,0));
 if tg_table_name='sk_member_coupons' then
  if exists(select 1 from public.sk_member_coupons x where upper(x.code)=v_code and x.id is distinct from new.id)
   or exists(select 1 from public.sk_coupons x where upper(x.code)=v_code) then raise exception 'coupon_code_duplicate'; end if;
 else
  if exists(select 1 from public.sk_coupons x where upper(x.code)=v_code and x.id is distinct from new.id)
   or exists(select 1 from public.sk_member_coupons x where upper(x.code)=v_code) then raise exception 'coupon_code_duplicate'; end if;
 end if;
 new.code:=v_code; return new;
end; $$;

drop trigger if exists sk_member_coupons_global_code_guard on public.sk_member_coupons;
create trigger sk_member_coupons_global_code_guard before insert or update of code on public.sk_member_coupons
for each row execute function public.sk_guard_global_coupon_code();
drop trigger if exists sk_coupons_global_code_guard on public.sk_coupons;
create trigger sk_coupons_global_code_guard before insert or update of code on public.sk_coupons
for each row execute function public.sk_guard_global_coupon_code();

create or replace function public.sk_issue_first_order_coupon(p_customer_id uuid)
returns text language plpgsql security definer set search_path=public as $$
declare v_existing_code text; v_code text; v_attempt integer; v_member_code text;
begin
 if p_customer_id is null then raise exception 'customer_id_required'; end if;
 perform 1 from public.customers where id=p_customer_id for update;
 if not found then raise exception 'customer_not_found'; end if;
 select code into v_existing_code from public.sk_member_coupons
 where customer_id=p_customer_id
   and (source_type='first_order' or code='SKN73267335')
 order by issued_at desc limit 1;
 if found then return v_existing_code; end if;
 select member_code into v_member_code from public.customers where id=p_customer_id;
 -- Explicit one-time exception requested by the site owner.
 -- This member receives a first-order coupon even though historical orders exist.
 if v_member_code <> 'SKM74846389'
    and exists(select 1 from public.sk_orders where customer_id=p_customer_id) then return null; end if;
 for v_attempt in 1..200 loop
  v_code:='SKN'||lpad(floor(random()*100000000)::bigint::text,8,'0');
  perform pg_advisory_xact_lock(hashtextextended(v_code,0));
  if not exists(select 1 from public.sk_member_coupons where upper(code)=v_code)
   and not exists(select 1 from public.sk_coupons where upper(code)=v_code) then
   insert into public.sk_member_coupons(customer_id,code,title,discount_type,discount_value,min_order_amount,source_type,issued_at,starts_at,expires_at,status,created_by)
   values(p_customer_id,v_code,'首購優惠券','fixed',50,500,'first_order',now(),now(),null,'available','system:first_order');
   return v_code;
  end if;
 end loop;
 raise exception 'coupon_code_generation_exhausted';
end; $$;
revoke all on function public.sk_issue_first_order_coupon(uuid) from public,anon,authenticated;
grant execute on function public.sk_issue_first_order_coupon(uuid) to service_role;

-- Backfill only customers who have never had an order row; safe to rerun.
do $$ declare v_customer record; begin
 for v_customer in select c.id from public.customers c
  where not exists(select 1 from public.sk_orders o where o.customer_id=c.id)
   and not exists(select 1 from public.sk_member_coupons mc where mc.customer_id=c.id and mc.source_type='first_order')
  order by c.created_at
 loop perform public.sk_issue_first_order_coupon(v_customer.id); end loop;
end; $;

-- Owner-requested exception: grant one coupon to SKM74846389 regardless of order history.
do $ declare v_customer_id uuid; begin
 select id into v_customer_id from public.customers where member_code='SKM74846389';
 if v_customer_id is not null then perform public.sk_issue_first_order_coupon(v_customer_id); end if;
end; $;

CREATE OR REPLACE FUNCTION public.sk_create_order_v2(p_customer_id uuid, p_items jsonb, p_note text DEFAULT NULL::text, p_client_request_id uuid DEFAULT gen_random_uuid(), p_payment_method text DEFAULT NULL::text, p_payment_bank text DEFAULT NULL::text, p_use_wallet boolean DEFAULT true, p_login_method text DEFAULT 'PTC'::text, p_login_surcharge_amount numeric DEFAULT 0, p_wallet_amount numeric DEFAULT 0, p_coupon_code text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_item jsonb;
  v_product record;
  v_order_id uuid;
  v_order_number text;
  v_code text;
  v_total numeric(12,2) := 0;
  v_qty integer;
  v_existing public.sk_orders%rowtype;
  v_wallet public.sk_wallet_accounts%rowtype;
  v_wallet_before numeric(12,2) := 0;
  v_wallet_used numeric(12,2) := 0;
  v_external_due numeric(12,2) := 0;
  v_payment_method text;
  v_payment_bank text;
  v_payment_status text := 'unpaid';
  v_paid_at timestamptz;
  v_login_method text := coalesce(nullif(p_login_method, ''), 'PTC');
  v_login_surcharge numeric(12,2) := coalesce(p_login_surcharge_amount, 0);
  v_requested_wallet numeric(12,2) := coalesce(p_wallet_amount, 0);
  v_coupon_code text := upper(nullif(trim(coalesce(p_coupon_code, '')), ''));
  v_coupon_discount integer := 0;
  v_member_coupon public.sk_member_coupons%rowtype;
  v_public_coupon public.sk_coupons%rowtype;
  v_member_coupon_found boolean := false;
  v_public_coupon_found boolean := false;
  v_coupon_used_count integer := 0;
  v_referral_id uuid;
  v_chars text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  i integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'not_authorized';
  end if;
  if p_customer_id is null then
    raise exception 'customer_id_required';
  end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'items_required';
  end if;
  if v_login_method not in ('PTC','Google','Facebook','PTC Google') then raise exception 'invalid_login_method'; end if;
  if v_login_surcharge < 0 or v_login_surcharge <> trunc(v_login_surcharge) then raise exception 'invalid_login_surcharge'; end if;
  if v_requested_wallet < 0 or v_requested_wallet <> trunc(v_requested_wallet) then raise exception 'invalid_wallet_amount'; end if;
  if not p_use_wallet and v_requested_wallet <> 0 then raise exception 'wallet_use_not_enabled'; end if;
  if v_login_method = 'PTC' and v_login_surcharge <> 0 then raise exception 'ptc_surcharge_not_allowed'; end if;

  select * into v_existing
  from public.sk_orders
  where customer_id = p_customer_id
    and client_request_id = p_client_request_id
  for update;

  if found then
    return jsonb_build_object(
      'success', true,
      'order_id', v_existing.id,
      'order_number', v_existing.order_number,
      'total_amount', v_existing.total_amount,
      'coupon_code', v_existing.coupon_code,
      'coupon_discount', v_existing.coupon_discount,
      'first_order_discount', (v_existing.coupon_code is null and coalesce(v_existing.coupon_discount,0)>0),
      'wallet_amount_used', coalesce(v_existing.wallet_amount_used, 0),
      'external_due', coalesce(v_existing.external_due, v_existing.total_amount),
      'payment_method', v_existing.payment_method,
      'payment_status', v_existing.payment_status,
      'login_method', v_existing.login_method,
      'login_surcharge_amount', v_existing.login_surcharge_amount,
      'reused', true
    );
  end if;

  -- Lock the customer row while validating and consuming a manually entered coupon.
  perform 1 from public.customers where id = p_customer_id for update;
  if not found then raise exception 'customer_not_found'; end if;

  for v_item in select value from jsonb_array_elements(p_items)
  loop
    if (v_item->>'quantity') is null
       or (v_item->>'quantity') !~ '^[0-9]+$' then
      raise exception 'invalid_quantity';
    end if;
    v_qty := (v_item->>'quantity')::integer;
    if v_qty < 1 or v_qty > 99 then
      raise exception 'invalid_quantity';
    end if;

    select id, name, price into v_product
    from public.products
    where id = (v_item->>'product_id')::uuid
      and is_active = true
    for share;

    if not found then raise exception 'product_unavailable'; end if;
    if v_product.price is null or v_product.price < 0 then
      raise exception 'invalid_product_price';
    end if;
    v_total := v_total + (v_product.price * v_qty);
  end loop;

  v_total := v_total + v_login_surcharge;
  if v_coupon_code is not null then
    if length(v_coupon_code)>50 then raise exception 'coupon_invalid'; end if;
    select * into v_member_coupon from public.sk_member_coupons where code=v_coupon_code and customer_id=p_customer_id for update;
    v_member_coupon_found := found;
    if v_member_coupon_found then
      if v_member_coupon.status<>'available' then raise exception 'coupon_not_available'; end if;
      if v_member_coupon.starts_at is not null and v_member_coupon.starts_at>now() then raise exception 'coupon_not_started'; end if;
      if v_member_coupon.expires_at is not null and v_member_coupon.expires_at<=now() then raise exception 'coupon_expired'; end if;
      if v_total<v_member_coupon.min_order_amount then raise exception 'coupon_minimum_not_met'; end if;
      if v_member_coupon.discount_type='fixed' then v_coupon_discount:=v_member_coupon.discount_value;
      else v_coupon_discount:=floor(v_total*v_member_coupon.discount_value/100.0)::integer; end if;
      if v_member_coupon.max_discount is not null then v_coupon_discount:=least(v_coupon_discount,v_member_coupon.max_discount); end if;
    else
      select * into v_public_coupon from public.sk_coupons where upper(code)=v_coupon_code for update;
      v_public_coupon_found:=found;
      if not v_public_coupon_found or not v_public_coupon.is_active then raise exception 'coupon_invalid_or_inactive'; end if;
      if v_public_coupon.starts_at is not null and v_public_coupon.starts_at>now() then raise exception 'coupon_not_started'; end if;
      if v_public_coupon.ends_at is not null and v_public_coupon.ends_at<=now() then raise exception 'coupon_expired'; end if;
      if v_total < coalesce(v_public_coupon.min_order_amount,0) then raise exception 'coupon_minimum_not_met'; end if;
      if v_public_coupon.audience='selected' and not (p_customer_id = any(coalesce(v_public_coupon.target_member_ids,'{}'::uuid[]))) then raise exception 'coupon_not_eligible'; end if;
      if v_public_coupon.audience='new_members' and exists(select 1 from public.sk_orders where customer_id=p_customer_id) then raise exception 'coupon_not_eligible'; end if;
      select count(*) into v_coupon_used_count from public.sk_coupon_redemptions where coupon_id=v_public_coupon.id;
      if v_public_coupon.total_limit is not null and v_coupon_used_count>=v_public_coupon.total_limit then raise exception 'coupon_total_limit_reached'; end if;
      select count(*) into v_coupon_used_count from public.sk_coupon_redemptions where coupon_id=v_public_coupon.id and customer_id=p_customer_id;
      if v_coupon_used_count>=v_public_coupon.per_customer_limit then raise exception 'coupon_customer_limit_reached'; end if;
      if v_public_coupon.discount_type='fixed' then v_coupon_discount:=floor(v_public_coupon.discount_value)::integer;
      else v_coupon_discount:=floor(v_total*v_public_coupon.discount_value/100.0)::integer; end if;
      if v_public_coupon.max_discount is not null then v_coupon_discount:=least(v_coupon_discount,v_public_coupon.max_discount); end if;
    end if;
    v_coupon_discount:=least(v_coupon_discount,v_total);
    if v_coupon_discount<=0 then raise exception 'coupon_discount_invalid'; end if;
    v_total:=v_total-v_coupon_discount;
  end if;
  select id into v_referral_id from public.sk_referrals where referred_customer_id=p_customer_id and status in ('pending','qualified') limit 1;
  if p_use_wallet then
    insert into public.sk_wallet_accounts(customer_id, balance)
    values (p_customer_id, 0)
    on conflict (customer_id) do nothing;

    select * into v_wallet
    from public.sk_wallet_accounts
    where customer_id = p_customer_id
    for update;

    v_wallet_before := v_wallet.balance;
    if v_requested_wallet > least(v_wallet_before, v_total) then raise exception 'wallet_amount_exceeds_available'; end if;
    v_wallet_used := v_requested_wallet;
  end if;

  v_external_due := v_total - v_wallet_used;
  if v_external_due > 0 then
    if coalesce(p_payment_method, '') not in ('無卡存款', '銀行匯款', 'LINE Pay', 'iPASS MONEY', '街口支付') then
      raise exception 'invalid_payment_method';
    end if;
    if p_payment_method = '無卡存款' then
      if coalesce(p_payment_bank, '') not in ('國泰世華（013）','台新銀行（812）','郵局（700）','中國信託（822）') then
        raise exception 'invalid_payment_bank';
      end if;
      v_payment_bank := p_payment_bank;
    else
      v_payment_bank := null;
    end if;
    v_payment_method := p_payment_method;
  else
    v_payment_method := '會員卡餘額';
    v_payment_bank := null;
    v_payment_status := 'paid';
    v_paid_at := now();
  end if;

  loop
    v_order_number := 'SKD-';
    for i in 1..8 loop
      v_order_number := v_order_number || substr(v_chars, floor(random()*length(v_chars))::integer + 1, 1);
    end loop;
    exit when not exists (select 1 from public.sk_orders where order_number = v_order_number);
  end loop;

  insert into public.sk_orders (
    order_number, customer_id, total_amount, payment_status, order_status, payment_method,
    payment_bank, note, client_request_id, wallet_amount_used, external_due, paid_at, login_method, login_surcharge_amount,
    coupon_code, coupon_discount, referral_id
  ) values (
    v_order_number, p_customer_id, v_total, v_payment_status,
    case when v_payment_status = 'paid' then 'processing' else 'pending' end,
    v_payment_method, v_payment_bank, nullif(left(coalesce(p_note,''),1000),''), p_client_request_id,
    v_wallet_used, v_external_due, v_paid_at, v_login_method, v_login_surcharge,
    nullif(v_coupon_code,''), v_coupon_discount, v_referral_id
  ) returning id into v_order_id;
  if v_member_coupon_found then
    update public.sk_member_coupons set status='redeemed',redeemed_order_id=v_order_id,redeemed_at=now()
    where id=v_member_coupon.id and status='available';
    if not found then raise exception 'coupon_already_redeemed'; end if;
  elsif v_public_coupon_found then
    insert into public.sk_coupon_redemptions(coupon_id,customer_id,order_id,discount_amount)
    values(v_public_coupon.id,p_customer_id,v_order_id,v_coupon_discount);
  end if;

  for v_item in select value from jsonb_array_elements(p_items)
  loop
    v_qty := (v_item->>'quantity')::integer;
    select id, name, price into v_product
    from public.products
    where id = (v_item->>'product_id')::uuid
      and is_active = true
    for share;

    insert into public.sk_order_items (
      order_id, product_id, product_name, unit_price, quantity, subtotal
    ) values (
      v_order_id, v_product.id, v_product.name, v_product.price,
      v_qty, v_product.price * v_qty
    );
  end loop;

  loop
    v_code := '';
    for i in 1..8 loop
      v_code := v_code || substr(v_chars, floor(random()*length(v_chars))::integer + 1, 1);
    end loop;
    exit when not exists (
      select 1 from public.sk_order_verification_codes
      where verification_code = v_code
    );
  end loop;

  insert into public.sk_order_verification_codes(order_id, verification_code)
  values (v_order_id, v_code);

  if v_wallet_used > 0 then
    update public.sk_wallet_accounts
    set balance = v_wallet_before - v_wallet_used, updated_at = now()
    where id = v_wallet.id;

    insert into public.sk_wallet_transactions(
      wallet_id, customer_id, transaction_type, amount,
      balance_before, balance_after, reference_id, description
    ) values (
      v_wallet.id, p_customer_id, 'purchase', -v_wallet_used,
      v_wallet_before, v_wallet_before - v_wallet_used, v_order_id,
      '訂單 ' || v_order_number || ' 使用會員卡餘額付款'
    );
  end if;

  return jsonb_build_object(
    'success', true,
    'order_id', v_order_id,
    'order_number', v_order_number,
    'total_amount', v_total,
    'coupon_code', nullif(v_coupon_code,''),
    'coupon_discount', v_coupon_discount,
    'first_order_discount', false,
    'wallet_amount_used', v_wallet_used,
    'wallet_balance_after', v_wallet_before - v_wallet_used,
    'external_due', v_external_due,
    'payment_method', v_payment_method,
    'payment_status', v_payment_status,
    'login_method', v_login_method,
    'login_surcharge_amount', v_login_surcharge,
    'verification_code', v_code,
    'reused', false
  );
end;
$function$
;
 and discount_type='fixed' and discount_value=50 and min_order_amount=500));
create unique index if not exists sk_member_coupons_one_first_order_per_customer
 on public.sk_member_coupons(customer_id) where source_type='first_order';

create or replace function public.sk_guard_global_coupon_code()
returns trigger language plpgsql security definer set search_path=public as $$
declare v_code text;
begin
 v_code:=upper(trim(coalesce(new.code,'')));
 if v_code='' then raise exception 'coupon_code_required'; end if;
 perform pg_advisory_xact_lock(hashtextextended(v_code,0));
 if tg_table_name='sk_member_coupons' then
  if exists(select 1 from public.sk_member_coupons x where upper(x.code)=v_code and x.id is distinct from new.id)
   or exists(select 1 from public.sk_coupons x where upper(x.code)=v_code) then raise exception 'coupon_code_duplicate'; end if;
 else
  if exists(select 1 from public.sk_coupons x where upper(x.code)=v_code and x.id is distinct from new.id)
   or exists(select 1 from public.sk_member_coupons x where upper(x.code)=v_code) then raise exception 'coupon_code_duplicate'; end if;
 end if;
 new.code:=v_code; return new;
end; $$;

drop trigger if exists sk_member_coupons_global_code_guard on public.sk_member_coupons;
create trigger sk_member_coupons_global_code_guard before insert or update of code on public.sk_member_coupons
for each row execute function public.sk_guard_global_coupon_code();
drop trigger if exists sk_coupons_global_code_guard on public.sk_coupons;
create trigger sk_coupons_global_code_guard before insert or update of code on public.sk_coupons
for each row execute function public.sk_guard_global_coupon_code();

create or replace function public.sk_issue_first_order_coupon(p_customer_id uuid)
returns text language plpgsql security definer set search_path=public as $$
declare v_existing_code text; v_code text; v_attempt integer; v_member_code text;
begin
 if p_customer_id is null then raise exception 'customer_id_required'; end if;
 perform 1 from public.customers where id=p_customer_id for update;
 if not found then raise exception 'customer_not_found'; end if;
 select code into v_existing_code from public.sk_member_coupons
 where customer_id=p_customer_id
   and (source_type='first_order' or code='SKN73267335')
 order by issued_at desc limit 1;
 if found then return v_existing_code; end if;
 select member_code into v_member_code from public.customers where id=p_customer_id;
 -- Explicit one-time exception requested by the site owner.
 -- This member receives a first-order coupon even though historical orders exist.
 if v_member_code <> 'SKM74846389'
    and exists(select 1 from public.sk_orders where customer_id=p_customer_id) then return null; end if;
 for v_attempt in 1..200 loop
  v_code:='SKN'||lpad(floor(random()*100000000)::bigint::text,8,'0');
  perform pg_advisory_xact_lock(hashtextextended(v_code,0));
  if not exists(select 1 from public.sk_member_coupons where upper(code)=v_code)
   and not exists(select 1 from public.sk_coupons where upper(code)=v_code) then
   insert into public.sk_member_coupons(customer_id,code,title,discount_type,discount_value,min_order_amount,source_type,issued_at,starts_at,expires_at,status,created_by)
   values(p_customer_id,v_code,'首購優惠券','fixed',50,500,'first_order',now(),now(),null,'available','system:first_order');
   return v_code;
  end if;
 end loop;
 raise exception 'coupon_code_generation_exhausted';
end; $$;
revoke all on function public.sk_issue_first_order_coupon(uuid) from public,anon,authenticated;
grant execute on function public.sk_issue_first_order_coupon(uuid) to service_role;

-- Backfill only customers who have never had an order row; safe to rerun.
do $$ declare v_customer record; begin
 for v_customer in select c.id from public.customers c
  where not exists(select 1 from public.sk_orders o where o.customer_id=c.id)
   and not exists(select 1 from public.sk_member_coupons mc where mc.customer_id=c.id and mc.source_type='first_order')
  order by c.created_at
 loop perform public.sk_issue_first_order_coupon(v_customer.id); end loop;
end; $;

-- Owner-requested exception: grant one coupon to SKM74846389 regardless of order history.
do $ declare v_customer_id uuid; begin
 select id into v_customer_id from public.customers where member_code='SKM74846389';
 if v_customer_id is not null then perform public.sk_issue_first_order_coupon(v_customer_id); end if;
end; $;

CREATE OR REPLACE FUNCTION public.sk_create_order_v2(p_customer_id uuid, p_items jsonb, p_note text DEFAULT NULL::text, p_client_request_id uuid DEFAULT gen_random_uuid(), p_payment_method text DEFAULT NULL::text, p_payment_bank text DEFAULT NULL::text, p_use_wallet boolean DEFAULT true, p_login_method text DEFAULT 'PTC'::text, p_login_surcharge_amount numeric DEFAULT 0, p_wallet_amount numeric DEFAULT 0, p_coupon_code text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_item jsonb;
  v_product record;
  v_order_id uuid;
  v_order_number text;
  v_code text;
  v_total numeric(12,2) := 0;
  v_qty integer;
  v_existing public.sk_orders%rowtype;
  v_wallet public.sk_wallet_accounts%rowtype;
  v_wallet_before numeric(12,2) := 0;
  v_wallet_used numeric(12,2) := 0;
  v_external_due numeric(12,2) := 0;
  v_payment_method text;
  v_payment_bank text;
  v_payment_status text := 'unpaid';
  v_paid_at timestamptz;
  v_login_method text := coalesce(nullif(p_login_method, ''), 'PTC');
  v_login_surcharge numeric(12,2) := coalesce(p_login_surcharge_amount, 0);
  v_requested_wallet numeric(12,2) := coalesce(p_wallet_amount, 0);
  v_coupon_code text := upper(nullif(trim(coalesce(p_coupon_code, '')), ''));
  v_coupon_discount integer := 0;
  v_member_coupon public.sk_member_coupons%rowtype;
  v_public_coupon public.sk_coupons%rowtype;
  v_member_coupon_found boolean := false;
  v_public_coupon_found boolean := false;
  v_coupon_used_count integer := 0;
  v_referral_id uuid;
  v_chars text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  i integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'not_authorized';
  end if;
  if p_customer_id is null then
    raise exception 'customer_id_required';
  end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'items_required';
  end if;
  if v_login_method not in ('PTC','Google','Facebook','PTC Google') then raise exception 'invalid_login_method'; end if;
  if v_login_surcharge < 0 or v_login_surcharge <> trunc(v_login_surcharge) then raise exception 'invalid_login_surcharge'; end if;
  if v_requested_wallet < 0 or v_requested_wallet <> trunc(v_requested_wallet) then raise exception 'invalid_wallet_amount'; end if;
  if not p_use_wallet and v_requested_wallet <> 0 then raise exception 'wallet_use_not_enabled'; end if;
  if v_login_method = 'PTC' and v_login_surcharge <> 0 then raise exception 'ptc_surcharge_not_allowed'; end if;

  select * into v_existing
  from public.sk_orders
  where customer_id = p_customer_id
    and client_request_id = p_client_request_id
  for update;

  if found then
    return jsonb_build_object(
      'success', true,
      'order_id', v_existing.id,
      'order_number', v_existing.order_number,
      'total_amount', v_existing.total_amount,
      'coupon_code', v_existing.coupon_code,
      'coupon_discount', v_existing.coupon_discount,
      'first_order_discount', false,
      'wallet_amount_used', coalesce(v_existing.wallet_amount_used, 0),
      'external_due', coalesce(v_existing.external_due, v_existing.total_amount),
      'payment_method', v_existing.payment_method,
      'payment_status', v_existing.payment_status,
      'login_method', v_existing.login_method,
      'login_surcharge_amount', v_existing.login_surcharge_amount,
      'reused', true
    );
  end if;

  -- Lock the customer row while validating and consuming a manually entered coupon.
  perform 1 from public.customers where id = p_customer_id for update;
  if not found then raise exception 'customer_not_found'; end if;

  for v_item in select value from jsonb_array_elements(p_items)
  loop
    if (v_item->>'quantity') is null
       or (v_item->>'quantity') !~ '^[0-9]+$' then
      raise exception 'invalid_quantity';
    end if;
    v_qty := (v_item->>'quantity')::integer;
    if v_qty < 1 or v_qty > 99 then
      raise exception 'invalid_quantity';
    end if;

    select id, name, price into v_product
    from public.products
    where id = (v_item->>'product_id')::uuid
      and is_active = true
    for share;

    if not found then raise exception 'product_unavailable'; end if;
    if v_product.price is null or v_product.price < 0 then
      raise exception 'invalid_product_price';
    end if;
    v_total := v_total + (v_product.price * v_qty);
  end loop;

  v_total := v_total + v_login_surcharge;
  if v_coupon_code is not null then
    if length(v_coupon_code)>50 then raise exception 'coupon_invalid'; end if;
    select * into v_member_coupon from public.sk_member_coupons where code=v_coupon_code and customer_id=p_customer_id for update;
    v_member_coupon_found := found;
    if v_member_coupon_found then
      if v_member_coupon.status<>'available' then raise exception 'coupon_not_available'; end if;
      if v_member_coupon.starts_at is not null and v_member_coupon.starts_at>now() then raise exception 'coupon_not_started'; end if;
      if v_member_coupon.expires_at is not null and v_member_coupon.expires_at<=now() then raise exception 'coupon_expired'; end if;
      if v_total<v_member_coupon.min_order_amount then raise exception 'coupon_minimum_not_met'; end if;
      if v_member_coupon.discount_type='fixed' then v_coupon_discount:=v_member_coupon.discount_value;
      else v_coupon_discount:=floor(v_total*v_member_coupon.discount_value/100.0)::integer; end if;
      if v_member_coupon.max_discount is not null then v_coupon_discount:=least(v_coupon_discount,v_member_coupon.max_discount); end if;
    else
      select * into v_public_coupon from public.sk_coupons where upper(code)=v_coupon_code for update;
      v_public_coupon_found:=found;
      if not v_public_coupon_found or not v_public_coupon.is_active then raise exception 'coupon_invalid_or_inactive'; end if;
      if v_public_coupon.starts_at is not null and v_public_coupon.starts_at>now() then raise exception 'coupon_not_started'; end if;
      if v_public_coupon.ends_at is not null and v_public_coupon.ends_at<=now() then raise exception 'coupon_expired'; end if;
      if v_total < coalesce(v_public_coupon.min_order_amount,0) then raise exception 'coupon_minimum_not_met'; end if;
      if v_public_coupon.audience='selected' and not (p_customer_id = any(coalesce(v_public_coupon.target_member_ids,'{}'::uuid[]))) then raise exception 'coupon_not_eligible'; end if;
      if v_public_coupon.audience='new_members' and exists(select 1 from public.sk_orders where customer_id=p_customer_id) then raise exception 'coupon_not_eligible'; end if;
      select count(*) into v_coupon_used_count from public.sk_coupon_redemptions where coupon_id=v_public_coupon.id;
      if v_public_coupon.total_limit is not null and v_coupon_used_count>=v_public_coupon.total_limit then raise exception 'coupon_total_limit_reached'; end if;
      select count(*) into v_coupon_used_count from public.sk_coupon_redemptions where coupon_id=v_public_coupon.id and customer_id=p_customer_id;
      if v_coupon_used_count>=v_public_coupon.per_customer_limit then raise exception 'coupon_customer_limit_reached'; end if;
      if v_public_coupon.discount_type='fixed' then v_coupon_discount:=floor(v_public_coupon.discount_value)::integer;
      else v_coupon_discount:=floor(v_total*v_public_coupon.discount_value/100.0)::integer; end if;
      if v_public_coupon.max_discount is not null then v_coupon_discount:=least(v_coupon_discount,v_public_coupon.max_discount); end if;
    end if;
    v_coupon_discount:=least(v_coupon_discount,v_total);
    if v_coupon_discount<=0 then raise exception 'coupon_discount_invalid'; end if;
    v_total:=v_total-v_coupon_discount;
  end if;
  select id into v_referral_id from public.sk_referrals where referred_customer_id=p_customer_id and status in ('pending','qualified') limit 1;
  if p_use_wallet then
    insert into public.sk_wallet_accounts(customer_id, balance)
    values (p_customer_id, 0)
    on conflict (customer_id) do nothing;

    select * into v_wallet
    from public.sk_wallet_accounts
    where customer_id = p_customer_id
    for update;

    v_wallet_before := v_wallet.balance;
    if v_requested_wallet > least(v_wallet_before, v_total) then raise exception 'wallet_amount_exceeds_available'; end if;
    v_wallet_used := v_requested_wallet;
  end if;

  v_external_due := v_total - v_wallet_used;
  if v_external_due > 0 then
    if coalesce(p_payment_method, '') not in ('無卡存款', '銀行匯款', 'LINE Pay', 'iPASS MONEY', '街口支付') then
      raise exception 'invalid_payment_method';
    end if;
    if p_payment_method = '無卡存款' then
      if coalesce(p_payment_bank, '') not in ('國泰世華（013）','台新銀行（812）','郵局（700）','中國信託（822）') then
        raise exception 'invalid_payment_bank';
      end if;
      v_payment_bank := p_payment_bank;
    else
      v_payment_bank := null;
    end if;
    v_payment_method := p_payment_method;
  else
    v_payment_method := '會員卡餘額';
    v_payment_bank := null;
    v_payment_status := 'paid';
    v_paid_at := now();
  end if;

  loop
    v_order_number := 'SKD-';
    for i in 1..8 loop
      v_order_number := v_order_number || substr(v_chars, floor(random()*length(v_chars))::integer + 1, 1);
    end loop;
    exit when not exists (select 1 from public.sk_orders where order_number = v_order_number);
  end loop;

  insert into public.sk_orders (
    order_number, customer_id, total_amount, payment_status, order_status, payment_method,
    payment_bank, note, client_request_id, wallet_amount_used, external_due, paid_at, login_method, login_surcharge_amount,
    coupon_code, coupon_discount, referral_id
  ) values (
    v_order_number, p_customer_id, v_total, v_payment_status,
    case when v_payment_status = 'paid' then 'processing' else 'pending' end,
    v_payment_method, v_payment_bank, nullif(left(coalesce(p_note,''),1000),''), p_client_request_id,
    v_wallet_used, v_external_due, v_paid_at, v_login_method, v_login_surcharge,
    nullif(v_coupon_code,''), v_coupon_discount, v_referral_id
  ) returning id into v_order_id;
  if v_member_coupon_found then
    update public.sk_member_coupons set status='redeemed',redeemed_order_id=v_order_id,redeemed_at=now()
    where id=v_member_coupon.id and status='available';
    if not found then raise exception 'coupon_already_redeemed'; end if;
  elsif v_public_coupon_found then
    insert into public.sk_coupon_redemptions(coupon_id,customer_id,order_id,discount_amount)
    values(v_public_coupon.id,p_customer_id,v_order_id,v_coupon_discount);
  end if;

  for v_item in select value from jsonb_array_elements(p_items)
  loop
    v_qty := (v_item->>'quantity')::integer;
    select id, name, price into v_product
    from public.products
    where id = (v_item->>'product_id')::uuid
      and is_active = true
    for share;

    insert into public.sk_order_items (
      order_id, product_id, product_name, unit_price, quantity, subtotal
    ) values (
      v_order_id, v_product.id, v_product.name, v_product.price,
      v_qty, v_product.price * v_qty
    );
  end loop;

  loop
    v_code := '';
    for i in 1..8 loop
      v_code := v_code || substr(v_chars, floor(random()*length(v_chars))::integer + 1, 1);
    end loop;
    exit when not exists (
      select 1 from public.sk_order_verification_codes
      where verification_code = v_code
    );
  end loop;

  insert into public.sk_order_verification_codes(order_id, verification_code)
  values (v_order_id, v_code);

  if v_wallet_used > 0 then
    update public.sk_wallet_accounts
    set balance = v_wallet_before - v_wallet_used, updated_at = now()
    where id = v_wallet.id;

    insert into public.sk_wallet_transactions(
      wallet_id, customer_id, transaction_type, amount,
      balance_before, balance_after, reference_id, description
    ) values (
      v_wallet.id, p_customer_id, 'purchase', -v_wallet_used,
      v_wallet_before, v_wallet_before - v_wallet_used, v_order_id,
      '訂單 ' || v_order_number || ' 使用會員卡餘額付款'
    );
  end if;

  return jsonb_build_object(
    'success', true,
    'order_id', v_order_id,
    'order_number', v_order_number,
    'total_amount', v_total,
    'coupon_code', nullif(v_coupon_code,''),
    'coupon_discount', v_coupon_discount,
    'first_order_discount', false,
    'wallet_amount_used', v_wallet_used,
    'wallet_balance_after', v_wallet_before - v_wallet_used,
    'external_due', v_external_due,
    'payment_method', v_payment_method,
    'payment_status', v_payment_status,
    'login_method', v_login_method,
    'login_surcharge_amount', v_login_surcharge,
    'verification_code', v_code,
    'reused', false
  );
end;
$function$
;
