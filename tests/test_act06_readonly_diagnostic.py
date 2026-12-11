import re
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[1]
SQL_PATH = ROOT / "supabase/diagnostics/act06_contracts_readonly.sql"


def test_act06_diagnostic_contains_only_read_queries():
    source = SQL_PATH.read_text(encoding="utf-8")
    code = re.sub(r"(?m)--.*$", "", source)
    statements = [item.strip() for item in code.split(";") if item.strip()]
    assert statements
    assert all(re.match(r"(?is)^(SELECT|WITH)\b", statement) for statement in statements)
    assert not re.search(
        r"(?i)\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|TRUNCATE|MERGE|CALL|DO|GRANT|REVOKE|COPY|REFRESH|VACUUM|ANALYZE|LOCK)\b",
        code,
    )


def test_act06_diagnostic_reads_catalogs_and_aggregates_without_event_payloads():
    source = SQL_PATH.read_text(encoding="utf-8").lower()
    for expected in (
        "registrar_entrada_asistencia_offline",
        "registrar_salida_asistencia_offline",
        "_sheets_seed_control",
        "list_sheets_outbox_candidates",
        "claim_sheets_outbox_batch_for_operations",
        "complete_sheets_sync_event",
        "defer_sheets_sync_event",
        "fail_sheets_sync_event",
        "quarantine_sheets_sync_event",
        "act06_operaciones",
        "sheets_sync_control",
        "pg_get_constraintdef",
        "pg_indexes",
        "pg_policies",
        "pg_catalog.aclexplode",
        "generate_series",
        "definicion_segmento",
        "4000",
    ):
        assert expected in source
    assert "evento," not in source
    assert "from public.act06_sheets_outbox" in source
    assert "group by tipo, estado" in source
    assert '::"char"' in source and "acldefault((case when c.relkind = 's'" in source


def test_exact_exit_migration_targets_and_confirms_the_selected_attendance_record():
    migration = ROOT / "supabase/migrations/20261125_exact_attendance_exit.sql"
    if not migration.is_file():
        pytest.skip(
            "historical migration source is not included in this checkout; "
            "the live RPC contract and Flask argument mapping are verified separately"
        )
    sql = migration.read_text(encoding="utf-8").lower()
    assert "where id = p_registro_asistencia_id" in sql
    assert "and trabajador_id = p_trabajador_id" in sql
    assert "and fecha_salida is null" in sql
    assert "existente.resultado ->> 'id' is distinct from p_registro_asistencia_id::text" in sql
    assert "existente.resultado ->> 'trabajador_id' is distinct from p_trabajador_id::text" in sql
