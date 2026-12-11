-- Consulta de catálogo y resumen. Solo lectura; no llama RPC de aplicación.
-- Ejecutar completa en SQL Editor de Supabase con un rol autorizado a leer catálogos.
-- Cada bloque devuelve un result set. Los cuerpos se entregan en segmentos de
-- hasta 4.000 caracteres: concatenar por firma y número de segmento para evitar
-- que una celda extensa del editor visual los recorte.

-- 1. Cuerpos, firmas, propietario, seguridad, configuración y privilegios de rutinas.
WITH rutinas AS (
    SELECT p.oid, n.nspname AS esquema, p.proname AS nombre,
           pg_catalog.pg_get_function_identity_arguments(p.oid) AS argumentos_identidad,
           pg_catalog.pg_get_function_result(p.oid) AS resultado,
           l.lanname AS lenguaje,
           pg_catalog.pg_get_userbyid(p.proowner) AS propietario,
           p.prosecdef AS security_definer,
           p.provolatile AS volatilidad,
           p.proconfig AS configuracion,
           pg_catalog.pg_get_functiondef(p.oid) AS definicion,
           COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner)) AS acl
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE n.nspname = 'public'
       AND p.prokind IN ('f', 'p')
       AND (
           p.proname IN (
               'registrar_entrada_asistencia_offline',
               'registrar_salida_asistencia_offline',
               'registrar_entrada_asistencia_act07',
               'registrar_salida_asistencia_act07',
               'registrar_visita_tecnica_offline',
               '_sheets_seed_control',
               'list_sheets_outbox_candidates',
               'claim_sheets_outbox_batch_for_operations',
               'mark_sheets_sync_in_flight',
               'complete_sheets_sync_event',
               'defer_sheets_sync_event',
               'fail_sheets_sync_event',
               'quarantine_sheets_sync_event'
           )
           OR p.proname ~* '(sheets|outbox|asistencia|visita|novedad|operacion|offline|entrada|salida|reconcil|lease|renew|terminat|expire|release)'
       )
)
SELECT r.esquema, r.nombre, r.argumentos_identidad, r.resultado, r.lenguaje,
       r.propietario, r.security_definer, r.volatilidad, r.configuracion,
       pg_catalog.octet_length(r.definicion) AS longitud_bytes,
       pg_catalog.char_length(r.definicion) AS longitud_caracteres,
       parte.numero AS segmento, parte.total_segmentos,
       pg_catalog.substr(r.definicion, ((parte.numero - 1) * 4000) + 1, 4000) AS definicion_segmento,
       COALESCE((
           SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
               'rol', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END,
               'privilegio', a.privilege_type,
               'otorgable', a.is_grantable
           ) ORDER BY a.grantee, a.privilege_type)
             FROM pg_catalog.aclexplode(r.acl) a
       ), '[]'::jsonb) AS permisos
  FROM rutinas r
 CROSS JOIN LATERAL (
     SELECT serie.numero,
            CASE WHEN pg_catalog.ceil(pg_catalog.char_length(r.definicion)::numeric / 4000)::integer < 1
                 THEN 1 ELSE pg_catalog.ceil(pg_catalog.char_length(r.definicion)::numeric / 4000)::integer END AS total_segmentos
       FROM pg_catalog.generate_series(
           1,
           CASE WHEN pg_catalog.ceil(pg_catalog.char_length(r.definicion)::numeric / 4000)::integer < 1
                THEN 1 ELSE pg_catalog.ceil(pg_catalog.char_length(r.definicion)::numeric / 4000)::integer END
       ) AS serie(numero)
 ) parte
 ORDER BY r.nombre, r.argumentos_identidad, parte.numero;

