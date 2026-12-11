# Migración de Asistencia 2.0 a Excel Microsoft 365

## Alcance y seguridad

El único libro autorizado para pruebas reales es la plantilla original de
SharePoint `PLANILLA ANUAL INDUSTRIAS 2RR (1).xlsx`. No se crearán copias. Toda
escritura futura requiere inspeccionar primero su estructura y demostrar que el
rango de destino está vacío; las marcas sintéticas `PRUEBA` deberán quedar
visibles. No se escribe en Google ni se cambia producción, Cron, Outbox o
Security Defaults.

## Autenticación Entra

La autenticación local ya no usa Device Code. `microsoft_graph_auth_code.ts`
implementa Authorization Code con PKCE mediante MSAL Node, servidor de
devolución en `http://localhost:<puerto>` (puerto aleatorio), validación de
`state`, `nonce` y `code_verifier`, intercambio de un solo uso con
`acquireTokenByCode` y apertura del navegador predeterminado de Windows. Los
tokens no se imprimen. La inspección inicial guarda la caché solo en memoria;
`microsoft_graph_authorize.ts` usa la misma autenticación con la caché MSAL
cifrada AES-GCM en Supabase.

El tenant correcto fue verificado desde la metadata OIDC de `industrias2rr.com`
y coincide con la captura del usuario: `065a5ac4-39f1-43cb-b4bb-374f625cff46`.
El Client ID existente se conserva. La URI localhost ya está registrada como
aplicación móvil/escritorio y se mantiene el permiso delegado `Files.ReadWrite`.
No se solicita client secret, contraseña, cookies ni tokens. No se cambia la
política de Security Defaults.

El intento Device Code anterior terminó en device_code_expired; no hubo
autenticación con ese flujo. El primer Authorization Code + PKCE falló con
AADSTS901001 porque MSAL 7.2.3 añadió claims ID opcionales que Entra rechazó. El
transporte omite solo esos defaults y preserva claims challenges de servidor. En
el siguiente intento el usuario completó el login: MSAL recibió el callback,
obtuvo token y Graph resolvió el archivo original. La inspección detectó que no
existe una hoja llamada VISITAS. El usuario aclaró que las visitas técnicas
deben aparecer en la hoja anual del trabajador dentro del bloque diario de
proyecto/ingreso/salida; no se requiere agregar una pestaña.

## Conector Graph y plantilla

microsoft_graph_excel.ts resuelve el enlace compartido a driveId y
driveItem.id, enumera hojas y consulta rangos/formulas, y ofrece sesiones
persistentes con lectura posterior y manejo conservador de escrituras ambiguas.
La capacidad para crear copias fue eliminada del conector. La autenticación real
con Microsoft Graph y la lectura posterior del libro original se completaron.
Identidad Graph verificada: driveId=b!hZUxOv_NckWAuGuYozKkLLqp2bujaXNPvW8BHNQ4ak2qMIpW6NGtSrSXM7xBMy4L,
driveItem.id=01I4T4FXXSVSK5KWH2CJHLBQPESJMCMH7E.

El libro contiene únicamente estas hojas:

- 2026, id {00000000-0001-0000-0000-000000000000}, rango usado A1:EV31.
  Sus encabezados de fecha cubren 30-nov-2026 a 31-dic-2026. Estructura:
  columnas A/B para nombres/cargo y bloques de proyecto, ingreso, salida y hora;
  hay un total con formato de hora acumulada. Filas con cargo Coordinador: 10.
- 2027, id {00000000-0001-0000-0100-000000000000}, rango usado A1:O32.
  Sus encabezados cubren solo 1-ene-2027 a 3-ene-2027. Columnas A/B para
  nombres/cargo y bloques de proyecto, ingreso, salida y hora. Filas con cargo
  Coordinador: 10 y 11.

No existe una hoja VISITAS. Graph devolvió cero fórmulas en ambas hojas. Las
fechas y las cabeceras se leyeron en vivo; las asociaciones se inspeccionaron
sin imprimir nombres personales. El libro no es anual para 2027. El usuario
indicó que calculará las horas manualmente, por lo que el Worker debe conservar
los valores de tiempo y formatos y no asumir que Excel las calcula. Las visitas
se proyectarán en el bloque anual del trabajador como `VISITA · [proyecto]`.

La lectura de colores de la plantilla confirmó que la leyenda «Traslado» está
duplicada y no es uniforme: 2026!A27 y 2027!A29 son azules (`#4A86E8`), mientras
2026!A31 es morada (`#7030A0`). Para el requisito de morado se debe usar la
muestra morada verificada 2026!A31, sin asumir que cualquier celda rotulada
«Traslado» sea la correcta. Antes de colorear una celda de asistencia, el
conector comprueba que el relleno de destino sea blanco/vacío o ya coincida.

El inspector microsoft_graph_live_test.ts apunta solo al libro original. En
modo de inspección no escribe. La escritura de marca PRUEBA_GRAPH_... está
desactivada por defecto y requiere indicar una celda vacía de 2027; no se usó.
No se creó copia ni se eliminó ninguna marca.

## Estado del Worker

En el proyecto local, `index.ts` enruta actualmente las solicitudes de la Edge Function a
`microsoft_graph_worker.ts`. Esa ruta conecta con Graph, reclama leases y
eventos de Outbox, resuelve trabajadores y proyecta asistencia/visitas en el
libro. El archivo `index.ts` todavía conserva código legado Google Sheets que
ya no se invoca desde el entrypoint, y `index_test.ts` aún prueba esos helpers.
Por tanto, la ruta activa es Microsoft, pero la limpieza total de código Google
no está terminada. El Worker no está desplegado y no se ha ejecutado contra
Supabase real; no se han cambiado registros, Outbox ni Cron.

La lectura remota de Supabase del 2-dic-2026 confirmó que producción mantiene
`sheets-worker` activo en la versión 21, cuyo código desplegado sigue usando
Google Sheets. No se desplegó ni modificó esa función.

### Tramos múltiples y visitas en Excel

`microsoft_graph_attendance.ts` prepara la proyección de varios tramos para la
estructura existente, sin insertar columnas ni cambiar fórmulas o formatos de
hora. Conserva el primer proyecto/visita y sus valores de ingreso/salida en las
tres celdas existentes. Los tramos siguientes, visitas adicionales, traslados
y observaciones se guardan como comentario administrado, no como texto dentro
de las celdas. El relleno de traslado se copia de la muestra morada exacta
`#7030A0`; las lecturas y reintentos verifican el estado antes de volver a
escribir.

