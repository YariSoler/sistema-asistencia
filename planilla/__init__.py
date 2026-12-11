from __future__ import annotations

import os
import re
import hashlib
import json
from datetime import date, datetime, timezone, timedelta
from zoneinfo import ZoneInfo

import requests
from flask import Blueprint, current_app, jsonify, render_template, request, session


EXCEL_SHARE_URL = (
    os.getenv("MS_GRAPH_SHARE_URL")
    or "https://industrias2rr-my.sharepoint.com/:x:/r/personal/servicioalcliente_industrias2rr_com/_layouts/15/doc2.aspx?sourcedoc=%7BD595ACF2-FA58-4E12-B0C1-E49258261FE4%7D&file=PLANILLA%20ANUAL%20INDUSTRIAS%202RR%20(1).xlsx&action=default"
).strip()
PAGE_SIZE = 500
MAX_QUEUE_ROWS = 5000
CLEANUP_TZ = ZoneInfo("America/Bogota")


def _cleanup_cutoff(mode, today=None):
    today = today or datetime.now(CLEANUP_TZ).date()
    if mode == "trimestral":
        months = 3
    elif mode == "anual":
        months = 12
    elif mode == "todo":
        # Full cleanup preview includes every dated operational record,
        # including recent/future-dated test events; the executor still
        # protects open turns and active Worker leases.
        return date.max
    else:
        raise ValueError("periodo_invalido")
    month_index = today.year * 12 + today.month - 1 - months
    year, month0 = divmod(month_index, 12)
    month = month0 + 1
    # Clamp to the last valid day of the target month.
    first_next = date(year + (month == 12), 1 if month == 12 else month + 1, 1)
    last_day = (first_next - timedelta(days=1)).day
    return date(year, month, min(today.day, last_day))


def _cleanup_recommendation(last_run, months):
    if not last_run or not last_run.get("created_at"):
        return None
    last_date = _cleanup_local_date(last_run["created_at"])
    if not last_date:
        return None
    month_index = last_date.year * 12 + last_date.month - 1 + months
    year, month0 = divmod(month_index, 12)
    month = month0 + 1
    first_next = date(year + (month == 12), 1 if month == 12 else month + 1, 1)
    last_day = (first_next - timedelta(days=1)).day
    return date(year, month, min(last_date.day, last_day)).isoformat()


def _cleanup_local_date(value):
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(CLEANUP_TZ).date()
    except (TypeError, ValueError):
        try:
            return date.fromisoformat(str(value)[:10])
        except (TypeError, ValueError):
            return None


def _cleanup_event_date(event, control=None):
    event = event if isinstance(event, dict) else {}
    for value in (
        event.get("fecha_local"), event.get("fecha"), event.get("fecha_entrada"),
        event.get("entrada_ocurrio_en"), event.get("ocurrio_en"),
        (control or {}).get("fecha_local"),
    ):
        parsed = _cleanup_local_date(value)
        if parsed:
            return parsed
    return None


def _cleanup_rows(supabase, table, columns):
    rows = []
    offset = 0
    while offset < MAX_QUEUE_ROWS:
        page = supabase.table(table).select(columns).range(
            offset, offset + PAGE_SIZE - 1
        ).execute()
        batch = page.data or []
        rows.extend(batch)
        if len(batch) < PAGE_SIZE:
            return rows, False
        offset += PAGE_SIZE
    return rows, True


