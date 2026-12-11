-- Allow the existing defer procedure to release an expired in-flight lease
-- only after an exact workbook read-back proves that the prior projection
-- was not applied. The normal live-lease path remains unchanged.
CREATE OR REPLACE FUNCTION public.defer_sheets_sync_event(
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
  x public.sheets_sync_control%ROWTYPE;
  part public.sheets_sync_partitions%ROWTYPE;
  v_outbox_state text;
  v_now timestamptz := clock_timestamp();
  v_expired_readback_safe boolean := false;
  v_at timestamptz;
BEGIN
  SELECT * INTO x
    FROM public.sheets_sync_control
   WHERE operacion_id = p_operation_id
   FOR UPDATE;

  IF NOT FOUND OR p_event_id <> p_operation_id::text
     OR x.propietario IS DISTINCT FROM p_owner_id
     OR x.lease_token IS DISTINCT FROM p_lease_token
     OR x.attempt_id IS DISTINCT FROM p_attempt_id
     OR x.estado_control NOT IN ('reservada', 'en_vuelo', 'cuarentena') THEN
    RETURN QUERY SELECT * FROM public._sheets_control_ack(false, p_operation_id, p_attempt_id, NULL);
    RETURN;
  END IF;

  IF x.lease_expires_at <= v_now AND x.estado_control = 'en_vuelo'
     AND x.request_deadline IS NOT NULL
     AND x.request_deadline <= v_now
     AND x.previous_hash IS NOT NULL
     AND p_observed_hash IS NOT DISTINCT FROM x.previous_hash
     AND p_error_code = 'MS_GRAPH_RECOVERED_NO_WRITE' THEN
    SELECT * INTO part
      FROM public.sheets_sync_partitions
     WHERE operacion_id = p_operation_id
     FOR UPDATE;
    SELECT estado INTO v_outbox_state
      FROM public.act06_sheets_outbox
     WHERE operacion_id = p_operation_id
     FOR UPDATE;

    v_expired_readback_safe :=
      v_outbox_state = 'enviando'
      AND part.operacion_id = p_operation_id
      AND part.estado = 'en_vuelo'
      AND part.propietario = x.propietario
      AND part.lease_token = x.lease_token
      AND part.attempt_id = x.attempt_id
      AND part.lease_expires_at = x.lease_expires_at
      AND part.lease_expires_at <= v_now
      AND part.request_deadline = x.request_deadline
      AND part.request_deadline <= v_now;
  END IF;

  IF (x.lease_expires_at <= v_now AND NOT v_expired_readback_safe)
     OR (x.estado_control = 'cuarentena' AND (
       x.request_termination_verified_at IS NULL
       OR x.request_termination_attestation_id IS NULL
       OR p_observed_hash IS DISTINCT FROM x.previous_hash
     )) THEN
    RETURN QUERY SELECT * FROM public._sheets_control_ack(false, p_operation_id, p_attempt_id, NULL);
    RETURN;
  END IF;

  v_at := coalesce(
    p_retry_at,
    v_now + make_interval(secs => least(900, power(2, least(x.intentos_control, 9))::integer))
  );

  UPDATE public.sheets_sync_control
     SET estado_control = 'reintento',
         propietario = NULL,
         lease_token = NULL,
         attempt_id = NULL,
         lease_expires_at = NULL,
         request_deadline = NULL,
         request_termination_verified_at = NULL,
         request_termination_attestation_id = NULL,
         disponible_desde = v_at,
         ultimo_error = left(coalesce(p_error_code, 'RETRY'), 80),
         actualizado_en = clock_timestamp()
   WHERE operacion_id = p_operation_id;

  UPDATE public.act06_sheets_outbox
     SET estado = 'error'
   WHERE operacion_id = p_operation_id;

  DELETE FROM public.sheets_sync_partitions
   WHERE operacion_id = p_operation_id;

  RETURN QUERY SELECT * FROM public._sheets_control_ack(true, p_operation_id, p_attempt_id, NULL);
END
$function$;