### Anotaciones automáticas de novedades

Las notas clásicas mediante edición y re-subida del paquete XLSX ya no son una
ruta admitida. Microsoft Graph v1.0 no ofrece la operación de nota necesaria;
Graph `/beta` no se usa en producción. `microsoft_graph_excel_notes.ts` invoca
el flujo HTTP existente de Power Automate, que ejecuta el Office Script
`Asistencia2RR_Comentarios.office.txt` mediante Excel Online (Business). El
script mantiene los cuatro parámetros `sheetName`, `cellAddress`,
`operationId` y `content`, agrega/actualiza solo el bloque marcado con el UUID,
preserva el texto externo del comentario y lee de regreso la celda/comentario.
La confirmación se rechaza si el flujo devuelve 202, hoja/celda/operación
distinta o contenido no verificado. `content=""` es solo conciliación de
lectura y nunca crea ni actualiza comentarios.

`microsoft_graph_novelty.ts` resuelve la hoja anual, el bloque por fecha y la
fila mediante coincidencia única de nombre y cargo; rechaza rangos no anclados
en A1, trabajadores ambiguos y fechas ausentes. La celda visible contiene solo
la categoría (`Vacaciones`, `Permiso`, etc.). Motivo, periodo y otros detalles
van al comentario con UUID idempotente. Para vacaciones usa el relleno de su
leyenda y verifica su lectura posterior. Una fórmula nunca se sobrescribe: el
Worker busca otro bloque existente de la misma fecha; sin destino seguro, deja
el evento en error para revisión.

El flujo requiere el secreto `MS_POWER_AUTOMATE_COMMENTS_URL` y un token
delegado para el recurso Power Automate (`MS_POWER_AUTOMATE_COMMENTS_SCOPE`,
predeterminado `https://service.flow.microsoft.com/Flows.Read.All`). La app Entra
debe tener el permiso delegado Flow Service necesario y consentimiento. El flujo
debe autenticar en el tenant, ejecutar el Office Script y devolver su resultado
en una acción HTTP Response síncrona. El endpoint y ese contrato aún no se han
verificado en el entorno remoto; por tanto, el comentario no está habilitado en
producción ni se afirma una escritura real.

La proyección de novedades está conectada al Worker Microsoft: las novedades
usan la misma reclamación y control de lease, y la escritura de la nota se
marca en vuelo antes de cambiar el libro. La ruta de notas continúa pendiente
de una escritura real y lectura posterior en SharePoint.

La ruta de visitas usa `claim_sheets_visitas_outbox_candidate` y el
procedimiento de cierre existente. Si Graph informa un resultado ambiguo,
reconstruye la proyección desde Supabase y lee/proyecta otra vez antes de
ponerla en cuarentena. No se añadió ni se aplicó un procedimiento de base de
datos para marcar visitas en vuelo; la reclamación mantiene el lease vigente
hasta el cierre por el RPC existente.

Antes de conectar eventos, hay que terminar el mapeo persistente de trabajadores
y bloques a `2026`/`2027`, incluida la celda de la leyenda de traslados. No se
deben asignar filas por nombre/posición sin evidencia. Las pruebas reales de
asistencia, coordinadores, visitas, tramos, traslados, novedades, lectura de
regreso e idempotencia requieren el Worker de pruebas con Supabase aislado, sin
tocar producción.

## Configuración que requiere caché persistente

Para que el Worker pueda renovar tokens silenciosamente,
`microsoft_graph_auth_cache_setup.sql` y `MS_GRAPH_TOKEN_ENCRYPTION_KEY` deben
configurarse en el Supabase de pruebas existente. El usuario confirmó que el
proyecto `zgburatrkttksnhynpid` es de pruebas aunque el Dashboard lo rotule
`main / PRODUCTION`. En la comprobación remota, `ms_graph_auth_cache` ya existe,
tiene RLS habilitado y permisos de tabla para `service_role`; su caché sigue
vacía, así que todavía no hay una sesión persistida para el Worker.

## Verificación del 2-dic-2026

El inicio de sesión interactivo Authorization Code + PKCE terminó y MSAL
intercambió el código localmente. Graph autenticado leyó el archivo original y
su estructura; el resultado fue `original_workbook_inspection_only`, sin
intento de escritura. No hubo cambios en Excel, Supabase, Outbox, Google, Cron
ni despliegues.

La autenticación interactiva con Authorization Code + PKCE y la lectura Graph
del libro original finalizaron en una ejecución anterior de esta migración.
Esta sesión confirmó ese resultado en los registros disponibles, pero no posee
una caché OAuth persistente utilizable por el Worker. La lectura identificó el
archivo y las hojas `2026`/`2027`; no se escribió en el libro.

En esta continuación, `deno check` pasó para el Worker Microsoft y los módulos
de proyección de asistencia y novedades. Pasaron 51 pruebas simuladas en total,
incluidas 6 pruebas del Worker para leases, reclamos inválidos y conciliación
de una escritura de visita ambigua.
Las pruebas no son una ejecución real de Supabase o Microsoft Graph.
`deno test` en Deno 2.9.8 para Windows previamente se detuvo antes de ejecutar
tests por un fallo del pipe del runner; para estas suites se usa el modo
standalone y no se presenta como `deno test`.

## Ajustes locales para validación final — 7-dic-2026

Este estado de código supersede las descripciones históricas de Open XML y de
texto de tramos de las secciones anteriores:

- Se eliminó el lector y escritor de paquete XLSX completo (`downloadBytes`,
  `readContentSnapshot` y `replaceContentIfMatch`) y el código Open XML. Las
  operaciones `driveItem/content` y `createUploadSession` se bloquean antes de
  hacer una petición de red. Las anotaciones solo usan Power Automate → Office
  Script. Los endpoints de rango Graph permanecen para valores y rellenos.
- `Asistencia2RR_Comentarios.office.txt` es el Office Script de referencia para
  el flujo existente. Usa `workbook.getComments/addComment` y `Comment.setContent`
  para leer, crear y actualizar comentarios por celda; no cambia valores,
  fórmulas o estilos. El flujo debe devolver el resultado síncrono de Run script.
- La celda de novedad contiene exclusivamente su categoría. El motivo y periodo
  se anotan en comentario, con UUID separado del texto visible. Si un primer
  bloque del día tiene fórmula, se busca otro bloque existente sin fórmula; si
  no hay destino seguro, se registra un error específico.
