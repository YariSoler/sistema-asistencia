-- Persist conflict outcomes required by record_sheets_sync_conflict.
-- The table is internal to the SECURITY DEFINER transition RPC and is not
-- exposed to application roles through the Data API.
create table if not exists public.sheets_sync_conflicts (
  conflict_id bigint generated always as identity primary key,
  operacion_id uuid not null,
  attempt_id uuid not null,
  codigo text not null check (length(codigo) <= 80),
  creado_en timestamptz not null default clock_timestamp()
);

create index if not exists sheets_sync_conflicts_operation_created_idx
  on public.sheets_sync_conflicts (operacion_id, creado_en desc);

alter table public.sheets_sync_conflicts enable row level security;
revoke all on table public.sheets_sync_conflicts
  from public, anon, authenticated, service_role;
