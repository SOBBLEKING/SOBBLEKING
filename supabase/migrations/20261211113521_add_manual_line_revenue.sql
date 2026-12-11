create table if not exists public.sk_manual_line_revenue (
  revenue_date date primary key,
  amount bigint not null default 0 check (amount >= 0),
  updated_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.sk_manual_line_revenue enable row level security;
revoke all on table public.sk_manual_line_revenue from anon, authenticated;
grant all on table public.sk_manual_line_revenue to service_role;
comment on table public.sk_manual_line_revenue is 'Daily manually entered revenue from direct orders via official LINE OA; accessible only through authenticated admin Edge Function.';
