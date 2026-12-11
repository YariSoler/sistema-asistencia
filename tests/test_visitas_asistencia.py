import json
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import app as asistencia_app


ROOT = Path(__file__).resolve().parents[1]


class Query:
    def __init__(self, rows):
        self.rows = rows
        self.filters = []

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, *args):
        self.filters.append(("eq", *args))
        return self

    def is_(self, *args):
        self.filters.append(("is", *args))
        return self

    def order(self, *_args, **_kwargs):
        return self

    def limit(self, *_args, **_kwargs):
        return self

    def range(self, start, end):
        self.rows = self.rows[start:end + 1]
        return self

    def execute(self):
        return SimpleNamespace(data=self.rows)


def test_migracion_visitas_es_aditiva_y_no_backfillea():
    sql = (ROOT / "supabase/migrations/20261127_asistencia_visitas_outbox.sql").read_text(encoding="utf-8").lower()
    assert "add column if not exists requiere_salida boolean not null default false" in sql
    assert "add column if not exists salida_ocurrio_en" in sql
    assert "create table if not exists public.sheets_visitas_outbox" in sql
    assert "cerrar_visita_tecnica_offline" in sql
    assert "on delete restrict" in sql
    assert "delete from public.visitas_tecnicas" not in sql
    assert "backfill" not in sql


def test_listado_abierto_filtra_por_coordinador_y_no_toca_historial():
    coordinator = {"id": 31}
    visits = Query([{
        "id": 501, "coordinador_id": 31, "trabajador_id": None,
        "proyecto": "PRUEBA VISITA", "ocurrio_en": "2026-11-27T15:00:00+00:00",
        "registrado_en": "2026-11-27T15:00:00+00:00",
    }])
    with patch.object(asistencia_app, "verificar_coordinador_api", return_value=(coordinator, None)), patch.object(
        asistencia_app.supabase, "table", return_value=visits
    ):
        response = asistencia_app.app.test_client().get("/api/visitas-tecnicas/abiertas")
    assert response.status_code == 200
    assert response.json["visitas"][0]["id"] == 501
    assert ("eq", "coordinador_id", 31) in visits.filters
    assert ("eq", "requiere_salida", True) in visits.filters
    assert ("is", "salida_ocurrio_en", "null") in visits.filters


def test_salida_de_visita_invoca_rpc_con_id_exactamente_seleccionado():
    coordinator = {"id": 31}
    visit = {
        "id": 501, "coordinador_id": 31, "trabajador_id": None,
        "proyecto": "PRUEBA VISITA", "ocurrio_en": "2026-11-27T15:00:00+00:00",
        "salida_ocurrio_en": None, "requiere_salida": True,
    }
    query = Query([visit])
    rpc_response = SimpleNamespace(data={"id": 501, "visita_id": 501})
    rpc = Mock(return_value=SimpleNamespace(execute=Mock(return_value=rpc_response)))
    token = "test-csrf-token"
    client = asistencia_app.app.test_client()
    with client.session_transaction() as session:
        session["_csrf_token"] = token
    operation_id = str(uuid.uuid4())
    payload = {
        "operacion_id": operation_id,
        "ocurrio_en": "2026-11-27T15:30:00-05:00",
        "ubicacion_estado": "no_disponible",
    }
    with patch.object(asistencia_app, "verificar_coordinador_api", return_value=(coordinator, None)), patch.object(
        asistencia_app.supabase, "table", return_value=query
    ), patch.object(asistencia_app.supabase, "rpc", rpc):
        response = client.post(
            "/api/visitas-tecnicas/501/salida",
            data=json.dumps(payload),
            content_type="application/json",
            headers={"X-CSRF-Token": token},
        )
    assert response.status_code == 200
    assert response.json["registro"]["visita_id"] == 501
    assert rpc.call_args.args[0] == "cerrar_visita_tecnica_offline"
    assert rpc.call_args.args[1]["p_visita_id"] == 501
    assert rpc.call_args.args[1]["p_coordinador_id"] == 31


