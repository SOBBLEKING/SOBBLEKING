alter table public.products
  add column if not exists info_content text;

comment on column public.products.info_content is
  'Customer-facing product information shown in the storefront product info dialog.';
