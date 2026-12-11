-- Records a database-verifiable termination attestation for an old quarantined
-- Graph request. This does not release a lease or change an Outbox/control row.
-- Supabase Edge Functions have a documented maximum wall-clock lifetime of
-- 400 seconds on paid plans; the ten-minute grace also exceeds that bound.
CREATE OR REPLACE FUNCTION public.record_sheets_quarantine_termination_attestation(
  p_operation_id uuid,
  p_prior_attempt_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  control_row public.sheets_sync_control%ROWTYPE;
  partition_row public.sheets_sync_partitions%ROWTYPE;
  existing_row public.sheets_request_attestations%ROWTYPE;
  finished_at_value timestamptz;
  evidence text;
BEGIN
  IF coalesce(auth.role(), '') <> 'service_role' THEN
    RAISE EXCEPTION 'SHEETS_TERMINATION_ATTESTATION_SERVICE_ROLE_REQUIRED'
      USING ERRCODE = '42501';
  END IF;
  IF p_operation_id IS NULL OR p_prior_attempt_id IS NULL THEN
    RETURN jsonb_build_object('accepted', false, 'reason', 'invalid_arguments');
  END IF;

  SELECT * INTO control_row
    FROM public.sheets_sync_control
   WHERE operacion_id = p_operation_id
   FOR UPDATE;
  SELECT * INTO partition_row
    FROM public.sheets_sync_partitions
   WHERE operacion_id = p_operation_id
   FOR UPDATE;

  IF control_row.operacion_id IS NULL
     OR partition_row.operacion_id IS NULL
     OR control_row.estado_control <> 'cuarentena'
     OR partition_row.estado <> 'cuarentena'
     OR control_row.attempt_id <> p_prior_attempt_id
     OR partition_row.attempt_id <> p_prior_attempt_id
     OR control_row.propietario IS DISTINCT FROM partition_row.propietario
     OR control_row.lease_token IS DISTINCT FROM partition_row.lease_token
     OR control_row.request_deadline IS NULL
     OR partition_row.request_deadline IS DISTINCT FROM control_row.request_deadline THEN
    RETURN jsonb_build_object('accepted', false, 'reason', 'quarantine_attempt_mismatch');
  END IF;

  evidence := 'EDGE_RUNTIME_BOUND_ELAPSED_600S:' || p_operation_id::text || ':' || p_prior_attempt_id::text;
  SELECT * INTO existing_row
    FROM public.sheets_request_attestations
   WHERE operacion_id = p_operation_id AND attempt_id = p_prior_attempt_id
   FOR UPDATE;
  IF existing_row.attestation_id IS NOT NULL THEN
    IF existing_row.evidence_code <> evidence
       OR existing_row.terminated_at < control_row.request_deadline + interval '10 minutes' THEN
      RETURN jsonb_build_object('accepted', false, 'reason', 'existing_attestation_is_not_valid');
    END IF;
    RETURN jsonb_build_object(
      'accepted', true,
      'created', false,
      'attestation_id', existing_row.attestation_id,
      'operation_id', existing_row.operacion_id,
      'attempt_id', existing_row.attempt_id,
      'evidence_code', existing_row.evidence_code,
      'terminated_at', existing_row.terminated_at
    );
  END IF;

  finished_at_value := clock_timestamp();
  IF finished_at_value < control_row.request_deadline + interval '10 minutes' THEN
    RETURN jsonb_build_object('accepted', false, 'reason', 'termination_grace_not_elapsed');
  END IF;
  -- A recorded invocation that began before the termination bound and has no
  -- finish marker could still be working. Fail closed until it closes.
  IF EXISTS (
    SELECT 1
      FROM public.sheets_worker_runs run
     WHERE run.finished_at IS NULL
       AND run.started_at <= control_row.request_deadline + interval '10 minutes'
  ) THEN
    RETURN jsonb_build_object('accepted', false, 'reason', 'worker_execution_still_open');
  END IF;

  INSERT INTO public.sheets_request_attestations(
    evidence_code, operacion_id, attempt_id, terminated_at, created_at
  ) VALUES (
    evidence,
    p_operation_id,
    p_prior_attempt_id,
    finished_at_value,
    finished_at_value
  )
  RETURNING * INTO existing_row;

  RETURN jsonb_build_object(
    'accepted', true,
    'created', true,
    'attestation_id', existing_row.attestation_id,
    'operation_id', existing_row.operacion_id,
    'attempt_id', existing_row.attempt_id,
    'evidence_code', existing_row.evidence_code,
    'terminated_at', existing_row.terminated_at
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.record_sheets_quarantine_termination_attestation(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_sheets_quarantine_termination_attestation(uuid, uuid) TO service_role;
