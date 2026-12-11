-- A valid reconciliation claim must become a normal reservation so the
-- existing mark-in-flight and completion RPCs can process it under the new
-- lease. The old attempt and atestation remain bound until completion/defer.
CREATE OR REPLACE FUNCTION public.claim_sheets_quarantine_reconciliation(
  p_event_id text,
  p_operation_id uuid,
  p_owner_id uuid,
  p_prior_attempt_id uuid,
  p_terminated_at timestamptz,
  p_evidence_code text
)
RETURNS TABLE(
  event_id text,
  operation_id uuid,
  worker_id bigint,
  local_date date,
  lease_owner_id uuid,
  lease_token uuid,
  attempt_id uuid,
  lease_expires_at timestamptz,
  event_type text,
  payload jsonb,
  control_state text,
  attempt integer,
  previous_hash text,
  desired_hash text,
  projection_hash text,
  request_deadline timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  x public.sheets_sync_control%ROWTYPE;
  a public.sheets_request_attestations%ROWTYPE;
  p public.sheets_sync_partitions%ROWTYPE;
  v_token uuid;
  v_attempt uuid;
  v_exp timestamptz;
  v_attempt_count integer;
  ev jsonb;
BEGIN
  SELECT * INTO x
    FROM public.sheets_sync_control AS ctl
   WHERE ctl.operacion_id=p_operation_id
   FOR UPDATE;
  SELECT * INTO a
    FROM public.sheets_request_attestations AS att
   WHERE att.evidence_code=p_evidence_code
     AND att.operacion_id=p_operation_id
     AND att.attempt_id=p_prior_attempt_id
     AND att.consumed_at IS NULL
   FOR UPDATE;
  SELECT * INTO p
    FROM public.sheets_sync_partitions AS part
   WHERE part.operacion_id=p_operation_id
   FOR UPDATE;
  IF x.operacion_id IS NULL OR a.attestation_id IS NULL OR p_owner_id IS NULL
     OR p_terminated_at IS NULL OR p_evidence_code IS NULL
     OR x.estado_control<>'cuarentena' OR p_event_id<>p_operation_id::text
     OR x.attempt_id<>p_prior_attempt_id OR a.terminated_at<>p_terminated_at
     OR p.operacion_id IS NULL OR p.estado<>'cuarentena'
     OR p.attempt_id<>p_prior_attempt_id OR p.propietario<>x.propietario
     OR p.lease_token<>x.lease_token OR a.terminated_at<x.request_deadline
     OR x.request_deadline IS NULL THEN
    RETURN;
  END IF;

  v_token:=gen_random_uuid();
  v_attempt:=gen_random_uuid();
  v_exp:=clock_timestamp()+interval '2 minutes';
  v_attempt_count:=x.intentos_control+1;

  UPDATE public.sheets_request_attestations AS att
     SET consumed_at=clock_timestamp()
   WHERE att.attestation_id=a.attestation_id;
  UPDATE public.sheets_sync_control AS ctl
     SET estado_control='reservada',propietario=p_owner_id,lease_token=v_token,
         attempt_id=v_attempt,lease_expires_at=v_exp,
         intentos_control=v_attempt_count,
         request_termination_verified_at=a.terminated_at,
         request_termination_attestation_id=a.attestation_id,
         actualizado_en=clock_timestamp()
   WHERE ctl.operacion_id=p_operation_id;
  UPDATE public.sheets_sync_partitions AS part
     SET estado='reservada',propietario=p_owner_id,lease_token=v_token,
         attempt_id=v_attempt,lease_expires_at=v_exp,
         actualizado_en=clock_timestamp()
   WHERE part.operacion_id=p_operation_id;
  UPDATE public.act06_sheets_outbox AS outbox
     SET intentos=outbox.intentos+1
   WHERE outbox.operacion_id=p_operation_id
     AND outbox.estado='enviando';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'quarantine outbox state changed during claim'
      USING ERRCODE='40001';
  END IF;
  SELECT outbox.evento INTO ev
    FROM public.act06_sheets_outbox AS outbox
   WHERE outbox.operacion_id=p_operation_id;

  event_id:=p_operation_id::text;
  operation_id:=p_operation_id;
  worker_id:=x.trabajador_id;
  local_date:=x.fecha_local;
  lease_owner_id:=p_owner_id;
  lease_token:=v_token;
  attempt_id:=v_attempt;
  lease_expires_at:=v_exp;
  event_type:=x.tipo;
  payload:=ev;
  control_state:='reservada';
  attempt:=v_attempt_count;
  previous_hash:=x.previous_hash;
  desired_hash:=x.desired_hash;
  projection_hash:=x.projection_hash;
  request_deadline:=NULL;
  RETURN NEXT;
END;
$function$;