- La nota de asistencia no repite el primer tramo que ya queda en proyecto,
  ingreso y salida. Guarda tramos posteriores, traslados y observaciones de
  entrada/salida; los traslados usan la muestra morada `#7030A0`.
- El Centro muestra código seguro y operación Graph, además de una guía para
  conflictos de fila/celda. La guía solo orienta y abre el libro: no fuerza un
  destino ni permite reintentar un conflicto sin resolución segura. Las visitas
  continúan por su reclamación normal; el retry individual no las simula.
- La configuración local no contiene `MS_POWER_AUTOMATE_COMMENTS_URL` ni
  `MS_POWER_AUTOMATE_COMMENTS_SCOPE`. No se cambió el secreto remoto. El Office
  Script tampoco se instaló en el flujo ni se verificó una ejecución real; las
  escrituras de comentarios quedan bloqueadas hasta que el flujo HTTP existente
  devuelva la lectura verificada y el token delegado tenga consentimiento.
- Validación de código: `deno check` pasó para el entrypoint y todos los tests
  TypeScript excepto el caso interactivo `microsoft_graph_live_test.ts`. Las
  suites standalone secuenciales pasaron 69 pruebas: entrypoint 1, asistencia
  7, comentarios 4, Graph Excel 12, MSAL 14, novedades 13 y Worker 18. El caso
  interactivo no se ejecutó como test porque requiere credenciales OAuth y
  acceso a SharePoint. `python -m unittest tests.test_planilla` pasó 14 pruebas.
  No hubo escrituras en Excel/Supabase, reintentos, despliegues ni cambios al
  Cron en esta fase.

## Registro histórico previo al despliegue — 2-dic-2026

Esta sección conserva el estado observado antes de guardar los secretos y
desplegar la versión 24; la sección «Estado actualizado del despliegue» al final
de este documento contiene el estado vigente.

El Worker acepta el encabezado de autorización usado por el Cron existente
(JWT `service_role` de Vault) o el token dedicado, comparando valores exactos.
Esto corrige el desajuste donde Cron enviaba el JWT de servicio mientras el
Worker solo aceptaba `SHEETS_WORKER_AUTH_TOKEN`; el Cron no se modificó. Se
agregó una prueba para la llamada del Cron. También se corrigió la llamada a
`crypto.randomUUID()` para evitar perder el receptor `crypto` en Deno.

`deno check` pasó para todos los TypeScript del Worker Microsoft, sus pruebas y
el entrypoint. Pasaron las 7 pruebas del Worker Microsoft y las 45 pruebas
simuladas anteriores de Graph, proyección, MSAL y Open XML (52 en total). Una
ejecución inicial sin indicar el `deno.json` local falló al resolver imports;
con `--config supabase/functions/sheets-worker/deno.json` pasó correctamente.
El modo `deno test` continúa sin ser fiable en esta versión de Deno para Windows,
por lo que se ejecutó el harness standalone existente.

La caché MSAL se autorizó para guardarse como secreto cifrado, y se generó una
clave local aleatoria en `.env` (ignorado por `.gitignore`). En esta continuación
el usuario completó Authorization Code + PKCE: el listener localhost recibió el
retorno y MSAL guardó una única fila cifrada (`v1.*`) en
`ms_graph_auth_cache`. Después `connectConfiguredExcel` renovó el token en
silencio, resolvió el mismo driveItem original y leyó las hojas `2026` y `2027`
por Microsoft Graph. No hubo escritura al libro.

El autenticador acepta `--no-open-browser` para imprimir el enlace temporal sin
abrir Chrome; el cambio de mensajes/argumento pasó `deno check`.

Faltan los secretos de ejecución de Edge Function: `MS_GRAPH_TENANT_ID`,
`MS_GRAPH_CLIENT_ID`, `MS_GRAPH_SHARE_URL` y `MS_GRAPH_TOKEN_ENCRYPTION_KEY`.
El valor cifrador existe solo en el `.env` local y no se copió al Dashboard.
La interacción posterior con el Bloc de notas fue bloqueada por la herramienta
porque detectó entrada activa del usuario y prohibió leer ese contenido; no se
usó otra vía para exponer la clave. El Worker remoto permanece sin cambios en
versión 21, y el Cron sigue llamando esa versión Google; no se desplegó la ruta
Microsoft.

La verificación remota confirmó que `sheets-worker-every-minute` sigue activo
cada minuto y llama a `worker_private.invoke_sheets_worker()`, que envía el JWT
`service_role` guardado en Vault. No se cambió el Cron ni se desplegó la función.
La función remota aún es versión 21 y su fuente desplegada usa Google Sheets.
No se cambió la ruta activa remota por falta de la caché MSAL persistida y la
configuración secreta Microsoft; reemplazarla antes dejaría al Cron sin acceso
al libro.

Pendiente antes de declarar la migración funcional: retirar de forma revisada
el código/helper Google remanente de `index.ts` y migrar `index_test.ts`;
configurar la caché OAuth cifrada y los secretos únicamente en un Supabase de
pruebas; autenticar el Worker sin guardar credenciales en el chat; realizar una
prueba real de lectura/escritura idempotente y lectura posterior en el libro
original; probar el flujo Outbox real en un entorno Supabase aislado; y cubrir
2027 más allá del 3 de enero. No se desplegó nada ni hubo escrituras remotas en
esta continuación.

## Estado actualizado del despliegue — 2-dic-2026

La lectura Graph de la plantilla original quedó autenticada con la caché MSAL
cifrada persistida en `public.ms_graph_auth_cache` (una fila; `updated_at`
2026-12-02 15:33:04 UTC). La lectura silenciosa posterior identificó el
driveItem original y las hojas disponibles; no hubo escritura a Excel.

Se guardaron en los secretos de `sheets-worker` los valores
`MS_GRAPH_TENANT_ID`, `MS_GRAPH_CLIENT_ID`, `MS_GRAPH_SHARE_URL`,
`MS_GRAPH_TOKEN_ENCRYPTION_KEY` y `MS_GRAPH_TEST_ONLY=true`. No se registran sus
valores aquí. Se desplegó `sheets-worker` versión 24 con `verify_jwt=true` y
runtime Deno; el Cron existente `sheets-worker-every-minute` permanece activo
cada minuto y llama `worker_private.invoke_sheets_worker()`.