-- 2. Columnas, tipos, nulabilidad, defaults e identidad de las tablas relacionadas.
SELECT n.nspname AS esquema, c.relname AS tabla, a.attnum AS orden,
       a.attname AS columna,
       pg_catalog.format_type(a.atttypid, a.atttypmod) AS tipo,
       a.attnotnull AS no_nula,
       pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS valor_default,
       a.attidentity AS identidad,
       a.attgenerated AS generada
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
  LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
 WHERE n.nspname = 'public'
   AND (c.relname IN (
       'act06_operaciones', 'act06_sheets_outbox', 'sheets_sync_control',
       'registros_asistencia', 'novedades', 'visitas_tecnicas', 'trabajadores'
   ) OR c.relname ~* '(act06|sheets|asistencia|visita|novedad|trabajador)')
   AND a.attnum > 0 AND NOT a.attisdropped
 ORDER BY c.relname, a.attnum;

-- 3. PK, FK, únicos, checks y demás restricciones.
SELECT c.relname AS tabla, con.conname AS constraint_name,
       CASE con.contype WHEN 'p' THEN 'PRIMARY KEY' WHEN 'f' THEN 'FOREIGN KEY'
            WHEN 'u' THEN 'UNIQUE' WHEN 'c' THEN 'CHECK' WHEN 'x' THEN 'EXCLUSION'
            ELSE con.contype::text END AS tipo,
       con.convalidated AS validada,
       pg_catalog.pg_get_constraintdef(con.oid, true) AS definicion
  FROM pg_catalog.pg_constraint con
  JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public'
   AND (c.relname IN (
       'act06_operaciones', 'act06_sheets_outbox', 'sheets_sync_control',
       'registros_asistencia', 'novedades', 'visitas_tecnicas', 'trabajadores'
   ) OR c.relname ~* '(act06|sheets|asistencia|visita|novedad|trabajador)')
 ORDER BY c.relname, con.conname;

-- 4. Índices, incluidos los parciales sobre turnos abiertos y Outbox pendiente.
SELECT schemaname AS esquema, tablename AS tabla, indexname AS indice,
       indexdef AS definicion
  FROM pg_catalog.pg_indexes
 WHERE schemaname = 'public'
   AND (tablename IN (
       'act06_operaciones', 'act06_sheets_outbox', 'sheets_sync_control',
       'registros_asistencia', 'novedades', 'visitas_tecnicas', 'trabajadores'
   ) OR tablename ~* '(act06|sheets|asistencia|visita|novedad|trabajador)')
 ORDER BY tablename, indexname;

-- 5. Triggers no internos y cuerpos completos de sus funciones.
SELECT c.relname AS tabla, t.tgname AS trigger_name,
       t.tgenabled AS habilitado,
       pg_catalog.pg_get_triggerdef(t.oid, true) AS trigger_definition,
       fn.oid::pg_catalog.regprocedure AS funcion,
       pg_catalog.octet_length(pg_catalog.pg_get_functiondef(fn.oid)) AS longitud_bytes,
       parte.numero AS segmento, parte.total_segmentos,
       pg_catalog.substr(pg_catalog.pg_get_functiondef(fn.oid), ((parte.numero - 1) * 4000) + 1, 4000) AS funcion_definition_segmento
  FROM pg_catalog.pg_trigger t
  JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_proc fn ON fn.oid = t.tgfoid
 CROSS JOIN LATERAL (
     SELECT serie.numero,
            CASE WHEN pg_catalog.ceil(pg_catalog.char_length(pg_catalog.pg_get_functiondef(fn.oid))::numeric / 4000)::integer < 1
                 THEN 1 ELSE pg_catalog.ceil(pg_catalog.char_length(pg_catalog.pg_get_functiondef(fn.oid))::numeric / 4000)::integer END AS total_segmentos
       FROM pg_catalog.generate_series(
           1,
           CASE WHEN pg_catalog.ceil(pg_catalog.char_length(pg_catalog.pg_get_functiondef(fn.oid))::numeric / 4000)::integer < 1
                THEN 1 ELSE pg_catalog.ceil(pg_catalog.char_length(pg_catalog.pg_get_functiondef(fn.oid))::numeric / 4000)::integer END
       ) AS serie(numero)
 ) parte
 WHERE NOT t.tgisinternal AND n.nspname = 'public'
   AND (c.relname IN (
       'act06_operaciones', 'act06_sheets_outbox', 'sheets_sync_control',
       'registros_asistencia', 'novedades', 'visitas_tecnicas', 'trabajadores'
   ) OR c.relname ~* '(act06|sheets|asistencia|visita|novedad|trabajador)')
 ORDER BY c.relname, t.tgname, parte.numero;

