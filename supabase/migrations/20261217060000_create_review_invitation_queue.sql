-- SOBBLEKING review invitation queue and 3-hour automatic LINE delivery.
-- Apply only after the preview is approved. This migration is intentionally not applied to production here.

create table if not exists public.sk_review_invitation_settings (
  id boolean primary key default true check (id = true),
  auto_enabled boolean not null default true,
  delay_minutes integer not null default 180 check (delay_minutes = 180),
  updated_at timestamptz not null default now(),
  updated_by text
);

insert into public.sk_review_invitation_settings (id, auto_enabled, delay_minutes)
values (true, true, 180)
on conflict (id) do nothing;

create table if not exists public.sk_review_invitation_queue (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references public.sk_orders(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  order_number text not null,
  review_token text not null unique,
  channel text,
  status text not null default 'scheduled'
    check (status in ('scheduled','sending','sent','manual_sent','failed','cancelled','ready')),
  scheduled_at timestamptz,
  copied_at timestamptz,
  copied_by text,
  manual_sent_at timestamptz,
  manual_sent_by text,
  sent_at timestamptz,
  provider_message_id text,
  error_message text,
  attempt_count integer not null default 0 check (attempt_count >= 0),
  last_attempt_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists sk_review_invitation_due_idx
  on public.sk_review_invitation_queue (scheduled_at)
  where status = 'scheduled';

create index if not exists sk_review_invitation_customer_idx
  on public.sk_review_invitation_queue (customer_id, created_at desc);

alter table public.sk_review_invitation_settings enable row level security;
alter table public.sk_review_invitation_queue enable row level security;

revoke all on public.sk_review_invitation_settings from anon, authenticated;
revoke all on public.sk_review_invitation_queue from anon, authenticated;
grant all on public.sk_review_invitation_settings to service_role;
grant all on public.sk_review_invitation_queue to service_role;

create or replace function public.sk_enqueue_review_invitation_on_completion()
returns trigger
language plpgsql
set search_path = public, extensions
as $$
declare
  v_enabled boolean;
begin
  if new.order_status = 'completed'
     and old.order_status is distinct from new.order_status
     and new.customer_id is not null then
    select auto_enabled into v_enabled
      from public.sk_review_invitation_settings where id = true;
    if coalesce(v_enabled, true) then
      insert into public.sk_review_invitation_queue (
        order_id, customer_id, order_number, review_token, status, scheduled_at
      ) values (
        new.id, new.customer_id, coalesce(new.order_number, new.id::text),
        replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''),
        'scheduled', now() + interval '3 hours'
      )
      on conflict (order_id) do update
        set customer_id = excluded.customer_id,
            order_number = excluded.order_number,
            review_token = case
              when public.sk_review_invitation_queue.status in ('cancelled','failed','ready')
                and public.sk_review_invitation_queue.sent_at is null
                and public.sk_review_invitation_queue.manual_sent_at is null
              then excluded.review_token
              else public.sk_review_invitation_queue.review_token
            end,
            status = case
              when public.sk_review_invitation_queue.status in ('cancelled','failed','ready')
                and public.sk_review_invitation_queue.sent_at is null
                and public.sk_review_invitation_queue.manual_sent_at is null
              then 'scheduled'
              else public.sk_review_invitation_queue.status
            end,
            scheduled_at = case
              when public.sk_review_invitation_queue.status in ('cancelled','failed','ready')
                and public.sk_review_invitation_queue.sent_at is null
                and public.sk_review_invitation_queue.manual_sent_at is null
              then excluded.scheduled_at
              else public.sk_review_invitation_queue.scheduled_at
            end,
            updated_at = now();
    end if;
  elsif old.order_status = 'completed' and new.order_status is distinct from old.order_status then
    update public.sk_review_invitation_queue
       set status = 'cancelled', scheduled_at = null, updated_at = now(),
           error_message = '訂單狀態已不再是已完成，已取消待發邀請。'
     where order_id = new.id and status = 'scheduled';
  end if;
  return new;
end;
$$;
revoke all on function public.sk_enqueue_review_invitation_on_completion() from public, anon, authenticated;

drop trigger if exists sk_orders_review_invitation_completion on public.sk_orders;
create trigger sk_orders_review_invitation_completion
after update of order_status on public.sk_orders
for each row execute function public.sk_enqueue_review_invitation_on_completion();

create table if not exists public.sk_review_invitation_worker_auth (
  id boolean primary key default true check (id = true),
  token_hash text not null,
  created_at timestamptz not null default now()
);
alter table public.sk_review_invitation_worker_auth enable row level security;
revoke all on public.sk_review_invitation_worker_auth from anon, authenticated;
grant all on public.sk_review_invitation_worker_auth to service_role;

create or replace function public.claim_due_review_invitation_jobs(p_limit integer default 20)
returns setof public.sk_review_invitation_queue
language plpgsql
set search_path = public
as $$
begin
  return query
  update public.sk_review_invitation_queue q
     set status = 'sending',
         attempt_count = q.attempt_count + 1,
         last_attempt_at = now(),
         updated_at = now()
   where q.id in (
     select id
       from public.sk_review_invitation_queue
      where status = 'scheduled'
        and scheduled_at <= now()
      order by scheduled_at
      for update skip locked
      limit greatest(1, least(coalesce(p_limit, 20), 50))
   )
  returning q.*;
end;
$$;
revoke all on function public.claim_due_review_invitation_jobs(integer) from public, anon, authenticated;
grant execute on function public.claim_due_review_invitation_jobs(integer) to service_role;

-- pg_net is not enabled in the current project yet; install it before creating the cron HTTP call.
create extension if not exists pg_net;

-- Keep the worker credential in Vault. pg_cron reads it only at invocation time.
do $$
declare
  v_secret text := encode(extensions.gen_random_bytes(32), 'hex');
begin
  insert into public.sk_review_invitation_worker_auth (id, token_hash)
  values (true, encode(extensions.digest(v_secret, 'sha256'), 'hex'))
  on conflict (id) do update set token_hash = excluded.token_hash, created_at = now();

  perform vault.create_secret(v_secret, 'sk_review_invitation_worker_token');
end;
$$;

select cron.schedule(
  'sk-review-invitation-worker-every-minute',
  '* * * * *',
  $job$
    select net.http_post(
      url := 'https://ksellpcaecuihxjxsolr.supabase.co/functions/v1/review-invitation-worker',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-review-worker-token',
        (select decrypted_secret from vault.decrypted_secrets where name = 'sk_review_invitation_worker_token')
      ),
      body := '{}'::jsonb
    );
  $job$
);
