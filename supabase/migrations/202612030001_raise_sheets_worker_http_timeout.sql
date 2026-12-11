-- The Microsoft projection can exceed pg_net's previous 10-second timeout.
-- A client-side timeout did not stop the Edge Function: Graph wrote the cell,
-- while pg_net marked the request ambiguous. Allow up to 60 seconds for the
-- Worker to complete its Graph write/readback and Supabase lease transition.
create or replace function worker_private.invoke_sheets_worker()
returns bigint
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_url text;
  v_key text;
  v_req bigint;
begin
  if not exists (
    select 1
    from worker_private.sheets_worker_schedule
    where singleton and enabled
  ) then
    return null;
  end if;

  select decrypted_secret
  into v_url
  from vault.decrypted_secrets
  where name = 'sheets_worker_project_url';

  select decrypted_secret
  into v_key
  from vault.decrypted_secrets
  where name = 'sheets_worker_service_role_jwt';

  if coalesce(v_url, '') = '' or coalesce(v_key, '') = '' then
    raise exception 'worker Vault configuration missing';
  end if;

  select net.http_post(
    url := pg_catalog.rtrim(v_url, '/') || '/functions/v1/sheets-worker',
    headers := pg_catalog.jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || v_key,
      'apikey', v_key
    ),
    body := pg_catalog.jsonb_build_object('source', 'cron'),
    timeout_milliseconds := 60000
  ) into v_req;

  return v_req;
end
$function$;
