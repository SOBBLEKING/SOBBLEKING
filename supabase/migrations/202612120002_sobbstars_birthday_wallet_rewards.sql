-- SOBBSTARS birthday profile and idempotent wallet reward ledger.
-- Public membership stays disabled until the complete feature is accepted.

alter table public.customers
  add column if not exists birthday_month smallint,
  add column if not exists birthday_day smallint,
  add column if not exists birthday_set_at timestamptz;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.customers'::regclass
      and conname = 'customers_birthday_month_day_check'
  ) then
    alter table public.customers
      add constraint customers_birthday_month_day_check
      check (
        (birthday_month is null and birthday_day is null)
        or (
          birthday_month between 1 and 12
          and birthday_day between 1 and
            case birthday_month
              when 2 then 29
              when 4 then 30 when 6 then 30 when 9 then 30 when 11 then 30
              else 31
            end
        )
      );
  end if;
end $$;

create table if not exists public.sobbstars_birthday_rewards (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers(id) on delete restrict,
  reward_year integer not null,
  tier_level integer not null check (tier_level between 1 and 4),
  amount integer not null check (amount >= 0),
  wallet_transaction_id uuid,
  created_at timestamptz not null default now(),
  unique (customer_id, reward_year)
);

alter table public.sobbstars_birthday_rewards enable row level security;
revoke all on public.sobbstars_birthday_rewards from anon, authenticated;
grant all on public.sobbstars_birthday_rewards to service_role;

create or replace function public.sk_issue_sobbstars_birthday_reward(
  p_customer_id uuid,
  p_reward_year integer,
  p_tier_level integer,
  p_amount integer
) returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_wallet public.sk_wallet_accounts%rowtype;
  v_reward_id uuid;
  v_before numeric(12,2);
  v_after numeric(12,2);
  v_txn_id uuid;
begin
  if p_customer_id is null
    or p_reward_year < 2000 or p_reward_year > 2200
    or p_tier_level not between 1 and 4
    or p_amount is null or p_amount < 0 or p_amount > 10000 then
    raise exception 'invalid_sobbstars_birthday_reward';
  end if;

  insert into public.sobbstars_birthday_rewards(customer_id, reward_year, tier_level, amount)
  values (p_customer_id, p_reward_year, p_tier_level, p_amount)
  on conflict (customer_id, reward_year) do nothing
  returning id into v_reward_id;

  if v_reward_id is null then
    return jsonb_build_object('success', true, 'already_issued', true);
  end if;

  if p_amount = 0 then
    return jsonb_build_object('success', true, 'already_issued', false, 'amount', 0);
  end if;

  insert into public.sk_wallet_accounts(customer_id, balance)
  values (p_customer_id, 0)
  on conflict (customer_id) do nothing;

  select * into v_wallet
  from public.sk_wallet_accounts
  where customer_id = p_customer_id
  for update;

  if not found then raise exception 'wallet_not_found'; end if;

  v_before := v_wallet.balance;
  v_after := v_before + p_amount;

  update public.sk_wallet_accounts
  set balance = v_after, updated_at = now()
  where id = v_wallet.id;

  insert into public.sk_wallet_transactions(
    wallet_id, customer_id, transaction_type, amount,
    balance_before, balance_after, description, admin_email, created_at
  ) values (
    v_wallet.id, p_customer_id, 'sobbstars_birthday_credit', p_amount,
    v_before, v_after, 'SOBBSTARS 會員生日禮（' || p_reward_year || '）', 'system', now()
  ) returning id into v_txn_id;

  update public.sobbstars_birthday_rewards
  set wallet_transaction_id = v_txn_id
  where id = v_reward_id;

  return jsonb_build_object(
    'success', true, 'already_issued', false,
    'amount', p_amount, 'balance_before', v_before, 'balance_after', v_after
  );
end;
$function$;

revoke all on function public.sk_issue_sobbstars_birthday_reward(uuid, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.sk_issue_sobbstars_birthday_reward(uuid, integer, integer, integer) to service_role;
