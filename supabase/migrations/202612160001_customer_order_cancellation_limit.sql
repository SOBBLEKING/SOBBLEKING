-- SOBBLEKING: cumulative customer order-cancellation limit.
-- This migration is intentionally staged for review; do not apply to production until the preview is approved.

create table if not exists public.sk_order_cancellation_events (
  id bigint generated always as identity primary key,
  order_id uuid not null unique,
  customer_id uuid not null,
  cancelled_at timestamptz not null default now()
);

create index if not exists sk_order_cancellation_events_customer_idx
  on public.sk_order_cancellation_events(customer_id, cancelled_at);

create table if not exists public.sk_customer_order_access (
  customer_id uuid primary key,
  exempt_until_cancel_count integer not null default 0 check (exempt_until_cancel_count >= 0),
  updated_at timestamptz not null default now(),
  updated_by text
);

alter table public.sk_order_cancellation_events enable row level security;
alter table public.sk_customer_order_access enable row level security;

grant all on public.sk_order_cancellation_events to service_role;
grant all on public.sk_customer_order_access to service_role;
grant usage, select on sequence public.sk_order_cancellation_events_id_seq to service_role;

-- Preserve all currently cancelled historical orders, including archived orders.
insert into public.sk_order_cancellation_events(order_id, customer_id, cancelled_at)
select id, customer_id, coalesce(updated_at, created_at, now())
from public.sk_orders
where customer_id is not null
  and (lower(coalesce(order_status, '')) = 'cancelled'
       or lower(coalesce(customer_status, '')) = 'cancelled')
on conflict (order_id) do nothing;

create or replace function public.sk_record_order_cancellation()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.customer_id is not null
     and (lower(coalesce(new.order_status, '')) = 'cancelled'
          or lower(coalesce(new.customer_status, '')) = 'cancelled')
     and (
       tg_op = 'INSERT'
       or lower(coalesce(old.order_status, '')) <> 'cancelled'
       and lower(coalesce(old.customer_status, '')) <> 'cancelled'
     ) then
    insert into public.sk_order_cancellation_events(order_id, customer_id, cancelled_at)
    values (new.id, new.customer_id, now())
    on conflict (order_id) do nothing;
  end if;
  return new;
end;
$$;

drop trigger if exists sk_orders_record_cancellation on public.sk_orders;
create trigger sk_orders_record_cancellation
after insert or update of order_status, customer_status on public.sk_orders
for each row execute function public.sk_record_order_cancellation();

create or replace function public.sk_enforce_customer_cancellation_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_member_code text;
  v_cancel_count integer := 0;
  v_exempt_count integer := 0;
begin
  if new.customer_id is null then
    return new;
  end if;

  select member_code into v_member_code
  from public.customers where id = new.customer_id;

  -- The administrator account is permanently exempt.
  if v_member_code = 'SKM74846389' then
    return new;
  end if;

  select count(*)::integer into v_cancel_count
  from public.sk_order_cancellation_events
  where customer_id = new.customer_id;

  select coalesce(exempt_until_cancel_count, 0) into v_exempt_count
  from public.sk_customer_order_access
  where customer_id = new.customer_id;

  if v_cancel_count >= 3 and v_cancel_count > coalesce(v_exempt_count, 0) then
    raise exception 'order_cancel_limit_reached'
      using errcode = 'P0001',
            detail = '因取消訂單過多，請聯繫客服協助';
  end if;

  return new;
end;
$$;

drop trigger if exists sk_orders_enforce_cancellation_limit on public.sk_orders;
create trigger sk_orders_enforce_cancellation_limit
before insert on public.sk_orders
for each row execute function public.sk_enforce_customer_cancellation_limit();
