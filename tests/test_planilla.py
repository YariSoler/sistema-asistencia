import os
import sys
import unittest
from datetime import date
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
os.environ["SUPABASE_URL"] = "http://127.0.0.1:54321"
os.environ["SUPABASE_KEY"] = "test-anon-key"
os.environ["SUPABASE_SERVICE_ROLE_KEY"] = "test-service-role-key"
os.environ["FLASK_SECRET_KEY"] = "test-flask-secret"

import app as asistencia_app  # noqa: E402
import planilla as planilla_module  # noqa: E402


class PlanillaAdminTests(unittest.TestCase):
    def setUp(self):
        asistencia_app.app.config.update(TESTING=True)
        self.client = asistencia_app.app.test_client()

    def set_user(self, user_id="00000000-0000-0000-0000-000000000001"):
        with self.client.session_transaction() as user_session:
            user_session["usuario_id"] = user_id
            user_session["_csrf_token"] = "planilla-test-csrf"
            user_session["correo"] = "admin@example.invalid"

    def admin_profile(self):
        return [{"id": 1, "perfil": "administrador", "estado": "activo"}]

    def test_admin_page_links_to_original_sharepoint_workbook(self):
        self.set_user()
        with patch.object(asistencia_app, "consultar_perfil", return_value=self.admin_profile()):
            response = self.client.get("/admin/planilla")
        self.assertEqual(response.status_code, 200)
        self.assertIn(b"Abrir y editar planilla original en Excel 365", response.data)
        self.assertIn(b"industrias2rr-my.sharepoint.com", response.data)
        self.assertIn(b"PLANILLA%20ANUAL%20INDUSTRIAS%202RR%20(1).xlsx", response.data)
        self.assertNotIn(b"docs.google.com/spreadsheets", response.data)
        self.assertIn(b"Centro de sincronizaci", response.data)
        self.assertNotIn(b"docs.google.com/spreadsheets", response.data)

    def test_sync_status_uses_live_queue_snapshot_and_does_not_invent_worker_run(self):
        self.set_user()
        with patch.object(asistencia_app, "consultar_perfil", return_value=self.admin_profile()), patch.object(
            planilla_module, "_collect_events", return_value=([], False)
        ):
            response = self.client.get("/api/planilla/sync-status")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["status"], "sin_eventos")
        self.assertTrue(response.get_json()["enabled"])
        self.assertEqual(response.get_json()["destination"], "Microsoft Excel 365 en SharePoint")
        self.assertIsNone(response.get_json()["lastWorkerRunAt"])
        self.assertFalse(response.get_json()["workerRunHistoryAvailable"])
        self.assertIn("no significa que el Worker esté detenido", response.get_json()["workerRunEvidence"])

    def test_worker_run_history_is_presented_in_plain_language_without_codes(self):
        class Query:
            def select(self, *_args): return self
            def order(self, *_args, **_kwargs): return self
            def limit(self, *_args): return self
            def execute(self):
                return type("Result", (), {"data": [{
                    "run_id": "run-1", "started_at": "2026-12-07T15:00:00Z",
                    "finished_at": "2026-12-07T15:00:01Z", "status": "no_events",
                    "source": "cron", "processed_count": 0, "response_status": 200,
                    "result_code": "IDLE",
                }]})()
        class Supabase:
            def table(self, _name): return Query()
        runs, available = planilla_module._recent_worker_runs(Supabase())
        self.assertTrue(available)
        self.assertEqual(runs[0]["resultDetail"], "No había registros listos en la cola.")
        self.assertNotIn("result_code", runs[0])

    def test_worker_run_without_finish_is_shown_as_interrupted(self):
        class Query:
            def select(self, *_args): return self
            def order(self, *_args, **_kwargs): return self
            def limit(self, *_args): return self
            def execute(self):
                return type("Result", (), {"data": [{
                    "run_id": "run-2", "started_at": "2026-12-07T14:00:00Z",
                    "finished_at": None, "status": "running", "processed_count": 0,
                }]})()
        class Supabase:
            def table(self, _name): return Query()
        now = planilla_module.datetime.fromisoformat("2026-12-07T15:00:00+00:00")
        runs, _available = planilla_module._recent_worker_runs(Supabase(), now=now)
        self.assertEqual(runs[0]["status"], "interrupted")
        self.assertIn("timeout o interrupción", runs[0]["resultDetail"])

    def test_queue_events_sharing_a_quarantined_partition_are_blocked(self):
        operation_id = "88888888-8888-4888-8888-888888888888"
        tables = {
            "act06_sheets_outbox": [{
                "operacion_id": operation_id, "tipo": "entrada", "estado": "pendiente",
                "evento": {"trabajador_id": 17, "fecha_entrada": "2026-12-07T08:00:00Z"},
                "intentos": 0, "creado_en": "2026-12-07T08:00:00Z",
            }],
            "sheets_sync_control": [{
                "operacion_id": operation_id, "trabajador_id": 17, "fecha_local": "2026-12-07",
                "tipo": "entrada", "estado_control": "pendiente", "intentos_control": 0,
                "disponible_desde": "2026-12-07T08:00:00Z", "actualizado_en": "2026-12-07T08:00:00Z",
            }],
            "sheets_novedades_outbox": [],
            "sheets_visitas_outbox": [],
            "sheets_sync_partitions": [{
                "operacion_id": "99999999-9999-4999-8999-999999999999", "trabajador_id": 17,
                "fecha_local": "2026-12-07", "estado": "cuarentena",
                "actualizado_en": "2026-12-07T08:05:00Z",
            }],
            "trabajadores": [{"id": 17, "nombre": "Operario prueba", "identificacion": "12345"}],
        }
        class Query:
            def __init__(self, rows): self.rows = rows
            def select(self, *_args): return self
            def order(self, *_args, **_kwargs): return self
            def range(self, *_args): return self
            def in_(self, *_args): return self
            def execute(self): return type("Result", (), {"data": self.rows})()
        class Supabase:
            def table(self, name): return Query(tables.get(name, []))
        events, partial = planilla_module._collect_events(Supabase())
        self.assertFalse(partial)
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["status"], "bloqueado")
        self.assertFalse(events[0]["retryAllowed"])
        self.assertIn("bloquea el mismo bloque", events[0]["excelState"])
        self.assertEqual(planilla_module._sync_counts(events)["bloqueado"], 1)

    def test_sync_center_is_admin_only_without_original_spreadsheet_block(self):
        self.set_user()
        with patch.object(asistencia_app, "consultar_perfil", return_value=self.admin_profile()):
            response = self.client.get("/admin/centro-sincronizacion")
        self.assertEqual(response.status_code, 200)
        self.assertIn(b"Centro de sincronizaci", response.data)
        self.assertIn(b"Worker y el Cron existentes lo env\xc3\xadan autom\xc3\xa1ticamente", response.data)
        self.assertIn(b"Vista previa trimestral", response.data)
        self.assertIn(b"Vista previa anual", response.data)
        self.assertIn(b"Pendientes, cancelados, por comprobar y con error se eliminan", response.data)
        self.assertIn(b"Ejecutar depuraci", response.data)
        self.assertNotIn(b"Intentar recuperar eventos seguros", response.data)
        self.assertNotIn(b"Planilla original", response.data)
        self.assertNotIn(b"Abrir el libro de Excel 365", response.data)
        with patch.object(asistencia_app, "consultar_perfil", return_value=self.admin_profile()):
            spreadsheet_page = self.client.get("/admin/planilla")
        self.assertEqual(spreadsheet_page.status_code, 200)
        self.assertIn(b"industrias2rr-my.sharepoint.com", spreadsheet_page.data)

    def test_coordinator_cannot_open_page_or_sync_status(self):
        self.set_user(user_id="00000000-0000-0000-0000-000000000002")
        coordinator = [{"id": 2, "perfil": "coordinador", "estado": "activo"}]
        with patch.object(asistencia_app, "consultar_perfil", return_value=coordinator):
            page = self.client.get("/admin/planilla")
            status = self.client.get("/api/planilla/sync-status")
        self.assertEqual(page.status_code, 302)
        self.assertEqual(status.status_code, 403)

    def test_sync_status_requires_login(self):
        response = self.client.get("/api/planilla/sync-status")
        self.assertEqual(response.status_code, 401)

    def test_http_200_worker_response_is_not_counted_as_excel_confirmation(self):
        self.set_user()
        event = {"operationId": "11111111-1111-4111-8111-111111111111", "status": "reintentable", "confirmed": False}
        with patch.object(asistencia_app, "consultar_perfil", return_value=self.admin_profile()), patch.object(
            planilla_module, "_collect_events", side_effect=[([event], False), ([event], False)]
        ), patch.object(planilla_module, "_worker_call", return_value=(200, {"status": "completed", "processed": 1})):
            response = self.client.post("/api/planilla/sync-now", headers={"X-CSRF-Token": "planilla-test-csrf"})
        self.assertEqual(response.status_code, 200)
        payload = response.get_json()
        self.assertEqual(payload["processed"], 1)
        self.assertEqual(payload["confirmed"], 0)
        self.assertIn("no apareció una nueva sincronización confirmada", payload["message"])

    def test_cancelled_events_prevent_todo_sincronizado_claim(self):
        self.set_user()
        event = {"operationId": "22222222-2222-4222-8222-222222222222", "status": "cancelado", "confirmed": False}
        with patch.object(asistencia_app, "consultar_perfil", return_value=self.admin_profile()), patch.object(
            planilla_module, "_collect_events", return_value=([event], False)
        ):
            response = self.client.get("/api/planilla/sync-status")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["status"], "requiere_atencion")

    def test_unknown_error_message_does_not_expose_internal_code(self):
        message = planilla_module._error_message("MS_GRAPH_HTTP_503_PRIVATE_DETAIL", "atencion")
        self.assertNotIn("MS_GRAPH", message)
        self.assertNotIn("503", message)

    def test_sync_center_explains_formula_safe_destination_conflicts(self):
        formula = planilla_module._error_message(
            "MS_GRAPH_NOVELTY_CELL_FORMULA_CONFLICT", "atencion", "novedad"
        )
        no_destination = planilla_module._error_message(
            "MS_GRAPH_NOVELTY_NO_SAFE_DESTINATION", "atencion", "novedad"
        )
        self.assertIn("fórmula", formula)
        self.assertIn("conservó", formula)
        self.assertIn("casilla vacía", no_destination)
        self.assertIn("No se modificó", no_destination)

    def test_sync_center_explains_unclassified_worker_error_without_retry(self):
        message = planilla_module._error_message("UNCLASSIFIED_WORKER_ERROR", "atencion", "novedad")
        self.assertIn("código genérico", message)
        self.assertIn("no se reintentará", message)

    def test_sync_center_page_uses_automatic_recovery_without_manual_destination_workflow(self):
        self.set_user()
        with patch.object(asistencia_app, "consultar_perfil", return_value=self.admin_profile()):
            response = self.client.get("/admin/centro-sincronizacion")
        self.assertEqual(response.status_code, 200)
        self.assertIn(b"Actualizaci\xc3\xb3n autom\xc3\xa1tica cada 10 segundos", response.data)
        self.assertNotIn(b"Ver gu\xc3\xada", response.data)
        self.assertNotIn(b"Revisi\xc3\xb3n segura del destino", response.data)

    def test_visit_is_not_offered_for_unsupported_targeted_retry(self):
        self.assertTrue(planilla_module._can_retry("asistencia", "reintentable"))
        self.assertFalse(planilla_module._can_retry("novedad", "reintentable"))
        self.assertFalse(planilla_module._can_retry("visita", "reintentable"))

    def test_preflight_reports_existing_excel_data_without_sending_the_event(self):
        self.set_user()
        operation_id = "77777777-7777-4777-8777-777777777777"
        event = {"operationId": operation_id, "kind": "asistencia", "status": "reintentable", "errorCode": "MS_GRAPH_HTTP_503"}
        with patch.dict(os.environ, {"SYNC_CENTER_PREFLIGHT_WORKER": "safe-retry-v1"}), patch.object(asistencia_app, "consultar_perfil", return_value=self.admin_profile()), patch.object(
            planilla_module, "_collect_events", return_value=([event], False)
        ), patch.object(planilla_module, "_worker_call", return_value=(200, {
            "status": "inspection", "writePerformed": False, "safeToRetry": False,
            "excelState": "destination_contains_data",
            "diagnostic": "MS_GRAPH_RECONCILIATION_NOT_PRESENT",
        })) as worker_call:
            response = self.client.post(
                f"/api/planilla/sync-events/{operation_id}/inspect",
                headers={"X-CSRF-Token": "planilla-test-csrf"},
                json={},
            )
        self.assertEqual(response.status_code, 200)
        payload = response.get_json()
        self.assertFalse(payload["safeToRetry"])
        self.assertIn("ya contiene información", payload["message"])
        self.assertEqual(payload["diagnosticCode"], "MS_GRAPH_RECONCILIATION_NOT_PRESENT")
        self.assertEqual(worker_call.call_count, 1)

    def test_sync_center_does_not_require_manual_excel_check_or_retry(self):
        self.set_user()
        with patch.object(asistencia_app, "consultar_perfil", return_value=self.admin_profile()):
            response = self.client.get("/admin/centro-sincronizacion")
        self.assertEqual(response.status_code, 200)
        self.assertNotIn(b"Comprobar Excel", response.data)
        self.assertNotIn(b"/api/planilla/sync-now", response.data)

    def test_423_file_content_and_uncertain_write_are_never_retryable(self):
        self.assertFalse(planilla_module._can_retry(
            "asistencia", "reintentable", "MS_GRAPH_HTTP_423_NOTALLOWED_FILE_CONTENT_FILE_CONTENT"
        ))
        self.assertFalse(planilla_module._can_retry(
            "asistencia", "reintentable", "MS_GRAPH_AMBIGUOUS_WRITE_UNRESOLVED"
        ))
        details = planilla_module._event_recovery_details(
            "MS_GRAPH_HTTP_423_NOTALLOWED_FILE_CONTENT_FILE_CONTENT", "atencion", False
        )
        self.assertTrue(details["technicalRequired"])
        self.assertIn("No lo reintentes", details["adminAction"])
        self.assertIn("conciliación", details["excelState"])

    def test_generic_423_is_explained_as_a_book_lock_without_assuming_file_content(self):
        message = planilla_module._error_message("MS_GRAPH_HTTP_423", "atencion", "asistencia")
        self.assertIn("bloqueó el libro", message)
        self.assertIn("leerse antes", message)
        self.assertNotIn("XLSX completo", message)

    def test_sync_requires_equal_desired_and_cell_hashes(self):
        confirmed, ok = planilla_module._presentation_status(
            {"estado": "sincronizado", "desired_hash": "same", "cell_hash": "same"}
        )
        self.assertEqual(confirmed, "sincronizado")
        self.assertTrue(ok)
        attention, ok = planilla_module._presentation_status(
            {"estado": "sincronizado", "desired_hash": "expected", "cell_hash": "observed"}
        )
        self.assertEqual(attention, "atencion")
        self.assertFalse(ok)
        unverified, ok = planilla_module._presentation_status({"estado": "verificada"})
        self.assertEqual(unverified, "atencion")
        self.assertFalse(ok)

        novelty, ok = planilla_module._presentation_status(
            {
                "estado": "verificada",
                "sincronizado_en": "2026-12-04T12:00:00Z",
                "desired_hash": "expected",
                "projection_hash": "projection",
            }
        )
        self.assertEqual(novelty, "sincronizado")
        self.assertTrue(ok)

    def test_individual_retry_requires_read_only_preflight_and_supabase_confirmation(self):
        self.set_user()
        operation_id = "33333333-3333-4333-8333-333333333333"
        before = {"operationId": operation_id, "status": "reintentable", "confirmed": False, "retryAllowed": True}
        after = {"operationId": operation_id, "status": "reintentable", "confirmed": False, "retryAllowed": True}
        worker_result = {"status": "completed", "processed": 1, "operation_id": operation_id}
        with patch.dict(os.environ, {"SYNC_CENTER_PREFLIGHT_WORKER": "safe-retry-v1"}), patch.object(asistencia_app, "consultar_perfil", return_value=self.admin_profile()), patch.object(
            planilla_module, "_collect_events", side_effect=[([before], False), ([after], False)]
        ), patch.object(planilla_module, "_worker_call", side_effect=[
            (200, {"status": "inspection", "writePerformed": False, "safeToRetry": True}),
            (200, worker_result),
        ]):
            response = self.client.post(
                f"/api/planilla/sync-events/{operation_id}/retry",
                headers={"X-CSRF-Token": "planilla-test-csrf"},
                json={"confirm": True},
            )
        self.assertEqual(response.status_code, 200)
        self.assertFalse(response.get_json()["confirmed"])

    def test_individual_retry_does_not_send_when_preflight_cannot_prove_safety(self):
        self.set_user()
        operation_id = "44444444-4444-4444-8444-444444444444"
        event = {"operationId": operation_id, "status": "reintentable", "confirmed": False, "retryAllowed": True}
        with patch.dict(os.environ, {"SYNC_CENTER_PREFLIGHT_WORKER": "safe-retry-v1"}), patch.object(asistencia_app, "consultar_perfil", return_value=self.admin_profile()), patch.object(
            planilla_module, "_collect_events", return_value=([event], False)
        ), patch.object(
            planilla_module, "_worker_call", return_value=(200, {"status": "inspection", "writePerformed": False, "safeToRetry": False})
        ) as worker_call:
            response = self.client.post(
                f"/api/planilla/sync-events/{operation_id}/retry",
                headers={"X-CSRF-Token": "planilla-test-csrf"},
                json={"confirm": True},
            )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(worker_call.call_count, 1)
        self.assertIn("no se reenvió", response.get_json()["error"])

    def test_quarantine_retry_requires_fresh_excel_reconciliation_and_confirmation(self):
        self.set_user()
        operation_id = "55555555-5555-4555-8555-555555555555"
        event = {
            "operationId": operation_id,
            "kind": "asistencia",
            "status": "cuarentena",
            "confirmed": False,
            "retryAllowed": True,
            "errorCode": "MS_GRAPH_AMBIGUOUS_WRITE_UNRESOLVED",
        }
        after = {**event, "status": "sincronizado", "confirmed": True}
        with patch.dict(os.environ, {"SYNC_CENTER_PREFLIGHT_WORKER": "safe-retry-v1"}), patch.object(
            asistencia_app, "consultar_perfil", return_value=self.admin_profile()
        ), patch.object(
            planilla_module, "_collect_events", side_effect=[([event], False), ([after], False)]
        ), patch.object(
            planilla_module, "_worker_call", side_effect=[
                (200, {
                    "status": "inspection", "writePerformed": False,
                    "safeToRetry": True,
                    "excelState": "projection_incomplete_safe_to_complete",
                }),
                (200, {"status": "completed", "operation_id": operation_id, "processed": 1}),
            ]
        ) as worker_call:
            response = self.client.post(
                f"/api/planilla/sync-events/{operation_id}/retry",
                headers={"X-CSRF-Token": "planilla-test-csrf"},
                json={"confirm": True},
            )
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.get_json()["confirmed"])
        self.assertEqual(worker_call.call_count, 2)
        self.assertEqual(
            worker_call.call_args_list[1].args[0]["mode"], "process_operation"
        )
        self.assertEqual(
            worker_call.call_args_list[1].args[0]["source"], "sync_center_quarantine"
        )

    def test_quarantine_inspection_failure_never_calls_worker_processing(self):
        self.set_user()
        operation_id = "66666666-6666-4666-8666-666666666666"
        event = {
            "operationId": operation_id,
            "kind": "asistencia",
            "status": "cuarentena",
            "confirmed": False,
            "retryAllowed": True,
            "errorCode": "MS_GRAPH_AMBIGUOUS_WRITE_UNRESOLVED",
        }
        with patch.dict(os.environ, {"SYNC_CENTER_PREFLIGHT_WORKER": "safe-retry-v1"}), patch.object(
            asistencia_app, "consultar_perfil", return_value=self.admin_profile()
        ), patch.object(
            planilla_module, "_collect_events", return_value=([event], False)
        ), patch.object(
            planilla_module, "_worker_call", return_value=(
                409, {"error": "inspection_failed", "writePerformed": False}
            )
        ) as worker_call:
            response = self.client.post(
                f"/api/planilla/sync-events/{operation_id}/retry",
                headers={"X-CSRF-Token": "planilla-test-csrf"},
                json={"confirm": True},
            )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(worker_call.call_count, 1)

    def test_bulk_retry_is_disabled(self):
        self.set_user()
        with patch.object(asistencia_app, "consultar_perfil", return_value=self.admin_profile()):
            response = self.client.post(
                "/api/planilla/retry-recoverable",
                headers={"X-CSRF-Token": "planilla-test-csrf"},
            )
        self.assertEqual(response.status_code, 409)
        self.assertIn("masivo está deshabilitado", response.get_json()["error"])

    def test_old_duplicate_book_api_is_not_registered(self):
        response = self.client.get("/api/planilla/libro?anio=2026")
        self.assertEqual(response.status_code, 404)

    def test_cleanup_cutoffs_are_rolling_three_months_and_one_year(self):
        self.assertEqual(planilla_module._cleanup_cutoff("trimestral", date(2026, 12, 7)), date(2026, 9, 7))
        self.assertEqual(planilla_module._cleanup_cutoff("anual", date(2026, 12, 7)), date(2025, 12, 7))
        self.assertEqual(planilla_module._cleanup_cutoff("trimestral", date(2026, 5, 31)), date(2026, 2, 28))
        self.assertEqual(planilla_module._cleanup_cutoff("todo", date(2026, 12, 7)), date.max)

    def test_cleanup_preview_with_no_old_data_is_read_only_and_not_executable(self):
        names = (
            "registros_asistencia", "visitas_tecnicas", "novedades", "act06_sheets_outbox",
            "act06_operaciones", "sheets_sync_control", "sheets_sync_partitions",
            "sheets_sync_checkpoints", "sheets_sync_conflicts", "sheets_visitas_outbox",
            "sheets_novedades_outbox",
        )
        tables = {name: [] for name in names}
        class Query:
            def __init__(self, rows): self.rows = rows
            def select(self, *_args): return self
            def range(self, *_args): return self
            def execute(self): return type("Result", (), {"data": self.rows})()
        class Supabase:
            def table(self, name): return Query(tables[name])
        result = planilla_module._cleanup_preview(Supabase(), "trimestral", date(2026, 12, 7))
        self.assertFalse(result["eligible"])
        self.assertFalse(result["safeToExecute"])
        self.assertFalse(result["executionEnabled"])
        self.assertEqual(sum(result["candidateCounts"].values()), 0)
        self.assertIn("no hay históricos", result["message"].lower())

    def test_cleanup_preview_keeps_safe_candidates_when_other_rows_are_protected(self):
        names = (
            "registros_asistencia", "visitas_tecnicas", "novedades", "act06_sheets_outbox",
            "act06_operaciones", "sheets_sync_control", "sheets_sync_partitions",
            "sheets_sync_checkpoints", "sheets_sync_conflicts", "sheets_visitas_outbox",
            "sheets_novedades_outbox",
        )
        tables = {name: [] for name in names}
        day = "2026-08-01T13:00:00Z"
        tables["registros_asistencia"] = [
            {"id": 1, "trabajador_id": 1, "fecha_entrada": day, "fecha_salida": "2026-08-01T20:00:00Z", "entrada_operacion_id": "e1", "salida_operacion_id": "x1"},
            {"id": 2, "trabajador_id": 2, "fecha_entrada": day, "fecha_salida": None, "entrada_operacion_id": "e2", "salida_operacion_id": "x2"},
        ]
        tables["act06_sheets_outbox"] = [
            {"operacion_id": "e1", "estado": "sincronizado", "sincronizado_en": day},
            {"operacion_id": "x1", "estado": "sincronizado", "sincronizado_en": day},
            {"operacion_id": "e2", "estado": "sincronizado", "sincronizado_en": day},
            {"operacion_id": "x2", "estado": "error", "sincronizado_en": None},
        ]
        tables["act06_operaciones"] = [{"operacion_id": op} for op in ("e1", "x1", "e2", "x2")]
        tables["sheets_sync_control"] = [
            {"operacion_id": "e1", "trabajador_id": 1, "fecha_local": "2026-08-01", "estado_control": "verificada", "actualizado_en": day},
            {"operacion_id": "x1", "trabajador_id": 1, "fecha_local": "2026-08-01", "estado_control": "verificada", "actualizado_en": "2026-08-01T20:01:00Z"},
            {"operacion_id": "e2", "trabajador_id": 2, "fecha_local": "2026-08-01", "estado_control": "verificada", "actualizado_en": day},
            {"operacion_id": "x2", "trabajador_id": 2, "fecha_local": "2026-08-01", "estado_control": "cuarentena", "actualizado_en": day},
        ]
        tables["sheets_sync_checkpoints"] = [
            {"trabajador_id": 1, "fecha_local": "2026-08-01", "operacion_id": "x1", "cell_hash": "hash", "confirmado_en": day}
        ]
        class Query:
            def __init__(self, rows): self.rows = rows
            def select(self, *_args): return self
            def range(self, *_args): return self
            def execute(self): return type("Result", (), {"data": self.rows})()
        class Supabase:
            def table(self, name): return Query(tables[name])
        result = planilla_module._cleanup_preview(Supabase(), "trimestral", date(2026, 12, 7))
        self.assertTrue(result["eligible"])
        self.assertEqual(result["candidateCounts"]["asistencias"], 1)
        self.assertEqual(result["protectedCounts"]["asistencias_abiertas_o_fecha_invalida"], 1)
        self.assertEqual(result["blockedEvents"]["fallidos"], 1)

    def test_cleanup_preview_protects_old_attendance_with_open_exit(self):
        names = (
            "registros_asistencia", "visitas_tecnicas", "novedades", "act06_sheets_outbox",
            "act06_operaciones", "sheets_sync_control", "sheets_sync_partitions",
            "sheets_sync_checkpoints", "sheets_sync_conflicts", "sheets_visitas_outbox",
            "sheets_novedades_outbox",
        )
        tables = {name: [] for name in names}
        tables["registros_asistencia"] = [{"id": 9, "trabajador_id": 4, "fecha_entrada": "2026-08-01T13:00:00Z",
            "fecha_salida": None, "entrada_operacion_id": "entry-op", "salida_operacion_id": None}]
        class Query:
            def __init__(self, rows): self.rows = rows
            def select(self, *_args): return self
            def range(self, *_args): return self
            def execute(self): return type("Result", (), {"data": self.rows})()
        class Supabase:
            def table(self, name): return Query(tables[name])
        result = planilla_module._cleanup_preview(Supabase(), "trimestral", date(2026, 12, 7))
        self.assertFalse(result["eligible"])
        self.assertEqual(result["candidateCounts"]["asistencias"], 0)
        self.assertEqual(result["protectedCounts"]["asistencias_abiertas_o_fecha_invalida"], 1)
        self.assertFalse(result["executionEnabled"])

    def test_cleanup_preview_allows_old_records_with_pending_cancelled_and_error_events(self):
        names = (
            "registros_asistencia", "visitas_tecnicas", "novedades", "act06_sheets_outbox",
            "act06_operaciones", "sheets_sync_control", "sheets_sync_partitions",
            "sheets_sync_checkpoints", "sheets_sync_conflicts", "sheets_visitas_outbox",
            "sheets_novedades_outbox",
        )
        tables = {name: [] for name in names}
        old = "2026-08-01T13:00:00Z"
        entry, exit_ = "entry-op", "exit-op"
        tables["registros_asistencia"] = [{"id": 9, "trabajador_id": 4, "fecha_entrada": old,
            "fecha_salida": "2026-08-01T20:00:00Z", "entrada_operacion_id": entry, "salida_operacion_id": exit_}]
        tables["act06_sheets_outbox"] = [{"operacion_id": entry, "estado": "cancelado", "sincronizado_en": None},
            {"operacion_id": exit_, "estado": "error", "sincronizado_en": None}]
        tables["act06_operaciones"] = [{"operacion_id": entry}, {"operacion_id": exit_}]
        tables["sheets_sync_control"] = [{"operacion_id": entry, "estado_control": "verificada"},
            {"operacion_id": exit_, "estado_control": "cuarentena"}]
        tables["sheets_sync_checkpoints"] = [{"trabajador_id": 4, "fecha_local": "2026-08-01",
            "operacion_id": entry, "cell_hash": "hash", "confirmado_en": old}]
        tables["visitas_tecnicas"] = [{"id": 88, "trabajador_id": 4, "coordinador_id": 2,
            "ocurrio_en": old, "salida_ocurrio_en": None, "requiere_salida": False}]
        tables["sheets_visitas_outbox"] = [{"visita_id": 88, "operacion_id": "visit-op", "tipo": "entrada", "estado": "pendiente"}]
        tables["novedades"] = [{"id": 44, "trabajador_id": 4, "fecha_inicio": "2026-08-01", "fecha_fin": "2026-08-01"}]
        tables["sheets_novedades_outbox"] = [{"event_id": "novelty-event", "novedad_id": 44,
            "trabajador_id": 4, "fecha_local": "2026-08-01", "estado": "reintentable"}]
        class Query:
            def __init__(self, rows): self.rows = rows
            def select(self, *_args): return self
            def range(self, *_args): return self
            def execute(self): return type("Result", (), {"data": self.rows})()
        class Supabase:
            def table(self, name): return Query(tables[name])
        result = planilla_module._cleanup_preview(Supabase(), "trimestral", date(2026, 12, 7))
        self.assertTrue(result["eligible"])
        self.assertEqual(result["candidateCounts"]["asistencias"], 1)
        self.assertEqual(result["blockedEvents"]["cancelados"], 1)
        self.assertEqual(result["blockedEvents"]["fallidos"], 1)
        self.assertEqual(result["blockedEvents"]["pendientes"], 2)
        self.assertEqual(result["candidateCounts"]["visitas"], 1)
        self.assertEqual(result["candidateCounts"]["novedades"], 1)
        self.assertEqual(result["candidateManifest"]["asistenciaIds"], ["9"])
        self.assertEqual(result["candidateManifest"]["visitaIds"], ["88"])
        self.assertEqual(result["candidateManifest"]["novedadIds"], ["44"])

    def test_cleanup_preview_allows_archived_visit_without_synced_outbox(self):
        names = (
            "registros_asistencia", "visitas_tecnicas", "novedades", "act06_sheets_outbox",
            "act06_operaciones", "sheets_sync_control", "sheets_sync_partitions",
            "sheets_sync_checkpoints", "sheets_sync_conflicts", "sheets_visitas_outbox",
            "sheets_novedades_outbox",
        )
        tables = {name: [] for name in names}
        tables["visitas_tecnicas"] = [{"id": 22, "trabajador_id": 4, "coordinador_id": 2,
            "ocurrio_en": "2026-08-01T13:00:00Z", "salida_ocurrio_en": None, "requiere_salida": False}]
        class Query:
            def __init__(self, rows): self.rows = rows
            def select(self, *_args): return self
            def range(self, *_args): return self
            def execute(self): return type("Result", (), {"data": self.rows})()
        class Supabase:
            def table(self, name): return Query(tables[name])
        result = planilla_module._cleanup_preview(Supabase(), "trimestral", date(2026, 12, 7))
        self.assertTrue(result["eligible"])
        self.assertEqual(result["candidateCounts"]["visitas"], 1)
        self.assertEqual(result["protectedCounts"]["visitas_incompletas"], 0)
        self.assertEqual(result["blockedEvents"]["sin_evidencia"], 1)

    def test_cleanup_execute_requires_explicit_backup_and_typed_confirmation(self):
        self.set_user()
        with patch.object(asistencia_app, "consultar_perfil", return_value=self.admin_profile()), patch.object(
            asistencia_app.supabase, "rpc"
        ) as rpc:
            response = self.client.post(
                "/api/planilla/cleanup-execute",
                headers={"X-CSRF-Token": "planilla-test-csrf"},
                json={"runId": "00000000-0000-0000-0000-000000000001", "snapshotHash": "a" * 64},
            )
        self.assertEqual(response.status_code, 400)
        self.assertIn("Excel", response.get_json()["error"])
        rpc.assert_not_called()

    def test_cleanup_execute_uses_atomic_rpc_after_admin_confirmation(self):
        self.set_user()
        result = type("Result", (), {"data": {"status": "completed", "mode": "anual", "deleted": {"asistencias": 4}}})()
        with patch.object(asistencia_app, "consultar_perfil", return_value=self.admin_profile()), patch.object(
            asistencia_app.supabase, "rpc", return_value=type("Rpc", (), {"execute": lambda self: result})()
        ) as rpc:
            response = self.client.post(
                "/api/planilla/cleanup-execute",
                headers={"X-CSRF-Token": "planilla-test-csrf"},
                json={"runId": "00000000-0000-0000-0000-000000000001", "snapshotHash": "a" * 64,
                    "confirmation": "DEPURAR", "excelBackupConfirmed": True},
            )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["deleted"]["asistencias"], 4)
        self.assertEqual(rpc.call_args.args[0], "execute_sheets_attendance_cleanup")

    def test_cleanup_preview_endpoint_records_audit_without_executing(self):
        self.set_user()
        inserted = {}
        class Query:
            def insert(self, values):
                inserted.update(values)
                return self
            def execute(self):
                return type("Result", (), {"data": [{"run_id": "preview-run-id"}]})()
        with patch.object(asistencia_app, "consultar_perfil", return_value=self.admin_profile()), patch.object(
            planilla_module, "_cleanup_preview", return_value={
                "mode":"trimestral", "cutoffDate":"2026-09-07", "candidateCounts":{"asistencias":0},
                "protectedCounts":{"asistencias_por_estado_o_evidencia":0}, "blockedEvents":{},
                "snapshotHash":"a"*64, "eligible":True, "safeToExecute":False,
                "executionEnabled":False, "truncated":False, "message":"Vista previa únicamente.",
                "candidateManifest":{"asistenciaIds":[],"visitaIds":[],"novedadIds":[],"operationIds":[]},
                "candidateManifest":{"asistenciaIds":[],"visitaIds":[],"novedadIds":[],"operationIds":[]},
            }
        ), patch.object(asistencia_app.supabase, "table", return_value=Query()) as table_call:
            response = self.client.post(
                "/api/planilla/cleanup-preview",
                headers={"X-CSRF-Token":"planilla-test-csrf"},
                json={"mode":"trimestral"},
            )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["runId"], "preview-run-id")
        self.assertEqual(inserted["status"], "preview_ready")
        self.assertFalse(inserted["execution_enabled"])
        self.assertEqual(inserted["actor_user_id"], "00000000-0000-0000-0000-000000000001")
        self.assertFalse(inserted["excel_backup_confirmed"])
        self.assertEqual(inserted["candidate_manifest"]["asistenciaIds"], [])
        table_call.assert_called_once_with("sheets_attendance_cleanup_runs")


if __name__ == "__main__":
    unittest.main()
