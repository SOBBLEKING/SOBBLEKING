create table if not exists public.sk_order_google_verification (
  order_id uuid primary key references public.sk_orders(id) on delete cascade,
  status text not null default 'not_asked'
    check (status in ('not_asked','awaiting_customer','available','unavailable','completed')),
  asked_at timestamptz,
  response_at timestamptz,
  completed_at timestamptz,
  ask_count integer not null default 0 check (ask_count >= 0),
  updated_by text,
  updated_at timestamptz not null default now()
);
create index if not exists sk_order_google_verification_status_idx
  on public.sk_order_google_verification(status, updated_at desc);
alter table public.sk_order_google_verification enable row level security;
create policy sk_order_google_verification_service_role_only
  on public.sk_order_google_verification for all to service_role
  using (true) with check (true);
