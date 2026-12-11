-- Local setup only; do not apply to production as part of test preparation.
create table if not exists public.ms_graph_auth_cache (
  cache_id text primary key check (cache_id = 'ms_graph_excel_v1'),
  encrypted_cache text not null,
  updated_at timestamptz not null default now()
);

alter table public.ms_graph_auth_cache enable row level security;
revoke all on table public.ms_graph_auth_cache from anon, authenticated;
grant select, insert, update on table public.ms_graph_auth_cache to service_role;
