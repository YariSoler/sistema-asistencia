-- The RPC's OUT column attempt_id shadowed the attestation table column and
-- made both valid and invalid reconciliation calls fail at runtime.
CREATE OR REPLACE FUNCTION public.claim_sheets_quarantine_reconciliation(
  p_event_id text,
  p_operation_id uuid,
  p_owner_id uuid,
  p_prior_attempt_id uuid,
  p_terminated_at timestamp with time zone,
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
  lease_expires_at timestamp with time zone,
  event_type text,
  payload jsonb,
  control_state text,
  attempt integer,
  previous_hash text,
  desired_hash text,
  projection_hash text,
  request_deadline timestamp with time zone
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

  UPDATE public.sheets_request_attestations AS att
     SET consumed_at=clock_timestamp()
   WHERE att.attestation_id=a.attestation_id;
  v_token:=gen_random_uuid();
  v_attempt:=gen_random_uuid();
  v_exp:=clock_timestamp()+interval '2 minutes';
  UPDATE public.sheets_sync_control AS ctl
     SET propietario=p_owner_id,lease_token=v_token,attempt_id=v_attempt,
         lease_expires_at=v_exp,request_termination_verified_at=a.terminated_at,
         request_termination_attestation_id=a.attestation_id,
         actualizado_en=clock_timestamp()
   WHERE ctl.operacion_id=p_operation_id;
  UPDATE public.sheets_sync_partitions AS part
     SET propietario=p_owner_id,lease_token=v_token,attempt_id=v_attempt,
         lease_expires_at=v_exp,actualizado_en=clock_timestamp()
   WHERE part.operacion_id=p_operation_id;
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
  control_state:='cuarentena';
  attempt:=x.intentos_control;
  previous_hash:=x.previous_hash;
  desired_hash:=x.desired_hash;
  projection_hash:=x.projection_hash;
  request_deadline:=x.request_deadline;
  RETURN NEXT;
END;
$function$;
