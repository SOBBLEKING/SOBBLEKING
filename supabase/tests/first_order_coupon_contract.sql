-- Run only against an isolated Supabase test database after applying migrations.
-- All synthetic writes are rolled back.
begin;

do $test$
declare
  v_new_customer uuid;
  v_cancelled_customer uuid;
  v_code text;
  v_again text;
  v_duplicate_blocked boolean := false;
  v_rpc text;
begin
  insert into public.customers(line_user_id,member_code,display_name)
  values('coupon-test-new-'||gen_random_uuid()::text,'TEST-'||gen_random_uuid()::text,'Synthetic coupon test')
  returning id into v_new_customer;

  v_code := public.sk_issue_first_order_coupon(v_new_customer);
  if v_code !~ '^SKN[0-9]{8}$' then raise exception 'FAIL: code format'; end if;

  if not exists(
    select 1 from public.sk_member_coupons
    where customer_id=v_new_customer and code=v_code
      and source_type='first_order' and discount_type='fixed'
      and discount_value=50 and min_order_amount=500 and status='available'
  ) then raise exception 'FAIL: issued coupon fields'; end if;

  v_again := public.sk_issue_first_order_coupon(v_new_customer);
  if v_again is distinct from v_code then raise exception 'FAIL: issuance is not idempotent'; end if;

  insert into public.customers(line_user_id,member_code,display_name)
  values('coupon-test-cancelled-'||gen_random_uuid()::text,'TEST-'||gen_random_uuid()::text,'Synthetic cancelled-order test')
  returning id into v_cancelled_customer;

  insert into public.sk_orders(order_number,customer_id,total_amount,client_request_id,order_status,customer_status)
  values('TEST-'||gen_random_uuid()::text,v_cancelled_customer,100,gen_random_uuid(),'cancelled','cancelled');

  if public.sk_issue_first_order_coupon(v_cancelled_customer) is not null then
    raise exception 'FAIL: customer with cancelled order received coupon';
  end if;

  begin
    insert into public.sk_member_coupons(
      customer_id,code,title,discount_type,discount_value,min_order_amount,source_type,status
    ) values(v_cancelled_customer,v_code,'Synthetic duplicate','fixed',50,500,'first_order','available');
  exception when others then
    if position('coupon_code_duplicate' in sqlerrm)>0 then
      v_duplicate_blocked := true;
    else
      raise;
    end if;
  end;
  if not v_duplicate_blocked then raise exception 'FAIL: global duplicate code was not blocked'; end if;

  select pg_get_functiondef('public.sk_create_order_v2'::regproc) into v_rpc;
  if position('v_first_order_discount' in v_rpc)>0
     or position('new_customer_discount' in v_rpc)>0 then
    raise exception 'FAIL: legacy automatic first-order discount remains';
  end if;
  if position('coupon_minimum_not_met' in v_rpc)=0
     or position('coupon_already_redeemed' in v_rpc)=0 then
    raise exception 'FAIL: manual coupon minimum or one-time redemption validation missing';
  end if;
end;
$test$;

rollback;
