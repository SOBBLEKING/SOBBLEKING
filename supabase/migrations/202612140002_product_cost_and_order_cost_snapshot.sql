-- SOBBLEKING: product cost management and immutable order-item cost snapshots.
-- Existing order items intentionally remain NULL: historical cost must not be guessed.
alter table public.products
  add column if not exists cost numeric(12,2)
  check (cost is null or cost >= 0);

alter table public.sk_order_items
  add column if not exists unit_cost numeric(12,2)
  check (unit_cost is null or unit_cost >= 0);

create or replace function public.sk_snapshot_product_cost()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  select p.cost into new.unit_cost
  from public.products p
  where p.id = new.product_id;
  return new;
end;
$$;

drop trigger if exists sk_order_items_snapshot_product_cost on public.sk_order_items;
create trigger sk_order_items_snapshot_product_cost
before insert on public.sk_order_items
for each row execute function public.sk_snapshot_product_cost();

comment on column public.products.cost is
  'Admin-maintained unit procurement cost in TWD; NULL means not configured.';
comment on column public.sk_order_items.unit_cost is
  'Immutable unit cost copied from products at order creation; NULL means historical or unconfigured cost.';
