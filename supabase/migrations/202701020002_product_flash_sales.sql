-- SOBBLEKING 商品限時優惠：每項商品一組排程，前台僅可讀取當前生效優惠。
create table if not exists public.sk_product_flash_sales (
  product_id uuid primary key references public.products(id) on delete cascade,
  discount_type text not null check (discount_type in ('fixed','percent')),
  sale_price integer,
  discount_percent smallint,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  is_enabled boolean not null default false,
  badge text not null default '限時優惠' check (char_length(badge) between 1 and 20),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint sk_product_flash_sales_time_check check (ends_at > starts_at),
  constraint sk_product_flash_sales_discount_check check (
    (discount_type = 'fixed' and sale_price is not null and sale_price >= 0 and discount_percent is null)
    or
    (discount_type = 'percent' and sale_price is null and discount_percent between 1 and 99)
  )
);
create index if not exists sk_product_flash_sales_active_window_idx
  on public.sk_product_flash_sales (starts_at, ends_at)
  where is_enabled = true;
alter table public.sk_product_flash_sales enable row level security;
grant select on public.sk_product_flash_sales to anon, authenticated, service_role;
drop policy if exists sk_product_flash_sales_public_active_read on public.sk_product_flash_sales;
create policy sk_product_flash_sales_public_active_read
  on public.sk_product_flash_sales for select to anon, authenticated
  using (is_enabled = true and starts_at <= now() and ends_at > now());

-- Patch the existing checkout RPC without changing its public argument contract.
-- Both price reads (order total and order-item rows) are replaced so client prices
-- are never trusted and the server records the actual sale price.
do $$
declare
  v_definition text;
  v_original text;
  v_select_old text := $old$
    select id, name, price into v_product
    from public.products
    where id = (v_item->>'product_id')::uuid
      and is_active = true
    for share;
$old$;
  v_select_new text := $new$
    select p.id, p.name, p.price,
      case when fs.product_id is null then p.price
        when fs.discount_type = 'fixed' then least(p.price, fs.sale_price)
        else floor(p.price * (100 - fs.discount_percent) / 100.0)
      end as effective_price
    into v_product
    from public.products p
    left join public.sk_product_flash_sales fs
      on fs.product_id = p.id
     and fs.is_enabled = true
     and fs.starts_at <= now()
     and fs.ends_at > now()
    where p.id = (v_item->>'product_id')::uuid
      and p.is_active = true
    for share of p;
$new$;
begin
  v_definition := pg_get_functiondef(
    'public.sk_create_order_v2(uuid,jsonb,text,uuid,text,text,boolean,text,numeric,numeric,text)'::regprocedure
  );
  v_original := v_definition;
  v_definition := replace(v_definition, v_select_old, v_select_new);
  if v_definition = v_original then
    raise exception 'flash_sale_order_rpc_product_lookup_patch_failed';
  end if;
  v_definition := replace(
    v_definition,
    'v_total := v_total + (v_product.price * v_qty);',
    'v_total := v_total + (v_product.effective_price * v_qty);'
  );
  v_definition := replace(
    v_definition,
    'v_product.price, v_qty, v_product.price * v_qty',
    'v_product.effective_price, v_qty, v_product.effective_price * v_qty'
  );
  if position('v_product.effective_price' in v_definition) = 0 then
    raise exception 'flash_sale_order_rpc_price_patch_failed';
  end if;
  execute v_definition;
end;
$$;
