-- Reattach only pending test attendance operations to their uniquely linked
-- source registration. Never touch ambiguous `enviando` rows or the protected
-- IDs, and leave every Outbox status/attempt count exactly as stored.
with linked as (
  select
    ob.operacion_id,
    ob.tipo,
    r.trabajador_id,
    (r.fecha_entrada at time zone 'America/Bogota')::date as fecha_local,
    count(*) as source_matches
  from public.act06_sheets_outbox ob
  join public.registros_asistencia r
    on (ob.tipo = 'entrada' and r.entrada_operacion_id = ob.operacion_id)
    or (ob.tipo = 'salida' and r.salida_operacion_id = ob.operacion_id)
  join public.trabajadores t on t.id = r.trabajador_id
  where ob.estado in ('pendiente', 'error')
    and ob.tipo in ('entrada', 'salida')
    and ob.creado_en >= '2026-11-27T22:12:29Z'::timestamptz
    and r.trabajador_id in (14, 15, 16)
    and t.estado = 'activo'
    and lower(ob.evento::text) like '%prueba%'
    and ob.operacion_id <> all (array[
      '48639f21-6a6d-4866-96ea-2abf9d38adb1'::uuid,
      '48b4542b-081e-4b0a-b595-acf5fb8a79e3'::uuid,
      '40ff9688-efa2-4b29-8119-c6fd142830dc'::uuid,
      'f097b460-5701-47a6-af8e-748bda2c4fe5'::uuid
    ])
  group by ob.operacion_id, ob.tipo, r.trabajador_id,
    (r.fecha_entrada at time zone 'America/Bogota')::date
)
insert into public.sheets_sync_control
  (operacion_id, trabajador_id, fecha_local, tipo, estado_control)
select operacion_id, trabajador_id, fecha_local, tipo, 'pendiente'
from linked
where source_matches = 1
on conflict (operacion_id) do nothing;