El modo temporal `MS_GRAPH_TEST_ONLY` omite los barridos de leases, no reclama
visitas ni novedades y solo considera asistencias cuyo payload contiene
`PRUEBA`; la selección candidateada se limita a 100 filas y la reclamación
sigue pasando por los RPC de lease existentes. Se añadió una prueba simulada
que comprueba este aislamiento; las 8 pruebas del Worker pasan. También pasan
`deno check` del Worker y su suite. El primer `deno check` usó una caché Deno sin
permisos de escritura; se repitió con `.deno-cache` del proyecto y pasó.

La ejecución real del Cron alcanzó la versión 24, pero no procesó nada. La
consulta de `list_sheets_outbox_candidates` falla en PostgreSQL con SQLSTATE
`42P01`: `public.sheets_sync_control` no existe. El catálogo confirma que
también faltan `public.sheets_sync_partitions`,
`public.sheets_novedades_outbox` y `public.sheets_visitas_outbox`, aunque los
RPC instalados y la lógica existente dependen de ellas. En consecuencia, el
Worker devolvió 500, no reclamó operaciones y no escribió en Excel. El modo de
prueba sí omitió los barridos, por lo que no hubo recuperación artificial de
leases.

La rama/proyecto aparece en Supabase como `main PRODUCTION` (y los logs usan
`env=prod`); el usuario confirmó que este proyecto se puede tratar como entorno
de pruebas.

### Continuación y reparación — 2-dic-2026

Se creó y aplicó `supabase/migrations/202612020001_restore_microsoft_worker_outbox_schema.sql`.
La migración restaura las cinco tablas ausentes usadas por los RPC, activa RLS,
limita el acceso a `service_role` y actualiza el disparador de novedades para
que los cambios serializados generen eventos. No altera filas existentes de
Outbox ni crea leases para eventos antiguos en `enviando`.

Verificación real: las cinco tablas existen; `list_sheets_outbox_candidates`
ya ejecuta sin SQLSTATE 42P01; el Cron llamó la versión 24 del Worker y la
invocación de 16:14 UTC devolvió HTTP 200, frente a 500 antes de la migración.
Aún no hay candidatos porque los eventos pendientes históricos carecen de fila
en `sheets_sync_control`. La operación
`f097b460-5701-47a6-af8e-748bda2c4fe5` (asistencia 268, trabajador 17, fecha
2027-01-01) queda fuera de cualquier recuperación automática hasta comprobar
su celda E10, según la instrucción previa del usuario. Los UUID protegidos
siguen excluidos.

`deno check` pasó para el entrypoint y los módulos Microsoft. El intento actual
de `deno test` no llegó a ejecutar aserciones: Deno 2.9.8 falló al abrir el pipe
del test runner de Windows (`Acceso denegado`). Las pruebas simuladas habían
pasado antes en esta sesión de trabajo (8 casos); esta ejecución no sustituye
esa evidencia.

El Worker sigue en modo temporal `MS_GRAPH_TEST_ONLY=true`; aún no procesó ni
escribió ningún evento en Excel. El código de Google sigue presente como
respaldo y no es usado por el entrypoint Microsoft. La migración funcional no
se considera terminada hasta reconciliar los pendientes, comprobar E10 para la
operación indicada y verificar escritura/lectura real de regreso en Excel.

## Continuación de diagnóstico — 2-dic-2026, 17:05 UTC

La fecha `p_not_before` del RPC `sweep_sheets_sync_expired_reservations` es el corte de creación del Outbox (`2026-11-27T22:12:29Z`), no la hora actual. La llamada de diagnóstico con la hora actual devolvió `0`; la llamada correcta con el corte y `p_limit=1` devolvió `1` y recuperó la reserva preenvío más antigua sin request deadline. El Cron la reclamó de nuevo (intento 2). Una invocación real del endpoint devolvió HTTP 500 `worker_failure`; en la última lectura la operación seguía `reservada`/`enviando`, con lease vencido, `request_deadline` nulo y sin error de control. No alcanzó la fase de escritura de Excel.

La consulta de las reservas vencidas encontró cuatro eventos post-corte en esa condición. Las fechas de esos registros (2026-11-27 y 2027-01-02) no están presentes en los bloques del libro: la hoja 2026 verificada solo cubre 2026-11-04 a 2026-11-06 en el segmento leído y la hoja 2027 verificada solo 2027-01-05 a 2027-01-07. No se deben proyectar esos eventos ni asignarles otra fila/día. Por tanto, esta ejecución no demuestra una escritura real en Excel.

Causa funcional nueva: `MS_GRAPH_TEST_ONLY=true` omitía el barrido de leases de asistencia, dejando reservas preenvío sin recuperación automática. El Worker local ahora ejecuta ese barrido limitado al corte y a las condiciones estrictas del RPC; el barrido de novedades/visitas sigue excluido en test-only. El modo test-only también devuelve un código de diagnóstico acotado (80 caracteres) en respuestas 500, sin hacerlo en modo normal. La suite simulada ahora espera esa recuperación segura.

Se añadió `supabase/migrations/202612020003_seed_new_attendance_sync_control.sql`. El trigger propuesto crea control para un nuevo evento de asistencia solo cuando resuelve exactamente un `registros_asistencia` por su UUID de entrada/salida, deriva trabajador y día de ese registro, y aborta la transacción ante asociación ambigua o ausente. El archivo está preparado localmente pero no está aplicado al proyecto remoto.

Verificación local de este cambio: `deno check` del Worker y su suite pasó. `deno test` volvió a fallar antes de ejecutar aserciones por el panic de Deno 2.9.8 en el pipe de Windows; ejecutar el propio archivo de suite por su runner secuencial existente sí aprobó los 8 casos. No se desactivaron pruebas.

El endpoint desplegado aún devuelve un 500 sin detalle, así que la causa técnica concreta de ese fallo remoto sigue pendiente de observar con el diagnóstico test-only desplegado. El Worker remoto no fue desplegado de nuevo; la migración 003 no fue aplicada. No se realizó ninguna escritura de Excel en este paso.

## Preparación de autorización — 2-dic-2026

El `SUPABASE_URL` local resuelve exactamente al proyecto `zgburatrkttksnhynpid`. El Data API responde que solo expone `public` y `graphql_public`; `supabase_migrations.schema_migrations` no está accesible por REST y no existe `public.schema_migrations`. Por tanto, la aplicación o no aplicación de la migración 003 todavía requiere una consulta SQL de solo lectura en el Dashboard.