def test_siguiente_marcacion_cierra_visita_abierta_de_misma_identidad_por_id():
    coordinator = {"id": 31}
    open_visit = {
        "id": 501, "coordinador_id": 31, "trabajador_id": None,
        "proyecto": "E2E visita automática", "ocurrio_en": "2026-11-27T15:00:00+00:00",
        "salida_ocurrio_en": None, "requiere_salida": True,
    }
    closed_visit = {**open_visit, "salida_ocurrio_en": "2026-11-27T15:30:00+00:00"}
    operation_id = str(uuid.uuid4())
    token = "test-csrf-token"
    client = asistencia_app.app.test_client()
    with client.session_transaction() as session:
        session["_csrf_token"] = token
        session["visita_coordinador_verificado_id"] = coordinator["id"]
    payload = {
        "operacion_id": operation_id,
        "ocurrio_en": "2026-11-27T15:30:00-05:00",
        "ubicacion_estado": "no_disponible",
        "coordinador_id": coordinator["id"],
        "proyecto": "  E2E   visita automática ",
    }
    rpc_response = SimpleNamespace(data={"id": 501, "visita_id": 501})
    rpc = Mock(return_value=SimpleNamespace(execute=Mock(return_value=rpc_response)))
    table = Mock(side_effect=[Query([]), Query([]), Query([open_visit]), Query([closed_visit])])
    with patch.object(asistencia_app, "verificar_coordinador_api", return_value=(coordinator, None)), patch.object(
        asistencia_app.supabase, "table", table
    ), patch.object(asistencia_app.supabase, "rpc", rpc):
        first = client.post(
            "/api/visitas-tecnicas", data=json.dumps(payload), content_type="application/json",
            headers={"X-CSRF-Token": token},
        )
        second = client.post(
            "/api/visitas-tecnicas", data=json.dumps(payload), content_type="application/json",
            headers={"X-CSRF-Token": token},
        )
    assert first.status_code == 200
    assert first.json["accion"] == "salida"
    assert first.json["registro"]["visita_id"] == 501
    assert second.status_code == 200
    assert second.json["accion"] == "salida"
    assert second.json["operacion_id"] == operation_id
    assert rpc.call_count == 1
    assert rpc.call_args.args[0] == "cerrar_visita_tecnica_offline"
    assert rpc.call_args.args[1]["p_visita_id"] == 501


def test_destino_diferente_inicia_visita_sin_cerrar_la_anterior():
    coordinator = {"id": 31}
    token = "test-csrf-token"
    client = asistencia_app.app.test_client()
    with client.session_transaction() as session:
        session["_csrf_token"] = token
        session["visita_coordinador_verificado_id"] = coordinator["id"]
    payload = {
        "operacion_id": str(uuid.uuid4()),
        "ocurrio_en": "2026-11-27T15:30:00-05:00",
        "ubicacion_estado": "no_disponible",
        "coordinador_id": coordinator["id"],
        "proyecto": "Bodega Norte",
    }
    other_destination = {
        "id": 502, "coordinador_id": 31, "trabajador_id": None,
        "proyecto": "Obra Central", "ocurrio_en": "2026-11-27T15:00:00+00:00",
        "salida_ocurrio_en": None, "requiere_salida": True,
    }
    table = [Query([]), Query([]), Query([other_destination])]
    entry_response = SimpleNamespace(data={"id": 503, "visita_id": 503})
    rpc = Mock(return_value=SimpleNamespace(execute=Mock(return_value=entry_response)))
    with patch.object(asistencia_app, "verificar_coordinador_api", return_value=(coordinator, None)), patch.object(
        asistencia_app.supabase, "table", side_effect=table
    ), patch.object(asistencia_app.supabase, "rpc", rpc):
        response = client.post(
            "/api/visitas-tecnicas", data=json.dumps(payload), content_type="application/json",
            headers={"X-CSRF-Token": token},
        )
    assert response.status_code == 201
    assert response.json["accion"] == "entrada"
    assert rpc.call_args.args[0] == "registrar_visita_tecnica_offline"
    assert rpc.call_args.args[1]["p_proyecto"] == "Bodega Norte"


