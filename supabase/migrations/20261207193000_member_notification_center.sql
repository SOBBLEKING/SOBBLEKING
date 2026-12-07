create table if not exists public.sk_member_notifications (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers(id) on delete cascade,
  record_type text not null check (record_type in ('order','topup')),
  record_id uuid not null,
  event_type text not null,
  record_number text,
  title text not null,
  body text not null,
  is_read boolean not null default false,
  read_at timestamptz,
  created_at timestamptz not null default now(),
  constraint sk_member_notifications_dedupe unique (customer_id, record_type, record_id, event_type)
);

create index if not exists sk_member_notifications_customer_created_idx
  on public.sk_member_notifications (customer_id, created_at desc);

create index if not exists sk_member_notifications_unread_idx
  on public.sk_member_notifications (customer_id, created_at desc)
  where is_read = false;

alter table public.sk_member_notifications enable row level security;
revoke all on public.sk_member_notifications from anon, authenticated;
grant all on public.sk_member_notifications to service_role;

-- The notification history now also records in-site notifications.
alter table public.sk_customer_notification_logs
  drop constraint if exists sk_customer_notification_logs_channel_check;

alter table public.sk_customer_notification_logs
  add constraint sk_customer_notification_logs_channel_check
  check (channel in ('line','email','website'));