La migración 003 fue revisada y endurecida localmente: deriva persona y día del registro fuente enlazado por UUID; requiere exactamente una fila fuente; ante un UUID de control ya existente, verifica que trabajador, día y tipo coincidan y no modifica su estado; una asociación conflictiva aborta la transacción. La función trigger no es `SECURITY DEFINER`, fija `search_path` y revoca ejecución directa a `PUBLIC`, `anon` y `authenticated`. Sigue sin aplicarse remotamente.

No hay herramientas Supabase MCP disponibles en este chat y el inventario de navegador informa `Local browser access is unavailable for this chat`. No se consultaron logs ni se aplicó/deployó nada en este turno. Se necesita el resultado del SQL de estado de migración/leases y el mensaje del log de la última invocación 500 antes de avanzar.

Adjunto recibido: `Supabase Snippet Untitled query.csv`. Confirma cuatro asistencias con control `reservada` y Outbox `enviando`: `54e1b6e6-3028-4f2c-b207-0238e45eb83e` y `f765a658-00a2-4ac0-86ec-19e2531ca5b6` en intento 2; `d7ff1a76-9be8-4799-8a0d-20b8f87432db` y `33e9b34e-85a2-41a9-a432-742d1e9ec92e` en intento 1. Los cuatro muestran `request_deadline = NULL` y `ultimo_error = NULL`. No hay evidencia de envío a Graph en esas reclamaciones; a la hora de esta lectura sus leases ya vencieron. El CSV no incluye el resultado del historial de migraciones ni el log del 500, así que esos dos datos siguen pendientes.

## Estado vigente — 3-dic-2026

### Línea base comprobada

- Proyecto accesible: `zgburatrkttksnhynpid`, estado `ACTIVE_HEALTHY`, Postgres 17.6.1. La instrucción maestra trae `zgbburatrkttksnhynpid` (una `b` adicional); no hay evidencia de que sea el proyecto conectado. El panel muestra `main / PRODUCTION` y logs `env=prod`, aunque la usuaria confirmó el uso de pruebas. Se conserva documentada esta discrepancia.
- `sheets-worker` está activo en versión 33, `verify_jwt=true`; el entrypoint sirve `createMicrosoftSheetsWorker`. El despliegue incluye módulos Microsoft y `deno.json` con MSAL Node 7.2.3 y fflate 0.8.3. `index.ts` todavía contiene helpers Google, pero están fuera del flujo activo y no se eliminarán antes de validar E2E Microsoft.
- `sheets-worker-every-minute` está activo cada minuto y llama `worker_private.invoke_sheets_worker()`.
- Las respuestas reales recientes de `net._http_response` son HTTP 200 con `status=idle`, `processed=0`, `test_only=true` y `explicit_test_operation_allowlist_required`. Esto demuestra invocación del Cron, no procesamiento.
- El modo efectivo de prueba queda demostrado por esa respuesta: `MS_GRAPH_TEST_ONLY=true`. No se consultaron ni expusieron valores de secretos.
- Migraciones remotas presentes: `20261202162637` y `20261202201833`; `202612020003` no aparece registrada. Existen `sheets_sync_conflicts` y `sheets_sync_control`; no existe `sheets_request_attestations`. Los triggers `sheets_attendance_seed_sync_control` y `sheets_outbox_seed_control` coexisten en `act06_sheets_outbox`. La comparación completa de sus cuerpos sigue pendiente.

### Eventos y libro

- Conteo actual: Outbox `enviando=4`, `pendiente=12`, `sincronizado=34`; controles `reservada=5`, `pendiente=3`, `cuarentena=1`.
- Los cuatro Outbox `pendiente/enviando` cuyo payload contiene `PRUEBA` son tres UUID protegidos y `50565ca7-0f05-48ba-a642-422e97cb653c`. Los protegidos permanecen excluidos. `50565...` continúa en cuarentena lógica con `MS_GRAPH_AMBIGUOUS_WRITE_UNRESOLVED`; no se reintentó ni alteró.
- La inspección Graph de solo lectura anterior confirmó el libro original, hoja `2026`, fila 10, bloque `G10:I10` vacío y sin fórmulas para `50565...`. Esto no autoriza repetir la escritura.
- Los eventos históricos `aa0a8f1c-38e9-4322-98fc-fca48765199e` y `c89ac04c-8f9e-427b-9f26-ca3678b84fef` figuran sincronizados sin control, aunque `2027!K8:M8` se observó vacío. No se reabrieron. La hoja `2027` observada solo muestra calendario hasta el 3-ene-2027; no se ha verificado año completo.
- La plantilla tiene dos leyendas `Traslado`; la muestra morada se confirmó en `2026!A31` y la azul está aparte. La proyección apunta a la muestra morada; no se modificó el formato del libro.

### Pruebas locales y pendientes

- El Worker añade diagnóstico de inspección por etapa, sanitizado para no registrar tokens/cuerpos, e incluye encabezados de calendario/columnas en lecturas de inspección.
- Pasó `deno check --cached-only --config supabase/functions/sheets-worker/deno.json` para todos los módulos TypeScript. Las suites secuenciales pasaron 72 pruebas: index 14, asistencia 5, notas Graph 3, Graph Excel 11, MSAL/caché 14, novedades 7, Open XML 6 y Worker 12.
- La prueba interactiva `microsoft_graph_live_test.ts` se detuvo antes de autenticarse por falta local de `MS_GRAPH_TENANT_ID`, informando `writeAttempted=false`. No hubo escritura. No equivale a una prueba real.
- La automatización de notas por Open XML usa carga condicional por eTag y lectura posterior; los casos simulados cubren idempotencia y conflictos, pero no prueban una nota real en el libro. Power Automate/Office Scripts tampoco está validado en una conexión desatendida.
- No se creó una nueva operación de prueba ni hubo escritura Excel en esta fase. La migración E2E no está demostrada. Faltan la operación de prueba nueva con proyección/lectura/conciliación automática, anotación real, renovación MSAL comprobada, calendario anual 2027 y retirada segura de Google tras aprobar E2E.

## Revisión y trazabilidad desplegada — 3-dic-2026

### Estado remoto comprobado en esta revisión

