import os
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch

import requests

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
os.environ.setdefault("SUPABASE_URL", "http://127.0.0.1:54321")
os.environ.setdefault("SUPABASE_KEY", "test-anon-key")
os.environ.setdefault("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key")
os.environ.setdefault("FLASK_SECRET_KEY", "test-flask-secret")

try:
    import qrcode  # noqa: F401
except ImportError:
    sys.modules["qrcode"] = types.ModuleType("qrcode")

import app as asistencia_app  # noqa: E402


class InicioLoginTests(unittest.TestCase):
    def setUp(self):
        asistencia_app.app.config.update(TESTING=True)
        self.client = asistencia_app.app.test_client()

    def _enviar_login_mock(self, respuesta=None, error=None):
        self.client.get("/login")
        with self.client.session_transaction() as user_session:
            csrf = user_session["_csrf_token"]
        with patch.object(
            asistencia_app.requests,
            "post",
            side_effect=error if error else None,
            return_value=respuesta,
        ):
            return self.client.post(
                "/login",
                data={
                    "csrf_token": csrf,
                    "rol": "administrador",
                    "correo": "diagnostico@example.invalid",
                    "contrasena": "no-es-una-clave-real",
                },
                follow_redirects=True,
            )

    def test_login_distingue_proxy_caido_de_credenciales_incorrectas(self):
        error = requests.exceptions.ProxyError(
            "https://usuario:secreto@127.0.0.1:9"
        )
        with self.assertLogs(asistencia_app.app.logger, level="ERROR") as logs:
            response = self._enviar_login_mock(error=error)
        self.assertIn(b"proxy configurado", response.data)
        self.assertIn(b"No es un error de contrase\xc3\xb1a", response.data)
        self.assertNotIn(b"secreto", response.data)
        self.assertNotIn("secreto", "\n".join(logs.output))

    def test_login_muestra_credenciales_solo_para_error_clasificado(self):
        respuesta = types.SimpleNamespace(
            status_code=400,
            json=lambda: {
                "code": 400,
                "error_code": "invalid_credentials",
                "msg": "Invalid login credentials",
            },
        )
        response = self._enviar_login_mock(respuesta=respuesta)
        self.assertIn(b"El correo o la contrase\xc3\xb1a no son correctos", response.data)
        self.assertNotIn(b"No fue posible conectar", response.data)

    def test_login_no_clasifica_falla_500_como_credenciales_incorrectas(self):
        respuesta = types.SimpleNamespace(
            status_code=503,
            json=lambda: {"error_code": "service_unavailable"},
        )
        response = self._enviar_login_mock(respuesta=respuesta)
        self.assertIn(b"no est\xc3\xa1 disponible", response.data)
        self.assertNotIn(b"contrase\xc3\xb1a no son correctos", response.data)

    def test_inicio_sin_sesion_entrega_login_directamente(self):
        response = self.client.get("/")
        self.assertEqual(response.status_code, 200)
        self.assertIn(b"Acceso para coordinadores y administradores", response.data)
        self.assertIn(b'name="csrf_token"', response.data)
        self.assertNotIn(b"Sistema de Control de Asistencia</h1>", response.data)

    def test_login_muestra_logo_original_accesible_y_servible(self):
        response = self.client.get("/login")
        self.assertIn(b'alt="Logo Industrias 2RR"', response.data)
        self.assertIn(b"/static/img/logo-2rr.jpg", response.data)
        asset = self.client.get("/static/img/logo-2rr.jpg")
        self.assertEqual(asset.status_code, 200)
        self.assertEqual(asset.mimetype, "image/jpeg")

    def test_inicio_con_sesion_admin_redirige_a_panel_y_dashboard(self):
        with self.client.session_transaction() as user_session:
            user_session["usuario_id"] = "uid-admin"
        perfil = [{"id": 1, "perfil": "administrador", "estado": "activo"}]
        with patch.object(asistencia_app, "consultar_perfil", return_value=perfil):
            first = self.client.get("/")
            second = self.client.get(first.headers["Location"])
        self.assertEqual(first.headers["Location"], "/panel")
        self.assertEqual(second.headers["Location"], "/admin/dashboard")

    def test_inicio_con_sesion_coordinador_redirige_a_registro(self):
        with self.client.session_transaction() as user_session:
            user_session["usuario_id"] = "uid-coordinador"
        perfil = [{"id": 2, "perfil": "coordinador", "estado": "activo"}]
        with patch.object(asistencia_app, "consultar_perfil", return_value=perfil):
            first = self.client.get("/")
            second = self.client.get(first.headers["Location"])
        self.assertEqual(first.headers["Location"], "/panel")
        self.assertEqual(second.headers["Location"], "/coordinador/registro")

    def test_login_no_crea_bucle_si_la_sesion_ya_no_es_valida(self):
        with self.client.session_transaction() as user_session:
            user_session["usuario_id"] = "uid-inactivo"
        perfil = [{"id": 3, "perfil": "coordinador", "estado": "inactivo"}]
        with patch.object(asistencia_app, "consultar_perfil", return_value=perfil):
            response = self.client.get("/panel")
        self.assertEqual(response.headers["Location"], "/login")
        self.assertEqual(self.client.get("/login").status_code, 200)

    def test_error_temporal_de_supabase_no_cierra_sesion_del_centro(self):
        with self.client.session_transaction() as user_session:
            user_session["usuario_id"] = "uid-admin"
        error = requests.ConnectionError("https://user:secret@example.invalid")
        with self.assertLogs(asistencia_app.app.logger, level="WARNING") as logs:
            with patch.object(asistencia_app, "consultar_perfil", side_effect=error):
                response = self.client.get("/api/planilla/sync-status")
        self.assertEqual(response.status_code, 503)
        self.assertIn("Supabase", response.get_json()["error"])
        self.assertNotIn("secret", "\n".join(logs.output))
        with self.client.session_transaction() as user_session:
            self.assertEqual(user_session.get("usuario_id"), "uid-admin")

    def test_centro_rechaza_sesion_sin_perfil_activo_con_mensaje_claro(self):
        with self.client.session_transaction() as user_session:
            user_session["usuario_id"] = "uid-inactivo"
        perfil = [{"id": 3, "perfil": "coordinador", "estado": "inactivo"}]
        with patch.object(asistencia_app, "consultar_perfil", return_value=perfil):
            response = self.client.get("/api/planilla/sync-status")
        self.assertEqual(response.status_code, 403)
        self.assertIn("inactiva", response.get_json()["error"])

    def test_cerrar_sesion_devuelve_al_login_y_la_raiz(self):
        with self.client.session_transaction() as user_session:
            user_session["_csrf_token"] = "csrf-login-home"
            user_session["usuario_id"] = "uid-admin"
        response = self.client.post("/cerrar-sesion", data={"csrf_token": "csrf-login-home"})
        self.assertEqual(response.headers["Location"], "/login")
        with self.client.session_transaction() as user_session:
            self.assertNotIn("usuario_id", user_session)
        self.assertEqual(self.client.get("/").status_code, 200)


if __name__ == "__main__":
    unittest.main()
