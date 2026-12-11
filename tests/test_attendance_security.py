import os
import base64
import sys
import types
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch


PROJECT_ROOT = Path(__file__).resolve().parents[1]


def _empty_visits_table():
    query = MagicMock()
    for method in ("select", "eq", "is_", "order", "limit"):
        getattr(query, method).return_value = query
    query.execute.return_value = SimpleNamespace(data=[])
    return query
os.environ["SUPABASE_URL"] = "http://127.0.0.1:54321"
os.environ["SUPABASE_KEY"] = "test-anon-key"
os.environ["SUPABASE_SERVICE_ROLE_KEY"] = "test-service-role-key"
os.environ["FLASK_SECRET_KEY"] = "test-flask-secret"

try:
    import qrcode  # noqa: F401
    QRCODE_AVAILABLE = True
except ImportError:
    QRCODE_AVAILABLE = False
    sys.modules["qrcode"] = types.ModuleType("qrcode")

import app as asistencia_app  # noqa: E402

ATTENDANCE_BASE_MIGRATION = PROJECT_ROOT / "tests/fixtures/act06_asistencia_visitas_baseline.sql"


class ProteccionCsrfTests(unittest.TestCase):
    def setUp(self):
        asistencia_app.app.config.update(TESTING=True, WTF_CSRF_ENABLED=True)
        self.client = asistencia_app.app.test_client()

    def test_api_rechaza_token_ausente_o_invalido(self):
        self.assertEqual(self.client.post("/api/asistencia/qr", json={"qr": "x"}).status_code, 400)
        with self.client.session_transaction() as user_session:
            user_session["_csrf_token"] = "token-valido"
        response = self.client.post(
            "/api/asistencia/qr",
            json={"qr": "x"},
            headers={"X-CSRF-Token": "token-distinto"},
        )
        self.assertEqual(response.status_code, 400)

    def test_api_con_token_valido_llega_a_la_validacion_de_sesion(self):
        with self.client.session_transaction() as user_session:
            user_session["_csrf_token"] = "token-valido"
        response = self.client.post(
            "/api/asistencia/qr",
            json={"qr": "x"},
            headers={"X-CSRF-Token": "token-valido"},
        )
        self.assertEqual(response.status_code, 401)
        self.assertIn("Inicia sesión", response.get_json()["error"])

    def test_api_rechaza_json_que_no_sea_un_objeto(self):
        with self.client.session_transaction() as user_session:
            user_session["_csrf_token"] = "token-valido"
            user_session["usuario_id"] = "uid-coordinador"
        with patch.object(asistencia_app, "consultar_perfil", return_value=[
            {"id": 7, "perfil": "coordinador", "estado": "activo"}
        ]):
            response = self.client.post(
                "/api/asistencia/qr",
                json=["no", "es", "objeto"],
                headers={"X-CSRF-Token": "token-valido"},
            )
        self.assertEqual(response.status_code, 400)

    def test_sesion_abierta_de_persona_inactiva_se_rechaza_en_ruta_protegida(self):
        with self.client.session_transaction() as user_session:
            user_session["usuario_id"] = "uid-coordinador"
        with patch.object(asistencia_app, "consultar_perfil", return_value=[
            {"id": 7, "perfil": "coordinador", "estado": "inactivo"}
        ]):
            response = self.client.get("/coordinador/registro")
        self.assertEqual(response.status_code, 302)
        self.assertIn("/login", response.headers["Location"])

    def test_formulario_login_exige_token(self):
        self.assertEqual(self.client.post("/login", data={}).status_code, 400)
        with self.client.session_transaction() as user_session:
            user_session["_csrf_token"] = "token-valido"
        response = self.client.post("/login", data={"csrf_token": "token-valido"})
        self.assertEqual(response.status_code, 302)

    def test_plantilla_coordinador_entrega_token_a_formulario_y_javascript(self):
        with self.client.session_transaction() as user_session:
            user_session["usuario_id"] = "uid-coordinador"
        with patch.object(asistencia_app, "consultar_perfil", return_value=[
            {"id": 7, "perfil": "coordinador", "estado": "activo"}
        ]):
            response = self.client.get("/coordinador/registro")
        self.assertEqual(response.status_code, 200)
        self.assertIn(b'name="csrf-token" content="', response.data)
        self.assertIn(b'name="csrf_token" value="', response.data)
        self.assertIn(b"static/js/asistencia.js", response.data)


