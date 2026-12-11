-- Retire only isolated Microsoft-migration test events. Preserve source rows and
-- Outbox records as an auditable terminal cancellation instead of deleting history.
ALTER TABLE public.act06_sheets_outbox
  DROP CONSTRAINT act06_sheets_outbox_estado_check;
ALTER TABLE public.act06_sheets_outbox
  ADD CONSTRAINT act06_sheets_outbox_estado_check
  CHECK (estado = ANY (ARRAY['pendiente','enviando','sincronizado','error','cancelado']::text[]));

ALTER TABLE public.sheets_visitas_outbox
  DROP CONSTRAINT sheets_visitas_outbox_estado_check;
ALTER TABLE public.sheets_visitas_outbox
  ADD CONSTRAINT sheets_visitas_outbox_estado_check
  CHECK (estado = ANY (ARRAY['pendiente','enviando','reintento','sincronizado','conflicto','cuarentena','cancelado']::text[]));

CREATE OR REPLACE FUNCTION public.cancel_verified_migration_test_event(
  p_operation_id uuid,
  p_event_kind text,
  p_evidence_code text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  attendance public.act06_sheets_outbox%ROWTYPE;
  control public.sheets_sync_control%ROWTYPE;
  visit_event public.sheets_visitas_outbox%ROWTYPE;
  source_visit public.visitas_tecnicas%ROWTYPE;
  source_matches integer;
  audit_attempt uuid;
BEGIN
  IF p_operation_id IS NULL
     OR p_event_kind IS NULL
     OR p_event_kind NOT IN ('attendance','visit')
     OR p_evidence_code IS NULL
     OR length(p_evidence_code) > 80 THEN
    RAISE EXCEPTION 'TEST_EVENT_CANCELLATION_ARGUMENT_INVALID' USING ERRCODE='22023';
  END IF;

  -- These identifiers were explicitly protected in the earlier recovery task.
  IF p_operation_id = ANY (ARRAY[
    '48639f21-6a6d-4866-96ea-2abf9d38adb1'::uuid,
    '48b4542b-081e-4b0a-b595-acf5fb8a79e3'::uuid,
    '40ff9688-efa2-4b29-8119-c6fd142830dc'::uuid
  ]) THEN
    RAISE EXCEPTION 'TEST_EVENT_EXPLICITLY_PROTECTED' USING ERRCODE='42501';
  END IF;

  IF p_event_kind = 'attendance' THEN
    IF p_evidence_code !~ '^EXCEL_EMPTY_READBACK:(2026|2027):[A-Z]{1,3}[0-9]+:[A-Z]{1,3}[0-9]+$' THEN
      RAISE EXCEPTION 'ATTENDANCE_EMPTY_READBACK_EVIDENCE_REQUIRED' USING ERRCODE='22023';
    END IF;

    SELECT * INTO attendance
      FROM public.act06_sheets_outbox
     WHERE operacion_id=p_operation_id
     FOR UPDATE;
    SELECT * INTO control
      FROM public.sheets_sync_control
     WHERE operacion_id=p_operation_id
     FOR UPDATE;

    IF attendance.operacion_id IS NULL
       OR attendance.estado <> 'enviando'
       OR attendance.tipo NOT IN ('entrada','salida')
       OR control.operacion_id IS NULL
       OR control.estado_control <> 'cuarentena'
       OR control.lease_expires_at IS NULL
       OR control.lease_expires_at >= clock_timestamp()
       OR control.request_deadline IS NULL
       OR control.request_deadline >= clock_timestamp() - interval '5 minutes'
       OR control.cell_hash IS NOT NULL
       OR lower(coalesce(attendance.evento->>'cot','') || ' ' || coalesce(attendance.evento->>'proyecto','')) NOT LIKE '%prueba%' THEN
      RAISE EXCEPTION 'ATTENDANCE_TEST_EVENT_NOT_CANCELLABLE' USING ERRCODE='55000';
    END IF;

    SELECT count(*) INTO source_matches
      FROM public.registros_asistencia AS r
     WHERE (attendance.tipo='entrada' AND r.entrada_operacion_id=p_operation_id)
        OR (attendance.tipo='salida' AND r.salida_operacion_id=p_operation_id);
    IF source_matches <> 1 THEN
      RAISE EXCEPTION 'ATTENDANCE_TEST_SOURCE_NOT_UNIQUE' USING ERRCODE='55000';
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM public.registros_asistencia AS r
       WHERE ((attendance.tipo='entrada' AND r.entrada_operacion_id=p_operation_id)
          OR (attendance.tipo='salida' AND r.salida_operacion_id=p_operation_id))
         AND r.id::text IS NOT DISTINCT FROM attendance.evento->>'id'
         AND r.trabajador_id::text IS NOT DISTINCT FROM attendance.evento->>'trabajador_id'
         AND (r.fecha_entrada AT TIME ZONE 'America/Bogota')::date=control.fecha_local
         AND r.trabajador_id=control.trabajador_id
    ) THEN
      RAISE EXCEPTION 'ATTENDANCE_TEST_SOURCE_CONTROL_MISMATCH' USING ERRCODE='55000';
    END IF;

    audit_attempt := coalesce(control.attempt_id, gen_random_uuid());
    INSERT INTO public.sheets_sync_conflicts(operacion_id,attempt_id,codigo)
    VALUES (p_operation_id,audit_attempt,'TEST_CANCELLED_' || replace(p_evidence_code,':','_'));

    UPDATE public.act06_sheets_outbox
       SET estado='cancelado'
     WHERE operacion_id=p_operation_id;
    UPDATE public.sheets_sync_control
       SET estado_control='cancelado',propietario=NULL,lease_token=NULL,attempt_id=NULL,
           lease_expires_at=NULL,request_termination_verified_at=NULL,
           request_termination_attestation_id=NULL,ultimo_error='TEST_CANCELLED_EMPTY_EXCEL_READBACK',
           actualizado_en=clock_timestamp()
     WHERE operacion_id=p_operation_id;
    DELETE FROM public.sheets_sync_partitions WHERE operacion_id=p_operation_id;

    RETURN jsonb_build_object('cancelled',true,'event_kind','attendance',
      'operation_id',p_operation_id,'evidence_code',p_evidence_code,
      'source_record_preserved',true);
  END IF;

  IF p_evidence_code <> 'NEVER_CLAIMED_ATTEMPTS_ZERO' THEN
    RAISE EXCEPTION 'VISIT_NEVER_CLAIMED_EVIDENCE_REQUIRED' USING ERRCODE='22023';
  END IF;
  SELECT * INTO visit_event
    FROM public.sheets_visitas_outbox
   WHERE operacion_id=p_operation_id
   FOR UPDATE;
  IF visit_event.id IS NULL
     OR visit_event.estado <> 'pendiente'
     OR visit_event.intentos <> 0
     OR visit_event.lease_owner IS NOT NULL
     OR visit_event.lease_token IS NOT NULL
     OR visit_event.lease_expires_at IS NOT NULL THEN
    RAISE EXCEPTION 'VISIT_TEST_EVENT_NOT_CANCELLABLE' USING ERRCODE='55000';
  END IF;
  SELECT * INTO source_visit
    FROM public.visitas_tecnicas
   WHERE id=visit_event.visita_id
   FOR UPDATE;
  IF source_visit.id IS NULL
     OR source_visit.id::text IS DISTINCT FROM visit_event.evento->>'visita_id'
     OR source_visit.idempotency_key <> p_operation_id
     OR lower(coalesce(source_visit.proyecto,'') || ' ' || coalesce(visit_event.evento->>'proyecto','')) NOT LIKE '%prueba%' THEN
    RAISE EXCEPTION 'VISIT_TEST_SOURCE_NOT_VERIFIED' USING ERRCODE='55000';
  END IF;
  SELECT count(*) INTO source_matches
    FROM public.sheets_visitas_outbox
   WHERE operacion_id=p_operation_id;
  IF source_matches <> 1 THEN
    RAISE EXCEPTION 'VISIT_TEST_OUTBOX_NOT_UNIQUE' USING ERRCODE='55000';
  END IF;

  audit_attempt := gen_random_uuid();
  INSERT INTO public.sheets_sync_conflicts(operacion_id,attempt_id,codigo)
  VALUES (p_operation_id,audit_attempt,'TEST_CANCELLED_NEVER_CLAIMED_ATTEMPTS_ZERO');
  UPDATE public.sheets_visitas_outbox
     SET estado='cancelado',lease_owner=NULL,lease_token=NULL,lease_expires_at=NULL,
         ultimo_error='TEST_CANCELLED_NEVER_CLAIMED'
   WHERE operacion_id=p_operation_id;
  UPDATE public.sheets_sync_control
     SET estado_control='cancelado',propietario=NULL,lease_token=NULL,attempt_id=NULL,
         lease_expires_at=NULL,ultimo_error='TEST_CANCELLED_NEVER_CLAIMED',
         actualizado_en=clock_timestamp()
   WHERE operacion_id=p_operation_id AND tipo='visita';
  DELETE FROM public.sheets_sync_partitions WHERE operacion_id=p_operation_id;

  RETURN jsonb_build_object('cancelled',true,'event_kind','visit',
    'operation_id',p_operation_id,'evidence_code',p_evidence_code,
    'source_visit_preserved',true);
END;
$function$;

REVOKE ALL ON FUNCTION public.cancel_verified_migration_test_event(uuid,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_verified_migration_test_event(uuid,text,text)
  TO service_role;
