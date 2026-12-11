-- Minimal audit trail for administrator cleanup previews and future approved runs.
-- This migration does not delete or update operational data, Excel, the Worker, or Cron.
create table if not exists public.sheets_attendance_cleanup_runs (
  run_id uuid primary key default gen_random_uuid(),
  mode text not null check (mode in ('trimestral', 'anual')),
  status text not null check (status in ('preview_ready', 'blocked', 'completed', 'failed')),
  actor_user_id uuid not null,
  cutoff_date date not null,
  candidate_counts jsonb not null default '{}'::jsonb,
  protected_counts jsonb not null default '{}'::jsonb,
  blocked_events jsonb not null default '{}'::jsonb,
  snapshot_hash text not null check (length(snapshot_hash) = 64),
  execution_enabled boolean not null default false,
  created_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  check ((status = 'completed') = (completed_at is not null))
);

create index if not exists sheets_attendance_cleanup_runs_created_idx
  on public.sheets_attendance_cleanup_runs (created_at desc);

alter table public.sheets_attendance_cleanup_runs enable row level security;
revoke all on table public.sheets_attendance_cleanup_runs from public, anon, authenticated;
grant select, insert, update on table public.sheets_attendance_cleanup_runs to service_role;

comment on table public.sheets_attendance_cleanup_runs is
  'Minimal audit of attendance cleanup previews and explicitly approved executions; contains counts and hashes only, no attendance payload.';