class AttendanceRulesTests(unittest.TestCase):
    def test_clave_privilegiada_no_aparece_en_recursos_publicos(self):
        public_roots = [PROJECT_ROOT / "templates", PROJECT_ROOT / "static"]
        for root in public_roots:
            for path in root.rglob("*"):
                if path.is_file():
                    self.assertNotIn(b"SUPABASE_SERVICE_ROLE_KEY", path.read_bytes())

    def test_migracion_define_turno_unico_y_rechazo_idempotente(self):
        sql = ATTENDANCE_BASE_MIGRATION.read_text(encoding="utf-8")
        self.assertIn("trabajadores_qr_uidx", sql)
        self.assertIn("WHERE fecha_salida IS NULL", sql)
        self.assertIn("IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_DATA", sql)
        self.assertIn("precision_m IS NOT DISTINCT FROM EXCLUDED.precision_m", sql)

    def test_migracion_solo_permite_asistencia_del_coordinador_para_si_mismo(self):
        sql = ATTENDANCE_BASE_MIGRATION.read_text(encoding="utf-8")
        self.assertIn("perfil = 'coordinador' AND id = p_coordinador_id", sql)
        self.assertIn("PERSONA_NO_AUTORIZADA_PARA_ENTRADA", sql)
        self.assertIn("PERSONA_NO_AUTORIZADA_PARA_SALIDA", sql)

    def test_regla_de_salida_para_persona_inactiva_esta_documentada(self):
        docs = (PROJECT_ROOT / "docs/attendance-security.md").read_text(encoding="utf-8")
        self.assertIn("La salida puede cerrar la entrada que ya estaba abierta", docs)
        self.assertIn("los tramos históricos no se borran ni se reescriben", docs)


class AttendanceRoutesTests(unittest.TestCase):
    def setUp(self):
        asistencia_app.app.config.update(TESTING=True)
        self.client = asistencia_app.app.test_client()

        with self.client.session_transaction() as user_session:
            user_session["_csrf_token"] = "token-prueba"

        self.headers = {"X-CSRF-Token": "token-prueba"}

        self.coordinador = {"id": 7}
        self.trabajador = {
            "id": 15,
            "nombre": "Trabajador de prueba",
            "cargo": "Operario",
            "perfil": "trabajador",
            "estado": "activo",
            "qr": "QR-PRUEBA",
        }

    def preparar_autorizacion(self):
        return (
            patch.object(
                asistencia_app,
                "verificar_coordinador_api",
                return_value=(self.coordinador, None),
            ),
            patch.object(
                asistencia_app,
                "persona_por_qr",
                return_value=(self.trabajador, None),
            ),
        )

    def test_entrada_valida_devuelve_201(self):
        rpc = MagicMock()
        rpc.execute.return_value = SimpleNamespace(
            data={"id": 101, "trabajador_id": 15}
        )

        auth, qr = self.preparar_autorizacion()
        with auth, qr, patch.object(
            asistencia_app.supabase, "rpc", return_value=rpc
        ) as llamada_rpc:
            response = self.client.post(
                "/api/asistencia/entrada",
                json={
                    "qr": "QR-PRUEBA",
                    "cot": "COT-123",
                    "proyecto": "Proyecto de prueba",
                    "operacion_id": "12345678-1234-4234-8234-123456789abc",
                    "ocurrio_en": "2026-10-22T12:00:00Z",
                    "ubicacion_estado": "no_disponible",
                },
                headers=self.headers,
            )

        self.assertEqual(response.status_code, 201)
        timing = response.headers.get("Server-Timing", "")
        self.assertIn("autorizacion;dur=", timing)
        self.assertIn("consulta_trabajador;dur=", timing)
        self.assertIn("validacion;dur=", timing)
        self.assertIn("rpc_supabase;dur=", timing)
        self.assertIn("flask_total;dur=", timing)
        llamada_rpc.assert_called_once_with(
            "registrar_entrada_asistencia_offline",
            {
                "p_trabajador_id": 15,
                "p_coordinador_id": 7,
                "p_cot": "COT-123",
                "p_proyecto": "Proyecto de prueba",
                "p_ocurrio_en": "2026-10-22T12:00:00+00:00",
                "p_latitud": None,
                "p_longitud": None,
                "p_precision_m": None,
                "p_ubicacion_obtenida": False,
                "p_operacion_id": "12345678-1234-4234-8234-123456789abc",
                "p_payload_hash": asistencia_app.validar_evento_offline({
                    "operacion_id": "12345678-1234-4234-8234-123456789abc",
                    "ocurrio_en": "2026-10-22T12:00:00Z", "ubicacion_estado": "no_disponible",
                }, "entrada", 7, 15, "COT-123", "Proyecto de prueba")[0]["payload_hash"],
            },
        )

    def test_entrada_duplicada_devuelve_409(self):
        rpc = MagicMock()
        rpc.execute.side_effect = Exception(
            "23505 unique_violation"
        )

        auth, qr = self.preparar_autorizacion()
        with auth, qr, patch.object(
            asistencia_app.supabase, "rpc", return_value=rpc
        ):
            response = self.client.post(
                "/api/asistencia/entrada",
                json={
                    "qr": "QR-PRUEBA",
                    "cot": "COT-123",
                    "proyecto": "Proyecto de prueba",
                    "operacion_id": "12345678-1234-4234-8234-123456789abc",
                    "ocurrio_en": "2026-10-22T12:00:00Z",
                    "ubicacion_estado": "no_disponible",
                },
                headers=self.headers,
            )

        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.get_json()["codigo"], "23505")
        self.assertIn("No la reenvíes con otra operación", response.get_json()["error"])


