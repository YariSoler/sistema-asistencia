from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def test_novedad_outbox_payload_preserves_reason_and_full_period_per_day():
    sql = (ROOT / "supabase/migrations/202612010001_sheets_novedad_outbox_motivo.sql").read_text(encoding="utf-8")
    normalized = " ".join(sql.lower().split())
    assert "'motivo', new.motivo" in normalized
    assert "'fecha_inicio', new.fecha_inicio" in normalized
    assert "'fecha_fin', new.fecha_fin" in normalized
    assert "generate_series(new.fecha_inicio, new.fecha_fin" in normalized
    assert "insert into public.sheets_novedades_outbox" in normalized
    assert "on conflict (event_id) do nothing" in normalized
    assert "new.motivo is not distinct from old.motivo" in normalized