- El proyecto consultado es `zgburatrkttksnhynpid`, `ACTIVE_HEALTHY`, PostgreSQL 17.6.1. El panel se ha visto con la etiqueta `main / PRODUCTION`; la propietaria confirma que el recurso es de pruebas. La discrepancia queda registrada y no se interpreta como autorización de puesta en marcha.
- `sheets-worker` se actualizó a la versión 38, sigue `ACTIVE` y conserva `verify_jwt=true`. Se desplegó solo instrumentación de etapas; no se cambió el alcance de candidatos ni se procesó un evento durante el despliegue.
- El Cron `sheets-worker-every-minute` sigue activo cada minuto. Sus respuestas recientes son HTTP 200 con `status=idle`, `processed=0`, `test_only=true`. Confirma ejecución del endpoint, no entrega de eventos a Excel.
- El libro original de SharePoint se leyó mediante Graph. En la inspección dirigida de `50565ca7-0f05-48ba-a642-422e97cb653c`, la hoja `2026`, fila 10, bloque `G10:I10` está vacío y sin fórmulas; la inspección no escribió ni reclamó el evento.
- La lectura de `2027-01-02` resolvió la hoja `2027`, fila 7, rango usado `A1:O32` y tres segmentos Supabase para ese trabajador/día. La búsqueda de `2027-12-15` no encontró bloque de calendario. La hoja observada llega solo a los primeros días de enero; no hay cobertura anual completa.
- Colas actuales: asistencia `sincronizado=34`, `pendiente=12`, `enviando=6`; novedades `conflicto=3`; visitas `pendiente=3`. Tres eventos de asistencia están en cuarentena con `MS_GRAPH_AMBIGUOUS_WRITE_UNRESOLVED`; conservan `previous_hash`/`desired_hash`/`projection_hash`, no tienen `cell_hash` ni attestación de terminación. Los otros tres `enviando` son los UUID protegidos y continúan excluidos. No se reintentó ni cambió ningún estado.
- `sheets_request_attestations` no existe. `complete_sheets_sync_event` requiere attestación cuando el control está en cuarentena; por ello no existe hoy un procedimiento seguro de cierre de esos leases vencidos mediante la función normal. El evento 50565 no se debe repetir, y su celda está vacía. Los otros dos eventos ambiguos tuvieron lecturas anteriores con valores presentes, pero sin hash de celda y attestación persistida; su cierre también requiere conciliación formal antes de una RPC de confirmación.
- `MS_GRAPH_TEST_ONLY=true` queda confirmado por las respuestas del endpoint. En este modo el Worker no reclama visitas ni novedades y omite el barrido de sus leases. Un Cron 200/idle, por tanto, no prueba esos recorridos ni recupera ese tipo de pendientes.
- El historial remoto incluye `20261202162637`, `20261202201833` y `20261203134216`; el número local `202612020003` no figura en `schema_migrations`. Los objetos del trigger estricto sí existen en la base. El registro de migraciones y el nombre/versión local no están alineados y deben normalizarse sin volver a aplicar el DDL a ciegas. Los dos triggers de asistencia coexisten; el segundo es redundante para asistencia, pero puede tener comportamiento adicional para visitas y no se elimina hasta comprobar cada rama.
- Las tablas `worker_private.sheets_worker_lock` y `worker_private.sheets_worker_schedule` aparecieron sin RLS habilitado en la advertencia del proyecto. Al estar en un esquema privado no se comprobó exposición por API; requiere revisión de permisos, no un `ENABLE RLS` automático que pueda romper funciones `SECURITY DEFINER`.

### Corrección de observabilidad

- `microsoft_graph_worker.ts` ahora registra etapas sanitizadas por operación: reclamación, validación del origen, inicio de escritura Graph, lectura verificada, confirmación de Supabase, conciliación y cuarentena/conflicto. No registra valores de celdas, identidad laboral, tokens ni contenido del libro.
- `microsoft_graph_worker_test.ts` comprueba los hitos normales y el diagnóstico acotado en una escritura ambigua.
- Verificación local en Deno 2.9.8: `deno check` sobre los 22 TypeScript pasó; las suites existentes ejecutadas con su runner secuencial de Windows pasaron 74 pruebas (14, 6, 3, 11, 14, 7, 6 y 13). `deno test` estándar sigue fallando antes de aserciones por un panic del canal de pruebas nombrado de Deno en Windows (error 5); no se desactivaron pruebas.
- El cambio se desplegó al entorno de pruebas como versión 38. Aún no se ha generado un evento nuevo ni se ha vuelto a escribir Excel; la versión 38 solo permite observar mejor la siguiente ejecución autorizada.

### Bloqueos pendientes para E2E

- No se encontró una fila de trabajador marcada como sintética en Supabase; las asociaciones existentes del libro corresponden a personas ya registradas. Antes de una nueva escritura de asistencia se debe establecer una identidad sintética y una fila vacía exacta, o documentar que se usará una asociación existente de prueba.
- La estructura actual de 2027 no contiene los doce meses. No se amplía ni se agregan bloques en la plantilla sin una decisión explícita sobre cómo completar el calendario respetando su formato.
- No existe una prueba real de nota creada y leída de vuelta en el libro. La implementación local Open XML modifica el paquete completo con eTag condicional; conserva celdas y fórmulas según pruebas simuladas, pero falta validación real de relaciones, estilos y concurrencia. Graph para crear comentarios solo ofrece el endpoint beta documentado, que Microsoft no soporta para producción. Office Scripts/Power Automate requiere licencia empresarial y un flujo/conexión de SharePoint que no se han verificado en el tenant.
- El código Python `planilla/sheets_worker.py`, `google_sheets_api.py`, `google_sheets_projection.py`, `google-auth` y helpers Google dentro de `index.ts` siguen en el repositorio. El entrypoint desplegado usa Microsoft, pero Google no se retira hasta aprobar una prueba E2E completa.
- No se validó una renovación real de MSAL después de expiración. La caché cifrada tiene una fila vigente y Graph pudo leer la plantilla; eso no demuestra la renovación silenciosa desatendida.

## Continuación de la prueba de escritura — 3-dic-2026

### Evidencia real de asistencia

