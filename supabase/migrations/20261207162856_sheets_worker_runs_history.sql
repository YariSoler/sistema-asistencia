-- Durable execution history for the existing sheets-worker Edge Function.
-- Rows left in `running` for more than five minutes are presented as
-- interrupted by the Sync Center; no queue rows or source records are changed.
create table if not exists public.sheets_worker_runs (
  run_id uuid primary key,
  started_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz,
  status text not null check (status in (
    'running', 'success', 'no_events', 'with_errors', 'busy', 'failed', 'inspection'
  )),
  source text not null default 'other' check (length(source) <= 40),
  requested_mode text not null default 'cycle' check (length(requested_mode) <= 40),
  processed_count integer not null default 0 check (processed_count >= 0),
  response_status smallint,
  result_code text check (result_code is null or length(result_code) <= 100),
  created_at timestamptz not null default clock_timestamp()
);

create index if not exists sheets_worker_runs_started_at_idx
  on public.sheets_worker_runs (started_at desc);

alter table public.sheets_worker_runs enable row level security;
revoke all on table public.sheets_worker_runs from public, anon, authenticated;
grant select, insert, update on table public.sheets_worker_runs to service_role;
