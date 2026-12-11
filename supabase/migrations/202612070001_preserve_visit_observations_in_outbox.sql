-- Keep visit observations in the existing event payload so Microsoft Worker
-- can project them into the managed Excel note without adding workbook columns
-- or changing the visits table schema. The original RPCs remain available for
-- older clients that do not send observations.

create or replace function public.registrar_visita_tecnica_offline(
  p_coordinador_id bigint,
  p_latitud double precision,
  p_longitud double precision,
  p_precision_m double precision,
  p_ubicacion_obtenida boolean,
  p_ocurrio_en timestamp with time zone,
  p_operacion_id uuid,
  p_payload_hash text,
  p_proyecto text,
  p_trabajador_id bigint,
  p_observaciones text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  resultado jsonb;
begin
  if p_observaciones is null or length(btrim(p_observaciones)) = 0
     or length(p_observaciones) > 1000 then
    raise exception 'OBSERVACIONES_VISITA_INVALIDAS' using errcode = '22023';
  end if;

  resultado := public.registrar_visita_tecnica_offline(
    p_coordinador_id, p_latitud, p_longitud, p_precision_m,
    p_ubicacion_obtenida, p_ocurrio_en, p_operacion_id, p_payload_hash,
    p_proyecto, p_trabajador_id
  );

  update public.sheets_visitas_outbox
     set evento = coalesce(evento, '{}'::jsonb)
                  || jsonb_build_object('observaciones', btrim(p_observaciones))
   where operacion_id = p_operacion_id and tipo = 'entrada';
  if not found then
    raise exception 'VISIT_OUTBOX_ENTRY_NOT_FOUND' using errcode = 'P0002';
  end if;
  return resultado;
end
$function$;

create or replace function public.cerrar_visita_tecnica_offline(
  p_coordinador_id bigint,
  p_visita_id bigint,
  p_ocurrio_en timestamp with time zone,
  p_operacion_id uuid,
  p_payload_hash text,
  p_observaciones text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  resultado jsonb;
begin
  if p_observaciones is null or length(btrim(p_observaciones)) = 0
     or length(p_observaciones) > 1000 then
    raise exception 'OBSERVACIONES_VISITA_INVALIDAS' using errcode = '22023';
  end if;

  resultado := public.cerrar_visita_tecnica_offline(
    p_coordinador_id, p_visita_id, p_ocurrio_en, p_operacion_id,
    p_payload_hash
  );

  update public.sheets_visitas_outbox
     set evento = coalesce(evento, '{}'::jsonb)
                  || jsonb_build_object('observaciones', btrim(p_observaciones))
   where operacion_id = p_operacion_id and visita_id = p_visita_id
     and tipo = 'salida';
  if not found then
    raise exception 'VISIT_OUTBOX_EXIT_NOT_FOUND' using errcode = 'P0002';
  end if;
  return resultado;
end
$function$;

revoke all on function public.registrar_visita_tecnica_offline(
  bigint, double precision, double precision, double precision, boolean,
  timestamp with time zone, uuid, text, text, bigint, text
) from public, anon, authenticated;
grant execute on function public.registrar_visita_tecnica_offline(
  bigint, double precision, double precision, double precision, boolean,
  timestamp with time zone, uuid, text, text, bigint, text
) to service_role;

revoke all on function public.cerrar_visita_tecnica_offline(
  bigint, bigint, timestamp with time zone, uuid, text, text
) from public, anon, authenticated;
grant execute on function public.cerrar_visita_tecnica_offline(
  bigint, bigint, timestamp with time zone, uuid, text, text
) to service_role;
