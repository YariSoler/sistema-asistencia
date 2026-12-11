-- Permit retry only for the exact Graph nameAlreadyExists rejection seen
-- while opening an upload session for the already identified driveItem.
-- The workbook read-back showed the original row unchanged and no note.
DO $migration$
DECLARE
  v_old text := 'sc.ultimo_error=''MS_GRAPH_UPLOAD_SESSION_HTTP_423''';
  v_new text := 'sc.ultimo_error IN (''MS_GRAPH_UPLOAD_SESSION_HTTP_423'', ''MS_GRAPH_HTTP_409_nameAlreadyExists'')';
  v_definition text;
  v_count integer;
  v_signature regprocedure;
  v_expected integer;
BEGIN
  FOR v_signature, v_expected IN
    SELECT 'public.list_sheets_outbox_candidates(timestamp with time zone,uuid[],integer)'::regprocedure, 1
    UNION ALL
    SELECT 'public.claim_sheets_outbox_batch_for_operations(uuid,integer,integer,uuid[])'::regprocedure, 2
  LOOP
    SELECT pg_catalog.pg_get_functiondef(v_signature::oid) INTO v_definition;
    v_count := (length(v_definition) - length(replace(v_definition, v_old, ''))) / length(v_old);
    IF v_count <> v_expected
       OR position('48639f21-6a6d-4866-96ea-2abf9d38adb1' IN v_definition) = 0
       OR position('48b4542b-081e-4b0a-b595-acf5fb8a79e3' IN v_definition) = 0
       OR position('40ff9688-efa2-4b29-8119-c6fd142830dc' IN v_definition) = 0 THEN
      RAISE EXCEPTION 'safe Graph conflict retry function definition changed';
    END IF;
    EXECUTE replace(v_definition, v_old, v_new);
  END LOOP;
END
$migration$;