-- 6. RLS, modo forzado y policies.
SELECT n.nspname AS esquema, c.relname AS tabla,
       c.relrowsecurity AS rls_habilitado,
       c.relforcerowsecurity AS rls_forzado
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public'
   AND (c.relname IN (
       'act06_operaciones', 'act06_sheets_outbox', 'sheets_sync_control',
       'registros_asistencia', 'novedades', 'visitas_tecnicas', 'trabajadores'
   ) OR c.relname ~* '(act06|sheets|asistencia|visita|novedad|trabajador)')
 ORDER BY c.relname;

SELECT schemaname AS esquema, tablename AS tabla, policyname AS policy,
       permissive, roles, cmd AS operacion, qual AS using_expression,
       with_check AS check_expression
  FROM pg_catalog.pg_policies
 WHERE schemaname = 'public'
   AND (tablename IN (
       'act06_operaciones', 'act06_sheets_outbox', 'sheets_sync_control',
       'registros_asistencia', 'novedades', 'visitas_tecnicas', 'trabajadores'
   ) OR tablename ~* '(act06|sheets|asistencia|visita|novedad|trabajador)')
 ORDER BY tablename, policyname;

-- 7. ACL efectivos declarados para tablas/vistas y secuencias, incluida PUBLIC.
SELECT n.nspname AS esquema, c.relname AS objeto,
       pg_catalog.pg_get_userbyid(c.relowner) AS propietario,
       CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(acl.grantee) END AS rol,
       acl.privilege_type AS privilegio, acl.is_grantable AS otorgable
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 CROSS JOIN LATERAL pg_catalog.aclexplode(
       COALESCE(c.relacl, pg_catalog.acldefault((CASE WHEN c.relkind = 'S' THEN 'S' ELSE 'r' END)::"char", c.relowner))
 ) acl
 WHERE n.nspname = 'public'
   AND (c.relname IN (
       'act06_operaciones', 'act06_sheets_outbox', 'sheets_sync_control',
       'registros_asistencia', 'novedades', 'visitas_tecnicas', 'trabajadores'
   ) OR c.relname ~* '(act06|sheets|asistencia|visita|novedad|trabajador)')
   AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
 ORDER BY c.relname, rol, privilegio;

-- 8. Privilegios explícitos por columna, si existen.
SELECT c.relname AS tabla, a.attname AS columna,
       CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(acl.grantee) END AS rol,
       acl.privilege_type AS privilegio, acl.is_grantable AS otorgable
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
 CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) acl
 WHERE n.nspname = 'public'
   AND (c.relname IN (
       'act06_operaciones', 'act06_sheets_outbox', 'sheets_sync_control',
       'registros_asistencia', 'novedades', 'visitas_tecnicas', 'trabajadores'
   ) OR c.relname ~* '(act06|sheets|asistencia|visita|novedad|trabajador)')
 ORDER BY c.relname, a.attnum, rol, privilegio;

-- 9. Conteos agregados del Outbox. No devuelve UUID ni el JSON del evento.
SELECT tipo, estado, count(*) AS cantidad,
       min(creado_en) AS evento_mas_antiguo,
       max(creado_en) AS evento_mas_reciente,
       min(intentos) AS intentos_minimos,
       max(intentos) AS intentos_maximos
  FROM public.act06_sheets_outbox
 GROUP BY tipo, estado
 ORDER BY tipo, estado;