def test_visitas_abiertas_duplicadas_para_identidad_coincidente_no_cierra_ninguna():
    coordinator = {"id": 31}
    token = "test-csrf-token"
    client = asistencia_app.app.test_client()
    with client.session_transaction() as session:
        session["_csrf_token"] = token
        session["visita_coordinador_verificado_id"] = coordinator["id"]
    payload = {
        "operacion_id": str(uuid.uuid4()),
        "ocurrio_en": "2026-11-27T15:30:00-05:00",
        "ubicacion_estado": "no_disponible",
        "coordinador_id": coordinator["id"],
        "proyecto": "Obra Central",
    }
    duplicate_open = {
        "id": 501, "coordinador_id": 31, "trabajador_id": None,
        "proyecto": "Obra Central", "ocurrio_en": "2026-11-27T15:00:00+00:00",
        "salida_ocurrio_en": None, "requiere_salida": True,
    }
    table = [Query([]), Query([]), Query([duplicate_open, {**duplicate_open, "id": 502}])]
    rpc = Mock()
    with patch.object(asistencia_app, "verificar_coordinador_api", return_value=(coordinator, None)), patch.object(
        asistencia_app.supabase, "table", side_effect=table
    ), patch.object(asistencia_app.supabase, "rpc", rpc):
        response = client.post(
            "/api/visitas-tecnicas", data=json.dumps(payload), content_type="application/json",
            headers={"X-CSRF-Token": token},
        )
    assert response.status_code == 409
    assert response.json["conflicto_identidad"] is True
    rpc.assert_not_called()


def test_tercera_marcacion_despues_de_cerrar_visita_crea_nueva_entrada():
    coordinator = {"id": 31}
    token = "test-csrf-token"
    client = asistencia_app.app.test_client()
    with client.session_transaction() as session:
        session["_csrf_token"] = token
        session["visita_coordinador_verificado_id"] = coordinator["id"]
    payload = {
        "operacion_id": str(uuid.uuid4()),
        "ocurrio_en": "2026-11-27T16:00:00-05:00",
        "ubicacion_estado": "no_disponible",
        "coordinador_id": coordinator["id"],
        "proyecto": "Obra Central",
    }
    table = [Query([]), Query([]), Query([])]
    rpc_response = SimpleNamespace(data={"id": 503, "visita_id": 503})
    rpc = Mock(return_value=SimpleNamespace(execute=Mock(return_value=rpc_response)))
    with patch.object(asistencia_app, "verificar_coordinador_api", return_value=(coordinator, None)), patch.object(
        asistencia_app.supabase, "table", side_effect=table
    ), patch.object(asistencia_app.supabase, "rpc", rpc):
        response = client.post(
            "/api/visitas-tecnicas", data=json.dumps(payload), content_type="application/json",
            headers={"X-CSRF-Token": token},
        )
    assert response.status_code == 201
    assert response.json["accion"] == "entrada"
    assert response.json["registro"]["id"] == 503
    assert rpc.call_args.args[0] == "registrar_visita_tecnica_offline"


def test_reintento_de_entrada_abierta_es_idempotente_y_no_la_cierra():
    coordinator = {"id": 31}
    operation_id = str(uuid.uuid4())
    payload = {
        "operacion_id": operation_id,
        "ocurrio_en": "2026-11-27T15:00:00-05:00",
        "ubicacion_estado": "no_disponible",
        "coordinador_id": 31,
        "proyecto": "E2E visita automática",
    }
    opened = {
        "id": 501, "coordinador_id": 31, "trabajador_id": None,
        "proyecto": payload["proyecto"], "ocurrio_en": "2026-11-27T20:00:00+00:00",
        "idempotency_key": operation_id,
        "payload_hash": asistencia_app.validar_evento_offline(
            payload, "visita", 31, None, proyecto=payload["proyecto"]
        )[0]["payload_hash"],
    }
    table = Mock(side_effect=[Query([]), Query([opened])])
    rpc = Mock()
    client = asistencia_app.app.test_client()
    with client.session_transaction() as session:
        session["_csrf_token"] = "test-csrf-token"
        session["visita_coordinador_verificado_id"] = coordinator["id"]
    with patch.object(asistencia_app, "verificar_coordinador_api", return_value=(coordinator, None)), patch.object(
        asistencia_app.supabase, "table", table
    ), patch.object(asistencia_app.supabase, "rpc", rpc):
        response = client.post(
            "/api/visitas-tecnicas", data=json.dumps(payload), content_type="application/json",
            headers={"X-CSRF-Token": "test-csrf-token"},
        )
    assert response.status_code == 200
    assert response.json["accion"] == "entrada"
    assert response.json["registro"]["id"] == 501
    rpc.assert_not_called()
