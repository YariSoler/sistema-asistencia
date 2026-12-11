import { projectGraphAttendanceDay } from "./microsoft_graph_attendance_projection.ts";
import type { GraphAttendanceSegment } from "./microsoft_graph_attendance.ts";
import {
  resolveExcelAttendanceDayLayout,
  resolveTransferLegendCell,
  transferLegendCells,
} from "./microsoft_graph_layout.ts";
import {
  excelUsedRangeReference,
  projectGraphNovelty,
} from "./microsoft_graph_novelty.ts";
import { connectConfiguredExcel } from "./microsoft_graph_runtime.ts";
import type { ManagedExcelNoteWriter } from "./microsoft_graph_excel_notes.ts";

type Obj = Record<string, unknown>;
interface GraphProjectionResult {
  projectionHash: string;
  cellHash: string;
  desiredHash?: string;
  previousHash?: string;
}
const CUTOVER = "2026-11-27T22:12:29.000Z";
const QUARANTINE_TERMINATION_GRACE_MS = 10 * 60 * 1000;
const PROTECTED = new Set([
  "48639f21-6a6d-4866-96ea-2abf9d38adb1",
  "48b4542b-081e-4b0a-b595-acf5fb8a79e3",
  "40ff9688-efa2-4b29-8119-c6fd142830dc",
]);

