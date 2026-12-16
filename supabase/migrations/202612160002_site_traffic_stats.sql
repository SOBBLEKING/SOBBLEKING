create table if not exists public.sk_site_traffic_pageviews (
  id bigint generated always as identity primary key,
  visitor_id uuid not null,
  page_path text not null default '/',
  referrer_host text,
  device_type text not null default 'unknown',
  created_at timestamptz not null default now()
);

create table if not exists public.sk_site_traffic_visitors (
  visit_date date not null,
  visitor_id uuid not null,
  first_seen_at timestamptz not null default now(),
  primary key (visit_date, visitor_id)
);

create index if not exists sk_site_traffic_pageviews_created_at_idx
  on public.sk_site_traffic_pageviews (created_at desc);
create index if not exists sk_site_traffic_pageviews_path_created_idx
  on public.sk_site_traffic_pageviews (page_path, created_at desc);

alter table public.sk_site_traffic_pageviews enable row level security;
alter table public.sk_site_traffic_visitors enable row level security;

revoke all on public.sk_site_traffic_pageviews from anon, authenticated;
revoke all on public.sk_site_traffic_visitors from anon, authenticated;
grant all on public.sk_site_traffic_pageviews to service_role;
grant all on public.sk_site_traffic_visitors to service_role;
grant usage, select on sequence public.sk_site_traffic_pageviews_id_seq to service_role;
