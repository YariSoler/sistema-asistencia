-- Include the administrator-entered reason and full novelty range in each per-day Sheets event.
CREATE OR REPLACE FUNCTION public.sheets_novedad_seed_outbox()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
    v_day date;
    v_event_id uuid;
    v_payload jsonb;
BEGIN
    IF TG_OP = 'UPDATE'
       AND NEW.estado IS NOT DISTINCT FROM OLD.estado
       AND NEW.tipo IS NOT DISTINCT FROM OLD.tipo
       AND NEW.trabajador_id IS NOT DISTINCT FROM OLD.trabajador_id
       AND NEW.fecha_inicio IS NOT DISTINCT FROM OLD.fecha_inicio
       AND NEW.fecha_fin IS NOT DISTINCT FROM OLD.fecha_fin
       AND NEW.hora_inicio IS NOT DISTINCT FROM OLD.hora_inicio
       AND NEW.hora_fin IS NOT DISTINCT FROM OLD.hora_fin
       AND NEW.motivo IS NOT DISTINCT FROM OLD.motivo
       AND NEW.cot IS NOT DISTINCT FROM OLD.cot
       AND NEW.proyecto IS NOT DISTINCT FROM OLD.proyecto
       AND NEW.observaciones IS NOT DISTINCT FROM OLD.observaciones THEN
        RETURN NEW;
    END IF;
    IF NEW.estado NOT IN ('registrada', 'anulada')
       OR NEW.tipo NOT IN ('vacaciones', 'permiso', 'incapacidad', 'inasistencia_injustificada') THEN
        RETURN NEW;
    END IF;
    FOR v_day IN
        SELECT generated_day::date
          FROM pg_catalog.generate_series(NEW.fecha_inicio, NEW.fecha_fin, interval '1 day') AS days(generated_day)
    LOOP
        v_event_id := pg_catalog.gen_random_uuid();
        v_payload := pg_catalog.jsonb_build_object(
            'operacion_id', v_event_id, 'novedad_id', NEW.id,
            'trabajador_id', NEW.trabajador_id, 'fecha', v_day, 'fecha_local', v_day,
            'fecha_inicio', NEW.fecha_inicio, 'fecha_fin', NEW.fecha_fin,
            'tipo_novedad', NEW.tipo, 'estado_novedad', NEW.estado,
            'hora_inicio', NEW.hora_inicio, 'hora_fin', NEW.hora_fin,
            'motivo', NEW.motivo, 'cot', NEW.cot, 'proyecto', NEW.proyecto,
            'observaciones', NEW.observaciones
        );
        INSERT INTO public.sheets_novedades_outbox
            (event_id, novedad_id, trabajador_id, fecha_local, tipo_novedad, estado_novedad, payload)
        VALUES (v_event_id, NEW.id, NEW.trabajador_id, v_day, NEW.tipo, NEW.estado, v_payload)
        ON CONFLICT (event_id) DO NOTHING;
    END LOOP;
    RETURN NEW;
END;
$function$;
