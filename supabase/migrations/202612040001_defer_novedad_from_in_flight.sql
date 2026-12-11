-- Allow the Microsoft Worker to safely defer a novelty event after it has
-- transitioned its lease from `reservada` to `en_vuelo`.
-- Keep the existing owner, lease token, attempt, event ID, and expiry checks.
CREATE OR REPLACE FUNCTION public.defer_sheets_novedad_sync_event(
  p_event_id text,
  p_operation_id uuid,
  p_owner_id uuid,
  p_lease_token uuid,
  p_attempt_id uuid,
  p_error_code text,
  p_retry_at timestamp with time zone,
  p_observed_hash text
)
RETURNS TABLE(
  accepted boolean,
  confirmed boolean,
  event_id text,
  operation_id uuid,
  attempt_id uuid,
  lease_expires_at timestamp with time zone
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  x public.sheets_novedades_outbox%ROWTYPE;
  v_at timestamptz;
BEGIN
  SELECT * INTO x
  FROM public.sheets_novedades_outbox o
  WHERE o.event_id = p_operation_id
  FOR UPDATE;

  IF NOT FOUND
     OR p_event_id <> p_operation_id::text
     OR x.propietario IS DISTINCT FROM p_owner_id
     OR x.lease_token IS DISTINCT FROM p_lease_token
     OR x.attempt_id IS DISTINCT FROM p_attempt_id
     OR x.lease_expires_at <= pg_catalog.clock_timestamp()
     OR x.estado NOT IN ('reservada', 'en_vuelo') THEN
    RETURN QUERY
    SELECT * FROM public._sheets_novedad_control_ack(
      false, p_operation_id, p_attempt_id, NULL
    );
    RETURN;
  END IF;

  v_at := COALESCE(
    p_retry_at,
    pg_catalog.clock_timestamp() + pg_catalog.make_interval(
      secs => LEAST(900, pg_catalog.power(2, LEAST(x.intentos, 9))::integer)
    )
  );

  UPDATE public.sheets_novedades_outbox o
  SET estado = 'reintento',
      propietario = NULL,
      lease_token = NULL,
      attempt_id = NULL,
      lease_expires_at = NULL,
      request_deadline = NULL,
      disponible_desde = v_at,
      ultimo_error = pg_catalog.left(COALESCE(p_error_code, 'RETRY'), 80),
      actualizado_en = pg_catalog.clock_timestamp()
  WHERE o.event_id = p_operation_id;

  RETURN QUERY
  SELECT * FROM public._sheets_novedad_control_ack(
    true, p_operation_id, p_attempt_id, NULL
  );
END;
$function$;
