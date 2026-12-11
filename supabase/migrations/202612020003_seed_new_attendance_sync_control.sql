-- Create a Microsoft sync-control row for every new attendance Outbox event.
-- Resolve worker/day from the immutable source registration, never from the
-- event payload alone. Ambiguous or missing associations abort the source
-- transaction so an attendance event cannot silently bypass the Worker.

create or replace function public.seed_new_attendance_sync_control()
returns trigger
language plpgsql
set search_path to 'pg_catalog', 'public'
as $function$
declare
  v_matches bigint;
  v_worker_id bigint;
  v_day date;
  v_control_matches boolean;
begin
  if new.tipo not in ('entrada', 'salida') then
    return new;
  end if;

  if new.estado not in ('pendiente', 'error') then
    return new;
  end if;

  select
    count(*),
    min(r.trabajador_id),
    min((r.fecha_entrada at time zone 'America/Bogota')::date)
  into v_matches, v_worker_id, v_day
  from public.registros_asistencia as r
  where (new.tipo = 'entrada' and r.entrada_operacion_id = new.operacion_id)
     or (new.tipo = 'salida' and r.salida_operacion_id = new.operacion_id);

  if v_matches <> 1 or v_worker_id is null or v_day is null then
    raise exception 'ATTENDANCE_SYNC_SOURCE_NOT_UNIQUE'
      using errcode = '23514';
  end if;

  insert into public.sheets_sync_control
    (operacion_id, trabajador_id, fecha_local, tipo, estado_control)
  values
    (new.operacion_id, v_worker_id, v_day, new.tipo, 'pendiente')
  on conflict (operacion_id) do nothing;

  if not found then
    select exists (
      select 1
      from public.sheets_sync_control as sc
      where sc.operacion_id = new.operacion_id
        and sc.trabajador_id = v_worker_id
        and sc.fecha_local = v_day
        and sc.tipo = new.tipo
    ) into v_control_matches;

    if not v_control_matches then
      raise exception 'ATTENDANCE_SYNC_CONTROL_ASSOCIATION_CONFLICT'
        using errcode = '23514';
    end if;
  end if;

  return new;
end;
$function$;

create trigger sheets_attendance_seed_sync_control
after insert on public.act06_sheets_outbox
for each row
when (new.tipo in ('entrada', 'salida'))
execute function public.seed_new_attendance_sync_control();

revoke all on function public.seed_new_attendance_sync_control()
  from public, anon, authenticated;
