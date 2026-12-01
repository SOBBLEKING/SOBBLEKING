create table if not exists public.sk_line_notification_queue (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null unique,
  line_user_id text,
  requested_amount integer not null default 0,
  wallet_credit numeric(12,2) not null default 0,
  balance_after numeric(12,2) not null default 0,
  status text not null default 'pending' check (status in ('pending','failed','sent')),
  attempts integer not null default 0,
  last_error text,
  next_retry_at timestamptz,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists sk_line_notification_queue_retry_idx
  on public.sk_line_notification_queue (status, next_retry_at)
  where status = 'failed';

alter table public.sk_line_notification_queue enable row level security;
