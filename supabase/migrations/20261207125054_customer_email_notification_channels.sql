alter table public.sk_orders
  add column if not exists notification_channel text not null default 'line';

alter table public.sk_wallet_topup_requests
  add column if not exists customer_email text,
  add column if not exists notification_channel text not null default 'line';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'sk_orders_notification_channel_check'
      and conrelid = 'public.sk_orders'::regclass
  ) then
    alter table public.sk_orders
      add constraint sk_orders_notification_channel_check
      check (notification_channel in ('line','email'));
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'sk_wallet_topup_requests_notification_channel_check'
      and conrelid = 'public.sk_wallet_topup_requests'::regclass
  ) then
    alter table public.sk_wallet_topup_requests
      add constraint sk_wallet_topup_requests_notification_channel_check
      check (notification_channel in ('line','email'));
  end if;
end $$;

create table if not exists public.sk_customer_notification_logs (
  id uuid primary key default gen_random_uuid(),
  record_type text not null check (record_type in ('order','topup')),
  record_id uuid not null,
  event_type text not null,
  channel text not null check (channel in ('line','email')),
  recipient text not null default '',
  subject text,
  body text not null,
  delivery_status text not null check (delivery_status in ('sent','failed','skipped')),
  provider_message_id text,
  error_message text,
  is_automatic boolean not null default true,
  sent_by text,
  created_at timestamptz not null default now()
);

create index if not exists sk_customer_notification_logs_record_idx
  on public.sk_customer_notification_logs(record_type, record_id, created_at desc);

alter table public.sk_customer_notification_logs enable row level security;
revoke all on public.sk_customer_notification_logs from anon, authenticated;
grant all on public.sk_customer_notification_logs to service_role;
