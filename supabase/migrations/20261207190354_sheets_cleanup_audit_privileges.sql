-- Remove Supabase default service_role privileges beyond what the preview API needs.
revoke all on table public.sheets_attendance_cleanup_runs from public, anon, authenticated, service_role;
grant select, insert, update on table public.sheets_attendance_cleanup_runs to service_role;