def _cleanup_preview(supabase, mode, today=None, include_novelties=True):
    """Read-only preview; an admin attestation is required before archiving data."""
    cutoff = _cleanup_cutoff(mode, today)
    columns = {
        "registros_asistencia": "id,trabajador_id,fecha_entrada,fecha_salida,entrada_operacion_id,salida_operacion_id",
        "visitas_tecnicas": "id,trabajador_id,coordinador_id,ocurrio_en,registrado_en,salida_ocurrio_en,requiere_salida",
        "novedades": "id,trabajador_id,fecha_inicio,fecha_fin",
        "act06_sheets_outbox": "operacion_id,estado,sincronizado_en,evento",
        "act06_operaciones": "operacion_id",
        "sheets_sync_control": "operacion_id,trabajador_id,fecha_local,estado_control,actualizado_en",
        "sheets_sync_partitions": "trabajador_id,fecha_local,operacion_id,estado",
        "sheets_sync_checkpoints": "trabajador_id,fecha_local,operacion_id,cell_hash,confirmado_en",
        "sheets_visitas_outbox": "visita_id,operacion_id,tipo,estado,sincronizado_en,desired_hash,cell_hash",
        "sheets_novedades_outbox": "event_id,novedad_id,trabajador_id,fecha_local,estado,desired_hash,projection_hash,sincronizado_en",
    }
    if not include_novelties:
        columns.pop("novedades")
        columns.pop("sheets_novedades_outbox")
    data = {}
    truncated = False
    for table, select in columns.items():
        rows, was_truncated = _cleanup_rows(supabase, table, select)
        data[table] = rows
        truncated = truncated or was_truncated

    attendance = data["registros_asistencia"]
    by_day = {}
    for row in attendance:
        day = _cleanup_local_date(row.get("fecha_entrada"))
        if day:
            by_day.setdefault((str(row.get("trabajador_id")), day), []).append(row)
    outbox = {str(row["operacion_id"]): row for row in data["act06_sheets_outbox"]}
    operations = {str(row["operacion_id"]) for row in data["act06_operaciones"]}
    controls = {str(row["operacion_id"]): row for row in data["sheets_sync_control"]}
    partitions = {(str(row.get("trabajador_id")), str(row.get("fecha_local"))[:10]) for row in data["sheets_sync_partitions"]}
    checkpoints = {(str(row.get("trabajador_id")), str(row.get("fecha_local"))[:10]): row for row in data["sheets_sync_checkpoints"]}
    visits_by_id = {}
    for row in data["sheets_visitas_outbox"]:
        visits_by_id.setdefault(str(row.get("visita_id")), []).append(row)
    novelty_by_id = {}
    for row in data.get("sheets_novedades_outbox", []):
        novelty_by_id.setdefault(str(row.get("novedad_id")), []).append(row)

    old_attendance_days = [key for key in by_day if key[1] < cutoff]
    eligible_attendance_days = []
    blocked_attendance_days = 0
    for worker_id, day in old_attendance_days:
        group = by_day[(worker_id, day)]
        op_ids = []
        safe = True
        for row in group:
            entry_id = row.get("entrada_operacion_id")
            exit_id = row.get("salida_operacion_id")
            if not row.get("fecha_salida"):
                safe = False
                break
            op_ids.extend(str(value) for value in (entry_id, exit_id) if value)
        if len(set(op_ids)) != len(op_ids):
            safe = False
        # Queue status (pending, canceled, retryable or failed) does not by
        # itself block archival cleanup; the admin confirms Excel is the archive
        # at execution time. Open turns remain protected.
        if safe:
            eligible_attendance_days.append((worker_id, day, group, set(op_ids)))
        else:
            blocked_attendance_days += 1

    old_visits = [row for row in data["visitas_tecnicas"] if (_cleanup_local_date(row.get("ocurrio_en") or row.get("registrado_en")) or date.max) < cutoff]
    eligible_visits = []
    blocked_visits = 0
    for visit in old_visits:
        related = visits_by_id.get(str(visit.get("id")), [])
        expected = 2 if visit.get("requiere_salida") else 1
        expected_types = ["entrada", "salida"] if visit.get("requiere_salida") else ["entrada"]
        safe = (not visit.get("requiere_salida") or bool(visit.get("salida_ocurrio_en")))
        if safe:
            eligible_visits.append(visit)
        else:
            blocked_visits += 1

    old_novelties = []
    eligible_novelties = []
    blocked_novelties = 0
    if include_novelties:
        old_novelties = [row for row in data["novedades"] if row.get("fecha_fin") and date.fromisoformat(str(row["fecha_fin"])[:10]) < cutoff]
        for novelty in old_novelties:
            start = date.fromisoformat(str(novelty["fecha_inicio"])[:10])
            end = date.fromisoformat(str(novelty["fecha_fin"])[:10])
            expected_days = (end - start).days + 1
            if end >= start and expected_days <= 366:
                eligible_novelties.append(novelty)
            else:
                blocked_novelties += 1

    eligible_op_ids = set()
    eligible_checkpoint_keys = set()
    candidate_attendance = []
    for worker_id, day, group, op_ids in eligible_attendance_days:
        eligible_op_ids.update(op_ids)
        candidate_attendance.extend(group)
        eligible_checkpoint_keys.add((worker_id, day.isoformat()))
    source_attendance_operation_ids = {
        str(operation_id)
        for row in attendance
        for operation_id in (row.get("entrada_operacion_id"), row.get("salida_operacion_id"))
        if operation_id
    }
    source_visit_operation_ids = {
        str(row.get("operacion_id")) for row in data["sheets_visitas_outbox"] if row.get("operacion_id")
    }
    for event_row in data["act06_sheets_outbox"]:
        operation_id = str(event_row.get("operacion_id") or "")
        if not operation_id or operation_id in source_attendance_operation_ids or operation_id in source_visit_operation_ids:
            continue
        control = controls.get(operation_id)
        event_day = _cleanup_event_date(event_row.get("evento"), control)
        if event_day and event_day < cutoff:
            eligible_op_ids.add(operation_id)
    candidate_outbox_ids = eligible_op_ids & set(outbox)
    candidate_controls = eligible_op_ids & set(controls)
    candidate_counts = {
        "asistencias": sum(len(item[2]) for item in eligible_attendance_days),
        "visitas": len(eligible_visits),
        "act06_operaciones": len(eligible_op_ids & operations),
        "act06_sheets_outbox": len(candidate_outbox_ids),
        "sheets_sync_control": len(candidate_controls),
        "sheets_sync_checkpoints": sum(1 for key in eligible_checkpoint_keys if key in checkpoints),
        "sheets_visitas_outbox": sum(len(visits_by_id.get(str(row["id"]), [])) for row in eligible_visits),
    }
    if include_novelties:
        candidate_counts["novedades"] = len(eligible_novelties)
        candidate_counts["sheets_novedades_outbox"] = sum(
            len(novelty_by_id.get(str(row["id"]), [])) for row in eligible_novelties
        )
    protected_counts = {
        "asistencias_abiertas_o_fecha_invalida": blocked_attendance_days,
        "visitas_incompletas": blocked_visits,
        "datos_anteriores_no_clasificados": 1 if truncated else 0,
    }
    if include_novelties:
        protected_counts["novedades_periodo_invalido"] = blocked_novelties
    targeted_operation_ids = {
        str(op_id)
        for row in attendance
        if (day := _cleanup_local_date(row.get("fecha_entrada"))) is not None and day < cutoff
        for op_id in (row.get("entrada_operacion_id"), row.get("salida_operacion_id"))
        if op_id
    }
    targeted_operation_ids.update(eligible_op_ids - source_attendance_operation_ids)
    targeted_states = [outbox[op_id].get("estado") for op_id in targeted_operation_ids if op_id in outbox]
    for visit in old_visits:
        targeted_states.extend(item.get("estado") for item in visits_by_id.get(str(visit.get("id")), []))
    if include_novelties:
        for novelty in old_novelties:
            targeted_states.extend(item.get("estado") for item in novelty_by_id.get(str(novelty.get("id")), []))
    status_counts = {
        "pendientes": sum(state in {"pendiente", "reintento", "reintentable"} for state in targeted_states),
        "fallidos": sum(state in {"error", "conflicto"} for state in targeted_states),
        "en_cuarentena": sum(state == "cuarentena" for state in targeted_states),
        "cancelados": sum(state == "cancelado" for state in targeted_states),
        "en_proceso": sum(state in {"enviando", "reservada", "en_vuelo"} for state in targeted_states),
        "sin_evidencia": sum(state is None for state in targeted_states) + sum(
            1 for op_id in targeted_operation_ids if op_id not in outbox
        ) + sum(
            max((2 if visit.get("requiere_salida") else 1) - len(visits_by_id.get(str(visit.get("id")), [])), 0)
            for visit in old_visits
        ),
    }
    if include_novelties:
        status_counts["sin_evidencia"] += sum(
            max((date.fromisoformat(str(novelty["fecha_fin"])[:10]) - date.fromisoformat(str(novelty["fecha_inicio"])[:10])).days + 1 - len(novelty_by_id.get(str(novelty.get("id")), [])), 0)
            for novelty in old_novelties if novelty.get("fecha_inicio") and novelty.get("fecha_fin")
        )
    blocked_total = sum(protected_counts.values())
    # A blocked historical record must be preserved, but it must not prevent
    # unrelated, fully verified records in the same period from being shown as
    # cleanup candidates. Truncated reads still fail closed.
    has_candidates = any(int(value or 0) > 0 for value in candidate_counts.values())
    return {
        "mode": mode,
        "cutoffDate": cutoff.isoformat(),
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "candidateCounts": candidate_counts,
        "protectedCounts": protected_counts,
        "blockedEvents": status_counts,
        "snapshotHash": hashlib.sha256(json.dumps({
            "mode": mode,
            "cutoff": cutoff.isoformat(),
            "attendance": sorted(str(row.get("id")) for row in candidate_attendance),
            "visits": sorted(str(row.get("id")) for row in eligible_visits),
            "novelties": sorted(str(row.get("id")) for row in eligible_novelties),
            "eligible": candidate_counts,
            "protected": protected_counts,
        }, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest(),
        "eligible": has_candidates and not truncated,
        "safeToExecute": has_candidates and not truncated,
        "executionEnabled": has_candidates and not truncated,
        "truncated": truncated,
        "candidateManifest": {
            "asistenciaIds": sorted(str(row.get("id")) for row in candidate_attendance),
            "visitaIds": sorted(str(row.get("id")) for row in eligible_visits),
            "novedadIds": sorted(str(row.get("id")) for row in eligible_novelties),
            "operationIds": sorted(eligible_op_ids),
        },
        "message": (
            "No hay históricos operativos anteriores al corte para depurar en Supabase."
            if not has_candidates else
            "Los estados pendiente, cancelado, por comprobar o con error no bloquean el periodo. "
            "Confirma que Excel conserva el histórico completo antes de ejecutar. "
            "Los turnos abiertos y registros incompletos se excluyen."
        ),
    }


def _all_rows(supabase, table: str, order_column: str = "creado_en"):
    result = []
    offset = 0
    truncated = False
    while offset < MAX_QUEUE_ROWS:
        query = supabase.table(table).select("*")
        if order_column:
            query = query.order(order_column, desc=True)
        page = query.range(offset, offset + PAGE_SIZE - 1).execute()
        data = page.data or []
        result.extend(data)
        if len(data) < PAGE_SIZE:
            return result, truncated
        offset += PAGE_SIZE
    truncated = True
    return result, truncated


def _parse_time(value):
    if not value:
        return None
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None


def _presentation_status(row, control=None, now=None):
    now = now or datetime.now(timezone.utc)
    state = str(row.get("estado") or "").strip().lower()
    control_state = str((control or {}).get("estado_control") or "").strip().lower()
    lease_until = _parse_time(row.get("lease_expires_at") or (control or {}).get("lease_expires_at"))
    active_lease = lease_until is not None and lease_until > now
    # Novelty outbox stores the post-readback confirmation as state
    # `verificada` plus its timestamp and the projection hashes. Unlike the
    # attendance/visit outboxes, it has no `cell_hash` column; the Worker RPC
    # only returns `confirmed=true` after comparing the observed cell hash to
    # the desired hash. Do not query a nonexistent column or misreport these
    # confirmed novelty events as unresolved.
    if state == "verificada":
        desired = row.get("desired_hash")
        projection = row.get("projection_hash")
        confirmed_at = _parse_time(row.get("sincronizado_en"))
        if desired and projection and confirmed_at:
            return "sincronizado", True
        return "atencion", False
    if state in {"sincronizado", "synced"}:
        desired = row.get("desired_hash") or (control or {}).get("desired_hash")
        actual = row.get("cell_hash") or (control or {}).get("cell_hash")
        if desired and actual and desired == actual:
            return "sincronizado", True
        return "atencion", False
    if state == "cancelado":
        return "cancelado", False
    if state in {"cuarentena", "quarantine"} or control_state == "cuarentena":
        return "cuarentena", False
    if active_lease or state in {"enviando", "reservada", "en_vuelo"} and lease_until is None:
        return "procesando", False
    if state in {"error", "error_permanente", "conflicto"} or control_state in {"conflicto", "error_permanente"}:
        return "atencion", False
    if state in {"pendiente", "reintento", "reintentar"} or control_state in {"pendiente", "reintento"}:
        available = _parse_time(row.get("disponible_desde") or (control or {}).get("disponible_desde"))
        if available is None or available <= now:
            return "reintentable", False
        return "pendiente", False
    if control_state in {"reservada", "en_vuelo"}:
        return "atencion", False
    return "atencion", False


def _can_retry(kind, status, error_code=None):
    # Only attendance currently has a read-only, exact-operation preflight.
    # Novelties and visits must never be offered a retry path that cannot prove
    # the exact target cell and its prior write state.
    return (
        status == "reintentable"
        and kind == "asistencia"
        and not _retry_blocked_by_error(error_code)
    )


def _retry_blocked_by_error(error_code):
    code = str(error_code or "").upper()
    return (
        "NOTALLOWED_FILE_CONTENT" in code
        or code.startswith("MS_GRAPH_HTTP_423")
        or "AMBIGUOUS_WRITE" in code
        or "WRITE_OUTCOME_AMBIGUOUS" in code
        or "CELL_FORMULA_CONFLICT" in code
        or "NO_SAFE_DESTINATION" in code
        or "ROW_NOT_UNIQUE" in code
        or code.startswith("MS_POWER_AUTOMATE_")
    )


def _recent_worker_runs(supabase, limit=20, now=None):
    now = now or datetime.now(timezone.utc)
    try:
        result = (
            supabase.table("sheets_worker_runs")
            .select("run_id,started_at,finished_at,status,source,processed_count,response_status,result_code")
            .order("started_at", desc=True)
            .limit(limit)
            .execute()
        )
        rows = result.data or []
    except Exception:
        # A missing migration must not be represented as a stopped Worker.
        return [], False
    runs = []
    for row in rows:
        item = dict(row)
        if item.get("status") == "running":
            started = _parse_time(item.get("started_at"))
            if started and (now - started).total_seconds() > 300:
                item["status"] = "interrupted"
                item["result_code"] = item.get("result_code") or "RUN_DID_NOT_FINISH"
        status = item.get("status")
        item["resultDetail"] = {
            "success": "El Worker terminó el ciclo y confirmó el procesamiento.",
            "no_events": "No había registros listos en la cola.",
            "with_errors": "El ciclo terminó, pero uno o más registros necesitan revisión.",
            "interrupted": "La ejecución quedó abierta más de cinco minutos; puede haber terminado por timeout o interrupción.",
            "busy": "Ya había otro ciclo activo; esta solicitud no inició un segundo ciclo.",
            "failed": "El Worker no pudo completar el ciclo.",
            "inspection": "Se completó una lectura de conciliación sin escribir datos.",
            "running": "El ciclo sigue en curso.",
        }.get(status, "Resultado no disponible.")
        item.pop("result_code", None)
        runs.append(item)
    return runs, True


def _event_recovery_details(error_code, status, confirmed):
    code = str(error_code or "").upper()
    if confirmed:
        return {
            "whatHappened": "Excel guardó el registro y la lectura posterior lo confirmó.",
            "excelState": "Confirmado por lectura de regreso.",
            "adminAction": "No hace falta ninguna acción.",
            "automaticResolution": False,
            "technicalRequired": False,
        }
    if status in {"pendiente", "reintentable"}:
        return {
            "whatHappened": "El registro sigue en cola y el Worker lo volverá a intentar automáticamente.",
            "excelState": "Todavía no confirmado por lectura de regreso.",
            "adminAction": "No necesitas actualizar esta pantalla ni pulsar otro botón. El Cron reintentará el registro.",
            "automaticResolution": True,
            "technicalRequired": False,
        }
    if _retry_blocked_by_error(code):
        return {
            "whatHappened": "El Worker detuvo el registro para evitar una escritura insegura.",
            "excelState": "La escritura no está confirmada; el resultado puede requerir conciliación.",
            "adminAction": "No lo reintentes. Se requiere corregir o revisar técnicamente el destino.",
            "automaticResolution": False,
            "technicalRequired": True,
        }
    if status == "procesando":
        return {
            "whatHappened": "El Worker está procesando el registro.",
            "excelState": "Aún no confirmado.",
            "adminAction": "Espera a que finalice y actualiza esta pantalla.",
            "automaticResolution": True,
            "technicalRequired": False,
        }
    return {
        "whatHappened": "La sincronización necesita revisión antes de otro intento.",
        "excelState": "No hay confirmación suficiente de Excel.",
        "adminAction": "No lo reintentes hasta conciliar el destino con el registro de origen.",
        "automaticResolution": False,
        "technicalRequired": True,
    }


def _collect_events(supabase):
    attendance, attendance_truncated = _all_rows(supabase, "act06_sheets_outbox")
    controls, controls_truncated = _all_rows(supabase, "sheets_sync_control")
    novelties, novelties_truncated = _all_rows(supabase, "sheets_novedades_outbox")
    visits, visits_truncated = _all_rows(supabase, "sheets_visitas_outbox")
    try:
        partitions, partitions_truncated = _all_rows(
            supabase, "sheets_sync_partitions", order_column="actualizado_en"
        )
        partition_state_available = not partitions_truncated
    except Exception:
        partitions, partitions_truncated = [], False
        partition_state_available = False
    partitions_by_worker_day = {
        (str(item.get("trabajador_id") or ""), str(item.get("fecha_local") or "")[:10]): item
        for item in partitions
    }
    control_by_operation = {
        str(row.get("operacion_id") or "").lower(): row for row in controls
    }
    raw = []
    for row in attendance:
        raw.append((row, "asistencia", row.get("evento") or {}, control_by_operation.get(str(row.get("operacion_id") or "").lower())))
    for row in novelties:
        raw.append((row, "novedad", row.get("payload") or {}, None))
    for row in visits:
        raw.append((row, "visita", row.get("evento") or {}, None))

    worker_ids = set()
    for row, kind, event, _control in raw:
        identity = event.get("trabajador_id") or event.get("coordinador_id") or row.get("trabajador_id")
        if identity is not None:
            worker_ids.add(str(identity))
    workers_by_id = {}
    if worker_ids:
        people = supabase.table("trabajadores").select("id,nombre,identificacion").in_("id", sorted(worker_ids)).execute().data or []
        workers_by_id = {str(person.get("id")): person for person in people}

    now = datetime.now(timezone.utc)
    events = []
    for row, kind, payload, control in raw:
        operation_id = str(row.get("operacion_id") or row.get("event_id") or "").lower()
        identity = payload.get("trabajador_id") or payload.get("coordinador_id") or row.get("trabajador_id")
        person = workers_by_id.get(str(identity), {})
        status, confirmed = _presentation_status(row, control, now)
        event_date = row.get("fecha_local") or payload.get("fecha_local") or payload.get("fecha") or payload.get("fecha_entrada") or payload.get("entrada_ocurrio_en")
        if isinstance(event_date, str) and len(event_date) >= 10:
            event_date = event_date[:10]
        last_attempt = row.get("actualizado_en") or control.get("actualizado_en") if control else row.get("actualizado_en")
        last_attempt = last_attempt or row.get("sincronizado_en") or row.get("creado_en")
        attempts = max(int(row.get("intentos") or 0), int((control or {}).get("intentos_control") or 0))
        error = row.get("ultimo_error") or (control or {}).get("ultimo_error")
        error_code = str(error or "").strip().upper()
        error_code = error_code if re.fullmatch(r"[A-Z0-9_.:-]{1,100}", error_code) else ""
        partition_blocked = (
            kind == "asistencia"
            and not confirmed
            and status in {"pendiente", "reintentable"}
            and (
                (str(identity or ""), str(event_date or "")[:10]) in partitions_by_worker_day
                or not partition_state_available
            )
        )
        if partition_blocked:
            status = "bloqueado"
        recovery = _event_recovery_details(error_code, status, confirmed)
        if partition_blocked:
            recovery = {
                "whatHappened": "El registro no avanzó porque su bloque de trabajador y fecha está protegido por una operación que sigue sin conciliar.",
                "excelState": "Excel no está confirmado para este evento. Hay una operación anterior que bloquea el mismo bloque.",
                "adminAction": "No lo reintentes todavía. Primero hay que conciliar la operación que mantiene protegido ese bloque; así se evita duplicar o sobrescribir datos.",
                "automaticResolution": False,
                "technicalRequired": True,
            }
        operation_match = re.search(
            r"(?:^|_)(POWER_AUTOMATE_RUN_SCRIPT|FILE_CONTENT|PATCH_CELL_RANGE|PATCH_CELL_FILL|READ_CELL_RANGE|READ_CELL_FILL|UPLOAD_SESSION_PUT|CREATE_UPLOAD_SESSION|CREATE_WORKBOOK_SESSION|CLOSE_WORKBOOK_SESSION)$",
            error_code,
        )
        events.append({
            "operationId": operation_id,
            "worker": person.get("nombre") or "Trabajador no encontrado",
            "identification": person.get("identificacion") or "",
            "date": str(event_date or ""),
            "type": str(row.get("tipo") or row.get("tipo_novedad") or payload.get("tipo") or kind),
            "kind": kind,
            "statusLabel": {"sincronizado": "Sincronizado", "pendiente": "Pendiente", "procesando": "Procesando", "reintentable": "Por comprobar", "bloqueado": "Bloqueado", "atencion": "Requiere atención", "cuarentena": "Cuarentena", "cancelado": "Cancelado"}.get(status, status),
            "status": status,
            "confirmed": confirmed,
            "sourceState": str(row.get("estado") or ""),
            "lastAttemptAt": str(last_attempt or ""),
            "attempts": attempts,
            "message": _error_message(error, status, kind),
            "errorCode": error_code or None,
            "graphOperation": operation_match.group(1) if operation_match else None,
            "confirmedAt": str(row.get("sincronizado_en") or ""),
            "availableAt": str(row.get("disponible_desde") or ""),
            "retryAllowed": (
                (
                    _can_retry(kind, status, error_code)
                    or (kind == "asistencia" and status == "cuarentena")
                )
                and not partition_blocked
                and os.getenv("SYNC_CENTER_PREFLIGHT_WORKER") == "safe-retry-v1"
            ),
            "whatHappened": recovery["whatHappened"],
            "whyItFailed": _error_message(error, status, kind),
            "excelState": recovery["excelState"],
            "adminAction": recovery["adminAction"],
            "automaticResolution": recovery["automaticResolution"],
            "technicalRequired": recovery["technicalRequired"],
        })
    events.sort(key=lambda item: item["lastAttemptAt"], reverse=True)
    return events, any((attendance_truncated, controls_truncated, novelties_truncated, visits_truncated, partitions_truncated))


def _sync_counts(events):
    counts = {key: 0 for key in ("sincronizado", "pendiente", "procesando", "atencion", "cuarentena", "reintentable", "bloqueado", "cancelado")}
    for event in events:
        status = event.get("status", "atencion")
        counts[status] = counts.get(status, 0) + 1
    return counts


def _new_confirmations(before, after):
    previously_confirmed = {
        event["operationId"] for event in before
        if event.get("confirmed") is True
    }
    return sum(
        1 for event in after
        if event.get("confirmed") is True and event.get("operationId") not in previously_confirmed
    )


def _post_cycle_metrics(before, after, worker_processed):
    counts = _sync_counts(after)
    before_status = {event["operationId"]: event.get("status") for event in before}
    failed = sum(
        1 for event in after
        if event.get("status") in {"atencion", "cuarentena"}
        and before_status.get(event["operationId"]) not in {"atencion", "cuarentena"}
    )
    return {
        "processed": max(0, int(worker_processed or 0)),
        "confirmed": _new_confirmations(before, after),
        "pending": counts["pendiente"] + counts["reintentable"] + counts["procesando"],
        "failed": failed,
        "attention": counts["atencion"] + counts["cuarentena"],
        "quarantined": counts["cuarentena"],
    }


def _error_message(code, status, kind=None):
    code = str(code or "")
    if "FILE_CONTENT_OPERATION_DISABLED" in code:
        return "Se bloqueó una ruta de escritura no autorizada. El libro no se modificó por esa ruta."
    if "NOTALLOWED_FILE_CONTENT" in code:
        return "SharePoint mantiene el libro ocupado. El registro queda en reintento automático; el Worker volverá a leer el libro y a guardar la nota cuando se libere."
    if code.startswith("MS_GRAPH_HTTP_423"):
        return "SharePoint bloqueó temporalmente el libro. El Cron lo reintentará automáticamente; el Worker volverá a leerlo antes de escribir y comprobará Excel al finalizar."
    if "FILE_CONTENT_DOWNLOAD_FAILED" in code:
        return "La descarga temporal del libro falló. El evento vuelve a la cola y el Worker lo reintentará automáticamente."
    if "POWER_AUTOMATE" in code:
        if "URL_MISSING" in code:
            return "Falta configurar el URL privado del flujo de comentarios en MS_POWER_AUTOMATE_COMMENTS_URL. Los valores de asistencia no se darán por sincronizados sin leer el comentario de regreso."
        if "SCOPE" in code or "CONSENT" in code or "TOKEN" in code or "401" in code or "403" in code:
            return "El flujo de comentarios rechazó la identidad o el token para su audiencia. Revisa la autorización delegada de Power Automate y la respuesta del flujo antes de reintentar."
        if "RESPONSE_NOT_SYNCHRONOUS" in code or "RESPONSE_INVALID" in code or "RESPONSE_MISMATCH" in code:
            return "El flujo no devolvió una confirmación síncrona con hoja, celda, operación y lectura del comentario. Agrega una respuesta HTTP después de Ejecutar script; no se marcará sincronizado solo por aceptar la solicitud."
        return "Falló la llamada al flujo de Office Scripts. El reintento queda bloqueado hasta conciliar el comentario de la operación."
    if "MS_GRAPH_NOVELTY_CELL_FORMULA_CONFLICT" in code:
        return "La celda de novedad del día contiene una fórmula. Se conservó intacta; revisa el destino propuesto en el Centro y elige una casilla vacía del mismo trabajador y fecha antes de reintentar."
    if "MS_GRAPH_NOVELTY_NO_SAFE_DESTINATION" in code:
        return "No hay una casilla vacía y sin fórmula en el bloque de ese día. No se modificó el libro; hace falta resolver el destino exacto desde el Centro antes de reintentar."
    if "MS_GRAPH_NOVELTY_CELL_DUPLICATE" in code:
        return "La categoría aparece en más de una casilla posible para ese día. No se hizo otra escritura; revisa el destino para evitar duplicados."
    if code == "UNCLASSIFIED_WORKER_ERROR":
        return "Supabase solo conservó el código genérico; el detalle original no está en los logs consultables. La operación sigue en conflicto y no se reintentará hasta conciliar su celda y recuperar la causa desde los registros de esa ejecución."
    if status == "sincronizado":
        return "Excel confirmó la lectura de los valores escritos."
    if status == "procesando":
        return "El Worker tiene el registro reservado; espera a que termine."
    if status == "reintentable":
        if kind == "visita":
            return "La visita está en la cola segura del Worker y se procesa en el ciclo normal para conservar el orden."
        return "Este registro está disponible para un reintento seguro."
    if status == "pendiente":
        return "El registro está pendiente del próximo ciclo automático."
    if status == "cuarentena":
        return "El registro está en cuarentena y requiere revisión antes de enviarse."
    if code == "MS_GRAPH_WORKER_ROW_NOT_UNIQUE":
        return "El nombre no identifica una sola fila en Excel. Revisa nombres duplicados o la asociación."
    if code.startswith("MS_GRAPH_HTTP_501") or code.startswith("MS_GRAPH_UPLOAD_SESSION_HTTP_501"):
        return "Microsoft no admite la operación solicitada en este momento. Se debe corregir la llamada correspondiente antes de volver a intentarla."
    if code == "SUPABASE_TRANSITION_NOT_CONFIRMED":
        return "La escritura pudo llegar a Excel, pero Supabase no la confirmó. Debe conciliarse antes de repetirla."
    if code == "MS_GRAPH_WORKER_ROW_NOT_UNIQUE":
        return "El Worker no pudo confirmar una sola fila para este nombre. La operación se detuvo sin escribir; verifica la coincidencia antes de reintentar."
    if code.startswith("MS_GRAPH_HTTP_423"):
        if "FILE_CONTENT" in code:
            return "SharePoint rechazó la operación FILE_CONTENT; no es un bloqueo temporal de celda. La ruta de carga del XLSX completo se considera obsoleta y este evento no se reenvía automáticamente."
        operation = next((name for name in ("PATCH_CELL_RANGE", "PATCH_CELL_FILL", "UPLOAD_SESSION_PUT", "CREATE_WORKBOOK_SESSION") if name in code), "Graph")
        return f"Microsoft bloqueó el libro durante {operation}. No se confirmó el resultado de la escritura; el destino debe leerse antes de habilitar otro intento para evitar duplicados."
    if code:
        return "El registro requiere revisión técnica antes de reintentarse. Se conserva sin forzar otra escritura."
    if status == "atencion":
        return "Supabase no tiene evidencia suficiente de lectura posterior de Excel para confirmar este registro. No se repetirá automáticamente."
    return "El registro requiere revisión técnica."


def _worker_call(payload):
    base = (os.getenv("SUPABASE_URL") or "").strip().rstrip("/")
    key = (os.getenv("SUPABASE_SERVICE_ROLE_KEY") or "").strip()
    if not base or not key:
        return 503, {"error": "worker_configuration_missing"}
    try:
        response = requests.post(
            f"{base}/functions/v1/sheets-worker",
            headers={"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json"},
            json=payload,
            timeout=(5, 95),
        )
    except requests.RequestException as exc:
        current_app.logger.warning("Sync Center Worker request failed (%s)", type(exc).__name__)
        return 503, {"error": "worker_unavailable"}
    try:
        body = response.json()
    except ValueError:
        body = {}
    return response.status_code, body if isinstance(body, dict) else {}


def register_planilla_routes(app, supabase, requiere_perfil, csrf_token=None):
    bp = Blueprint("planilla", __name__)

    @bp.before_request
    def admin_actual_requerido():
        response = requiere_perfil("administrador")
        if response is None:
            return None
        if request.path.startswith("/api/planilla/"):
            if isinstance(response, tuple):
                # Preserve a service-unavailable response from the profile check.
                return response
            if "usuario_id" not in session:
                return jsonify(error="Inicia sesión para continuar."), 401
            return jsonify(error="El Centro de sincronización está disponible solo para administradores activos."), 403
        return response

    @bp.get("/admin/planilla")
    def pagina():
        return render_template(
            "administrador/planilla.html",
            correo=session.get("correo", ""),
            anio=datetime.now().year,
            spreadsheet_url=EXCEL_SHARE_URL,
            active_page="planilla",
        )

    @bp.get("/admin/centro-sincronizacion")
    def centro_sincronizacion():
        return render_template(
            "administrador/centro_sincronizacion.html",
            correo=session.get("correo", ""),
            csrf=csrf_token() if csrf_token else "",
            active_page="sync_center",
        )

    @bp.get("/api/planilla/cleanup-status")
    def estado_depuration():
        try:
            result = (
                supabase.table("sheets_attendance_cleanup_runs")
                .select("run_id,mode,status,cutoff_date,created_at,candidate_counts,protected_counts")
                .order("created_at", desc=True)
                .limit(20)
                .execute()
            )
            rows = result.data or []
        except Exception as exc:
            current_app.logger.warning("Cleanup audit unavailable (%s)", type(exc).__name__)
            return jsonify(error="El registro de depuración todavía no está disponible en Supabase."), 503
        completed = [row for row in rows if row.get("status") == "completed"]
        last_quarterly = next((row for row in completed if row.get("mode") == "trimestral"), None)
        last_annual = next((row for row in completed if row.get("mode") == "anual"), None)
        today = datetime.now(CLEANUP_TZ).date()
        return jsonify(
            lastCleanup=completed[0] if completed else None,
            recentPreviews=rows[:5],
            nextQuarterlyRecommended=_cleanup_recommendation(last_quarterly, 3),
            nextAnnualRecommended=_cleanup_recommendation(last_annual, 12),
            neverExecuted=not completed,
            asOf=today.isoformat(),
            executionEnabled=True,
        )

    @bp.post("/api/planilla/cleanup-preview")
    def vista_previa_depuration():
        payload = request.get_json(silent=True) or {}
        mode = payload.get("mode")
        if mode not in {"trimestral", "anual"}:
            return jsonify(error="Selecciona una depuración trimestral o anual."), 400
        try:
            preview = _cleanup_preview(supabase, mode)
            if preview["eligible"] and not preview["truncated"]:
                audit_payload_manifest = preview.get("candidateManifest") or {}
            else:
                audit_payload_manifest = {"asistenciaIds": [], "visitaIds": [], "novedadIds": [], "operationIds": []}
            audit = supabase.table("sheets_attendance_cleanup_runs").insert({
                "mode": mode,
                "status": "preview_ready" if preview["eligible"] else "blocked",
                "actor_user_id": str(session.get("usuario_id") or ""),
                "cutoff_date": preview["cutoffDate"],
                "candidate_counts": preview["candidateCounts"],
                "protected_counts": preview["protectedCounts"],
                "blocked_events": preview["blockedEvents"],
                "snapshot_hash": preview["snapshotHash"],
                "candidate_manifest": audit_payload_manifest,
                "excel_backup_confirmed": False,
                "execution_enabled": False,
            }).execute()
            rows = audit.data or []
            if not rows:
                raise RuntimeError("cleanup_preview_audit_not_confirmed")
            preview["runId"] = rows[0].get("run_id")
        except Exception as exc:
            current_app.logger.warning("Cleanup preview failed safely (%s)", type(exc).__name__)
            return jsonify(error="No se pudo completar y registrar la vista previa. No se eliminó ningún dato."), 503
        return jsonify(preview)

    @bp.post("/api/planilla/cleanup-execute")
    def ejecutar_depuration():
        payload = request.get_json(silent=True) or {}
        run_id = str(payload.get("runId") or "")
        snapshot_hash = str(payload.get("snapshotHash") or "")
        actor_id = str(session.get("usuario_id") or "")
        if payload.get("confirmation") != "DEPURAR" or payload.get("excelBackupConfirmed") is not True:
            return jsonify(error="Confirma DEPURAR y el respaldo completo en Excel."), 400
        if not re.fullmatch(r"[0-9a-fA-F-]{36}", run_id) or not re.fullmatch(r"[0-9a-f]{64}", snapshot_hash):
            return jsonify(error="La vista previa no es válida. Genera una nueva."), 400
        try:
            result = supabase.rpc("execute_sheets_attendance_cleanup", {
                "p_run_id": run_id,
                "p_actor_user_id": actor_id,
                "p_snapshot_hash": snapshot_hash,
                "p_excel_backup_confirmed": True,
            }).execute()
            data = result.data
            if isinstance(data, list):
                data = data[0] if data else {}
            if not isinstance(data, dict) or data.get("status") != "completed":
                raise RuntimeError("cleanup_transaction_not_confirmed")
            current_app.logger.info(
                "Cleanup completed admin=%s run=%s cutoff=%s counts=%s",
                actor_id, run_id, data.get("cutoffDate"), json.dumps(data.get("deleted", {}), sort_keys=True),
            )
            data["mode"] = data.get("mode") or payload.get("mode")
            return jsonify(executionEnabled=True, **data)
        except Exception as exc:
            current_app.logger.warning("Cleanup transaction failed safely (%s)", type(exc).__name__)
            return jsonify(error="No se completó la depuración. La transacción se revirtió y no se eliminó parcialmente ningún dato."), 409

    @bp.post("/api/planilla/attendance-cleanup-preview")
    def vista_previa_depuration_asistencia():
        payload = request.get_json(silent=True) or {}
        mode = payload.get("mode")
        if mode not in {"trimestral", "anual", "todo"}:
            return jsonify(error="Selecciona una depuración trimestral, anual o total."), 400
        try:
            preview = _cleanup_preview(supabase, mode, include_novelties=False)
            manifest = preview.get("candidateManifest") or {}
            if preview["eligible"] and not preview["truncated"]:
                audit_manifest = {
                    "asistenciaIds": manifest.get("asistenciaIds", []),
                    "visitaIds": manifest.get("visitaIds", []),
                    "novedadIds": [],
                    "operationIds": manifest.get("operationIds", []),
                }
            else:
                audit_manifest = {"asistenciaIds": [], "visitaIds": [], "novedadIds": [], "operationIds": []}
            audit = supabase.table("sheets_attendance_cleanup_runs").insert({
                "mode": mode,
                "cleanup_scope": "asistencia",
                "status": "preview_ready" if preview["eligible"] else "blocked",
                "actor_user_id": str(session.get("usuario_id") or ""),
                "cutoff_date": preview["cutoffDate"],
                "candidate_counts": preview["candidateCounts"],
                "protected_counts": preview["protectedCounts"],
                "blocked_events": preview["blockedEvents"],
                "snapshot_hash": preview["snapshotHash"],
                "candidate_manifest": audit_manifest,
                "excel_backup_confirmed": False,
                "execution_enabled": False,
            }).execute()
            rows = audit.data or []
            if not rows:
                raise RuntimeError("attendance_cleanup_preview_audit_not_confirmed")
            preview["runId"] = rows[0].get("run_id")
            preview["cleanupScope"] = "asistencia"
        except Exception as exc:
            current_app.logger.warning("Attendance cleanup preview failed safely (%s)", type(exc).__name__)
            return jsonify(error="No se pudo completar y registrar la vista previa. No se eliminó ningún dato."), 503
        return jsonify(preview)

    @bp.post("/api/planilla/attendance-cleanup-execute")
    def ejecutar_depuration_asistencia():
        payload = request.get_json(silent=True) or {}
        run_id = str(payload.get("runId") or "")
        snapshot_hash = str(payload.get("snapshotHash") or "")
        actor_id = str(session.get("usuario_id") or "")
        if payload.get("confirmation") != "DEPURAR_ASISTENCIA" or payload.get("excelBackupConfirmed") is not True:
            return jsonify(error="Confirma DEPURAR_ASISTENCIA y el respaldo completo en Excel."), 400
        if not re.fullmatch(r"[0-9a-fA-F-]{36}", run_id) or not re.fullmatch(r"[0-9a-f]{64}", snapshot_hash):
            return jsonify(error="La vista previa no es válida. Genera una nueva."), 400
        try:
            audit = supabase.table("sheets_attendance_cleanup_runs").select(
                "run_id,cleanup_scope,status,actor_user_id,snapshot_hash,candidate_manifest"
            ).eq("run_id", run_id).eq("actor_user_id", actor_id).eq(
                "snapshot_hash", snapshot_hash
            ).eq("status", "preview_ready").limit(1).execute()
            rows = audit.data or []
            if not rows:
                return jsonify(error="La vista previa venció o cambió. Genera una nueva."), 409
            row = rows[0]
            manifest = row.get("candidate_manifest") or {}
            if row.get("cleanup_scope") != "asistencia" or manifest.get("novedadIds") != []:
                return jsonify(error="Esta operación no pertenece a la limpieza de asistencia y no se ejecutó."), 409

            result = supabase.rpc("execute_sheets_attendance_cleanup", {
                "p_run_id": run_id,
                "p_actor_user_id": actor_id,
                "p_snapshot_hash": snapshot_hash,
                "p_excel_backup_confirmed": True,
            }).execute()
            data = result.data
            if isinstance(data, list):
                data = data[0] if data else {}
            if not isinstance(data, dict) or data.get("status") != "completed":
                raise RuntimeError("attendance_cleanup_transaction_not_confirmed")
            current_app.logger.info(
                "Attendance history cleanup completed admin=%s run=%s cutoff=%s counts=%s",
                actor_id, run_id, data.get("cutoffDate"), json.dumps(data.get("deleted", {}), sort_keys=True),
            )
            data["mode"] = data.get("mode") or payload.get("mode")
            data["cleanupScope"] = "asistencia"
            return jsonify(executionEnabled=True, **data)
        except Exception as exc:
            current_app.logger.warning("Attendance cleanup transaction failed safely (%s)", type(exc).__name__)
            return jsonify(error="No se completó la limpieza. La transacción se revirtió sin borrar novedades ni datos maestros."), 409

    @bp.get("/api/planilla/sync-status")
    def estado_sincronizacion():
        events, partial = _collect_events(supabase)
        partial = partial or len(events) > 500
        counts = _sync_counts(events)
        pending = counts["pendiente"] + counts["reintentable"]
        attention = counts["atencion"] + counts["cuarentena"] + counts["bloqueado"]
        overall = (
            "sin_eventos" if not events
            else "requiere_atencion" if attention or counts["cancelado"]
            else "pendiente" if pending or counts["procesando"] or partial
            else "todo_sincronizado"
        )
        confirmed_times = [event["confirmedAt"] for event in events if event["status"] == "sincronizado" and event["confirmedAt"]]
        worker_runs, run_history_available = _recent_worker_runs(supabase)
        return jsonify({
            "enabled": True,
            "status": overall,
            "destination": "Microsoft Excel 365 en SharePoint",
            "counts": counts,
            "lastWorkerRunAt": worker_runs[0].get("started_at") if worker_runs else None,
            "lastConfirmedSyncAt": max(confirmed_times, default=None),
            "workerRunEvidence": (
                "Ejecuciones guardadas por el Worker. Una ejecución sin cierre por más de cinco minutos se muestra como interrumpida."
                if run_history_available
                else "El historial de ejecuciones todavía no está instalado. La falta de una marca no significa que el Worker esté detenido."
            ),
            "workerRunHistoryAvailable": run_history_available,
            "workerRuns": worker_runs,
            "partial": partial,
            "events": events[:500],
        })

    @bp.post("/api/planilla/sync-now")
    def sincronizar_ahora():
        before, before_partial = _collect_events(supabase)
        status_code, result = _worker_call({"source": "admin_sync_center"})
        after, after_partial = _collect_events(supabase)
        user_id = str(session.get("usuario_id") or "")
        current_app.logger.info(
            "Sync Center action=sync_now admin=%s at=%s worker_status=%s",
            user_id, datetime.now(timezone.utc).isoformat(), str(result.get("status") or result.get("error") or "unknown"),
        )
        metrics = _post_cycle_metrics(before, after, result.get("processed"))
        partial = before_partial or after_partial
        if partial:
            metrics["confirmed"] = 0
        worker_completed = status_code < 300 and result.get("status") in {"completed", "idle"}
        if metrics["confirmed"]:
            message = "Se observaron " + str(metrics["confirmed"]) + " nueva(s) confirmación(es) entre las consultas a Supabase."
        elif worker_completed:
            message = "El Worker terminó el ciclo, pero no apareció una nueva sincronización confirmada en Supabase."
        else:
            message = "El Worker no completó el ciclo. No se cuenta ninguna operación como sincronizada."
        return jsonify({
            "httpStatus": status_code,
            "workerStatus": result.get("status") or result.get("error") or "unknown",
            **metrics,
            "partial": partial,
            "message": message,
        }), (200 if status_code < 500 else 503)

    @bp.post("/api/planilla/retry-recoverable")
    def reintentar_recuperables():
        return jsonify(error="El reintento masivo está deshabilitado para evitar reenvíos sin conciliación individual."), 409

    @bp.post("/api/planilla/sync-events/<operation_id>/inspect")
    def inspeccionar_evento_para_reintento(operation_id):
        if not re.fullmatch(r"[0-9a-fA-F-]{36}", operation_id):
            return jsonify(error="Identificador de evento inválido."), 400
        if os.getenv("SYNC_CENTER_PREFLIGHT_WORKER") != "safe-retry-v1":
            return jsonify(error="La versión segura de inspección del Worker todavía no está habilitada."), 409
        events, _partial = _collect_events(supabase)
        event = next((item for item in events if item["operationId"] == operation_id.lower()), None)
        if not event:
            return jsonify(error="No encontramos ese registro en la cola."), 404
        inspectable = (
            event["kind"] == "asistencia"
            and (
                event["status"] == "cuarentena"
                or _can_retry(event["kind"], event["status"], event.get("errorCode"))
            )
        )
        if not inspectable:
            return jsonify(error="Este tipo o estado no admite una inspección de reintento individual."), 409
        status_code, inspection = _worker_call({
            "mode": "inspect_retry_operation",
            "operation_id": operation_id.lower(),
            "source": "sync_center_preflight",
        })
        if (
            status_code >= 300
            or inspection.get("status") != "inspection"
            or inspection.get("writePerformed") is not False
        ):
            return jsonify(
                safeToRetry=False,
                message="No se pudo comprobar Excel sin escribir. El evento no se reintentó.",
                diagnosticCode=inspection.get("diagnostic"),
            ), 409
        safe_to_retry = inspection.get("safeToRetry") is True
        excel_state = str(inspection.get("excelState") or "unknown")
        summaries = {
            "destination_contains_data": "Excel ya contiene información en el bloque previsto. El reintento se bloqueó para evitar duplicados.",
            "formula_present": "La celda prevista contiene una fórmula. Se conservó intacta y el reintento se bloqueó.",
            "destination_empty": "La lectura confirmó un destino vacío y sin fórmulas. Puedes revisar y confirmar un único reintento.",
            "projection_already_complete": "Excel ya contiene los datos y comentarios esperados. El Worker puede conciliar y confirmar sin duplicar información.",
            "projection_incomplete_safe_to_complete": "La lectura encontró datos faltantes en un destino validado. El Worker puede completar solo la parte faltante y verificarla.",
            "quarantine_evidence_mismatch": "La atestación no coincide con el intento anterior. No se reclamó ni se escribió Excel.",
        }
        return jsonify(
            safeToRetry=safe_to_retry,
            excelState=excel_state,
            diagnosticCode=inspection.get("diagnostic"),
            message=(
                str(inspection.get("summary") or summaries.get(excel_state) or "La lectura no demostró que el destino sea seguro. No se reintentó.")
                if not safe_to_retry
                else summaries.get(excel_state, str(inspection.get("summary") or "El destino pasó la revisión segura."))
            ),
        )

    @bp.post("/api/planilla/sync-events/<operation_id>/retry")
    def reintentar_evento(operation_id):
        if not re.fullmatch(r"[0-9a-fA-F-]{36}", operation_id):
            return jsonify(error="Identificador de evento inválido."), 400
        events, _partial = _collect_events(supabase)
        event = next((item for item in events if item["operationId"] == operation_id.lower()), None)
        if not event:
            return jsonify(error="No encontramos ese registro en la cola."), 404
        quarantined = event.get("kind") == "asistencia" and event.get("status") == "cuarentena"
        if not event["retryAllowed"] or (not quarantined and _retry_blocked_by_error(event.get("errorCode"))):
            return jsonify(error="El registro no es elegible para un reintento seguro.", status=event["status"]), 409
        if os.getenv("SYNC_CENTER_PREFLIGHT_WORKER") != "safe-retry-v1":
            return jsonify(error="El Worker desplegado todavía no ofrece una inspección previa de solo lectura. No se ha enviado ni modificado Excel."), 409
        inspection_code, inspection = _worker_call({"mode": "inspect_retry_operation", "operation_id": operation_id.lower(), "source": "sync_center_preflight"})
        if (
            inspection_code >= 300
            or inspection.get("status") != "inspection"
            or inspection.get("writePerformed") is not False
            or inspection.get("safeToRetry") is not True
        ):
            return jsonify(error="La comprobación previa no confirmó que la proyección completa sea segura. El evento no se reenvió.", inspection=inspection.get("summary"), diagnosticCode=inspection.get("diagnostic")), 409
        if request.get_json(silent=True) != {"confirm": True}:
            return jsonify(
                confirmationRequired=True,
                message="La lectura de Excel permite un intento individual. Confirma para continuar.",
            ), 200
        status_code, result = _worker_call({"mode": "process_operation", "operation_id": operation_id.lower(), "source": "sync_center_quarantine" if quarantined else "sync_center"})
        user_id = str(session.get("usuario_id") or "")
        current_app.logger.info(
            "Sync Center action=retry admin=%s operation=%s at=%s worker_status=%s",
            user_id, operation_id.lower(), datetime.now(timezone.utc).isoformat(), str(result.get("status") or result.get("error") or "unknown"),
        )
        current, partial = _collect_events(supabase)
        latest = next((item for item in current if item["operationId"] == operation_id.lower()), None)
        confirmed = bool(
            status_code < 300
            and result.get("status") == "completed"
            and result.get("operation_id") == operation_id.lower()
            and latest and latest.get("confirmed") is True
            and not partial
        )
        if confirmed:
            message = "Excel y Supabase confirman la sincronización."
        elif latest and latest["status"] == "procesando":
            message = "El evento sigue procesándose; espera antes de volver a intentarlo."
        elif latest and latest["status"] == "reintentable":
            message = "El evento sigue pendiente para el siguiente ciclo seguro del Worker."
        else:
            message = "No hay confirmación de lectura en Supabase; el evento no se marcará como sincronizado."
        return jsonify({"workerStatus": result.get("status") or result.get("error") or "unknown", "confirmed": confirmed, "message": message}), (200 if status_code < 500 else 503)

    app.register_blueprint(bp)
