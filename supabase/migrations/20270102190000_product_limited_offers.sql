alter table public.products
  add column if not exists offer_enabled boolean not null default false,
  add column if not exists offer_type text not null default 'price',
  add column if not exists offer_value numeric,
  add column if not exists offer_tag text not null default '限時優惠',
  add column if not exists offer_starts_at timestamptz,
  add column if not exists offer_ends_at timestamptz;

do $limited_offer$
declare
  fn text;
  old_select text := 'select id, name, price into v_product';
  new_select text := $replacement$select id, name,
      case
        when offer_enabled is true
          and offer_starts_at is not null
          and offer_ends_at is not null
          and offer_ends_at > offer_starts_at
          and now() >= offer_starts_at
          and now() < offer_ends_at
          and offer_value is not null
          and offer_value > 0
          and ((offer_type = 'price' and offer_value < price)
            or (offer_type = 'percent' and offer_value < 100))
        then case when offer_type = 'percent'
          then round(price * (100 - offer_value) / 100.0)
          else offer_value end
        else price
      end as price into v_product$replacement$;
  occurrences integer;
begin
  fn := pg_get_functiondef('public.sk_create_order_v2(uuid,jsonb,text,uuid,text,text,boolean,text,numeric,numeric,text)'::regprocedure);
  occurrences := (length(fn) - length(replace(fn, old_select, ''))) / length(old_select);
  if occurrences <> 2 then
    raise exception 'Expected 2 product price reads in sk_create_order_v2, found %', occurrences;
  end if;
  execute replace(fn, old_select, new_select);
end
$limited_offer$;

notify pgrst, 'reload schema';
