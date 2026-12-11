-- Allow an authenticated coordinator to record attendance for any active coordinator.
-- The actor check (p_coordinador_id) remains unchanged; this relaxes only the
-- participant profile check for the existing idempotent attendance RPCs.
-- No attendance rows, operation states, or outbox records are changed here.
DO $$
DECLARE
    fn record;
    definition text;
    updated_definition text;
    changed_count integer := 0;
BEGIN
    FOR fn IN
        SELECT p.oid, p.proname
        FROM pg_proc AS p
        JOIN pg_namespace AS n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN (
              'registrar_entrada_asistencia_offline',
              'registrar_salida_asistencia_offline',
              'registrar_salida_asistencia_tramo_v1'
          )
        ORDER BY p.proname
    LOOP
        definition := pg_get_functiondef(fn.oid);
        updated_definition := regexp_replace(
            definition,
            '\(\s*perfil\s*=\s*''trabajador''\s+OR\s*\(\s*perfil\s*=\s*''coordinador''\s+AND\s+id\s*=\s*p_coordinador_id\s*\)\s*\)',
            '(perfil = ''trabajador'' OR perfil = ''coordinador'')',
            'g'
        );

        IF updated_definition = definition THEN
            RAISE EXCEPTION 'Expected participant permission clause was not found in %', fn.proname;
        END IF;

        EXECUTE updated_definition;
        changed_count := changed_count + 1;
    END LOOP;

    IF changed_count <> 3 THEN
        RAISE EXCEPTION 'Expected to update 3 attendance RPCs, updated %', changed_count;
    END IF;
END;
$$;
