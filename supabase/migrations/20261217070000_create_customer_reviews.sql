-- SOBBLEKING verified customer review submissions.
-- Depends on 20261217060000_create_review_invitation_queue.sql.
create table if not exists public.sk_customer_reviews (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references public.sk_orders(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  rating smallint not null check (rating between 1 and 5),
  review_text text not null default '' check (char_length(review_text) <= 500),
  public_member_code text,
  status text not null default 'pending' check (status in ('pending','approved','hidden','deleted')),
  submitted_at timestamptz not null default now(),
  moderated_at timestamptz,
  moderated_by text,
  moderation_note text
);

create index if not exists sk_customer_reviews_public_status_idx
  on public.sk_customer_reviews(status, submitted_at desc);
create index if not exists sk_customer_reviews_customer_idx
  on public.sk_customer_reviews(customer_id, submitted_at desc);

alter table public.sk_customer_reviews enable row level security;
revoke all on public.sk_customer_reviews from anon, authenticated;
grant all on public.sk_customer_reviews to service_role;

comment on table public.sk_customer_reviews is
  'Verified SOBBLEKING customer reviews. Public display must only use approved rows and masked member codes.';
