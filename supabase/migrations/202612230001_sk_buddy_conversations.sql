-- SK Buddy customer support conversations and reply templates.
-- Tables are private: all access is mediated by authenticated admin-api
-- or the server-side sk-buddy-chat Edge Function using service_role.
create table if not exists public.sk_buddy_conversations (
  id uuid primary key default gen_random_uuid(),
  visitor_key_hash text not null unique,
  customer_id uuid null references public.customers(id) on delete set null,
  source text not null default 'storefront' check (source in ('storefront','preview')),
  status text not null default 'open' check (status in ('open','waiting_admin','resolved')),
  category text null,
  last_message_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists sk_buddy_conversations_last_message_idx
  on public.sk_buddy_conversations (last_message_at desc);
create index if not exists sk_buddy_conversations_status_idx
  on public.sk_buddy_conversations (status, last_message_at desc);
create index if not exists sk_buddy_conversations_customer_idx
  on public.sk_buddy_conversations (customer_id) where customer_id is not null;

create table if not exists public.sk_buddy_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.sk_buddy_conversations(id) on delete cascade,
  sender text not null check (sender in ('customer','assistant','admin')),
  body text not null check (length(btrim(body)) between 1 and 5000),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists sk_buddy_messages_conversation_created_idx
  on public.sk_buddy_messages (conversation_id, created_at asc);

alter table public.sk_buddy_conversations enable row level security;
alter table public.sk_buddy_messages enable row level security;
revoke all on public.sk_buddy_conversations from anon, authenticated;
revoke all on public.sk_buddy_messages from anon, authenticated;
grant all on public.sk_buddy_conversations to service_role;
grant all on public.sk_buddy_messages to service_role;