class CicloQrTests(unittest.TestCase):
    def setUp(self):
        asistencia_app.app.config.update(TESTING=True)
        self.client = asistencia_app.app.test_client()
        with self.client.session_transaction() as user_session:
            user_session["_csrf_token"] = "token-qr-prueba"
        self.headers = {"X-CSRF-Token": "token-qr-prueba"}
        self.coordinador = {"id": 7}
        self.trabajador = {
            "id": 15,
            "nombre": "Operaria de prueba",
            "cargo": "Operario",
            "perfil": "trabajador",
            "estado": "activo",
            "qr": "QR-PRUEBA",
        }
        self.persona = {
            "id": 15,
            "nombre": "Operaria de prueba",
            "identificacion": "ID-PRUEBA",
            "cargo": "Operario",
            "perfil": "trabajador",
            "estado": "activo",
            "qr": "QR-PRUEBA-UNICO",
            "auth_user_id": None,
        }

    def preparar_autorizacion(self):
        return (
            patch.object(
                asistencia_app,
                "verificar_coordinador_api",
                return_value=(self.coordinador, None),
            ),
            patch.object(
                asistencia_app,
                "persona_por_qr",
                return_value=(self.trabajador, None),
            ),
        )

    def test_registro_operativo_genera_y_guarda_qr_sin_crear_cuenta_auth(self):
        datos = {
            "identificacion": "ID-PRUEBA",
            "nombre": "Operaria de prueba",
            "cargo": "Operario",
            "perfil": "trabajador",
            "estado": "activo",
        }
        tabla = MagicMock()
        with (
            patch.object(asistencia_app, "requiere_perfil", return_value=None),
            patch.object(asistencia_app, "validar_datos_persona", return_value=(datos.copy(), None)),
            patch.object(asistencia_app, "generar_codigo_qr_unico", return_value="QR-GENERADO"),
            patch.object(asistencia_app, "crear_cuenta_auth") as crear_auth,
            patch.object(asistencia_app.supabase, "table", return_value=tabla),
        ):
            response = self.client.post(
                "/personas/nueva",
                data={"csrf_token": "token-qr-prueba"},
            )

        self.assertEqual(response.status_code, 302)
        tabla.insert.assert_called_once_with({**datos, "qr": "QR-GENERADO"})
        crear_auth.assert_not_called()

    def test_registro_coordinador_genera_almacena_qr_y_lo_vincula_a_auth(self):
        datos = {
            "identificacion": "COORD-PRUEBA", "nombre": "Coord. Prueba",
            "cargo": "Coordinador", "perfil": "coordinador", "estado": "activo",
        }
        tabla = MagicMock()
        with (
            patch.object(asistencia_app, "requiere_perfil", return_value=None),
            patch.object(asistencia_app, "validar_datos_persona", return_value=(datos.copy(), None)),
            patch.object(asistencia_app, "generar_codigo_qr_unico", return_value="QR-COORD"),
            patch.object(asistencia_app, "crear_cuenta_auth", return_value=("auth-uid", None)),
            patch.object(asistencia_app.supabase, "table", return_value=tabla),
        ):
            response = self.client.post(
                "/personas/nueva",
                data={"csrf_token": "token-qr-prueba", "correo": "coord@example.test", "contrasena": "clave-prueba"},
            )
        self.assertEqual(response.status_code, 302)
        tabla.insert.assert_called_once_with({**datos, "qr": "QR-COORD", "auth_user_id": "auth-uid"})

    def test_admin_puede_ver_qr_de_coordinador(self):
        coordinador = {**self.persona, "id": 7, "perfil": "coordinador", "qr": "QR-COORD"}
        with (
            patch.object(asistencia_app, "requiere_perfil", return_value=None),
            patch.object(asistencia_app, "obtener_persona", return_value=coordinador),
            patch.object(asistencia_app, "imagen_qr_base64", return_value="cG5n"),
        ):
            response = self.client.get("/personas/7/qr")
        self.assertEqual(response.status_code, 200)
        self.assertIn(b"data:image/png;base64,cG5n", response.data)

    def test_generador_reintenta_colision_y_retorna_codigo_disponible(self):
        tabla = MagicMock()
        consulta = tabla.select.return_value.eq.return_value.limit.return_value
        consulta.execute.side_effect = [
            SimpleNamespace(data=[{"id": 3}]),
            SimpleNamespace(data=[]),
        ]
        with (
            patch.object(asistencia_app, "generar_codigo_qr", side_effect=["QR-OCUPADO", "QR-LIBRE"]),
            patch.object(asistencia_app.supabase, "table", return_value=tabla),
        ):
            resultado = asistencia_app.generar_codigo_qr_unico()
        self.assertEqual(resultado, "QR-LIBRE")
        self.assertEqual(consulta.execute.call_count, 2)

    def test_qr_existente_se_muestra_como_imagen_y_ofrece_impresion(self):
        with (
            patch.object(asistencia_app, "requiere_perfil", return_value=None),
            patch.object(asistencia_app, "obtener_persona", return_value=self.persona),
            patch.object(asistencia_app, "imagen_qr_base64", return_value="cG5nLWJhc2U2NA==") as imagen,
        ):
            response = self.client.get("/personas/15/qr")
        self.assertEqual(response.status_code, 200)
        self.assertIn(b"data:image/png;base64,cG5nLWJhc2U2NA==", response.data)
        self.assertIn(b"Imprimir QR", response.data)
        self.assertIn(b"window.print()", response.data)
        imagen.assert_called_once_with("QR-PRUEBA-UNICO")

    def test_listado_admin_muestra_enlace_al_qr_sin_exponer_el_codigo(self):
        tabla = MagicMock()
        tabla.select.return_value.neq.return_value.order.return_value.range.return_value.execute.return_value = SimpleNamespace(
            data=[self.persona]
        )
        with (
            patch.object(asistencia_app, "requiere_perfil", return_value=None),
            patch.object(asistencia_app.supabase, "table", return_value=tabla),
        ):
            response = self.client.get("/personas")
        self.assertEqual(response.status_code, 200)
        self.assertIn(b"Ver / imprimir QR", response.data)
        self.assertIn(b"/personas/15/qr", response.data)
        self.assertNotIn(b"QR-PRUEBA-UNICO", response.data)

    def test_listado_admin_ofrece_generar_qr_si_falta(self):
        persona_sin_qr = {**self.persona, "qr": None}
        tabla = MagicMock()
        tabla.update.return_value.eq.return_value.is_.return_value.select.return_value.execute.return_value = SimpleNamespace(
            data=[{"id": 15, "qr": "QR-RECUPERADO"}]
        )
        tabla.select.return_value.neq.return_value.order.return_value.range.return_value.execute.return_value = SimpleNamespace(
            data=[persona_sin_qr]
        )
        with (
            patch.object(asistencia_app, "requiere_perfil", return_value=None),
            patch.object(asistencia_app.supabase, "table", return_value=tabla),
        ):
            response = self.client.get("/personas")
        self.assertEqual(response.status_code, 200)
        self.assertIn(b"Generar QR", response.data)
        self.assertIn(b"/personas/15/qr/generar", response.data)
        self.assertIn(b'name="csrf_token"', response.data)

    def test_administrador_puede_generar_qr_para_trabajador_antiguo(self):
        persona_sin_qr = {**self.persona, "qr": None}
        tabla = MagicMock()
        with (
            patch.object(asistencia_app, "requiere_perfil", return_value=None),
            patch.object(asistencia_app, "obtener_persona", return_value=persona_sin_qr),
            patch.object(asistencia_app, "generar_codigo_qr_unico", return_value="QR-RECUPERADO"),
            patch.object(asistencia_app.supabase, "table", return_value=tabla),
        ):
            response = self.client.post(
                "/personas/15/qr/generar",
                headers=self.headers,
            )
        self.assertEqual(response.status_code, 302)
        tabla.update.assert_called_once_with({"qr": "QR-RECUPERADO"})
        tabla.update.return_value.eq.assert_called_once_with("id", 15)
        tabla.update.return_value.eq.return_value.is_.assert_called_once_with("qr", "null")

    def test_imagen_qr_real_es_png_decodificable(self):
        if not QRCODE_AVAILABLE:
            self.skipTest("El paquete qrcode no está instalado en este entorno.")
        contenido = base64.b64decode(asistencia_app.imagen_qr_base64("QR-PRUEBA-UNICO"))
        self.assertTrue(contenido.startswith(b"\x89PNG\r\n\x1a\n"))

    def test_salida_sin_turno_abierto_devuelve_409(self):
        rpc = MagicMock()
        rpc.execute.side_effect = Exception(
            "NO_HAY_ENTRADA_ABIERTA"
        )

        auth, qr = self.preparar_autorizacion()
        with auth, qr, patch.object(
            asistencia_app.supabase, "rpc", return_value=rpc
        ):
            response = self.client.post(
                "/api/asistencia/salida",
                json={"qr": "QR-PRUEBA", "operacion_id": "12345678-1234-4234-8234-123456789abc",
                      "ocurrio_en": "2026-10-22T12:00:00Z", "ubicacion_estado": "no_disponible"},
                headers=self.headers,
            )

        self.assertEqual(response.status_code, 409)

    def test_coordinador_puede_consultar_su_qr_para_asistencia(self):
        coordinador = {"id": 7, "nombre": "Coordinador", "cargo": "Coordinador", "perfil": "coordinador", "estado": "activo", "qr": "QR-COORD"}
        auth = patch.object(asistencia_app, "verificar_coordinador_api", return_value=(self.coordinador, None))
        qr = patch.object(asistencia_app, "persona_por_qr", return_value=(coordinador, None))
        tabla = MagicMock()
        tabla.select.return_value.eq.return_value.is_.return_value.limit.return_value.execute.return_value = SimpleNamespace(data=[])
        with auth, qr, patch.object(asistencia_app.supabase, "table", return_value=tabla):
            response = self.client.post("/api/asistencia/qr", json={"qr": "QR-COORD"}, headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["accion"], "entrada")

    def test_coordinador_puede_registrar_su_propia_entrada_con_qr(self):
        coordinador = {"id": 7, "nombre": "Coordinador", "cargo": "Coordinador", "perfil": "coordinador", "estado": "activo", "qr": "QR-COORD"}
        auth = patch.object(asistencia_app, "verificar_coordinador_api", return_value=(self.coordinador, None))
        qr = patch.object(asistencia_app, "persona_por_qr", return_value=(coordinador, None))
        rpc = MagicMock()
        rpc.execute.return_value = SimpleNamespace(data={"trabajador_id": 7})
        with auth, qr, patch.object(asistencia_app.supabase, "rpc", return_value=rpc) as llamada_rpc:
            response = self.client.post("/api/asistencia/entrada", json={
                "qr": "QR-COORD", "cot": "COT-COORD", "proyecto": "Proyecto coordinador",
                "operacion_id": "12345678-1234-4234-8234-123456789abc",
                "ocurrio_en": "2026-10-22T12:00:00Z", "ubicacion_estado": "no_disponible",
            }, headers=self.headers)
        self.assertEqual(response.status_code, 201)
        self.assertEqual(llamada_rpc.call_args.args[1]["p_trabajador_id"], 7)
        self.assertEqual(llamada_rpc.call_args.args[1]["p_coordinador_id"], 7)

    def test_coordinador_puede_registrar_asistencia_con_qr_de_otro_coordinador(self):
        otro = {"id": 8, "nombre": "Otro", "cargo": "Coordinador", "perfil": "coordinador", "estado": "activo", "qr": "QR-OTRO"}
        auth = patch.object(asistencia_app, "verificar_coordinador_api", return_value=(self.coordinador, None))
        qr = patch.object(asistencia_app, "persona_por_qr", return_value=(otro, None))
        rpc = MagicMock()
        rpc.execute.return_value = SimpleNamespace(data={"id": 88, "trabajador_id": 8})
        with auth, qr, patch.object(asistencia_app.supabase, "rpc", return_value=rpc) as llamada_rpc:
            response = self.client.post("/api/asistencia/entrada", json={
                "qr": "QR-OTRO", "cot": "COT-X", "proyecto": "Proyecto X",
                "operacion_id": "12345678-1234-4234-8234-123456789abc",
                "ocurrio_en": "2026-10-22T12:00:00Z", "ubicacion_estado": "no_disponible",
            }, headers=self.headers)
        self.assertEqual(response.status_code, 201)
        self.assertEqual(llamada_rpc.call_args.args[1]["p_trabajador_id"], 8)
        self.assertEqual(llamada_rpc.call_args.args[1]["p_coordinador_id"], self.coordinador["id"])

    def test_ciclo_comprobable_entrada_y_salida_de_otro_coordinador_por_identificador(self):
        participante = {"id": 8, "nombre": "Coordinador de prueba", "cargo": "Coordinador", "perfil": "coordinador", "estado": "activo"}
        registro = {"id": 8801, "trabajador_id": 8, "fecha_entrada": None, "fecha_salida": None}
        query = MagicMock()
        query.select.return_value.eq.return_value.limit.return_value.execute.return_value = SimpleNamespace(data=[participante])
        llamadas = []

        class ResultadoRpc:
            def __init__(self, accion, argumentos):
                self.accion, self.argumentos = accion, argumentos
            def execute(self):
                llamadas.append((self.accion, self.argumentos.copy()))
                if self.accion.startswith("registrar_entrada"):
                    registro["fecha_entrada"] = self.argumentos["p_ocurrio_en"]
                else:
                    registro["fecha_salida"] = self.argumentos["p_ocurrio_en"]
                return SimpleNamespace(data=registro.copy())

        def rpc(accion, argumentos):
            return ResultadoRpc(accion, argumentos)

        with (
            patch.object(asistencia_app, "verificar_coordinador_api", return_value=(self.coordinador, None)),
            patch.object(asistencia_app.supabase, "table", return_value=query),
            patch.object(asistencia_app.supabase, "rpc", side_effect=rpc),
        ):
            entrada = self.client.post("/api/asistencia/entrada", json={
                "trabajador_id": 8, "cot": "COT-PRUEBA", "proyecto": "Proyecto de prueba",
                "operacion_id": "22345678-1234-4234-8234-123456789abc",
                "ocurrio_en": "2026-11-30T12:00:00Z", "ubicacion_estado": "no_disponible",
            }, headers=self.headers)
            salida = self.client.post("/api/asistencia/salida", json={
                "trabajador_id": 8,
                "operacion_id": "32345678-1234-4234-8234-123456789abc",
                "ocurrio_en": "2026-11-30T20:00:00Z", "ubicacion_estado": "no_disponible",
            }, headers=self.headers)

        self.assertEqual(entrada.status_code, 201)
        self.assertEqual(salida.status_code, 200)
        self.assertEqual([c[0] for c in llamadas], ["registrar_entrada_asistencia_offline", "registrar_salida_asistencia_offline"])
        self.assertEqual([c[1]["p_trabajador_id"] for c in llamadas], [8, 8])
        self.assertEqual([c[1]["p_coordinador_id"] for c in llamadas], [7, 7])
        self.assertEqual(entrada.get_json()["registro"]["id"], salida.get_json()["registro"]["id"])
        self.assertEqual(registro["trabajador_id"], 8)
        self.assertEqual(registro["fecha_entrada"], "2026-11-30T12:00:00+00:00")
        self.assertEqual(registro["fecha_salida"], "2026-11-30T20:00:00+00:00")

    def test_visita_exige_qr_de_coordinador_de_la_sesion(self):
        auth = patch.object(asistencia_app, "verificar_coordinador_api", return_value=(self.coordinador, None))
        qr = patch.object(asistencia_app, "persona_por_qr", return_value=(self.trabajador, None))
        with auth, qr, patch.object(asistencia_app.supabase, "rpc") as llamada_rpc:
            response = self.client.post("/api/visitas-tecnicas", json={
                "qr": "QR-PRUEBA", "latitud": 4.7, "longitud": -74.1,
                "precision_m": 10, "idempotency_key": "12345678-1234-4234-8234-123456789abc",
            }, headers=self.headers)
        self.assertEqual(response.status_code, 403)
        llamada_rpc.assert_not_called()

    def test_verificacion_de_qr_visita_rechaza_otro_coordinador(self):
        otro = {"id": 8, "nombre": "Otro", "cargo": "Coordinador", "perfil": "coordinador", "estado": "activo", "qr": "QR-OTRO"}
        auth = patch.object(asistencia_app, "verificar_coordinador_api", return_value=(self.coordinador, None))
        qr = patch.object(asistencia_app, "persona_por_qr", return_value=(otro, None))
        with auth, qr:
            response = self.client.post("/api/visitas-tecnicas/verificar-coordinador", json={"qr": "QR-OTRO"}, headers=self.headers)
        self.assertEqual(response.status_code, 403)

    def test_visita_rechaza_coordenadas_fuera_de_rango(self):
        coordinador_qr = {"id": 7, "nombre": "Coordinador", "cargo": "Coordinador", "perfil": "coordinador", "estado": "activo", "qr": "QR-COORD"}
        auth = patch.object(asistencia_app, "verificar_coordinador_api", return_value=(self.coordinador, None))
        with auth, patch.object(
            asistencia_app, "persona_por_qr", return_value=(coordinador_qr, None)
        ), patch.object(
            asistencia_app.supabase, "rpc"
        ) as llamada_rpc, patch.object(
            asistencia_app.supabase, "table", return_value=_empty_visits_table()
        ):
            response = self.client.post(
                "/api/visitas-tecnicas",
                json={
                    "qr": "QR-COORD", "latitud": 100,
                    "longitud": -74,
                    "precision_m": 10,
                    "proyecto": "Lugar de prueba",
                    "trabajador_id": None,
                    "coordinador_id": 7,
                    "ubicacion_estado": "obtenida",
                    "ocurrio_en": "2026-10-22T12:00:00Z",
                    "operacion_id":
                        "12345678-1234-4234-8234-123456789abc",
                },
                headers=self.headers,
            )

        self.assertEqual(response.status_code, 400)
        llamada_rpc.assert_not_called()

    def test_visita_con_clave_reutilizada_devuelve_409(self):
        rpc = MagicMock()
        rpc.execute.side_effect = Exception(
            "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_DATA"
        )

        coordinador_qr = {"id": 7, "nombre": "Coordinador", "cargo": "Coordinador", "perfil": "coordinador", "estado": "activo", "qr": "QR-COORD"}
        auth = patch.object(asistencia_app, "verificar_coordinador_api", return_value=(self.coordinador, None))
        with auth, patch.object(asistencia_app, "persona_por_qr", return_value=(coordinador_qr, None)), patch.object(
            asistencia_app.supabase, "rpc", return_value=rpc
        ), patch.object(asistencia_app.supabase, "table", return_value=_empty_visits_table()):
            response = self.client.post(
                "/api/visitas-tecnicas",
                json={
                    "qr": "QR-COORD", "latitud": 4.7,
                    "longitud": -74.1,
                    "precision_m": 10,
                    "proyecto": "Lugar de prueba",
                    "trabajador_id": None,
                    "coordinador_id": 7,
                    "ubicacion_estado": "obtenida",
                    "ocurrio_en": "2026-10-22T12:00:00Z",
                    "operacion_id":
                        "12345678-1234-4234-8234-123456789abc",
                },
                headers=self.headers,
            )

        self.assertEqual(response.status_code, 409)

    def test_visita_valida_asocia_coordinador_de_sesion_y_envia_rpc(self):
        coordinador_qr = {"id": 7, "nombre": "Coordinador", "cargo": "Coordinador", "perfil": "coordinador", "estado": "activo", "qr": "QR-COORD"}
        auth = patch.object(asistencia_app, "verificar_coordinador_api", return_value=(self.coordinador, None))
        rpc = MagicMock()
        rpc.execute.return_value = SimpleNamespace(data={"id": 9, "registrado_en": "2026-10-22T12:00:00Z"})
        with auth, patch.object(asistencia_app, "persona_por_qr", return_value=(coordinador_qr, None)), patch.object(
            asistencia_app.supabase, "rpc", return_value=rpc
        ) as llamada_rpc, patch.object(
            asistencia_app.supabase, "table", return_value=_empty_visits_table()
        ):
            response = self.client.post("/api/visitas-tecnicas", json={
                "qr": "QR-COORD", "latitud": 4.7, "longitud": -74.1,
                "proyecto": "Lugar de prueba", "trabajador_id": None,
                "coordinador_id": 7,
                "precision_m": 10, "ubicacion_estado": "obtenida",
                "ocurrio_en": "2026-10-22T12:00:00Z",
                "operacion_id": "12345678-1234-4234-8234-123456789abc",
            }, headers=self.headers)
        self.assertEqual(response.status_code, 201)
        self.assertEqual(llamada_rpc.call_args.args[1]["p_coordinador_id"], 7)
        self.assertEqual(llamada_rpc.call_args.args[1]["p_proyecto"], "Lugar de prueba")
        self.assertIsNone(llamada_rpc.call_args.args[1]["p_trabajador_id"])

    def test_identificacion_manual_de_visita_compara_con_el_coordinador_autenticado(self):
        auth = patch.object(asistencia_app, "verificar_coordinador_api", return_value=(
            {"id": 7, "perfil": "coordinador", "estado": "activo"}, None
        ))
        tabla = MagicMock()
        tabla.select.return_value.eq.return_value.limit.return_value.execute.return_value = SimpleNamespace(
            data=[{"id": 7, "nombre": "Coordinador", "identificacion": "ID-COORD"}]
        )
        with auth, patch.object(asistencia_app.supabase, "table", return_value=tabla):
            response = self.client.post(
                "/api/visitas-tecnicas/verificar-coordinador-identificacion",
                json={"identificacion": "ID-COORD"}, headers=self.headers,
            )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["coordinador"]["id"], 7)
        self.assertNotIn("identificacion", response.get_json()["coordinador"])
        with self.client.session_transaction() as user_session:
            self.assertEqual(user_session["visita_coordinador_verificado_id"], 7)

    def test_identificacion_ajena_no_verifica_al_coordinador_de_visita(self):
        auth = patch.object(asistencia_app, "verificar_coordinador_api", return_value=(
            {"id": 7, "perfil": "coordinador", "estado": "activo"}, None
        ))
        tabla = MagicMock()
        tabla.select.return_value.eq.return_value.limit.return_value.execute.return_value = SimpleNamespace(
            data=[{"id": 7, "nombre": "Coordinador", "identificacion": "ID-COORD"}]
        )
        with auth, patch.object(asistencia_app.supabase, "table", return_value=tabla):
            response = self.client.post(
                "/api/visitas-tecnicas/verificar-coordinador-identificacion",
                json={"identificacion": "ID-AJENA"}, headers=self.headers,
            )
        self.assertEqual(response.status_code, 403)
        with self.client.session_transaction() as user_session:
            self.assertNotIn("visita_coordinador_verificado_id", user_session)

    def test_visita_con_operario_activo_envia_participante_y_proyecto_al_rpc(self):
        auth = patch.object(asistencia_app, "verificar_coordinador_api", return_value=(
            {"id": 7, "perfil": "coordinador", "estado": "activo"}, None
        ))
        operario = {"id": 15, "nombre": "Operario", "cargo": "Operario", "perfil": "trabajador", "estado": "activo"}
        rpc = MagicMock()
        rpc.execute.return_value = SimpleNamespace(data={"id": 12})
        with self.client.session_transaction() as user_session:
            user_session["visita_coordinador_verificado_id"] = 7
        with auth, patch.object(asistencia_app, "persona_por_id_asistencia", return_value=(operario, None)), patch.object(
            asistencia_app.supabase, "rpc", return_value=rpc
        ) as llamada_rpc, patch.object(
            asistencia_app.supabase, "table", return_value=_empty_visits_table()
        ):
            response = self.client.post("/api/visitas-tecnicas", json={
                "coordinador_id": 7, "trabajador_id": 15, "proyecto": "Obra Central",
                "ubicacion_estado": "no_disponible", "ocurrio_en": "2026-10-23T12:00:00Z",
                "operacion_id": "12345678-1234-4234-8234-123456789abc",
            }, headers=self.headers)
        self.assertEqual(response.status_code, 201)
        self.assertEqual(llamada_rpc.call_args.args[1]["p_trabajador_id"], 15)
        self.assertEqual(llamada_rpc.call_args.args[1]["p_proyecto"], "Obra Central")

    def test_visita_registra_codigo_y_mensaje_interno_supabase_sin_exponerlo_al_cliente(self):
        auth = patch.object(asistencia_app, "verificar_coordinador_api", return_value=(
            {"id": 7, "perfil": "coordinador", "estado": "activo"}, None
        ))
        coordinador_qr = {
            "id": 7, "nombre": "Coordinador", "cargo": "Coordinador",
            "perfil": "coordinador", "estado": "activo", "qr": "QR-COORD",
        }

        class RpcSchemaError(Exception):
            code = "PGRST202"
            message = "Could not find the function with the supplied arguments in the schema cache."

        rpc = MagicMock()
        # El error simulado reproduce el formato del cliente Supabase sin hacer una llamada remota.
        rpc_error = RpcSchemaError("PGRST202: RPC signature does not match")
        rpc_error.message = "RPC signature does not match"
        rpc.execute.side_effect = rpc_error
        with auth, patch.object(asistencia_app, "persona_por_qr", return_value=(coordinador_qr, None)), patch.object(
            asistencia_app.supabase, "rpc", return_value=rpc
        ), patch.object(
            asistencia_app.supabase, "table", return_value=_empty_visits_table()
        ), self.assertLogs("app", level="WARNING") as captured:
            response = self.client.post("/api/visitas-tecnicas", json={
                "qr": "QR-COORD", "coordinador_id": 7, "proyecto": "Lugar de prueba",
                "trabajador_id": None, "ubicacion_estado": "no_disponible",
                "ocurrio_en": "2026-10-23T12:00:00Z",
                "operacion_id": "12345678-1234-4234-8234-123456789abc",
            }, headers=self.headers)

        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.get_json()["error"], "No se pudo guardar la visita. Revisa la conexión e inténtalo de nuevo.")
        self.assertIn("PGRST202", "\n".join(captured.output))
        self.assertIn("RPC signature does not match", "\n".join(captured.output))
        self.assertNotIn("QR-COORD", "\n".join(captured.output))

    def test_busqueda_participante_por_identificacion_rechaza_inactivo(self):
        auth = patch.object(asistencia_app, "verificar_coordinador_api", return_value=({"id": 7}, None))
        tabla = MagicMock()
        tabla.select.return_value.eq.return_value.limit.return_value.execute.return_value = SimpleNamespace(data=[{
            "id": 15, "nombre": "Operario", "cargo": "Operario", "perfil": "trabajador", "estado": "inactivo",
        }])
        with auth, patch.object(asistencia_app.supabase, "table", return_value=tabla):
            response = self.client.post("/api/visitas-tecnicas/buscar-operario", json={
                "identificacion": "ID-OPERARIO",
            }, headers=self.headers)
        self.assertEqual(response.status_code, 409)

    def test_busqueda_participante_activo_devuelve_solo_datos_minimos(self):
        auth = patch.object(asistencia_app, "verificar_coordinador_api", return_value=({"id": 7}, None))
        tabla = MagicMock()
        tabla.select.return_value.eq.return_value.limit.return_value.execute.return_value = SimpleNamespace(data=[{
            "id": 15, "nombre": "Operario", "cargo": "Operario", "perfil": "trabajador", "estado": "activo",
        }])
        with auth, patch.object(asistencia_app.supabase, "table", return_value=tabla):
            response = self.client.post("/api/visitas-tecnicas/buscar-operario", json={
                "identificacion": "ID-OPERARIO",
            }, headers=self.headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["operario"], {"id": 15, "nombre": "Operario", "cargo": "Operario"})

    def test_visita_sin_qr_requiere_verificacion_manual_firmada_en_sesion(self):
        auth = patch.object(asistencia_app, "verificar_coordinador_api", return_value=(
            {"id": 7, "perfil": "coordinador", "estado": "activo"}, None
        ))
        with auth, patch.object(asistencia_app.supabase, "rpc") as llamada_rpc:
            response = self.client.post("/api/visitas-tecnicas", json={
                "coordinador_id": 7, "proyecto": "Obra Central", "trabajador_id": None,
                "ubicacion_estado": "no_disponible", "ocurrio_en": "2026-10-23T12:00:00Z",
                "operacion_id": "12345678-1234-4234-8234-123456789abc",
            }, headers=self.headers)
        self.assertEqual(response.status_code, 403)
        llamada_rpc.assert_not_called()

if __name__ == "__main__":
    unittest.main()