- El Worker desplegado en modo de pruebas procesó mediante Cron la entrada ficticia `10d67659-0f0f-4db0-adc6-a467476723dc` y la salida `cb8be587-3724-4278-b8dd-a18626fd011a`, ambas asociadas al registro fuente 291 y a la fila 7 de `2026`. El Outbox terminó `sincronizado`, el control `verificada`, con un intento cada una. Graph leyó de vuelta `2026!K7:M7`: proyecto `PRUEBA Microsoft Graph E2E PRUEBA-MG-20261203`, entrada `0.448611111111111`, salida `0.45625`; `2026!O7:Q7` permaneció vacío y sin fórmulas. Una invocación posterior del Cron informó `idle`; el conteo no mostró duplicados.
- El segundo tramo, registro fuente 292, operación de entrada `8c3dca1d-c875-42d3-a204-7683cc2a1c51`, llegó a Graph después de que el primer tramo ya estuviera en Excel. La actualización de anotación del mismo libro terminó HTTP 423 durante el upload de paquete; Outbox quedó `enviando`, control `conflicto`, sin `cell_hash` ni attestación terminal. No se repitió ni se reabrió esa operación. No se conserva la respuesta JSON del endpoint preautenticado, así que no se afirma si el bloqueo puntual fue coautoría u otra condición del archivo.
- El código de upload no retenía el `error.code` sanitizado del servicio de carga y el Worker trataba 423 como conflicto terminal. Se corrigió localmente: preserva el código Graph sin cuerpo sensible y difiere un 423 con backoff exponencial hasta 15 minutos, liberando el lease en cada intento; no abandona el evento por un límite de intentos. Cada reclamación nueva vuelve a leer la proyección antes de escribir. Los errores transitorios de visita usan el RPC normal de reintento. La corrección todavía no está desplegada ni aplicada a la operación 292.

### Verificación local de la corrección

- `deno check` pasó para los módulos TypeScript Microsoft y el entrypoint.
- Las suites existentes pasaron 79 pruebas en modo standalone para Windows: index 14, asistencia 7, notas Graph 5, Graph Excel 11, MSAL/caché 14, novedades 7, Open XML 6 y Worker 15. La regresión del 423 usa un intento ya elevado y comprueba que se libera el lease para continuar el reintento y que el evento no se marca como conflicto terminal; otra prueba valida que el código HTTP no ambiguo no se confunda con una escritura incierta.
- La ejecución de `deno test` no se volvió a usar: el runner estándar ya había fallado antes de ejecutar casos por el pipe de Windows. La verificación anterior no es una prueba de SharePoint.

### Pendiente operativo

El despliegue y las lecturas remotas requeridas para revisar el upload 423 están pausados por el control automático de aprobación de herramientas: la consulta remota solicitada no se ejecutó. No se intentó otra ruta de acceso. La nota del segundo tramo no tiene lectura posterior demostrada. Los UUID protegidos no se modificaron. No se modificó Google, el Cron ni los estados remotos en esta continuación.

## Continuación: envío dirigido tras guardar asistencia — 3-dic-2026

- `app.py` ahora solicita al Edge Function `sheets-worker` procesar únicamente el `operacion_id` que acaba de confirmar el RPC de entrada/salida. El Worker local limita ese modo a `entrada` y `salida`, reclama el UUID exacto con el RPC normal y no ejecuta barridos en esta ruta.
- La app conserva el éxito de Supabase si el Worker responde pendiente, ocupado, no reclamable o no disponible; el Cron sigue siendo el recuperador del servidor. Solo reporta `excel_sync.status=verified` si el Worker responde `completed`, el UUID coincide y declara una operación procesada después de su lectura Graph de regreso.
- `static/js/asistencia.js` y `static/service-worker.js` muestran por separado el estado Supabase y la verificación Excel. La cola no presenta como entregado a Excel un evento cuyo Worker no lo haya confirmado.
- El cambio permite sincronización dirigida para nuevas asistencias cuando la función desplegada está en modo real. No cambia secretos ni configuración remota. El modo remoto comprobado previamente `MS_GRAPH_TEST_ONLY=true` rechaza el procesamiento real; hasta que el entorno autorizado permita cambiarlo y desplegar el Worker, este código local no habilita una escritura real. Las visitas y novedades siguen dependiendo de la cola programada, porque su reclamación dirigida requiere RPC propio y no se simula aquí.
- No se crearon eventos ni datos ficticios y no se reintentó la operación ambigua 292. La inspección, despliegue y lectura remotos permanecen pendientes del acceso Supabase permitido por la plataforma; no se usó una ruta alternativa.

## Estado local de cierre — 3-dic-2026

- `index.ts` es un entrypoint mínimo que sirve `createMicrosoftSheetsWorker`; no contiene un cliente Google ni una ruta de escritura Google.
- Se retiraron los componentes exclusivos del Worker Python de Google (`planilla/google_sheets_api.py`, `planilla/google_sheets_projection.py`, `planilla/sheets_worker.py` y `planilla/sheets_worker_service.py`), sus dos pruebas exclusivas y los dos scripts de diagnóstico Google bajo `work/`. Se quitó `google-auth`, sus cuatro variables de `.env` y el JSON local de cuenta de servicio dedicado a Google. Se conservaron respaldos y archivos JSON de resultados históricos.
- La suite Flask, ejecutada solo sobre `tests/`, obtuvo 105 aprobadas y 11 omitidas; dos pruebas fallaron porque ya faltaban `docs/attendance-security.md` y `supabase/migrations/20261127_asistencia_visitas_outbox.sql` en este checkout. Esos archivos no se eliminaron en esta limpieza. La segunda ausencia impide verificar localmente el DDL de salida de visitas y no se inventó una migración sustitutiva.
- `deno check` no terminó porque no pudo descargar `@azure/msal-node` y `fflate` del registro npm (conexión rechazada). `deno test` también reproduce el panic conocido del canal de pruebas de Deno 2.9.8 en Windows, antes de ejecutar aserciones.
- No se desplegó ni se ejecutó ninguna operación remota en esta continuación. No se validó el Cron remoto, el estado de leases, la identidad MSAL desatendida ni nuevas escrituras/lecturas en Excel. Los resultados E2E históricos anteriores en este documento no equivalen a una validación de la versión local actual.
- Microsoft Graph `/beta` sigue siendo el mecanismo de comentarios en el código local; Microsoft no lo garantiza para producción. Su creación y lectura posterior no se han vuelto a demostrar en el libro durante esta continuación.

## Continuación: notas, visitas y vacaciones — 3-dic-2026

Esta sección supersede los estados locales anteriores de comentarios Graph `/beta`.

