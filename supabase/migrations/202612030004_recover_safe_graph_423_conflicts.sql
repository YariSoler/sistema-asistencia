-- Requeue only an explicit SharePoint upload-session 423 after the stored request deadline. The existing restricted lease RPC performs the transition atomically.
CREATE OR REPLACE FUNCTION public.list_sheets_outbox_candidates(p_not_before timestamp with time zone, p_exclude uuid[] DEFAULT ARRAY[]::uuid[], p_limit integer DEFAULT 20)
 RETURNS TABLE(operacion_id uuid, tipo text, creado_en timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  IF p_not_before IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
     OR p_exclude IS NULL THEN
    RAISE EXCEPTION 'invalid candidate listing arguments' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT ob.operacion_id, ob.tipo, ob.creado_en
  FROM public.act06_sheets_outbox AS ob
  JOIN public.sheets_sync_control AS sc ON sc.operacion_id = ob.operacion_id
  WHERE ob.creado_en >= p_not_before
    AND ob.tipo IN ('entrada', 'salida')
    AND ob.tipo = sc.tipo
    
AND (
 (ob.estado IN ('pendiente','error') AND sc.estado_control IN ('pendiente','reintento'))
 OR (ob.estado='enviando' AND sc.estado_control='conflicto'
  AND sc.ultimo_error='MS_GRAPH_UPLOAD_SESSION_HTTP_423'
  AND sc.propietario IS NULL AND sc.lease_token IS NULL AND sc.attempt_id IS NULL
  AND sc.lease_expires_at IS NULL
  AND (sc.request_deadline IS NULL OR sc.request_deadline <= pg_catalog.clock_timestamp()))
)
    AND sc.disponible_desde <= pg_catalog.clock_timestamp()
    AND sc.trabajador_id IS NOT NULL
    AND sc.fecha_local IS NOT NULL
    AND NOT (ob.operacion_id = ANY (p_exclude))
    AND ob.operacion_id <> ALL (ARRAY[
      '48639f21-6a6d-4866-96ea-2abf9d38adb1'::uuid,
      '48b4542b-081e-4b0a-b595-acf5fb8a79e3'::uuid,
      '40ff9688-efa2-4b29-8119-c6fd142830dc'::uuid])
    AND NOT EXISTS (
      SELECT 1 FROM public.sheets_sync_partitions AS part
      WHERE part.trabajador_id = sc.trabajador_id AND part.fecha_local = sc.fecha_local)
  ORDER BY ob.creado_en, ob.operacion_id
  LIMIT p_limit;
END $function$

;

CREATE OR REPLACE FUNCTION public.claim_sheets_outbox_batch_for_operations(p_owner_id uuid, p_batch_size integer, p_lease_seconds integer, p_operation_ids uuid[])
 RETURNS TABLE(event_id text, operation_id uuid, worker_id bigint, local_date date, lease_owner_id uuid, lease_token uuid, attempt_id uuid, lease_expires_at timestamp with time zone, event_type text, payload jsonb, control_state text, attempt integer, previous_hash text, desired_hash text, projection_hash text, request_deadline timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v_requested_count integer;
  v_locked_count integer := 0;
  v_i integer;
  v_j integer;
  v_candidate record;
  v_operation_ids uuid[] := ARRAY[]::uuid[];
  v_worker_ids bigint[] := ARRAY[]::bigint[];
  v_local_dates date[] := ARRAY[]::date[];
  v_event_types text[] := ARRAY[]::text[];
  v_payloads jsonb[] := ARRAY[]::jsonb[];
  v_token uuid;
  v_attempt_id uuid;
  v_expiry timestamptz;
  v_attempt integer;
BEGIN
  -- Validate the allowlist before locking or changing any row.
  IF p_owner_id IS NULL
     OR p_batch_size IS NULL OR p_batch_size NOT BETWEEN 1 AND 100
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 5 AND 3600
     OR p_operation_ids IS NULL
     OR pg_catalog.cardinality(p_operation_ids) NOT BETWEEN 1 AND 100
     OR pg_catalog.cardinality(p_operation_ids) > p_batch_size
     OR pg_catalog.array_position(p_operation_ids, NULL::uuid) IS NOT NULL THEN
    RAISE EXCEPTION 'invalid restricted claim arguments'
      USING ERRCODE = '22023';
  END IF;

  v_requested_count := pg_catalog.cardinality(p_operation_ids);
  IF (SELECT pg_catalog.count(DISTINCT requested.operation_id)
      FROM pg_catalog.unnest(p_operation_ids) AS requested(operation_id))
      <> v_requested_count THEN
    RAISE EXCEPTION 'duplicate operation IDs in restricted claim'
      USING ERRCODE = '22023';
  END IF;

  -- Lock only allowlisted rows. SKIP LOCKED makes a concurrent claimant return
  -- no claim for a locked ID. The function is all-or-nothing for the allowlist:
  -- if any requested ID is absent or ineligible, it changes no row.
  FOR v_candidate IN
    SELECT sc.operacion_id, sc.trabajador_id, sc.fecha_local, sc.tipo, ob.evento
    FROM public.sheets_sync_control AS sc
    JOIN public.act06_sheets_outbox AS ob
      ON ob.operacion_id = sc.operacion_id
    WHERE sc.operacion_id = ANY (p_operation_ids)
      AND sc.operacion_id <> ALL (ARRAY[
        '48639f21-6a6d-4866-96ea-2abf9d38adb1'::uuid,
        '48b4542b-081e-4b0a-b595-acf5fb8a79e3'::uuid,
        '40ff9688-efa2-4b29-8119-c6fd142830dc'::uuid])
      AND sc.tipo IN ('entrada', 'salida')
      AND ob.tipo = sc.tipo
      
AND (
 (ob.estado IN ('pendiente','error') AND sc.estado_control IN ('pendiente','reintento'))
 OR (ob.estado='enviando' AND sc.estado_control='conflicto'
  AND sc.ultimo_error='MS_GRAPH_UPLOAD_SESSION_HTTP_423'
  AND sc.propietario IS NULL AND sc.lease_token IS NULL AND sc.attempt_id IS NULL
  AND sc.lease_expires_at IS NULL
  AND (sc.request_deadline IS NULL OR sc.request_deadline <= pg_catalog.clock_timestamp()))
)
      AND sc.disponible_desde <= pg_catalog.clock_timestamp()
      AND sc.trabajador_id IS NOT NULL
      AND sc.fecha_local IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.sheets_sync_partitions AS part
        WHERE part.trabajador_id = sc.trabajador_id
          AND part.fecha_local = sc.fecha_local
      )
    ORDER BY sc.operacion_id
    FOR UPDATE OF sc, ob SKIP LOCKED
  LOOP
    v_locked_count := v_locked_count + 1;
    v_operation_ids := pg_catalog.array_append(v_operation_ids, v_candidate.operacion_id);
    v_worker_ids := pg_catalog.array_append(v_worker_ids, v_candidate.trabajador_id);
    v_local_dates := pg_catalog.array_append(v_local_dates, v_candidate.fecha_local);
    v_event_types := pg_catalog.array_append(v_event_types, v_candidate.tipo);
    v_payloads := pg_catalog.array_append(v_payloads, v_candidate.evento);
  END LOOP;

  IF v_locked_count <> v_requested_count THEN
    RETURN;
  END IF;

  -- A request cannot claim two events for the same worker/day partition.
  FOR v_i IN 1..v_locked_count LOOP
    FOR v_j IN (v_i + 1)..v_locked_count LOOP
      IF v_worker_ids[v_i] = v_worker_ids[v_j]
         AND v_local_dates[v_i] = v_local_dates[v_j] THEN
        RETURN;
      END IF;
    END LOOP;
  END LOOP;

  -- All inserts and state transitions below are part of this RPC transaction.
  -- The partition primary key arbitrates races between different operation IDs.
  -- A uniqueness failure aborts the whole statement; there is no partial claim.
  FOR v_i IN 1..v_locked_count LOOP
    v_token := pg_catalog.gen_random_uuid();
    v_attempt_id := pg_catalog.gen_random_uuid();
    v_expiry := pg_catalog.clock_timestamp()
      + pg_catalog.make_interval(secs => p_lease_seconds);

    INSERT INTO public.sheets_sync_partitions
      (trabajador_id, fecha_local, operacion_id, propietario, lease_token,
       attempt_id, estado, lease_expires_at)
    VALUES
      (v_worker_ids[v_i], v_local_dates[v_i], v_operation_ids[v_i], p_owner_id,
       v_token, v_attempt_id, 'reservada', v_expiry);

    UPDATE public.sheets_sync_control AS sc
    SET estado_control = 'reservada',
        propietario = p_owner_id,
        lease_token = v_token,
        attempt_id = v_attempt_id,
        lease_expires_at = v_expiry,
        intentos_control = sc.intentos_control + 1,
        actualizado_en = pg_catalog.clock_timestamp(),
        previous_hash = NULL,
        desired_hash = NULL,
        projection_hash = NULL,
        request_deadline = NULL,
        request_termination_verified_at = NULL,
        request_termination_attestation_id = NULL,
        ultimo_error = NULL
    WHERE sc.operacion_id = v_operation_ids[v_i]
      AND (
        sc.estado_control IN ('pendiente','reintento')
        OR (sc.estado_control='conflicto' AND sc.ultimo_error='MS_GRAPH_UPLOAD_SESSION_HTTP_423'
          AND sc.propietario IS NULL AND sc.lease_token IS NULL AND sc.attempt_id IS NULL
          AND sc.lease_expires_at IS NULL
          AND (sc.request_deadline IS NULL OR sc.request_deadline <= pg_catalog.clock_timestamp()))
      );
    IF NOT FOUND THEN
      RAISE EXCEPTION 'restricted claim state changed during reservation'
        USING ERRCODE = '40001';
    END IF;

    UPDATE public.act06_sheets_outbox AS ob
    SET estado = 'enviando', intentos = ob.intentos + 1
    WHERE ob.operacion_id = v_operation_ids[v_i]
      AND ob.estado IN ('pendiente', 'error', 'enviando')
      AND ob.tipo = v_event_types[v_i];
    IF NOT FOUND THEN
      RAISE EXCEPTION 'restricted claim outbox state changed during reservation'
        USING ERRCODE = '40001';
    END IF;

    SELECT sc.intentos_control INTO v_attempt
    FROM public.sheets_sync_control AS sc
    WHERE sc.operacion_id = v_operation_ids[v_i];

    event_id := v_operation_ids[v_i]::text;
    operation_id := v_operation_ids[v_i];
    worker_id := v_worker_ids[v_i];
    local_date := v_local_dates[v_i];
    lease_owner_id := p_owner_id;
    lease_token := v_token;
    attempt_id := v_attempt_id;
    lease_expires_at := v_expiry;
    event_type := v_event_types[v_i];
    payload := v_payloads[v_i];
    control_state := 'reservada';
    attempt := v_attempt;
    previous_hash := NULL;
    desired_hash := NULL;
    projection_hash := NULL;
    request_deadline := NULL;
    RETURN NEXT;
  END LOOP;
END
$function$;
