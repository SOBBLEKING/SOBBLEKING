-- Internal-only LINE smart order drafts. Production rollout is intentionally separate.
create table if not exists public.sk_line_smart_order_events (
  event_id text primary key,
  line_user_id text not null,
  message_type text not null,
  message_text text,
  received_at timestamptz not null default now(),
  processing_status text not null default 'received'
    check (processing_status in ('received','ignored','drafted','error')),
  error_code text
);

create table if not exists public.sk_line_smart_order_drafts (
  id uuid primary key default gen_random_uuid(),
  draft_number bigint generated always as identity unique,
  line_user_id text not null,
  customer_id uuid references public.customers(id) on delete set null,
  customer_display_name text,
  source_event_id text references public.sk_line_smart_order_events(event_id) on delete set null,
  source_message text not null,
  items jsonb not null default '[]'::jsonb,
  total_amount integer not null default 0 check (total_amount >= 0),
  currency text not null default 'TWD',
  status text not null default 'pending_customer_confirmation'
    check (status in ('pending_customer_confirmation','pending_admin_confirmation','confirmed','ignored','cancelled','expired')),
  confidence numeric(5,4),
  clarification text,
  customer_reply text,
  customer_confirmed_at timestamptz,
  admin_confirmed_by text,
  admin_confirmed_at timestamptz,
  formal_order_id uuid references public.sk_orders(id) on delete set null,
  reply_sent_at timestamptz,
  reply_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists sk_line_smart_order_drafts_status_created_idx
  on public.sk_line_smart_order_drafts(status, created_at desc);
create index if not exists sk_line_smart_order_drafts_line_user_idx
  on public.sk_line_smart_order_drafts(line_user_id, created_at desc);

alter table public.sk_line_smart_order_events enable row level security;
alter table public.sk_line_smart_order_drafts enable row level security;

revoke all on public.sk_line_smart_order_events from anon, authenticated;
revoke all on public.sk_line_smart_order_drafts from anon, authenticated;
grant all on public.sk_line_smart_order_events to service_role;
grant all on public.sk_line_smart_order_drafts to service_role;
