alter table public.sk_orders
  add column if not exists customer_status text not null default 'created';

alter table public.sk_orders
  drop constraint if exists sk_orders_customer_status_check;

alter table public.sk_orders
  add constraint sk_orders_customer_status_check
  check (customer_status in ('created','waiting_payment','paid_confirmed','processing','completed','cancelled','refunded'));

update public.sk_orders
set customer_status = case
  when order_status = 'completed' then 'completed'
  when order_status = 'cancelled' then 'cancelled'
  when payment_status = 'refunded' then 'refunded'
  when order_status = 'processing' then 'processing'
  when payment_status = 'paid' then 'paid_confirmed'
  else 'waiting_payment'
end
where customer_status = 'created'
  and created_at < now();

create index if not exists sk_orders_customer_status_idx
  on public.sk_orders(customer_id, customer_status, created_at desc);
