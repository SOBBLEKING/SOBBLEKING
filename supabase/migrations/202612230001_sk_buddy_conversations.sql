-- SK Buddy customer support conversations and reply templates.
-- This migration upgrades the earlier preview schema in place. Legacy session_key,
-- sender_role, and status values remain supported so the previous ingest function
-- continues to work while the new chat/admin API uses visitor_key_hash, sender,
-- metadata, and the new status vocabulary.
create table if not exists public.sk_buddy_conversations (
  id uuid primary key default gen_random_uuid(),
  session_key text unique,
  visitor_key_hash text not null unique,
  customer_id uuid null references public.customers(id) on delete set null,
  source text not null default 'storefront',
  status text not null default 'open',
  category text null,
  last_message_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.sk_buddy_conversations add column if not exists session_key text;
alter table public.sk_buddy_conversations add column if not exists visitor_key_hash text;
alter table public.sk_buddy_conversations add column if not exists customer_id uuid null references public.customers(id) on delete set null;
alter table public.sk_buddy_conversations add column if not exists source text not null default 'storefront';
alter table public.sk_buddy_conversations add column if not exists status text not null default 'open';
alter table public.sk_buddy_conversations add column if not exists category text;
alter table public.sk_buddy_conversations add column if not exists last_message_at timestamptz not null default now();
alter table public.sk_buddy_conversations add column if not exists created_at timestamptz not null default now();
alter table public.sk_buddy_conversations add column if not exists updated_at timestamptz not null default now();

update public.sk_buddy_conversations
set visitor_key_hash = md5(coalesce(session_key, id::text))
where visitor_key_hash is null;
alter table public.sk_buddy_conversations alter column session_key drop not null;
alter table public.sk_buddy_conversations alter column visitor_key_hash set not null;

alter table public.sk_buddy_conversations drop constraint if exists sk_buddy_conversations_source_check;
alter table public.sk_buddy_conversations drop constraint if exists sk_buddy_conversations_status_check;
alter table public.sk_buddy_conversations
  add constraint sk_buddy_conversations_source_check
  check (source in ('storefront','preview','web','line','admin_test'));
alter table public.sk_buddy_conversations
  add constraint sk_buddy_conversations_status_check
  check (status in ('open','waiting_admin','resolved','active','escalated','closed'));

create unique index if not exists sk_buddy_conversations_visitor_key_hash_uidx
  on public.sk_buddy_conversations (visitor_key_hash);
create index if not exists sk_buddy_conversations_last_message_idx
  on public.sk_buddy_conversations (last_message_at desc);
create index if not exists sk_buddy_conversations_status_idx
  on public.sk_buddy_conversations (status, last_message_at desc);
create index if not exists sk_buddy_conversations_customer_idx
  on public.sk_buddy_conversations (customer_id) where customer_id is not null;

create table if not exists public.sk_buddy_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.sk_buddy_conversations(id) on delete cascade,
  sender text null check (sender in ('customer','assistant','admin')),
  sender_role text null check (sender_role in ('customer','assistant','admin')),
  body text not null check (length(btrim(body)) between 1 and 5000),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

alter table public.sk_buddy_messages add column if not exists sender text;
alter table public.sk_buddy_messages add column if not exists sender_role text;
alter table public.sk_buddy_messages add column if not exists metadata jsonb not null default '{}'::jsonb;
alter table public.sk_buddy_messages alter column sender_role drop not null;
alter table public.sk_buddy_messages drop constraint if exists sk_buddy_messages_body_check;
alter table public.sk_buddy_messages
  add constraint sk_buddy_messages_body_check
  check (length(btrim(body)) between 1 and 5000);
alter table public.sk_buddy_messages drop constraint if exists sk_buddy_messages_sender_check;
alter table public.sk_buddy_messages
  add constraint sk_buddy_messages_sender_check
  check (sender is null or sender in ('customer','assistant','admin'));

create index if not exists sk_buddy_messages_conversation_created_idx
  on public.sk_buddy_messages (conversation_id, created_at asc);

-- Keep old and new message role columns in sync for backwards compatibility.
create or replace function public.sk_buddy_sync_message_senders()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.sender is null then new.sender := new.sender_role; end if;
  if new.sender_role is null then new.sender_role := new.sender; end if;
  return new;
end;
$$;
drop trigger if exists sk_buddy_sync_message_senders on public.sk_buddy_messages;
create trigger sk_buddy_sync_message_senders
before insert or update of sender, sender_role on public.sk_buddy_messages
for each row execute function public.sk_buddy_sync_message_senders();
revoke all on function public.sk_buddy_sync_message_senders() from public, anon, authenticated;
grant execute on function public.sk_buddy_sync_message_senders() to service_role;

alter table public.sk_buddy_conversations enable row level security;
alter table public.sk_buddy_messages enable row level security;
revoke all on public.sk_buddy_conversations from anon, authenticated;
revoke all on public.sk_buddy_messages from anon, authenticated;
grant all on public.sk_buddy_conversations to service_role;
grant all on public.sk_buddy_messages to service_role;