class SupabaseApi {
  constructor(
    private readonly base: string,
    private readonly key: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private async request(url: string, init: RequestInit = {}): Promise<unknown> {
    const response = await this.fetcher(url, {
      ...init,
      headers: {
        apikey: this.key,
        Authorization: `Bearer ${this.key}`,
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) {
      const endpoint =
        new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "root";
      throw Object.assign(
        new Error(`SUPABASE_API_FAILURE_${response.status}_${endpoint}`),
        { status: response.status },
      );
    }
    if (response.status === 204) return null;
    const body = await response.text();
    return body ? JSON.parse(body) : null;
  }

  rpc(name: string, args: Obj): Promise<unknown> {
    return this.request(`${this.base}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
  }

  rest(path: string): Promise<unknown> {
    return this.request(`${this.base}/rest/v1/${path}`);
  }

  insert(path: string, value: Obj): Promise<unknown> {
    return this.request(`${this.base}/rest/v1/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify(value),
    });
  }

  patch(path: string, value: Obj): Promise<unknown> {
    return this.request(`${this.base}/rest/v1/${path}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify(value),
    });
  }
}

interface WorkerRunContext {
  api?: SupabaseApi;
  runId?: string;
  startedAt?: string;
  source?: string;
  mode?: string;
}

function classifyWorkerRun(response: Response, body: Obj): string {
  const status = String(body.status ?? "");
  const processed = Number(body.processed ?? 0);
  if (status === "inspection") return "inspection";
  if (status === "busy") return "busy";
  if (status === "idle") return "no_events";
  if (status === "not_claimable" || status === "raced") return "with_errors";
  if (response.status >= 500 || response.status >= 400) {
    return processed > 0 ? "with_errors" : "failed";
  }
  if (status === "completed" && processed > 0) return "success";
  if (status === "completed" && processed === 0) return "no_events";
  return "with_errors";
}

function safeRunCode(body: Obj): string | null {
  const raw = String(body.diagnostic ?? body.error ?? body.status ?? "");
  return /^[A-Z0-9][A-Z0-9_.:-]{0,99}$/i.test(raw) ? raw : null;
}

function rows(data: unknown): Obj[] {
  const record =
    typeof data === "object" && data !== null && !Array.isArray(data)
      ? data as Obj
      : null;
  const raw = record?.data ?? data;
  return Array.isArray(raw)
    ? raw.filter((item): item is Obj =>
      typeof item === "object" && item !== null && !Array.isArray(item)
    )
    : typeof raw === "object" && raw !== null
    ? [raw as Obj]
    : [];
}

interface QuarantineAttestationApi {
  rest(path: string): Promise<unknown>;
  rpc(name: string, args: Obj): Promise<unknown>;
}

/**
 * Persist termination evidence only after the prior Edge invocation could no
 * longer be alive. The database RPC independently checks the same 10-minute
 * bound, both quarantine rows, matching attempt/lease fields, and open runs.
 * It never claims or releases an operation.
 */
export async function recordExpiredQuarantineAttestations(
  api: QuarantineAttestationApi,
  now = Date.now,
): Promise<number> {
  const controls = rows(await api.rest(
    "sheets_sync_control?select=operacion_id,attempt_id,estado_control,request_deadline&estado_control=eq.cuarentena&request_deadline=not.is.null&limit=100",
  ));
  let recorded = 0;
  for (const control of controls) {
    const operationId = String(control.operacion_id ?? "").toLowerCase();
    const attemptId = String(control.attempt_id ?? "").toLowerCase();
    const deadline = Date.parse(String(control.request_deadline ?? ""));
    if (
      !/^[0-9a-f-]{36}$/.test(operationId) ||
      !/^[0-9a-f-]{36}$/.test(attemptId) ||
      PROTECTED.has(operationId) ||
      control.estado_control !== "cuarentena" ||
      !Number.isFinite(deadline) ||
      now() < deadline + QUARANTINE_TERMINATION_GRACE_MS
    ) continue;

    const response = await api.rpc(
      "record_sheets_quarantine_termination_attestation",
      { p_operation_id: operationId, p_prior_attempt_id: attemptId },
    );
    const result = (Array.isArray(response) ? response[0] : response) as
      | Obj
      | null;
    if (
      result?.accepted === true &&
      result.operation_id === operationId &&
      result.attempt_id === attemptId &&
      Date.parse(String(result.terminated_at ?? "")) >= deadline +
        QUARANTINE_TERMINATION_GRACE_MS
    ) {
      if (result.created === true) recorded++;
    }
  }
  return recorded;
}

function containsPruebaMarker(value: unknown): boolean {
  return JSON.stringify(value ?? {}).toLocaleUpperCase().includes("PRUEBA");
}

function safeDiagnostic(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error))
    .toUpperCase();
  const operation = (error as { operation?: unknown } | null)?.operation;
  const safeCode = /^[A-Z0-9][A-Z0-9_.:-]{0,79}$/.test(message)
    ? message
    : "UNCLASSIFIED_WORKER_ERROR";
  const safeOperation = typeof operation === "string" &&
      /^(CREATE_UPLOAD_SESSION|CREATE_WORKBOOK_SESSION|CLOSE_WORKBOOK_SESSION|UPLOAD_SESSION_PUT|PATCH_CELL_FILL|READ_CELL_FILL|PATCH_CELL_RANGE|READ_CELL_RANGE|FILE_CONTENT|WORKSHEET|GRAPH_[A-Z]+)$/
        .test(operation)
    ? operation
    : "";
  return safeOperation ? `${safeCode}_${safeOperation}` : safeCode;
}

export function shouldRetryNoveltyAfterAmbiguousReadback(
  diagnostic: string,
  status: number,
): boolean {
  return diagnostic.startsWith("MS_GRAPH_RECONCILIATION_NOVELTY_") ||
    /(?:READBACK_MISMATCH|NOTE_NOT_PRESENT|FILL_NOT_PRESENT)/.test(
      diagnostic,
    ) || status === 423 || status === 429 || status >= 500;
}

/** Keep the concrete Graph operation for 501 responses in Outbox diagnostics.
 * Other status codes retain their established values because SQL recovery
 * procedures (notably the SharePoint 423 path) match those exact codes. */
export function safeRetryErrorCode(error: unknown, status: number): string {
  const diagnostic = safeDiagnostic(error);
  if (diagnostic === "MS_GRAPH_FILE_CONTENT_OPERATION_DISABLED") {
    return diagnostic;
  }
  if (status === 423 && diagnostic.includes("NOTALLOWED_FILE_CONTENT")) {
    return "MS_GRAPH_HTTP_423_NOTALLOWED_FILE_CONTENT_FILE_CONTENT";
  }
  if (status !== 501) {
    const operation = (error as { operation?: unknown } | null)?.operation;
    if (typeof operation === "string" && /^[A-Z_]{2,40}$/.test(operation)) {
      return `MS_GRAPH_HTTP_${status || "UNKNOWN"}_${operation}`.slice(0, 80);
    }
    return `MS_GRAPH_HTTP_${status || "UNKNOWN"}`;
  }
  return diagnostic !== "UNCLASSIFIED_WORKER_ERROR"
    ? diagnostic.slice(0, 80)
    : "MS_GRAPH_HTTP_501";
}

function syncStageLog(
  operationId: string,
  eventType: string,
  stage: string,
  error?: unknown,
): Record<string, string> {
  const safeOperationId = /^[0-9a-f-]{36}$/i.test(operationId)
    ? operationId.toLowerCase()
    : "unknown";
  const safeEventType = ["entrada", "salida", "novedad", "visita"].includes(
      eventType,
    )
    ? eventType
    : "unknown";
  const safeStage = /^[a-z][a-z0-9_]{1,39}$/.test(stage) ? stage : "unknown";
  return {
    operationId: safeOperationId,
    eventType: safeEventType,
    stage: safeStage,
    ...(error === undefined ? {} : { diagnostic: safeDiagnostic(error) }),
  };
}

export function safeInspectionDiagnostic(
  stage: string,
  error: unknown,
): string {
  const safeStage = /^[A-Z0-9_]{1,32}$/.test(stage) ? stage : "UNKNOWN";
  const message = error instanceof Error ? error.message : String(error);
  const code = /(?:timed?\s*out|timeout|aborted|abort signal)/i.test(message)
    ? "REQUEST_TIMEOUT"
    : safeDiagnostic(error);
  return `INSPECTION_${safeStage}_${code}`;
}

async function inspectionStep<T>(
  stage: string,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw new Error(safeInspectionDiagnostic(stage, error));
  }
}

function normalized(value: unknown): string {
  return String(value ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase().trim().replace(/\s+/g, " ");
}

function columnName0(index: number): string {
  let value = index + 1;
  let result = "";
  while (value > 0) {
    value--;
    result = String.fromCharCode(65 + value % 26) + result;
    value = Math.floor(value / 26);
  }
  return result;
}

function columnIndexFromCell(address: string): number {
  const letters = /^([A-Z]{1,3})\d+$/i.exec(address)?.[1]?.toUpperCase();
  if (!letters) throw new Error("INSPECTION_CELL_ADDRESS_INVALID");
  let index = 0;
  for (const char of letters) index = index * 26 + char.charCodeAt(0) - 64;
  return index - 1;
}

function excelHeaderDate(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(Date.UTC(1899, 11, 30 + Math.floor(value)))
      .toISOString().slice(0, 10);
  }
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return value;
  }
  return null;
}

function annualCalendarHeaders(range: { values?: unknown[][] }): {
  cell: string;
  date: string;
  projectCell: string;
}[] {
  const dates = range.values?.[0];
  const headings = range.values?.[1];
  if (!dates || !headings) return [];
  const found: { cell: string; date: string; projectCell: string }[] = [];
  headings.forEach((heading, index) => {
    if (normalized(heading) !== "proyecto") return;
    const date = excelHeaderDate(dates[index]);
    if (!date) return;
    const column = columnName0(index);
    found.push({ cell: `${column}1`, date, projectCell: column });
  });
  return found;
}

function localDay(instant: string): string {
  const date = new Date(instant);
  if (!Number.isFinite(date.getTime())) {
    throw new Error("ATTENDANCE_DATE_INVALID");
  }
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Bogota",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date).map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function dayBounds(day: string): { start: string; end: string } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) throw new Error("ATTENDANCE_DATE_INVALID");
  const start = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    5,
  );
  return {
    start: new Date(start).toISOString(),
    end: new Date(start + 86400000).toISOString(),
  };
}

function dailyQuery(
  table: string,
  ownerColumn: string,
  ownerId: string | number,
  timeColumn: string,
  day: string,
  select: string,
): string {
  const bounds = dayBounds(day);
  const params = new URLSearchParams({
    [ownerColumn]: `eq.${ownerId}`,
    and: `(${timeColumn}.gte.${bounds.start},${timeColumn}.lt.${bounds.end})`,
    select,
    order: `${timeColumn}.asc`,
    limit: "1000",
  });
  return `${table}?${params.toString()}`;
}

async function loadDailySegments(
  api: SupabaseApi,
  workerId: string | number,
  day: string,
  event: Obj,
  eventType: string,
): Promise<GraphAttendanceSegment[]> {
  const [attendance, visits] = await Promise.all([
    api.rest(dailyQuery(
      "registros_asistencia",
      "trabajador_id",
      workerId,
      "fecha_entrada",
      day,
      "id,cot,proyecto,fecha_entrada,fecha_salida,observaciones_entrada,observaciones_salida,entrada_operacion_id,salida_operacion_id",
    )),
    api.rest(dailyQuery(
      "visitas_tecnicas",
      "coordinador_id",
      workerId,
      "ocurrio_en",
      day,
      "id,proyecto,ocurrio_en,salida_ocurrio_en,idempotency_key,salida_operacion_id",
    )),
  ]);
  if (!Array.isArray(attendance) || !Array.isArray(visits)) {
    throw new Error("ATTENDANCE_DAILY_SOURCE_INVALID");
  }
  const visitIds = [...new Set(
    visits.map((record: Obj) => String(record.id ?? "")),
  )].filter((id) => /^\d+$/.test(id));
  const visitOutbox = visitIds.length
    ? await api.rest(
      `sheets_visitas_outbox?${new URLSearchParams({
        select: "visita_id,tipo,evento",
        visita_id: `in.(${visitIds.join(",")})`,
        limit: "2000",
      }).toString()}`,
    )
    : [];
  if (!Array.isArray(visitOutbox)) {
    throw new Error("ATTENDANCE_VISIT_OBSERVATIONS_INVALID");
  }
  const visitObservations = new Map<string, { entry?: string; exit?: string }>();
  for (const row of visitOutbox as Obj[]) {
    const visitId = String(row.visita_id ?? "");
    const payload = row.evento && typeof row.evento === "object"
      ? row.evento as Obj
      : {};
    const observation = typeof payload.observaciones === "string"
      ? payload.observaciones.trim()
      : "";
    if (!visitId || !observation) continue;
    const current = visitObservations.get(visitId) ?? {};
    if (row.tipo === "entrada") current.entry = observation;
    if (row.tipo === "salida") current.exit = observation;
    visitObservations.set(visitId, current);
  }
  const visit = event.movement_kind === "visita";
  const op = String(event.operacion_id ?? "").toLowerCase();
  const sourceMatches = visit
    ? visits.some((record: Obj) =>
      String(
        eventType === "salida"
          ? record.salida_operacion_id
          : record.idempotency_key ?? "",
      ).toLowerCase() === op
    )
    : attendance.some((record: Obj) =>
      String(
        eventType === "salida"
          ? record.salida_operacion_id
          : record.entrada_operacion_id ?? "",
      ).toLowerCase() === op
    );
  if (op && !sourceMatches) {
    throw new Error("ATTENDANCE_SOURCE_OPERATION_NOT_FOUND");
  }

  const sources: GraphAttendanceSegment[] = [
    ...attendance.map((record: Obj) => ({
      id: typeof record.id === "number" || typeof record.id === "string"
        ? record.id
        : String(record.id ?? ""),
      kind: "proyecto" as const,
      project: String(record.proyecto ?? "").trim(),
      cot: String(record.cot ?? "").trim(),
      start: String(record.fecha_entrada ?? ""),
      end: record.fecha_salida ? String(record.fecha_salida) : null,
      entryObservation: typeof record.observaciones_entrada === "string"
        ? record.observaciones_entrada
        : null,
      exitObservation: typeof record.observaciones_salida === "string"
        ? record.observaciones_salida
        : null,
    })),
    ...visits.map((record: Obj) => ({
      id: typeof record.id === "number" || typeof record.id === "string"
        ? record.id
        : String(record.id ?? ""),
      kind: "visita" as const,
      project: String(record.proyecto ?? "").trim(),
      cot: "",
      start: String(record.ocurrio_en ?? ""),
      end: record.salida_ocurrio_en ? String(record.salida_ocurrio_en) : null,
      entryObservation: visitObservations.get(String(record.id))?.entry ?? null,
      exitObservation: visitObservations.get(String(record.id))?.exit ?? null,
    })),
  ].filter((segment) =>
    segment.project && segment.start && localDay(segment.start) === day
  );
  if (
    sources.some((segment) => {
      const source = segment.kind === "visita"
        ? visits.find((record: Obj) => String(record.id) === String(segment.id))
        : attendance.find((record: Obj) =>
          String(record.id) === String(segment.id)
        );
      return [
        source?.entrada_operacion_id,
        source?.salida_operacion_id,
        source?.idempotency_key,
      ]
        .some((id) => id && PROTECTED.has(String(id).toLowerCase()));
    })
  ) throw new Error("PROTECTED_DAILY_SEGMENT_BLOCKED");
  return sources;
}

/** Read-only preflight for a specific attendance operation. It resolves the
 * unique Supabase source, identity, annual sheet, worker row and date blocks,
 * then reads the exact cells. This path never claims a lease or writes Excel. */
async function inspectAttendanceOperation(
  api: SupabaseApi,
  excel: Awaited<ReturnType<typeof connectConfiguredExcel>>["excel"],
  operationId: string,
) {
  const normalizedOperationId = operationId.toLowerCase();
  if (
    !/^[0-9a-f-]{36}$/.test(normalizedOperationId) ||
    PROTECTED.has(normalizedOperationId)
  ) {
    throw new Error("INSPECTION_OPERATION_ID_INVALID");
  }
  const [outbox, controls, sources, partitions, attestations] = await Promise.all([
    inspectionStep("OUTBOX", () =>
      api.rest(
        `act06_sheets_outbox?select=operacion_id,tipo,estado,creado_en&operacion_id=eq.${normalizedOperationId}&limit=2`,
      )),
    inspectionStep("CONTROL", () =>
      api.rest(
        `sheets_sync_control?select=operacion_id,trabajador_id,fecha_local,tipo,estado_control,intentos_control,attempt_id,propietario,lease_token,lease_expires_at,request_deadline,request_termination_verified_at,ultimo_error&operacion_id=eq.${normalizedOperationId}&limit=2`,
      )),
    inspectionStep("SOURCE_RECORD", () =>
      api.rest(
        `registros_asistencia?select=id,trabajador_id,fecha_entrada,fecha_salida,entrada_operacion_id,salida_operacion_id,observaciones_entrada,observaciones_salida&or=(entrada_operacion_id.eq.${normalizedOperationId},salida_operacion_id.eq.${normalizedOperationId})&limit=2`,
      )),
    inspectionStep("PARTITION", () =>
      api.rest(
        `sheets_sync_partitions?select=operacion_id,propietario,lease_token,attempt_id,estado,lease_expires_at,request_deadline&operacion_id=eq.${normalizedOperationId}&limit=2`,
      )),
    inspectionStep("ATTESTATION", () =>
      api.rest(
        `sheets_request_attestations?select=attestation_id,evidence_code,operacion_id,attempt_id,terminated_at,consumed_at&operacion_id=eq.${normalizedOperationId}&order=created_at.desc&limit=2`,
      )),
  ]);
  const outboxRows = rows(outbox);
  const controlRows = rows(controls);
  const sourceRows = rows(sources);
  const partitionRows = rows(partitions);
  const attestationRows = rows(attestations);
  const historicalSynchronizedWithoutControl = outboxRows.length === 1 &&
    String(outboxRows[0].estado ?? "") === "sincronizado" &&
    controlRows.length === 0;
  if (
    outboxRows.length !== 1 ||
    (controlRows.length !== 1 && !historicalSynchronizedWithoutControl) ||
    sourceRows.length !== 1
  ) {
    throw new Error("INSPECTION_SOURCE_NOT_UNIQUE");
  }
  const event = outboxRows[0];
  const control = controlRows[0] ?? {};
  const source = sourceRows[0];
  const eventType = String(event.tipo ?? "");
  if (eventType !== "entrada" && eventType !== "salida") {
    throw new Error("INSPECTION_ATTENDANCE_TYPE_UNSUPPORTED");
  }
  const sourceOperation = String(
    eventType === "entrada"
      ? source.entrada_operacion_id ?? ""
      : source.salida_operacion_id ?? "",
  ).toLowerCase();
  const workerId = String(source.trabajador_id ?? "");
  const entry = String(source.fecha_entrada ?? "");
  const day = localDay(entry);
  if (sourceOperation !== normalizedOperationId || !/^\d+$/.test(workerId)) {
    throw new Error("INSPECTION_SOURCE_ASSOCIATION_CONFLICT");
  }
  if (
    controlRows.length === 1 && (
      String(control.trabajador_id ?? "") !== workerId ||
      String(control.fecha_local ?? "") !== day ||
      String(control.tipo ?? "") !== eventType
    )
  ) throw new Error("INSPECTION_CONTROL_ASSOCIATION_CONFLICT");

  const people = rows(
    await inspectionStep("WORKER_IDENTITY", () =>
      api.rest(
        `trabajadores?id=eq.${
          encodeURIComponent(workerId)
        }&select=nombre,perfil,estado&limit=2`,
      )),
  );
  if (people.length !== 1 || !people[0].nombre || !people[0].perfil) {
    throw new Error("INSPECTION_WORKER_IDENTITY_CONFLICT");
  }
  const segments = await inspectionStep(
    "DAILY_SEGMENTS",
    () =>
      loadDailySegments(
        api,
        workerId,
        day,
        { operacion_id: operationId },
        eventType,
      ),
  );
  const year = day.slice(0, 4);
  const worksheets = await inspectionStep(
    "WORKSHEET_LIST",
    () => excel.listWorksheets(),
  );
  const sheetMatches = worksheets.filter((sheet) => sheet.name === year);
  if (sheetMatches.length !== 1) {
    throw new Error("INSPECTION_ANNUAL_SHEET_NOT_UNIQUE");
  }
  const inspections = await inspectionStep(
    "WORKBOOK_INSPECTION",
    () => excel.inspectWorksheets(),
  );
  const sheetInfo = inspections.filter((sheet) =>
    sheet.id === sheetMatches[0].id
  );
  if (sheetInfo.length !== 1) {
    throw new Error("INSPECTION_USED_RANGE_UNAVAILABLE");
  }
  const usedRange = await inspectionStep(
    "USED_RANGE_READ",
    () =>
      excel.readRange(
        sheetMatches[0].id,
        excelUsedRangeReference(sheetInfo[0].usedRange),
      ),
  );
  let layout;
  try {
    layout = resolveExcelAttendanceDayLayout(
      year,
      usedRange,
      String(people[0].nombre),
      String(people[0].perfil),
      day,
    );
  } catch (error) {
    const headerDates = usedRange.values?.[0] ?? [];
    const headings = usedRange.values?.[1] ?? [];
    const matchingHeaders = headerDates.flatMap((value, index) => {
      let headerDate = "";
      if (typeof value === "number" && Number.isFinite(value)) {
        headerDate = new Date(Date.UTC(1899, 11, 30 + Math.floor(value)))
          .toISOString().slice(0, 10);
      } else if (
        typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)
      ) {
        headerDate = value.slice(0, 10);
      }
      if (headerDate !== day) return [];
      return [{
        columnIndex: index + 1,
        headerDate,
        nearbyHeadings: headings.slice(Math.max(0, index - 1), index + 4),
      }];
    });
    return {
      operationId: normalizedOperationId,
      eventType,
      outboxState: String(event.estado ?? ""),
      controlState: String(
        control.estado_control ?? "no_control_historical_synchronized",
      ),
      controlError: String(control.ultimo_error ?? ""),
      attempts: Number(control.intentos_control ?? 0),
      controlAttemptId: String(control.attempt_id ?? ""),
      controlOwner: String(control.propietario ?? ""),
      controlLeaseToken: String(control.lease_token ?? ""),
      leaseExpired: !control.lease_expires_at ||
        Date.parse(String(control.lease_expires_at)) < Date.now(),
      requestDeadline: control.request_deadline ?? null,
      sourceRecordId: source.id,
      workerId,
      localDate: day,
      entry,
      exit: source.fecha_salida ?? null,
      dailySegmentCount: segments.length,
      segments,
      sheetName: year,
      sheetId: sheetMatches[0].id,
      usedRange: sheetInfo[0].usedRange,
      layoutError: String((error as Error).message).slice(0, 80),
      matchingHeaders,
      writePerformed: false,
    };
  }
  const blocks = await Promise.all(layout.targets.map(async (target) => {
    const address = `${target.projectCell}:${target.exitCell}`;
    const cell = await inspectionStep(
      "ATTENDANCE_BLOCK_READ",
      () => excel.readRange(sheetMatches[0].id, address),
    );
    const values = cell.values?.[0] ?? [];
    const formulas = cell.formulas?.[0] ?? [];
    const projectColumn = columnIndexFromCell(target.projectCell);
    const headerDateValue = usedRange.values?.[0]?.[projectColumn] ?? null;
    return {
      address,
      projectCell: target.projectCell,
      entryCell: target.entryCell,
      exitCell: target.exitCell,
      headerDateCell: `${columnName0(projectColumn)}1`,
      headerDateValue,
      headerDate: excelHeaderDate(headerDateValue),
      columnLabels:
        usedRange.values?.[1]?.slice(projectColumn, projectColumn + 4) ?? [],
      values: values.slice(0, 3),
      hasFormula: formulas.some((value) =>
        typeof value === "string" && value.startsWith("=")
      ),
      occupied: values.slice(0, 3).some((value) =>
        value !== null && value !== undefined && value !== ""
      ),
    };
  }));
  const annualSheet = worksheets.filter((sheet) => sheet.name === year);
  const legendEvidence = annualSheet.length === 1
    ? await inspectionStep("TRANSFER_LEGEND_READ", async () => {
      const legend = await excel.readRange(
        annualSheet[0].id,
        excelUsedRangeReference(sheetInfo[0].usedRange),
      );
      const cells = transferLegendCells(legend);
      if (!cells.length) return [];
      const entries = await Promise.all(cells.map(async (cell) => ({
        label: "traslado",
        cell,
        color: await excel.readFillColor(annualSheet[0].id, cell),
      })));
      const cell = resolveTransferLegendCell(
        legend,
        new Map(entries.map((entry) => [entry.cell, entry.color])),
      );
      return entries.map((entry) => ({
        ...entry,
        selected: entry.cell === cell,
      }));
    })
    : [];
  return {
    operationId: normalizedOperationId,
    eventType,
    outboxState: String(event.estado ?? ""),
    eventCreatedAt: event.creado_en ?? null,
    controlState: String(
      control.estado_control ?? "no_control_historical_synchronized",
    ),
    controlError: String(control.ultimo_error ?? ""),
    attempts: Number(control.intentos_control ?? 0),
    controlAttemptId: String(control.attempt_id ?? ""),
    controlOwner: String(control.propietario ?? ""),
    controlLeaseToken: String(control.lease_token ?? ""),
    leaseExpired: !control.lease_expires_at ||
      Date.parse(String(control.lease_expires_at)) < Date.now(),
    requestDeadline: control.request_deadline ?? null,
    sourceRecordId: source.id,
    workerId,
    localDate: day,
    entry,
    exit: source.fecha_salida ?? null,
    entryObservation: source.observaciones_entrada ?? null,
    exitObservation: source.observaciones_salida ?? null,
    dailySegmentCount: segments.length,
    segments,
    workerName: String(people[0].nombre),
    workerProfile: String(people[0].perfil),
    partitionState: String(partitionRows[0]?.estado ?? ""),
    partitionOperationId: String(partitionRows[0]?.operacion_id ?? ""),
    partitionAttemptId: String(partitionRows[0]?.attempt_id ?? ""),
    partitionOwner: String(partitionRows[0]?.propietario ?? ""),
    partitionLeaseToken: String(partitionRows[0]?.lease_token ?? ""),
    // Old consumed attestations are retained for audit. They must not hide a
    // newer valid attestation for the current quarantined attempt.
    terminationAttestation: (() => {
      const attestation = selectQuarantineTerminationAttestation(
        attestationRows,
        String(control.attempt_id ?? ""),
      );
      if (!attestation) return null;
      return {
        evidenceCode: attestation.evidence_code,
        operationId: attestation.operacion_id,
        attemptId: attestation.attempt_id,
        terminatedAt: attestation.terminated_at,
        consumedAt: attestation.consumed_at,
      };
    })(),
    sheetName: year,
    sheetId: sheetMatches[0].id,
    usedRange: sheetInfo[0].usedRange,
    workerRow: layout.workerRow,
    annualCalendarHeaders: annualCalendarHeaders(usedRange),
    legendEvidence,
    blocks,
    writePerformed: false,
  };
}

type RetryInspection = {
  safeToRetry: boolean;
  excelState: string;
  summary: string;
  quarantine: boolean;
  diagnostic?: string;
  projectionHash?: string;
  desiredHash?: string;
  previousHash?: string;
  cellHash?: string;
};

export function selectQuarantineTerminationAttestation(
  attestationRows: Obj[],
  currentAttemptId: string,
): Obj | null {
  const matching = attestationRows.filter((row) =>
    String(row.attempt_id ?? "") === currentAttemptId && row.consumed_at == null
  );
  return matching.length === 1 ? matching[0] : null;
}

export function validQuarantineRetryEvidence(
  inspected: Obj,
  operationId: string,
): boolean {
  const controlAttempt = String(inspected.controlAttemptId ?? "");
  const attestation = inspected.terminationAttestation as Obj | null;
  const deadline = Date.parse(String(inspected.requestDeadline ?? ""));
  const terminatedAt = Date.parse(String(attestation?.terminatedAt ?? ""));
  return inspected.controlState === "cuarentena" &&
    inspected.outboxState === "enviando" && inspected.leaseExpired === true &&
    Boolean(inspected.partitionState && attestation) &&
    inspected.partitionState === "cuarentena" &&
    String(inspected.partitionOperationId ?? "").toLowerCase() === operationId.toLowerCase() &&
    String(inspected.partitionAttemptId ?? "") === controlAttempt &&
    String(inspected.partitionOwner ?? "") === String(inspected.controlOwner ?? "") &&
    String(inspected.partitionLeaseToken ?? "") === String(inspected.controlLeaseToken ?? "") &&
    String(attestation?.operationId ?? "").toLowerCase() === operationId.toLowerCase() &&
    String(attestation?.attemptId ?? "") === controlAttempt &&
    attestation?.consumedAt == null && Number.isFinite(deadline) &&
    Number.isFinite(terminatedAt) &&
    terminatedAt >= deadline + QUARANTINE_TERMINATION_GRACE_MS;
}

/** A retry is eligible only after exact source/lease checks and a complete
 * read-only projection pass. The two reconciliation-missing errors are the
 * only repairable outcomes: the normal projector has already proved the row,
 * formula, duplicate and note destination guards before it raises them. */
async function inspectRetryOperation(
  api: SupabaseApi,
  excel: Awaited<ReturnType<typeof connectConfiguredExcel>>["excel"],
  writeManagedNote: ManagedExcelNoteWriter | undefined,
  projectAttendance: typeof projectGraphAttendanceDay,
  operationId: string,
): Promise<RetryInspection> {
  const inspected = await inspectAttendanceOperation(api, excel, operationId) as Obj;
  const quarantine = String(inspected.controlState) === "cuarentena";
  if (quarantine) {
    if (!validQuarantineRetryEvidence(inspected, operationId)) {
      return {
        safeToRetry: false,
        excelState: "quarantine_evidence_mismatch",
        summary: "La cuarentena no coincide con una atestación única y vigente. No se reclamó ni se reenvió.",
        quarantine: true,
        diagnostic: "QUARANTINE_EVIDENCE_MISMATCH",
      };
    }
  }

  try {
    const projection = await projectAttendance(
      excel,
      String(inspected.workerName ?? ""),
      String(inspected.workerProfile ?? ""),
      (Array.isArray(inspected.segments) ? inspected.segments : []) as GraphAttendanceSegment[],
      undefined,
      { readOnly: true, writeManagedNote },
    );
    return {
      safeToRetry: true,
      excelState: "projection_already_complete",
      summary: "Excel y los comentarios administrados coinciden con la proyección completa. Se puede reconciliar sin duplicar datos.",
      quarantine,
      projectionHash: projection.projectionHash,
      desiredHash: projection.desiredHash,
      previousHash: projection.previousHash,
      cellHash: projection.cellHash,
    };
  } catch (error) {
    const code = String((error as Error)?.message ?? "");
    const repairable = code === "MS_GRAPH_RECONCILIATION_NOT_PRESENT" ||
      code === "MS_GRAPH_RECONCILIATION_NOTE_NOT_PRESENT";
    const normalQueueState = !quarantine && inspected.leaseExpired === true &&
      ["pendiente", "reintento"].includes(String(inspected.controlState)) &&
      ["pendiente", "error"].includes(String(inspected.outboxState));
    if (repairable && (quarantine || normalQueueState)) {
      return {
        safeToRetry: true,
        excelState: "projection_incomplete_safe_to_complete",
        summary: "La lectura encontró información faltante en un destino validado, sin conflicto ni fórmula. El Worker puede completar solo lo que falta y volver a leerlo.",
        quarantine,
      };
    }
    return {
      safeToRetry: false,
      excelState: code.includes("FORMULA") ? "formula_present" : "reconciliation_required",
      summary: "La proyección completa no pasó la conciliación de solo lectura. No se reclamó ni se escribió Excel.",
      quarantine,
      diagnostic: safeDiagnostic(error),
    };
  }
}

/** Read-only test preflight for a worker/day before creating synthetic data. */
async function inspectAttendanceTarget(
  api: SupabaseApi,
  excel: Awaited<ReturnType<typeof connectConfiguredExcel>>["excel"],
  workerId: string,
  day: string,
) {
  if (
    !/^\d+$/.test(workerId) || Number(workerId) <= 0 ||
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day ||
    !/^\d{4}$/.test(day.slice(0, 4))
  ) throw new Error("INSPECTION_TARGET_INVALID");
  const people = rows(
    await inspectionStep("WORKER_IDENTITY", () =>
      api.rest(
        `trabajadores?id=eq.${
          encodeURIComponent(workerId)
        }&select=nombre,perfil,estado&limit=2`,
      )),
  );
  if (
    people.length !== 1 || !people[0].nombre || !people[0].perfil ||
    normalized(people[0].estado) !== "activo"
  ) throw new Error("INSPECTION_WORKER_IDENTITY_CONFLICT");
  const segments = await inspectionStep(
    "DAILY_SEGMENTS",
    () => loadDailySegments(api, workerId, day, {}, "entrada"),
  );
  const year = day.slice(0, 4);
  const worksheets = await inspectionStep(
    "WORKSHEET_LIST",
    () => excel.listWorksheets(),
  );
  const sheetMatches = worksheets.filter((sheet) => sheet.name === year);
  if (sheetMatches.length !== 1) {
    throw new Error("INSPECTION_ANNUAL_SHEET_NOT_UNIQUE");
  }
  const inspections = await inspectionStep(
    "WORKBOOK_INSPECTION",
    () => excel.inspectWorksheets(),
  );
  const sheetInfo = inspections.filter((sheet) =>
    sheet.id === sheetMatches[0].id
  );
  if (sheetInfo.length !== 1) {
    throw new Error("INSPECTION_USED_RANGE_UNAVAILABLE");
  }
  const usedRange = await inspectionStep(
    "USED_RANGE_READ",
    () =>
      excel.readRange(
        sheetMatches[0].id,
        excelUsedRangeReference(sheetInfo[0].usedRange),
      ),
  );
  const layout = resolveExcelAttendanceDayLayout(
    year,
    usedRange,
    String(people[0].nombre),
    String(people[0].perfil),
    day,
  );
  const blocks = await Promise.all(layout.targets.map(async (target) => {
    const address = `${target.projectCell}:${target.exitCell}`;
    const cell = await inspectionStep(
      "ATTENDANCE_BLOCK_READ",
      () => excel.readRange(sheetMatches[0].id, address),
    );
    const values = cell.values?.[0] ?? [];
    const formulas = cell.formulas?.[0] ?? [];
    return {
      address,
      projectCell: target.projectCell,
      entryCell: target.entryCell,
      exitCell: target.exitCell,
      values: values.slice(0, 3),
      hasFormula: formulas.some((value) =>
        typeof value === "string" && value.startsWith("=")
      ),
      occupied: values.slice(0, 3).some((value) =>
        value !== null && value !== undefined && value !== ""
      ),
    };
  }));
  return {
    workerId,
    localDate: day,
    sheetName: year,
    sheetId: sheetMatches[0].id,
    usedRange: sheetInfo[0].usedRange,
    workerRow: layout.workerRow,
    dailySegmentCount: segments.length,
    openSegmentCount: segments.filter((segment) => !segment.end).length,
    blocks,
    safeForSyntheticTest: segments.length === 0 &&
      blocks.every((block) => !block.occupied && !block.hasFormula),
    writePerformed: false,
  };
}

export interface MicrosoftWorkerDependencies {
  env?: (name: string) => string | undefined;
  fetcher?: typeof fetch;
  now?: () => number;
  uuid?: () => string;
  connectExcel?: (
    env: (name: string) => string | undefined,
    fetcher?: typeof fetch,
  ) => Promise<Awaited<ReturnType<typeof connectConfiguredExcel>>>;
  projectAttendance?: typeof projectGraphAttendanceDay;
  projectNovelty?: typeof projectGraphNovelty;
  logStage?: (entry: Record<string, string>) => void;
}

/** Microsoft-only Outbox worker. It preserves Supabase leases and event
 * transitions, and contains no Google client, credential, URL or fallback. */
export function createMicrosoftSheetsWorker(
  deps: MicrosoftWorkerDependencies = {},
) {
  const env = deps.env ?? ((name) => Deno.env.get(name));
  const now = deps.now ?? Date.now;
  const uuid = deps.uuid ?? (() => crypto.randomUUID());
  const fetcher = deps.fetcher;
  const connectExcel = deps.connectExcel ?? connectConfiguredExcel;
  const projectAttendance = deps.projectAttendance ?? projectGraphAttendanceDay;
  const projectNovelty = deps.projectNovelty ?? projectGraphNovelty;
  const logStage = deps.logStage ??
    ((entry) => console.info("Microsoft sync stage", entry));
  const stage = (
    operationId: string,
    eventType: string,
    name: string,
    error?: unknown,
  ) => logStage(syncStageLog(operationId, eventType, name, error));
  let localQueue: Promise<void> = Promise.resolve();

  async function control(
    api: SupabaseApi,
    claim: Obj,
    owner: string,
    name: string,
    extra: Obj = {},
  ): Promise<Obj> {
    const noveltyRpc: Record<string, string> = {
      mark_sheets_sync_in_flight: "mark_sheets_novedad_sync_in_flight",
      complete_sheets_sync_event: "complete_sheets_novedad_sync_event",
      defer_sheets_sync_event: "defer_sheets_novedad_sync_event",
      fail_sheets_sync_event: "fail_sheets_novedad_sync_event",
      quarantine_sheets_sync_event: "quarantine_sheets_novedad_sync_event",
      record_sheets_sync_conflict: "record_sheets_novedad_sync_conflict",
    };
    const rpc = claim.event_type === "novedad"
      ? noveltyRpc[name] ?? name
      : name;
    const result = rows(
      await api.rpc(rpc, {
        p_event_id: claim.event_id,
        p_operation_id: claim.operation_id,
        p_owner_id: owner,
        p_lease_token: claim.lease_token,
        p_attempt_id: claim.attempt_id,
        ...extra,
      }),
    );
    if (
      result.length !== 1 || result[0].accepted !== true ||
      result[0].confirmed !== true ||
      String(result[0].event_id).toLowerCase() !== claim.operation_id ||
      String(result[0].operation_id).toLowerCase() !== claim.operation_id ||
      String(result[0].attempt_id).toLowerCase() !==
        String(claim.attempt_id).toLowerCase()
    ) throw new Error("SUPABASE_TRANSITION_NOT_CONFIRMED");
    return result[0];
  }

  async function finishVisit(
    api: SupabaseApi,
    owner: string,
    claim: Obj,
    outcome: string,
    hashes: Obj = {},
    errorCode: string | null = null,
  ): Promise<void> {
    const result = await api.rpc("finish_sheets_visitas_outbox_event", {
      p_operation_id: claim.operation_id,
      p_owner_id: owner,
      p_lease_token: claim.lease_token,
      p_outcome: outcome,
      p_projection_hash: hashes.projection_hash ?? null,
      p_desired_hash: hashes.desired_hash ?? null,
      p_previous_hash: hashes.previous_hash ?? null,
      p_cell_hash: hashes.cell_hash ?? null,
      p_error_code: errorCode,
      p_retry_at: outcome === "reintento"
        ? new Date(now() + 300000).toISOString()
        : null,
    });
    if (result !== true) throw new Error("VISIT_OUTBOX_TRANSITION_UNCONFIRMED");
  }

  async function handleClaim(
    api: SupabaseApi,
    excel: Awaited<ReturnType<typeof connectConfiguredExcel>>["excel"],
    writeManagedNote: ManagedExcelNoteWriter | undefined,
    owner: string,
    claim: Obj,
  ): Promise<string> {
    const event = (claim.event ?? claim.payload ?? claim.evento ?? {}) as Obj;
    const op = String(claim.operation_id ?? claim.operacion_id ?? "")
      .toLowerCase();
    const created = Date.parse(
      String(claim.created_at ?? claim.creado_en ?? ""),
    );
    if (!Number.isFinite(created) || created < Date.parse(CUTOVER)) {
      throw new Error("HISTORICAL_EVENT_BLOCKED");
    }
    if (PROTECTED.has(op)) throw new Error("PROTECTED_OPERATION_BLOCKED");
    if (
      !/^[0-9a-f-]{36}$/.test(op) || !claim.lease_token || !claim.attempt_id ||
      claim.control_state !== "reservada" || claim.lease_owner_id !== owner ||
      String(event.operacion_id ?? op).toLowerCase() !== op
    ) throw new Error("INVALID_CLAIM");

    let workerId = "";
    const eventType = String(claim.event_type ?? "");
    let project: (mark?: boolean) => Promise<GraphProjectionResult> = () =>
      Promise.reject(new Error("PROJECTION_NOT_INITIALIZED"));
    try {
      stage(op, eventType, "claimed");
      const workerIdValue = event.trabajador_id ?? event.worker_id ??
        claim.worker_id;
      if (
        (typeof workerIdValue !== "string" &&
          typeof workerIdValue !== "number") ||
        !/^\d+$/.test(String(workerIdValue)) || Number(workerIdValue) <= 0
      ) throw new Error("EVENT_MISSING_WORKER");
      workerId = String(workerIdValue);
      const people = await api.rest(
        `trabajadores?id=eq.${
          encodeURIComponent(workerId)
        }&select=id,nombre,identificacion,perfil,estado&limit=2`,
      );
      if (
        !Array.isArray(people) || people.length !== 1 || !people[0].nombre ||
        !people[0].identificacion || !people[0].perfil ||
        String(people[0].estado ?? "").toLocaleLowerCase() !== "activo"
      ) throw new Error("WORKER_LOOKUP_CONFLICT");
      // The workbook stores only a name. Keep Supabase's stable row id and
      // unique identification as the canonical identity, then use the name
      // (plus role) to resolve exactly one existing worksheet row. Never fall
      // through to a nearby row when a person is new, inactive, or ambiguous.
      const sameIdentification = await api.rest(
        `trabajadores?identificacion=eq.${
          encodeURIComponent(String(people[0].identificacion))
        }&select=id&limit=2`,
      );
      if (
        !Array.isArray(sameIdentification) || sameIdentification.length !== 1 ||
        String(sameIdentification[0].id) !== workerId
      ) throw new Error("WORKER_IDENTIFICATION_NOT_UNIQUE");
      stage(op, eventType, "source_validated");

      let writeIntentMarked = false;
      const beforeWrite = async (hashes: Obj) => {
        if (writeIntentMarked) return;
          stage(op, eventType, "graph_write_starting");
          await control(
            api,
            claim,
            owner,
            "mark_sheets_sync_in_flight",
            {
              p_projection_hash: hashes.projection_hash,
              p_desired_hash: hashes.desired_hash,
              p_previous_hash: hashes.previous_hash,
              p_request_deadline: new Date(
                Date.parse(String(claim.lease_expires_at)) - 5000,
              ).toISOString(),
            },
          );
          writeIntentMarked = true;
      };

      project = async (mark = true) => {
        if (claim.event_type === "novedad") {
          return await projectNovelty(
            excel,
            {
              ...event,
              creado_en: event.creado_en ?? event.created_at ??
                claim.created_at ?? claim.creado_en,
            },
            people[0].nombre,
            people[0].perfil,
            op,
            mark ? beforeWrite : undefined,
            !mark,
            { writeManagedNote },
          );
        }
        const eventType = String(claim.event_type ?? "");
        if (eventType !== "entrada" && eventType !== "salida") {
          throw new Error("ATTENDANCE_TYPE_UNSUPPORTED");
        }
        const instant = event.fecha_entrada ?? event.entrada_ocurrio_en ??
          event.ocurrio_en;
        if (!instant) throw new Error("ATTENDANCE_ENTRY_MISSING");
        const day = localDay(String(instant));
        const segments = await loadDailySegments(api, workerId, day, {
          ...event,
          operacion_id: op,
        }, eventType);
        return await projectAttendance(
          excel,
          people[0].nombre,
          people[0].perfil,
          segments,
          mark ? beforeWrite : undefined,
          { readOnly: !mark, writeManagedNote },
        );
      };

      const projection = await project(true);
      // A retry may find the workbook already contains this exact operation
      // and therefore perform no Graph write. Refresh the lease's expected
      // projection hashes before completion anyway; otherwise the completion
      // RPC compares a current readback against stale hashes from its prior
      // quarantined attempt and rejects a valid, already-present result.
      if (!writeIntentMarked && projection.desiredHash && projection.previousHash) {
        await beforeWrite({
          projection_hash: projection.projectionHash,
          desired_hash: projection.desiredHash,
          previous_hash: projection.previousHash,
        });
      }
      stage(op, eventType, "graph_readback_verified");
      await control(api, claim, owner, "complete_sheets_sync_event", {
        p_projection_hash: projection.projectionHash,
        p_cell_hash: projection.cellHash,
      });
      stage(op, eventType, "supabase_sync_confirmed");
      return "completed";
    } catch (error) {
      const status = Number((error as { status?: number }).status ?? 0);
      const ambiguous = Boolean(
        (error as { writeMayHaveSucceeded?: boolean }).writeMayHaveSucceeded,
      ) ||
        String((error as Error).message).includes("READBACK");
      stage(
        op,
        eventType,
        ambiguous ? "write_outcome_ambiguous" : "processing_failed",
        error,
      );
      if (ambiguous) {
        try {
          stage(op, eventType, "reconciliation_started");
          const reconciled = await project(false);
          stage(op, eventType, "reconciliation_readback_verified");
          await control(api, claim, owner, "complete_sheets_sync_event", {
            p_projection_hash: reconciled.projectionHash,
            p_cell_hash: reconciled.cellHash,
          });
          stage(op, eventType, "reconciliation_confirmed");
          return "completed";
        } catch (readbackError) {
          stage(op, eventType, "reconciliation_failed", readbackError);
          console.error(
            "Microsoft attendance readback after ambiguous write failed",
            {
              operationId: op,
              diagnostic: safeDiagnostic(readbackError),
            },
          );
          const readbackDiagnostic = safeDiagnostic(readbackError);
          const readbackStatus = Number(
            (readbackError as { status?: number }).status ?? 0,
          );
          const noveltyWriteCanRetry = eventType === "novedad" &&
            shouldRetryNoveltyAfterAmbiguousReadback(
              readbackDiagnostic,
              readbackStatus,
            );
          if (noveltyWriteCanRetry) {
            // Novelty writes are idempotent under their original operation ID:
            // fill assignments are absolute, and the traditional note writer
            // recognizes that ID. Re-read and finish the same operation on the
            // next Cron cycle instead of parking it in quarantine.
            const attempts = Number(
              claim.intentos_control ?? claim.intentos ?? claim.attempt ?? 1,
            );
            const retryDelayMs = Math.min(
              15 * 60_000,
              30_000 * 2 ** Math.min(Math.max(attempts - 1, 0), 5),
            );
            await control(api, claim, owner, "defer_sheets_sync_event", {
              p_error_code: "MS_GRAPH_IDEMPOTENT_WRITE_RETRY",
              p_retry_at: new Date(now() + retryDelayMs).toISOString(),
              p_observed_hash: null,
            });
            stage(op, eventType, "automatic_retry_scheduled", readbackError);
            return "deferred";
          }
          await control(api, claim, owner, "quarantine_sheets_sync_event", {
            p_error_code: "MS_GRAPH_AMBIGUOUS_WRITE_UNRESOLVED",
          });
          stage(op, eventType, "quarantined", readbackError);
          return "quarantined";
        }
      }
      const graphOperation = (error as { operation?: unknown }).operation;
      const retryableWorkbookDownload = status === 0 &&
        safeDiagnostic(error).includes("MS_GRAPH_FILE_CONTENT_DOWNLOAD_FAILED");
      const retryableSessionConflict = status === 409 &&
        ["CREATE_UPLOAD_SESSION", "CREATE_WORKBOOK_SESSION"].includes(
          String(graphOperation),
        );
      if (
        status === 423 || status === 429 || status >= 500 ||
        retryableSessionConflict || retryableWorkbookDownload
      ) {
        const attempts = Number(
          claim.intentos_control ?? claim.intentos ?? claim.attempt ?? 0,
        );
        // Release the lease before any delayed retry. The next claim must
        // resolve and read the exact workbook cells again before it can write.
        // Any 423 from SharePoint is treated as a temporary file lock. The
        // next Cron pass rereads the current workbook before rebuilding the
        // same idempotent cell/note projection.
        const retryableLock = status === 423;
        const retryLimitReached = !retryableLock &&
          !retryableSessionConflict && !retryableWorkbookDownload && attempts >= 2;
        if (!retryLimitReached) {
          const retryAfter = Number(
            (error as { retryAfterSeconds?: number }).retryAfterSeconds ?? 0,
          );
          const maxDelayMs = 15 * 60_000;
          const exponentialDelayMs = Math.min(
            maxDelayMs,
            60_000 * 2 ** Math.min(Math.max(attempts - 1, 0), 4),
          );
          const delayMs = retryableLock
            ? Math.max(
              exponentialDelayMs,
              Math.min(maxDelayMs, Math.max(0, retryAfter) * 1000),
            )
            : retryableSessionConflict
            || retryableWorkbookDownload
            ? exponentialDelayMs
            : 300_000;
          await control(api, claim, owner, "defer_sheets_sync_event", {
            p_error_code: safeRetryErrorCode(error, status),
            p_retry_at: new Date(now() + delayMs).toISOString(),
            p_observed_hash: null,
          });
          return "deferred";
        }
        await control(api, claim, owner, "fail_sheets_sync_event", {
          p_error_code: safeRetryErrorCode(error, status),
        });
        return "failed";
      }
      const conflictCode = safeDiagnostic(error).slice(0, 80);
      stage(op, eventType, "recording_conflict", error);
      console.error("Microsoft attendance projection conflict", conflictCode);
      await control(api, claim, owner, "record_sheets_sync_conflict", {
        p_conflict_code: conflictCode,
      });
      return "conflicted";
    }
  }

  /** Automatically reconcile one expired attendance quarantine using the same
   * read-only Excel preflight and termination evidence as the explicit worker
   * path. A newly submitted operation always has its own operation id/note;
   * this only makes retries of that exact operation safe and idempotent. */
  async function recoverQuarantinedAttendance(
    api: SupabaseApi,
    excel: Awaited<ReturnType<typeof connectConfiguredExcel>>["excel"],
    writeManagedNote: ManagedExcelNoteWriter | undefined,
    owner: string,
    operationId: string,
  ): Promise<string | null> {
    const normalized = operationId.toLowerCase();
    if (!/^[0-9a-f-]{36}$/.test(normalized) || PROTECTED.has(normalized)) {
      return null;
    }
    const current = await inspectAttendanceOperation(api, excel, normalized) as Obj;
    const preflight = await inspectRetryOperation(
      api,
      excel,
      writeManagedNote,
      projectAttendance,
      normalized,
    );
    const attestation = current.terminationAttestation as Obj | null;
    if (!preflight.safeToRetry || !attestation) return null;
    const claimed = rows(await api.rpc("claim_sheets_quarantine_reconciliation", {
      p_event_id: normalized,
      p_operation_id: normalized,
      p_owner_id: owner,
      p_prior_attempt_id: current.controlAttemptId,
      p_terminated_at: attestation.terminatedAt,
      p_evidence_code: attestation.evidenceCode,
    }));
    if (claimed.length !== 1) return null;
    const claim = claimed[0];
    claim.operation_id = String(claim.operation_id).toLowerCase();
    claim.event_id = String(claim.event_id);
    claim.event_type = String(claim.event_type);
    claim.event = claim.payload;
    claim.created_at = current.eventCreatedAt;
    return await handleClaim(api, excel, writeManagedNote, owner, claim);
  }

  /** Repair only the known transition-ack race after a complete read-only
   * workbook comparison. A note is retried under its original operation ID. */
  async function recoverUnconfirmedTransition(
    api: SupabaseApi,
    excel: Awaited<ReturnType<typeof connectConfiguredExcel>>["excel"],
    writeManagedNote: ManagedExcelNoteWriter | undefined,
    owner: string,
    operationId: string,
  ): Promise<string | null> {
    const normalizedId = operationId.toLowerCase();
    if (!/^[0-9a-f-]{36}$/.test(normalizedId) || PROTECTED.has(normalizedId)) return null;
    const inspected = await inspectAttendanceOperation(api, excel, normalizedId) as Obj;
    if (
      inspected.controlState !== "conflicto" ||
      inspected.controlError !== "SUPABASE_TRANSITION_NOT_CONFIRMED" ||
      inspected.outboxState !== "enviando" ||
      inspected.leaseExpired !== true || inspected.controlAttemptId ||
      inspected.controlOwner || inspected.controlLeaseToken ||
      inspected.partitionState
    ) return null;
    const preflight = await inspectRetryOperation(
      api, excel, writeManagedNote, projectAttendance, normalizedId,
    );
    if (
      !preflight.safeToRetry || !preflight.projectionHash ||
      !preflight.desiredHash || !preflight.cellHash ||
      preflight.desiredHash !== preflight.cellHash ||
      !/^[a-f0-9]{64}$/i.test(preflight.projectionHash) ||
      !/^[a-f0-9]{64}$/i.test(preflight.desiredHash)
    ) return null;
    const requeued = rows(await api.rpc("requeue_sheets_sync_unconfirmed_transition", {
      p_operation_id: normalizedId,
      p_projection_hash: preflight.projectionHash,
      p_cell_hash: preflight.cellHash,
    }));
    if (requeued.length !== 1 || requeued[0].accepted !== true) return null;
    const claimed = rows(await api.rpc("claim_sheets_outbox_batch_for_operations", {
      p_owner_id: owner,
      p_batch_size: 1,
      p_lease_seconds: 90,
      p_operation_ids: [normalizedId],
    }));
    if (claimed.length !== 1) return null;
    const claim = claimed[0];
    claim.operation_id = String(claim.operation_id).toLowerCase();
    claim.event_id = String(claim.event_id ?? claim.operation_id);
    claim.event_type = String(claim.event_type ?? claim.tipo ?? inspected.eventType);
    claim.payload = claim.payload ?? claim.evento;
    claim.event = claim.payload;
    claim.created_at = inspected.eventCreatedAt;
    return await handleClaim(api, excel, writeManagedNote, owner, claim);
  }

  async function handleVisitClaim(
    api: SupabaseApi,
    excel: Awaited<ReturnType<typeof connectConfiguredExcel>>["excel"],
    writeManagedNote: ManagedExcelNoteWriter | undefined,
    owner: string,
    claim: Obj,
  ): Promise<string> {
    const event = (claim.payload ?? claim.evento ?? claim.event ?? {}) as Obj;
    const op = String(claim.operation_id ?? claim.operacion_id ?? "")
      .toLowerCase();
    const type = String(claim.event_type ?? claim.tipo ?? "");
    if (
      !claim.lease_token || !claim.lease_expires_at ||
      !/^[0-9a-f-]{36}$/.test(op) || PROTECTED.has(op) ||
      String(event.operacion_id ?? "").toLowerCase() !== op ||
      !["entrada", "salida"].includes(type)
    ) throw new Error("INVALID_VISIT_OUTBOX_CLAIM");
    let project: (allowWrite?: boolean) => Promise<GraphProjectionResult> =
      () => Promise.reject(new Error("VISIT_PROJECTION_NOT_INITIALIZED"));
    try {
      stage(op, "visita", "claimed");
      const coordinatorId = Number(event.coordinador_id);
      if (!Number.isSafeInteger(coordinatorId) || coordinatorId <= 0) {
        throw new Error("VISIT_COORDINATOR_ID_INVALID");
      }
      const people = await api.rest(
        `trabajadores?id=eq.${
          encodeURIComponent(String(coordinatorId))
        }&select=nombre,perfil,estado&limit=2`,
      );
      if (
        !Array.isArray(people) || people.length !== 1 || !people[0].nombre ||
        normalized(people[0].perfil) !== "coordinador" ||
        normalized(people[0].estado) !== "activo"
      ) throw new Error("VISIT_COORDINATOR_LOOKUP_CONFLICT");
      const day = localDay(
        String(event.entrada_ocurrio_en ?? event.ocurrio_en ?? ""),
      );
      stage(op, "visita", "source_validated");
      project = async (allowWrite = true) => {
        const segments = await loadDailySegments(
          api,
          coordinatorId,
          day,
          { ...event, operacion_id: op, movement_kind: "visita" },
          type,
        );
        return await projectAttendance(
          excel,
          people[0].nombre,
          people[0].perfil,
          segments,
          undefined,
          {
            readOnly: !allowWrite,
            writeManagedNote,
            allowMissingDateNoteOnly: true,
            noteOnlySegmentId: event.visita_id as string | number,
          },
        );
      };
      const projection = await project(true);
      stage(op, "visita", "graph_readback_verified");
      await finishVisit(api, owner, claim, "sincronizado", {
        projection_hash: projection.projectionHash,
        desired_hash: projection.desiredHash,
        previous_hash: projection.previousHash,
        cell_hash: projection.cellHash,
      });
      stage(op, "visita", "supabase_sync_confirmed");
      return "completed";
    } catch (error) {
      const status = Number((error as { status?: number }).status ?? 0);
      const ambiguous = Boolean(
        (error as { writeMayHaveSucceeded?: boolean }).writeMayHaveSucceeded,
      ) ||
        String((error as Error).message).includes("READBACK");
      stage(
        op,
        "visita",
        ambiguous ? "write_outcome_ambiguous" : "processing_failed",
        error,
      );
      if (ambiguous) {
        try {
          // A timed out upload can still have committed. Rebuild the projection
          // from the source rows and read the same Excel range before deciding
          // whether the lease can be completed. This is idempotent and avoids
          // quarantining an already successful visit write.
          stage(op, "visita", "reconciliation_started");
          const reconciled = await project(false);
          stage(op, "visita", "reconciliation_readback_verified");
          await finishVisit(api, owner, claim, "sincronizado", {
            projection_hash: reconciled.projectionHash,
            desired_hash: reconciled.desiredHash,
            previous_hash: reconciled.previousHash,
            cell_hash: reconciled.cellHash,
          });
          stage(op, "visita", "reconciliation_confirmed");
          return "completed";
        } catch (readbackError) {
          stage(op, "visita", "reconciliation_failed", readbackError);
          console.error(
            "Microsoft visit readback after ambiguous write failed",
            {
              operationId: op,
              diagnostic: safeDiagnostic(readbackError),
            },
          );
          const readbackStatus = Number(
            (readbackError as { status?: number }).status ?? 0,
          );
          if (
            shouldRetryNoveltyAfterAmbiguousReadback(
              safeDiagnostic(readbackError),
              readbackStatus,
            )
          ) {
            // Visit cells and traditional notes are also idempotent under the
            // visit operation ID. Defer the same operation so the next Cron
            // pass rereads Excel and finishes any partially applied write.
            await finishVisit(
              api,
              owner,
              claim,
              "reintento",
              {},
              "MS_GRAPH_IDEMPOTENT_WRITE_RETRY",
            );
            stage(op, "visita", "automatic_retry_scheduled", readbackError);
            return "deferred";
          }
          await finishVisit(
            api,
            owner,
            claim,
            "cuarentena",
            {},
            "MS_GRAPH_AMBIGUOUS_WRITE_UNRESOLVED",
          );
          stage(op, "visita", "quarantined", readbackError);
          return "quarantined";
        }
      }
      const operation = (error as { operation?: unknown }).operation;
      const retryableUploadSessionConflict = status === 409 &&
        operation === "CREATE_UPLOAD_SESSION";
      if (
        status === 423 || status === 429 || status >= 500 ||
        retryableUploadSessionConflict ||
        (status === 0 && safeDiagnostic(error).includes("MS_GRAPH_FILE_CONTENT_DOWNLOAD_FAILED"))
      ) {
        // A workbook lock is temporary. The normal visit retry RPC releases
        // the lease and schedules a fresh claim, which rebuilds and rereads
        // the projection before any repeat write.
        await finishVisit(
          api,
          owner,
          claim,
          "reintento",
          {},
          safeRetryErrorCode(error, status),
        );
        return "deferred";
      }
      stage(op, "visita", "recording_conflict", error);
      await finishVisit(
        api,
        owner,
        claim,
        "conflicto",
        {},
        String((error as Error).message).slice(0, 80),
      );
      return "conflicted";
    }
  }

  async function handleRequest(
    req: Request,
    runContext: WorkerRunContext,
  ): Promise<Response> {
    if (req.method !== "POST") {
      return new Response("method not allowed", { status: 405 });
    }
    const base = env("SUPABASE_URL") ?? "";
    const key = env("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const authToken = env("SHEETS_WORKER_AUTH_TOKEN") ?? "";
    // The existing pg_cron caller sends the legacy service-role JWT from Vault.
    // Keep compatibility with the custom worker token for explicit callers,
    // while requiring one of those exact server-side credentials.
    const authorized = req.headers.get("authorization") ?? "";
    if (
      !base || !key ||
      !(
        (authToken && authorized === `Bearer ${authToken}`) ||
        authorized === `Bearer ${key}`
      )
    ) {
      return Response.json({ error: "unauthorized_or_unconfigured" }, {
        status: 401,
      });
    }
    const api = new SupabaseApi(base.replace(/\/$/, ""), key, fetcher);
    const requestBody = await req.clone().json().catch(() => null) as
      | Obj
      | null;
    const rawSource = String(requestBody?.source ?? "other");
    runContext.api = api;
    runContext.runId = uuid();
    runContext.startedAt = new Date(now()).toISOString();
    runContext.source = /^[a-z][a-z0-9_-]{0,39}$/.test(rawSource)
      ? rawSource
      : "other";
    runContext.mode = String(requestBody?.mode ?? "cycle").slice(0, 40);
    try {
      await api.insert("sheets_worker_runs", {
        run_id: runContext.runId,
        started_at: runContext.startedAt,
        status: "running",
        source: runContext.source,
        requested_mode: runContext.mode,
      });
    } catch {
      // Logging must never block a legitimate queue cycle if the history
      // migration is unavailable; the Center reports that history is absent.
      runContext.runId = undefined;
    }
    if (runContext.source === "cron" && runContext.mode === "cycle") {
      try {
        const recorded = await recordExpiredQuarantineAttestations(api, now);
        if (recorded > 0) {
          console.info("Quarantine request terminations attested", { recorded });
        }
      } catch (error) {
        // An attestation failure must not stop ordinary safe queue processing.
        console.error(
          "Quarantine termination attestation check failed",
          safeDiagnostic(error),
        );
      }
    }
    let excel: Awaited<ReturnType<typeof connectConfiguredExcel>>["excel"];
    let writeManagedNote: ManagedExcelNoteWriter | undefined;
    let excelSource: Awaited<
      ReturnType<typeof connectConfiguredExcel>
    >["source"];
    try {
      const connection = await connectExcel((name) => env(name), fetcher);
      excel = connection.excel;
      writeManagedNote = connection.writeManagedNote;
      excelSource = connection.source;
    } catch (error) {
      console.error("Microsoft Graph connection failed", safeDiagnostic(error));
      return Response.json({ error: "microsoft_graph_unavailable" }, {
        status: 503,
      });
    }

    const testOnly = env("MS_GRAPH_TEST_ONLY") === "true";
    const requestedOperationId = requestBody?.mode === "process_operation"
      ? requestBody.operation_id
      : undefined;
    if (requestBody?.mode === "process_operation") {
      if (testOnly) {
        return Response.json(
          { error: "real_processing_disabled_in_test_mode" },
          {
            status: 409,
          },
        );
      }
      if (
        typeof requestedOperationId !== "string" ||
        !/^[0-9a-f-]{36}$/i.test(requestedOperationId) ||
        PROTECTED.has(requestedOperationId.toLowerCase())
      ) {
        return Response.json({ error: "operation_request_invalid" }, {
          status: 400,
        });
      }
    }
    const normalizedRequestedOperationId =
      typeof requestedOperationId === "string"
        ? requestedOperationId.toLowerCase()
        : null;
    if (requestBody?.mode === "inspect_retry_operation") {
      const operationId = requestBody.operation_id;
      if (
        typeof operationId !== "string" ||
        !/^[0-9a-f-]{36}$/i.test(operationId) ||
        PROTECTED.has(operationId.toLowerCase())
      ) {
        return Response.json({ error: "inspection_request_invalid", writePerformed: false }, { status: 400 });
      }
      try {
        const inspection = await inspectRetryOperation(
          api,
          excel,
          writeManagedNote,
          projectAttendance,
          operationId,
        );
        return Response.json({
          status: "inspection",
          operationId: operationId.toLowerCase(),
          writePerformed: false,
          ...inspection,
        });
      } catch (error) {
        return Response.json({
          error: "inspection_failed",
          diagnostic: safeDiagnostic(error),
          writePerformed: false,
          safeToRetry: false,
        }, { status: 409 });
      }
    }
    if (testOnly && requestBody?.mode === "inspect_attendance") {
      const operationIds = requestBody.operation_ids;
      if (
        !Array.isArray(operationIds) || operationIds.length < 1 ||
        operationIds.length > 4 ||
        operationIds.some((id) => typeof id !== "string")
      ) {
        return Response.json({ error: "inspection_request_invalid" }, {
          status: 400,
        });
      }
      try {
        const inspected = [];
        for (const operationId of operationIds as string[]) {
          const result = await inspectAttendanceOperation(api, excel, operationId) as Obj;
          const {
            controlAttemptId: _controlAttemptId,
            controlOwner: _controlOwner,
            controlLeaseToken: _controlLeaseToken,
            partitionOperationId: _partitionOperationId,
            partitionAttemptId: _partitionAttemptId,
            partitionOwner: _partitionOwner,
            partitionLeaseToken: _partitionLeaseToken,
            terminationAttestation: _terminationAttestation,
            segments: _segments,
            ...safeResult
          } = result;
          inspected.push(safeResult);
        }
        return Response.json({
          status: "inspection",
          fileName: excelSource.name,
          writePerformed: false,
          operations: inspected,
        });
      } catch (error) {
        const diagnostic = safeDiagnostic(error);
        console.error("Microsoft attendance inspection failed", diagnostic);
        return Response.json({
          error: "inspection_failed",
          diagnostic,
          writePerformed: false,
        }, { status: 409 });
      }
    }
    if (testOnly && requestBody?.mode === "inspect_attendance_target") {
      const target = requestBody.target as Obj | undefined;
      if (
        !target || typeof target !== "object" ||
        typeof target.worker_id !== "string" ||
        typeof target.local_date !== "string"
      ) {
        return Response.json({ error: "inspection_target_request_invalid" }, {
          status: 400,
        });
      }
      try {
        const inspected = await inspectAttendanceTarget(
          api,
          excel,
          target.worker_id,
          target.local_date,
        );
        return Response.json({
          status: "inspection",
          fileName: excelSource.name,
          writePerformed: false,
          target: inspected,
        });
      } catch (error) {
        const diagnostic = safeDiagnostic(error);
        console.error(
          "Microsoft attendance target inspection failed",
          diagnostic,
        );
        return Response.json({
          error: "inspection_failed",
          diagnostic,
          writePerformed: false,
        }, { status: 409 });
      }
    }
    if (testOnly && requestBody?.mode === "inspect_workbook_layout") {
      try {
        const [worksheets, inspections] = await Promise.all([
          excel.listWorksheets(),
          excel.inspectWorksheets(),
        ]);
        const selected = worksheets.filter((sheet) =>
          /^\d{4}$/.test(sheet.name)
        );
        const layout = [];
        for (const sheet of selected) {
          const inspected = inspections.filter((item) => item.id === sheet.id);
          if (inspected.length !== 1 || !inspected[0].usedRange) {
            throw new Error("INSPECTION_USED_RANGE_UNAVAILABLE");
          }
          const range = await excel.readRange(
            sheet.id,
            excelUsedRangeReference(inspected[0].usedRange),
          );
          const values = range.values ?? [];
          const formulas = range.formulas ?? [];
          const hasValue = (value: unknown) =>
            value !== null && value !== undefined && value !== "";
          const hasFormula = (value: unknown) =>
            typeof value === "string" && value.startsWith("=");
          layout.push({
            name: sheet.name,
            visibility: sheet.visibility ?? "unknown",
            usedRange: inspected[0].usedRange,
            rowCount: inspected[0].rowCount,
            columnCount: inspected[0].columnCount,
            calendarHeaders: annualCalendarHeaders(range),
            formulaCellCount: formulas.reduce(
              (total, row) => total + row.filter(hasFormula).length,
              0,
            ),
            rows: values.slice(2).map((row, offset) => ({
              row: offset + 3,
              nameCellOccupied: ![
                null,
                undefined,
                "",
              ].includes(row[0] as null | undefined | string),
              roleCellOccupied: ![
                null,
                undefined,
                "",
              ].includes(row[1] as null | undefined | string),
              identityCellsHaveFormula: (formulas[offset + 2] ?? [])
                .slice(0, 2)
                .some(hasFormula),
              occupiedCellCount: row.filter(hasValue).length,
              formulaCellCount: (formulas[offset + 2] ?? []).filter(
                hasFormula,
              ).length,
            })),
          });
        }
        return Response.json({
          status: "inspection",
          fileName: excelSource.name,
          writePerformed: false,
          worksheets: layout,
        });
      } catch (error) {
        const diagnostic = safeDiagnostic(error);
        console.error(
          "Microsoft workbook layout inspection failed",
          diagnostic,
        );
        return Response.json({
          error: "inspection_failed",
          diagnostic,
          writePerformed: false,
        }, { status: 409 });
      }
    }

    // A test deployment can process one explicitly requested synthetic event
    // without changing Edge Function secrets or opening the full queue. The
    // normal candidate lookup, PRUEBA marker check, and lease RPC still apply.
    const requestedTestOperationIds = testOnly &&
        requestBody?.mode === "process_test_operations"
      ? requestBody.operation_ids
      : undefined;
    if (
      requestedTestOperationIds !== undefined &&
      (!Array.isArray(requestedTestOperationIds) ||
        requestedTestOperationIds.length !== 1 ||
        typeof requestedTestOperationIds[0] !== "string" ||
        !/^[0-9a-f-]{36}$/i.test(requestedTestOperationIds[0]) ||
        PROTECTED.has(requestedTestOperationIds[0].toLowerCase()))
    ) {
      return Response.json({ error: "test_operation_request_invalid" }, {
        status: 400,
      });
    }

    const owner = uuid();
    let locked = false;
    try {
      const lock = rows(
        await api.rpc("claim_sheets_worker_global_lease", {
          p_owner_id: owner,
          p_lease_seconds: 175,
        }),
      )[0];
      if (!lock?.accepted) return Response.json({ status: "busy" });
      locked = true;
      if (!testOnly && !requestedOperationId) {
        await api.rpc("sweep_sheets_sync_expired_reservations", {
          p_not_before: CUTOVER,
          p_limit: 100,
        });
        await api.rpc("sweep_sheets_novedad_expired_leases_since", {
          p_not_before: CUTOVER,
        });
      }
      if (requestedOperationId) {
        const quarantineControls = rows(await api.rest(
          `sheets_sync_control?select=operacion_id,estado_control&operacion_id=eq.${normalizedRequestedOperationId}&limit=2`,
        ));
        if (quarantineControls.length === 1 && quarantineControls[0].estado_control === "cuarentena") {
          const status = await recoverQuarantinedAttendance(
            api,
            excel,
            writeManagedNote,
            owner,
            normalizedRequestedOperationId!,
          );
          if (!status) return Response.json({
            status: "reconciliation_pending",
            operation_id: normalizedRequestedOperationId,
            processed: 0,
            writePerformed: false,
          }, { status: 202 });
          return Response.json({
            status,
            processed: 1,
            operation_id: normalizedRequestedOperationId,
          });
        }
        const candidateArgs = {
          p_not_before: CUTOVER,
          p_exclude: [...PROTECTED],
          // The database RPC validates p_limit <= 100. Keep the manual
          // operation lookup within that contract to avoid a PostgREST 400.
          p_limit: 100,
        };
        const attendanceCandidates = rows(
          await api.rpc("list_sheets_outbox_candidates", candidateArgs),
        );
        const noveltyCandidates = rows(
          await api.rpc("list_sheets_novedad_outbox_candidates", candidateArgs),
        );
        const selectedAttendance = attendanceCandidates.find((item) =>
          String(item.operation_id ?? item.operacion_id).toLowerCase() ===
            normalizedRequestedOperationId
        );
        const selectedNovelty = noveltyCandidates.find((item) =>
          String(item.operation_id ?? item.operacion_id ?? item.event_id)
            .toLowerCase() === normalizedRequestedOperationId
        );
        const selected = selectedAttendance ?? selectedNovelty;
        if (!selected) {
          return Response.json({
            status: "not_claimable",
            processed: 0,
            operation_id: normalizedRequestedOperationId,
          });
        }
        const operationType = selectedNovelty
          ? "novedad"
          : String(selected.event_type ?? selected.tipo ?? "");
        if (
          operationType !== "novedad" && operationType !== "entrada" &&
          operationType !== "salida"
        ) {
          return Response.json({ error: "operation_type_unsupported" }, {
            status: 409,
          });
        }
        const claimRpc = selectedNovelty
          ? "claim_sheets_novedad_outbox_batch_for_operations"
          : "claim_sheets_outbox_batch_for_operations";
        const claimed = rows(
          await api.rpc(claimRpc, {
            p_owner_id: owner,
            p_batch_size: 1,
            p_lease_seconds: 90,
            p_operation_ids: [normalizedRequestedOperationId],
          }),
        );
        if (!claimed.length) {
          return Response.json({
            status: "not_claimable",
            processed: 0,
            operation_id: normalizedRequestedOperationId,
          });
        }
        const claim = claimed[0];
        claim.operation_id = String(
          claim.operation_id ?? claim.operacion_id,
        ).toLowerCase();
        claim.event_type = claim.event_type ?? operationType;
        claim.event = claim.payload ?? claim.evento ?? claim.event;
        claim.created_at = claim.created_at ?? selected.created_at ??
          selected.creado_en;
        const status = await handleClaim(api, excel, writeManagedNote, owner, claim);
        return Response.json({
          status,
          processed: 1,
          operation_id: normalizedRequestedOperationId,
        });
      }
      const testOperationIds = new Set(
        (env("MS_GRAPH_TEST_OPERATION_IDS") ?? "")
          .split(",")
          .map((id) => id.trim().toLowerCase())
          .filter((id) => /^[0-9a-f-]{36}$/.test(id) && !PROTECTED.has(id)),
      );
      for (const id of (requestedTestOperationIds ?? []) as string[]) {
        testOperationIds.add(id.toLowerCase());
      }
      const automaticTestCron = testOnly && requestBody?.source === "cron" &&
        testOperationIds.size === 0;
      if (testOnly && testOperationIds.size === 0 && !automaticTestCron) {
        return Response.json({
          status: "idle",
          processed: 0,
          test_only: true,
          reason: "explicit_test_operation_allowlist_required",
        });
      }
      const args = {
        p_not_before: CUTOVER,
        p_exclude: [...PROTECTED],
        p_limit: testOnly ? 100 : 1,
      };
      const attendance = rows(
        await api.rpc("list_sheets_outbox_candidates", args),
      );
      const novelties = testOnly ? [] : rows(
        await api.rpc("list_sheets_novedad_outbox_candidates", args),
      );
      const candidates: Obj[] = [
        ...attendance.map((item): Obj => ({
          ...item,
          event_type: item.event_type ?? item.tipo ?? "entrada",
        })),
        ...novelties.map((item): Obj => ({ ...item, event_type: "novedad" })),
      ].filter((item) => {
        const created = Date.parse(
          String(item.created_at ?? item.creado_en ?? ""),
        );
        const operationId = String(
          item.operation_id ?? item.operacion_id,
        ).toLowerCase();
        return Number.isFinite(created) && created >= Date.parse(CUTOVER) &&
          !PROTECTED.has(
            operationId,
          ) &&
          (!testOnly || automaticTestCron || testOperationIds.has(operationId));
      }).sort((a, b) =>
        Date.parse(String(a.created_at ?? a.creado_en ?? "")) -
        Date.parse(String(b.created_at ?? b.creado_en ?? ""))
      );

      if (testOnly && candidates.length) {
        const operationIds = candidates.map((item) =>
          String(item.operation_id ?? item.operacion_id).toLowerCase()
        );
        const query = new URLSearchParams({
          select: "operacion_id,evento",
          operacion_id: `in.(${operationIds.join(",")})`,
        });
        const payloadRows = rows(
          await api.rest(`act06_sheets_outbox?${query.toString()}`),
        );
        const marked = new Set(
          payloadRows.filter((item) => containsPruebaMarker(item.evento)).map((
            item,
          ) => String(item.operacion_id).toLowerCase()),
        );
        candidates.splice(
          0,
          candidates.length,
          ...candidates.filter((item) =>
            marked.has(
              String(item.operation_id ?? item.operacion_id).toLowerCase(),
            )
          ),
        );
      }

      if (!candidates.length) {
        if (testOnly) {
          return Response.json({
            status: "idle",
            processed: 0,
            test_only: true,
          });
        }
        // Recover expired attendance quarantines automatically after ordinary
        // queue work. Every candidate is inspected read-only first; a missing
        // termination attestation or unsafe/uncertain Excel state stays parked
        // for the next cycle and cannot block new attendance or novelties.
        if (requestBody?.source === "cron") {
          const quarantineRows = rows(await api.rest(
            `sheets_sync_control?select=operacion_id&estado_control=eq.cuarentena&tipo=in.(entrada,salida)&order=actualizado_en.asc&limit=10`,
          ));
          for (const row of quarantineRows) {
            const operationId = String(row.operacion_id ?? "").toLowerCase();
            try {
              const recovered = await recoverQuarantinedAttendance(
                api,
                excel,
                writeManagedNote,
                owner,
                operationId,
              );
              if (recovered) return Response.json({
                status: recovered,
                processed: 1,
                operation_id: operationId,
                automatic_recovery: true,
              });
            } catch (error) {
              console.warn("Automatic quarantine recovery deferred", {
                operation_id: operationId,
                diagnostic: safeDiagnostic(error),
              });
            }
          }
          const transitionRows = rows(await api.rest(
            `sheets_sync_control?select=operacion_id&estado_control=eq.conflicto&ultimo_error=eq.SUPABASE_TRANSITION_NOT_CONFIRMED&tipo=in.(entrada,salida)&order=actualizado_en.asc&limit=10`,
          ));
          for (const row of transitionRows) {
            const operationId = String(row.operacion_id ?? "").toLowerCase();
            try {
              const recovered = await recoverUnconfirmedTransition(
                api, excel, writeManagedNote, owner, operationId,
              );
              if (recovered) return Response.json({
                status: recovered,
                processed: 1,
                operation_id: operationId,
                automatic_recovery: true,
              });
            } catch (error) {
              console.warn("Automatic transition recovery deferred", {
                operation_id: operationId,
                diagnostic: safeDiagnostic(error),
              });
            }
          }
        }
        const visits = rows(
          await api.rpc("claim_sheets_visitas_outbox_candidate", {
            p_owner_id: owner,
            p_not_before: CUTOVER,
            p_lease_seconds: 90,
          }),
        );
        if (!visits.length) {
          return Response.json({ status: "idle", processed: 0 });
        }
        const claim = visits[0];
        claim.operation_id = String(claim.operation_id ?? claim.operacion_id)
          .toLowerCase();
        claim.event_type = claim.event_type ?? claim.tipo;
        claim.payload = claim.payload ?? claim.evento;
        const status = await handleVisitClaim(api, excel, writeManagedNote, owner, claim);
        return Response.json({ status, processed: 1 });
      }

      const chosen = candidates[0];
      const op = String(chosen.operation_id ?? chosen.operacion_id)
        .toLowerCase();
      const novelty = chosen.event_type === "novedad";
      const rpc = novelty
        ? "claim_sheets_novedad_outbox_batch_for_operations"
        : "claim_sheets_outbox_batch_for_operations";
      const claimed = rows(
        await api.rpc(rpc, {
          p_owner_id: owner,
          p_batch_size: 1,
          p_lease_seconds: 90,
          p_operation_ids: [op],
        }),
      );
      if (!claimed.length) {
        return Response.json({ status: "raced", processed: 0 });
      }
      const claim = claimed[0];
      claim.operation_id = String(claim.operation_id ?? claim.operacion_id)
        .toLowerCase();
      claim.event_type = claim.event_type ??
        (novelty ? "novedad" : chosen.event_type);
      claim.event = claim.payload ?? claim.evento ?? claim.event;
      claim.created_at = chosen.created_at ?? chosen.creado_en;
      const status = await handleClaim(api, excel, writeManagedNote, owner, claim);
      return Response.json({ status, processed: 1 });
    } catch (error) {
      const diagnostic = safeDiagnostic(error);
      console.error("Microsoft worker failure", diagnostic);
      return Response.json({
        error: "worker_failure",
        ...(env("MS_GRAPH_TEST_ONLY") === "true" ? { diagnostic } : {}),
      }, { status: 500 });
    } finally {
      if (locked) {
        try {
          await api.rpc("release_sheets_worker_global_lease", {
            p_owner_id: owner,
          });
        } catch {
          console.error("Microsoft worker lease release failed");
        }
      }
    }
  }

  return {
    handle: async (req: Request) => {
      let release!: () => void;
      const previous = localQueue;
      localQueue = new Promise<void>((resolve) => release = resolve);
      const runContext: WorkerRunContext = {};
      await previous;
      try {
        let response: Response;
        try {
          response = await handleRequest(req, runContext);
        } catch (error) {
          // Ensure unexpected exceptions after run creation still close the
          // history row instead of leaving an apparently active execution.
          console.error("Microsoft worker request failed", safeDiagnostic(error));
          response = Response.json({ error: "worker_failure" }, { status: 500 });
        }
        if (runContext.api && runContext.runId) {
          const body = await response.clone().json().catch(() => ({})) as Obj;
          const processed = Number(body.processed ?? 0);
          try {
            const result = await runContext.api.patch(
              `sheets_worker_runs?run_id=eq.${encodeURIComponent(runContext.runId)}`,
              {
                finished_at: new Date(now()).toISOString(),
                status: classifyWorkerRun(response, body),
                processed_count: Number.isFinite(processed) ? Math.max(0, processed) : 0,
                response_status: response.status,
                result_code: safeRunCode(body),
              },
            );
            void result;
          } catch {
            console.error("Microsoft worker run history update failed");
          }
        }
        return response;
      } finally {
        release();
      }
    },
  };
}
