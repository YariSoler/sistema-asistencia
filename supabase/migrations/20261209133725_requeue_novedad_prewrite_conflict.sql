CREATE OR REPLACE FUNCTION public.requeue_sheets_novedad_prewrite_conflict(
    p_event_id uuid
)
RETURNS TABLE(accepted boolean, event_id uuid, state text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
    x public.sheets_novedades_outbox%ROWTYPE;
BEGIN
    IF p_event_id IS NULL OR p_event_id = ANY (ARRAY[
        '48639f21-6a6d-4866-96ea-2abf9d38adb1'::uuid,
        '48b4542b-081e-4b0a-b595-acf5fb8a79e3'::uuid,
        '40ff9688-efa2-4b29-8119-c6fd142830dc'::uuid
    ]) THEN
        RETURN QUERY SELECT false, p_event_id, 'rejected'::text;
        RETURN;
    END IF;

    SELECT o.* INTO x
      FROM public.sheets_novedades_outbox AS o
     WHERE o.event_id = p_event_id
     FOR UPDATE;

    IF NOT FOUND THEN
        RETURN QUERY SELECT false, p_event_id, 'absent'::text;
        RETURN;
    END IF;

    -- This diagnostic is raised by the Worker preflight before it marks the
    -- operation in flight or mutates Excel. Require the untouched lease/hash
    -- fields and an exact match to the original novelty before requeueing.
    IF x.estado <> 'conflicto'
       OR x.ultimo_error <> 'MS_POWER_AUTOMATE_COMMENTS_URL_MISSING'
       OR x.propietario IS NOT NULL
       OR x.lease_token IS NOT NULL
       OR x.attempt_id IS NOT NULL
       OR x.lease_expires_at IS NOT NULL
       OR x.request_deadline IS NOT NULL
       OR x.previous_hash IS NOT NULL
       OR x.desired_hash IS NOT NULL
       OR x.projection_hash IS NOT NULL
       OR x.sincronizado_en IS NOT NULL
       OR x.estado_novedad NOT IN ('registrada', 'anulada')
       OR x.payload->>'operacion_id' IS DISTINCT FROM x.event_id::text
       OR x.payload->>'novedad_id' IS DISTINCT FROM x.novedad_id::text
       OR x.payload->>'trabajador_id' IS DISTINCT FROM x.trabajador_id::text
       OR x.payload->>'fecha_local' IS DISTINCT FROM x.fecha_local::text
       OR x.payload->>'tipo_novedad' IS DISTINCT FROM x.tipo_novedad
       OR x.payload->>'estado_novedad' IS DISTINCT FROM x.estado_novedad
       OR NOT EXISTS (
           SELECT 1
             FROM public.novedades AS n
            WHERE n.id = x.novedad_id
              AND n.trabajador_id = x.trabajador_id
              AND n.fecha_inicio = x.fecha_local
              AND n.tipo = x.tipo_novedad
              AND n.estado = x.estado_novedad
       ) THEN
        RETURN QUERY SELECT false, p_event_id, COALESCE(x.estado, 'rejected')::text;
        RETURN;
    END IF;

    UPDATE public.sheets_novedades_outbox AS o
       SET estado = 'reintento',
           disponible_desde = pg_catalog.clock_timestamp(),
           ultimo_error = 'SAFE_PREWRITE_REQUEUE_AFTER_CONFIGURATION',
           actualizado_en = pg_catalog.clock_timestamp()
     WHERE o.event_id = p_event_id;

    RETURN QUERY SELECT true, p_event_id, 'reintento'::text;
END;
$function$;

REVOKE ALL ON FUNCTION public.requeue_sheets_novedad_prewrite_conflict(uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.requeue_sheets_novedad_prewrite_conflict(uuid)
    TO service_role;
