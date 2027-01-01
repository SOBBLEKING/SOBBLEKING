-- Run after the first-order coupon migration on an isolated test database,
-- or inside a transaction that is rolled back. All synthetic records are rolled back.
begin;
set local statement_timeout = '30s';
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

do $test$
declare
  v_new_customer uuid;
  v_cancelled_customer uuid;
  v_plain_customer uuid;
  v_under_customer uuid;
  v_code text;
  v_again text;
  v_order jsonb;
  v_items_500 jsonb := jsonb_build_array(
    jsonb_build_object('product_id','56a8a843-3c62-41ea-b5e5-06095126e174','quantity',1),
    jsonb_build_object('product_id','a2ec2d85-31a1-4dad-9166-5ba9ca957fcd','quantity',1),
    jsonb_build_object('product_id','e40b2f52-c114-4970-ae71-392d928c0240','quantity',2)
  );
  v_items_490 jsonb := jsonb_build_array(
    jsonb_build_object('product_id','56a8a843-3c62-41ea-b5e5-06095126e174','quantity',1),
    jsonb_build_object('product_id','a2ec2d85-31a1-4dad-9166-5ba9ca957fcd','quantity',1),
    jsonb_build_object('product_id','e40b2f52-c114-4970-ae71-392d928c0240','quantity',1)
  );
  v_blocked boolean := false;
  v_duplicate_blocked boolean := false;
  v_definition text;
begin
  insert into public.customers(line_user_id,member_code,display_name)
  values('coupon-test-new-'||gen_random_uuid()::text,'TEST-'||upper(replace(gen_random_uuid()::text,'-','')),'Synthetic coupon test')
  returning id into v_new_customer;

  v_code := public.sk_issue_first_order_coupon(v_new_customer);
  if v_code is null or v_code !~ '^SKN[0-9]{8}$' then
    raise exception 'FAIL: generated code format';
  end if;
  if not exists (
    select 1 from public.sk_member_coupons
    where customer_id=v_new_customer and code=v_code and source_type='first_order'
      and discount_type='fixed' and discount_value=50 and min_order_amount=500
      and status='available' and expires_at is null
  ) then raise exception 'FAIL: issued coupon fields'; end if;

  v_again := public.sk_issue_first_order_coupon(v_new_customer);
  if v_again is distinct from v_code then raise exception 'FAIL: issuance is not idempotent'; end if;

  begin
    insert into public.sk_member_coupons(
      customer_id,code,title,discount_type,discount_value,min_order_amount,source_type,status
    ) values(v_new_customer,v_code,'Synthetic duplicate','fixed',50,500,'admin','available');
  exception when others then
    v_duplicate_blocked := true;
  end;
  if not v_duplicate_blocked then raise exception 'FAIL: duplicate SKN code was not blocked'; end if;

  -- A member with any historical order row, including a cancelled order, is ineligible.
  insert into public.customers(line_user_id,member_code,display_name)
  values('coupon-test-cancelled-'||gen_random_uuid()::text,'TEST-'||upper(replace(gen_random_uuid()::text,'-','')),'Synthetic cancelled-order test')
  returning id into v_cancelled_customer;
  insert into public.sk_orders(order_number,customer_id,total_amount,client_request_id,order_status,customer_status)
  values('TEST-'||replace(gen_random_uuid()::text,'-',''),v_cancelled_customer,100,gen_random_uuid(),'cancelled','cancelled');
  if public.sk_issue_first_order_coupon(v_cancelled_customer) is not null then
    raise exception 'FAIL: cancelled-order member received a coupon';
  end if;

  -- No coupon code means no automatic first-order discount.
  insert into public.customers(line_user_id,member_code,display_name)
  values('coupon-test-plain-'||gen_random_uuid()::text,'TEST-'||upper(replace(gen_random_uuid()::text,'-','')),'Synthetic no-auto-discount test')
  returning id into v_plain_customer;
  perform public.sk_issue_first_order_coupon(v_plain_customer);
  v_order := public.sk_create_order_v2(
    v_plain_customer,v_items_500,null,gen_random_uuid(),'銀行匯款',null,false,'PTC',0,0,null
  );
  if (v_order->>'total_amount')::numeric <> 500
     or coalesce((v_order->>'coupon_discount')::numeric,0) <> 0
     or coalesce((v_order->>'first_order_discount')::boolean,true) then
    raise exception 'FAIL: first order was automatically discounted';
  end if;

  -- A manually entered coupon works at NT$500 and is redeemed exactly once.
  v_order := public.sk_create_order_v2(
    v_new_customer,v_items_500,null,gen_random_uuid(),'銀行匯款',null,false,'PTC',0,0,v_code
  );
  if (v_order->>'total_amount')::numeric <> 450
     or (v_order->>'coupon_discount')::numeric <> 50 then
    raise exception 'FAIL: valid manual coupon did not apply exactly NT$50';
  end if;

  begin
    perform public.sk_create_order_v2(
      v_new_customer,v_items_500,null,gen_random_uuid(),'銀行匯款',null,false,'PTC',0,0,v_code
    );
  exception when others then
    if position('coupon_not_available' in sqlerrm)>0
       or position('coupon_already_redeemed' in sqlerrm)>0 then
      v_blocked := true;
    else
      raise;
    end if;
  end;
  if not v_blocked then raise exception 'FAIL: redeemed coupon was accepted again'; end if;

  -- NT$499 (including a synthetic NT$9 login surcharge) must fail the NT$500 minimum.
  insert into public.customers(line_user_id,member_code,display_name)
  values('coupon-test-under-'||gen_random_uuid()::text,'TEST-'||upper(replace(gen_random_uuid()::text,'-','')),'Synthetic minimum test')
  returning id into v_under_customer;
  v_code := public.sk_issue_first_order_coupon(v_under_customer);
  v_blocked := false;
  begin
    perform public.sk_create_order_v2(
      v_under_customer,v_items_490,null,gen_random_uuid(),'銀行匯款',null,false,'Google',9,0,v_code
    );
  exception when others then
    if position('coupon_minimum_not_met' in sqlerrm)>0 then v_blocked := true;
    else raise;
    end if;
  end;
  if not v_blocked then raise exception 'FAIL: coupon accepted below NT$500 minimum'; end if;

  select pg_catalog.pg_get_functiondef(
    'public.sk_create_order_v2(uuid,jsonb,text,uuid,text,text,boolean,text,numeric,numeric,text)'::regprocedure
  ) into v_definition;
  if position('new_customer_discount' in v_definition)>0
     or position('v_first_order_discount' in v_definition)>0 then
    raise exception 'FAIL: automatic discount code remains in order RPC';
  end if;
end;
$test$;

rollback;
