-- A definitive retryable Graph response ends the in-flight HTTP request. Allow the existing defer RPC to release that lease while retaining all owner/token/attempt/expiry checks.
CREATE OR REPLACE FUNCTION public.defer_sheets_sync_event(p_event_id text, p_operation_id uuid, p_owner_id uuid, p_lease_token uuid, p_attempt_id uuid, p_error_code text, p_retry_at timestamp with time zone, p_observed_hash text)
 RETURNS TABLE(accepted boolean, confirmed boolean, event_id text, operation_id uuid, attempt_id uuid, lease_expires_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE x public.sheets_sync_control%ROWTYPE; v_at timestamptz;
BEGIN
 SELECT * INTO x FROM public.sheets_sync_control WHERE operacion_id=p_operation_id FOR UPDATE;
 IF NOT FOUND OR p_event_id<>p_operation_id::text OR x.propietario<>p_owner_id OR x.lease_token<>p_lease_token
  OR x.attempt_id<>p_attempt_id OR x.lease_expires_at<=clock_timestamp()
  OR x.estado_control NOT IN ('reservada','en_vuelo','cuarentena')
  OR (x.estado_control='cuarentena' AND (x.request_termination_verified_at IS NULL
      OR x.request_termination_attestation_id IS NULL OR p_observed_hash IS DISTINCT FROM x.previous_hash)) THEN
  RETURN QUERY SELECT * FROM public._sheets_control_ack(false,p_operation_id,p_attempt_id,NULL); RETURN;
 END IF;
 v_at:=coalesce(p_retry_at,clock_timestamp()+make_interval(secs=>least(900,power(2,least(x.intentos_control,9))::int)));
 UPDATE public.sheets_sync_control SET estado_control='reintento',propietario=NULL,lease_token=NULL,
  attempt_id=NULL,lease_expires_at=NULL,request_termination_verified_at=NULL,
  request_termination_attestation_id=NULL,disponible_desde=v_at,ultimo_error=left(coalesce(p_error_code,'RETRY'),80),
  actualizado_en=clock_timestamp() WHERE operacion_id=p_operation_id;
 UPDATE public.act06_sheets_outbox SET estado='error' WHERE operacion_id=p_operation_id;
 DELETE FROM public.sheets_sync_partitions WHERE operacion_id=p_operation_id;
 RETURN QUERY SELECT * FROM public._sheets_control_ack(true,p_operation_id,p_attempt_id,NULL);
END $function$;