- El Worker local usa notas clásicas de Excel dentro del paquete Open XML del libro. Descarga el XLSX mediante Graph v1.0, conserva las partes ajenas, agrega un bloque administrado por UUID, carga el libro con control de eTag y descarga una copia nueva para comprobar la nota en la celda exacta. No usa el endpoint Graph `/beta` ni requiere Power Automate.
- Cada operación de Outbox de visita y asistencia sigue asociada al bloque/celda resuelto por nombre, cargo y fecha. Las notas administradas se actualizan de forma idempotente; se rechaza una nota ajena o un bloque duplicado/ambiguo. La reconciliación de carga incierta es de solo lectura.
- Las novedades de vacaciones buscan la leyenda única `Vacaciones` en la columna A de la hoja anual, leen su relleno real y copian exclusivamente ese relleno a cada casilla de fecha afectada. No se codifica un color. Si la leyenda, el trabajador, la fecha, la hoja o el estilo son ambiguos, la operación falla cerrada. Los demás tipos de novedad reciben una nota, sin color genérico.
- El trigger vigente genera un evento Outbox por cada día del periodo. Por ello, una operación diaria de vacaciones debe proyectar solo su propio `fecha_local`; expandir el periodo desde cada operación duplicaría las anotaciones. La proyección local ahora prioriza esa fecha diaria y conserva la expansión del periodo únicamente cuando llega una operación agregada sin `fecha_local`.
- La inspección visual de la plantilla abierta ubicó `Vacaciones` en `2026!A24` y mostró un relleno turquesa. No se leyó el valor hexadecimal por Graph ni se escribieron celdas en SharePoint en esta continuación.
- `deno check` pasó para los ocho módulos Microsoft principales con las dependencias del `deno.json`. Las suites existentes ejecutadas como fallback standalone en Windows pasaron: entrypoint 1, asistencia 7, notas administradas 3, cliente Graph 12, novedades 11, Open XML 6 y Worker 16. El test de vacaciones cubre rango inclusivo, color obtenido de leyenda, nota en cada fecha, readback, reconciliación sin escritura y operación diaria sin duplicación.
- Estas son verificaciones locales, no una prueba real de creación/readback de nota en SharePoint. La carga completa del XLSX sobre el libro abierto y la convivencia con coautoría siguen pendientes de una prueba remota.
- En el dashboard, la Edge Function desplegada seguía mostrando la implementación anterior cuando se revisó este turno; todavía no se desplegaron estas modificaciones. No se cambió Supabase, el Cron ni Excel, y no se reclamó ni reintentó ningún evento ambiguo.

## Estado local para validación final — 7-dic-2026

Esta sección sustituye las descripciones operativas anteriores que indicaban que el Worker modificaba el paquete XLSX para guardar notas. Esa ruta se deshabilitó en el código local; no debe volver a usarse.

- Las notas/comentarios usan el contrato existente de Power Automate y Office Scripts: `sheetName`, `cellAddress`, `operationId`, `content`. El script de referencia es `Asistencia2RR_Comentarios.office.txt`. Actualiza un bloque administrado por UUID dentro del comentario, conserva el texto ajeno, y lee de vuelta el comentario antes de responder.
- El Worker exige respuesta HTTP síncrona 200 con destino, UUID, contenido leído y marca de escritura coincidentes. `content: ""` sirve solo para reconciliar/leer. Un 202 no cuenta como confirmación.
- Antes de escribir valores o formatos para asistencia, tramos, visitas o novedades, el Worker ejecuta el preflight del flujo. Si falta la URL o el token delegado, se detiene antes de modificar las celdas. `MS_POWER_AUTOMATE_COMMENTS_URL` no está configurada en el `.env` local comprobado; el script tampoco se ha instalado/verificado en el flujo remoto. Por ello no se hizo una prueba real de comentarios.
- La novedad proyecta solo la categoría en la celda visible; motivo, periodo y trazabilidad quedan en el comentario. La idempotencia usa el `operationId` y la confirmación/hash del control, no el texto visible. Las fórmulas permanecen protegidas: se busca otro bloque de la misma hoja/fecha que no tenga fórmula; si no hay destino válido, se registra el conflicto para resolución guiada, sin sobrescribir la fórmula.
- Las observaciones, tramos posteriores y traslados se incluyen en el comentario administrado. Los tramos adicionales usan el relleno exacto `#7030A0`, obtenido/comparado contra la leyenda; la hoja anual se selecciona a partir de la fecha. Las visitas siguen su proyección y usan el mismo escritor de comentarios.
- El Centro presenta código/mensaje y operación Graph/Power Automate, identifica bloqueo 423 de contenido XLSX, conflictos de fórmula y destinos no seguros, y guía al administrador para corregirlos. No se habilitó reintento indiscriminado ni se reintentaron operaciones remotas.
- `deno check --config supabase/functions/sheets-worker/deno.json` pasó para el entrypoint y las suites afectadas. Los callbacks de las suites TypeScript existentes ejecutados con runner en proceso pasaron 71/71. `python -m unittest tests.test_planilla` pasó 14/14. El comando nativo `deno test` cae en Deno 2.9.8 sobre Windows por un panic interno de named pipe antes de ejecutar casos; por eso no se contabiliza como prueba superada.
- No se desplegó la Edge Function, no se modificaron tablas/secretos/Cron, no se escribió Excel y no se reintentaron eventos. Los seis conflictos de fórmula y el conflicto sin clasificar requieren inspección de lectura del libro/operación concreta para conciliar sus destinos; los nuevos controles evitan que un reintento los sobrescriba.

Lectura de Supabase del 7-dic-2026: `sheets_novedades_outbox` muestra seis operaciones con `MS_GRAPH_NOVELTY_CELL_FORMULA_CONFLICT` (tipos incapacidad, vacaciones, permiso e inasistencia injustificada) y una con `UNCLASSIFIED_WORKER_ERROR`. `sheets_sync_conflicts` registra además una `MS_GRAPH_WORKER_ROW_NOT_UNIQUE`. No se cambiaron sus estados ni se inició ningún reintento. La ruta segura de selección de casilla libre ya está en el código para una operación que el RPC vuelva a reclamar; estos estados terminales existentes aún requieren conciliación/resolución del Centro antes de hacerse reclamables.

Para permitir la validación E2E pendiente, el administrador debe instalar/actualizar el script en el flujo existente, configurar su acción HTTP `Response` para devolver directamente el objeto del script (estado 200) y guardar la URL del trigger como secreto `MS_POWER_AUTOMATE_COMMENTS_URL` en Supabase. La autorización delegada silenciosa debe incluir el recurso de Power Automate configurado por `MS_POWER_AUTOMATE_COMMENTS_SCOPE` (por defecto `https://service.flow.microsoft.com/Flows.Read.All`). No se debe pegar la URL/token en el chat.
