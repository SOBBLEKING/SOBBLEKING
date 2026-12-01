-- SOBBLEKING: global order pause switch enforced at the database layer.
create table if not exists public.sk_site_settings (
  id boolean primary key default true check (id = true),
  accepting_orders boolean not null default true,
  pause_notice text not null default '',
  updated_at timestamptz not null default now(),
  updated_by text
);
insert into public.sk_site_settings (id, accepting_orders, pause_notice)
values (true, true, '')
on conflict (id) do nothing;

alter table public.sk_site_settings enable row level security;
revoke all on public.sk_site_settings from anon, authenticated;
grant all on public.sk_site_settings to service_role;

create or replace function public.sk_get_ordering_status()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'accepting_orders', coalesce(s.accepting_orders, true),
    'pause_notice', coalesce(s.pause_notice, '')
  )
  from (select 1) seed
  left join public.sk_site_settings s on s.id = true;
$$;
revoke all on function public.sk_get_ordering_status() from public, authenticated;
grant execute on function public.sk_get_ordering_status() to anon, authenticated, service_role;

create or replace function public.sk_enforce_site_order_acceptance()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_accepting boolean;
  v_notice text;
begin
  select accepting_orders, pause_notice
    into v_accepting, v_notice
  from public.sk_site_settings
  where id = true
  for share;

  if coalesce(v_accepting, true) = false then
    raise exception using
      errcode = 'P0001',
      message = 'site_orders_paused',
      detail = coalesce(nullif(v_notice, ''), '目前暫停接單，請稍後再試。');
  end if;
  return new;
end;
$$;

drop trigger if exists sk_orders_site_acceptance_guard on public.sk_orders;
create trigger sk_orders_site_acceptance_guard
before insert on public.sk_orders
for each row execute function public.sk_enforce_site_order_acceptance();
