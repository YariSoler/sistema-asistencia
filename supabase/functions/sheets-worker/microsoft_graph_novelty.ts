import type { MicrosoftGraphExcelClient } from "./microsoft_graph_excel.ts";
import {
  resolveExcelAttendanceDayLayout,
  resolveNoveltyLegendCell,
} from "./microsoft_graph_layout.ts";
import {
  assertManagedExcelNoteReady,
  upsertExcelNote,
  type ManagedExcelNoteWriter,
} from "./microsoft_graph_excel_notes.ts";

type EventRecord = Record<string, unknown>;

const CATEGORY_LABELS: Record<string, string> = {
  vacaciones: "Vacaciones",
  permiso: "Permiso",
  incapacidad: "Incapacidad",
  inasistencia_injustificada: "Inasistencia injustificada",
  traslado: "Traslado",
  llegada_tarde: "Llegada tarde",
  horas_extras: "Horas extra",
};

function clean(value: unknown): string {
  return String(value ?? "").trim();
}

function localDay(value: unknown): string {
  if (typeof value === "string") {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
    if (match) return match[1];
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(Date.UTC(1899, 11, 30 + Math.floor(value)))
      .toISOString().slice(0, 10);
  }
  return "";
}

export function excelUsedRangeReference(value: string): string {
  const reference = value.slice(value.lastIndexOf("!") + 1).replace(/\$/g, "");
  if (!/^A1:[A-Z]{1,3}[1-9]\d*$/i.test(reference)) {
    throw new Error("MS_GRAPH_LAYOUT_RANGE_NOT_ANCHORED_AT_A1");
  }
  return reference.toUpperCase();
}

function categoryLabel(event: EventRecord): string {
  const key = clean(event.tipo_novedad ?? event.novedad_tipo)
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase().replace(/[\s-]+/g, "_");
  const label = CATEGORY_LABELS[key];
  if (!label) throw new Error("MS_GRAPH_NOVELTY_TYPE_UNSUPPORTED");
  return label;
}

function hasExcelFormula(value: unknown): boolean {
  // Graph's `formulas` range can return literal cell text for non-formula
  // cells. Only an expression beginning with '=' is a formula.
  return typeof value === "string" && /^\s*=/.test(value);
}

function categoryKey(event: EventRecord): string {
  return clean(event.tipo_novedad ?? event.novedad_tipo)
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase().replace(/[\s-]+/g, "_");
}

function inclusiveDays(start: string, end: string): string[] {
  const first = Date.parse(`${start}T00:00:00Z`);
  const last = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) {
    throw new Error("MS_GRAPH_NOVELTY_PERIOD_INVALID");
  }
  const count = Math.floor((last - first) / 86_400_000) + 1;
  if (count > 366) throw new Error("MS_GRAPH_NOVELTY_PERIOD_TOO_LONG");
  return Array.from(
    { length: count },
    (_, index) =>
      new Date(first + index * 86_400_000).toISOString().slice(0, 10),
  );
}

function stateLabel(event: EventRecord): string {
  const key = clean(event.estado_novedad ?? event.estado ?? "registrada")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase();
  if (["registrada", "activa", "aprobada"].includes(key)) return "Registrada";
  if (["anulada", "cancelada", "rechazada"].includes(key)) return "Anulada";
  throw new Error("MS_GRAPH_NOVELTY_STATE_UNSUPPORTED");
}

export function buildGraphNoveltyNoteContent(event: EventRecord): string {
  const reason = clean(
    event.motivo ?? event.novedad_motivo ?? event.observacion ??
      event.observaciones,
  );
  const timestamp = event.registrado_en ?? event.creado_en ??
    event.created_at ?? event.fecha_registro;
  const parsed = typeof timestamp === "string" ? new Date(timestamp) : null;
  const time = parsed && Number.isFinite(parsed.getTime())
    ? new Intl.DateTimeFormat("es-CO", {
      timeZone: "America/Bogota",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hourCycle: "h12",
    }).format(parsed).replace(/\u00a0/g, " ")
    : "No registrada";
  return `Motivo: ${reason || "Sin motivo registrado"}\nHora: ${time}`;
}

/** The visible cell contains category labels only. Per-operation identity and
 * idempotency live in the managed comment block, never in worksheet text. */
export function buildGraphNoveltyCellText(
  event: EventRecord,
  _operationId?: string,
  _day?: string,
): string {
  return categoryLabel(event);
}

/** Resolve the worker/date from workbook headers, display only the category,
 * and upsert its details as a managed comment without replacing other text. */
export async function projectGraphNovelty(
  excel: MicrosoftGraphExcelClient,
  event: EventRecord,
  workerName: string,
  workerRole: string,
  operationId: string,
  beforeWrite?: (hashes: {
    projection_hash: string;
    desired_hash: string;
    previous_hash: string;
  }) => Promise<void>,
  readOnly = false,
  options: { writeManagedNote?: ManagedExcelNoteWriter } = {},
) {
  const category = categoryKey(event);
  const startDay = localDay(
    event.fecha_inicio ?? event.fecha_desde ?? event.fecha_local ??
      event.fecha ?? event.fecha_hasta,
  );
  const endDay = localDay(
    event.fecha_fin ?? event.fecha_hasta ?? event.fecha_local ?? event.fecha ??
      event.fecha_inicio ?? event.fecha_desde,
  );
  if (!startDay || !endDay) throw new Error("MS_GRAPH_NOVELTY_DATE_INVALID");
  // The database trigger emits one Outbox event per local day for a ranged
  // novelty. In that shape, project only the day owned by this operation;
  // otherwise each event would add its own marker to every cell in the range.
  // Single aggregate events without fecha_local still expand vacation periods.
  const eventDay = localDay(event.fecha_local ?? event.fecha);
  const days = eventDay ? [eventDay] : inclusiveDays(startDay, endDay);
  const paintNovelty = stateLabel(event) === "Registrada";
  const worksheets = await excel.listWorksheets();
  const inspections = await excel.inspectWorksheets();
  const layouts = new Map<string, {
    id: string;
    layout: Awaited<ReturnType<typeof excel.readRange>>;
  }>();
  for (const year of [...new Set(days.map((day) => day.slice(0, 4)))]) {
    if (!/^\d{4}$/.test(year)) {
      throw new Error("MS_GRAPH_ANNUAL_SHEET_UNSUPPORTED");
    }
    const matches = worksheets.filter((sheet) => sheet.name === year);
    if (matches.length !== 1) {
      throw new Error("MS_GRAPH_ANNUAL_SHEET_NOT_UNIQUE");
    }
    const inspection = inspections.filter((sheet) =>
      sheet.id === matches[0].id
    );
    if (inspection.length !== 1 || !inspection[0].usedRange) {
      throw new Error("MS_GRAPH_ANNUAL_USED_RANGE_UNAVAILABLE");
    }
    layouts.set(year, {
      id: matches[0].id,
      layout: await excel.readRange(
        matches[0].id,
        excelUsedRangeReference(inspection[0].usedRange),
      ),
    });
  }
  const targets = days.flatMap((day) => {
    const year = day.slice(0, 4);
    const sheet = layouts.get(year);
    if (!sheet) throw new Error("MS_GRAPH_ANNUAL_SHEET_NOT_UNIQUE");
    const resolved = resolveExcelAttendanceDayLayout(
        year,
        sheet.layout,
        workerName,
        workerRole,
        day,
      );
    return resolved.targets.map((target) => ({ day, year, sheetId: sheet.id, ...target }));
  });
  const categoryDisplay = categoryLabel(event);
  const legacyMarker = `[A2R:${operationId.toLowerCase()}]`;
  const selectedByDay = await Promise.all(days.map(async (day) => {
    const candidates = targets.filter((target) => target.day === day);
    const reads = await Promise.all(candidates.map(async (target) => {
      const snapshot = await excel.readRange(target.sheetId, target.projectCell);
      const formula = snapshot.formulas?.[0]?.[0];
      return {
        target,
        current: snapshot.values?.[0]?.[0],
        hasFormula: hasExcelFormula(formula),
      };
    }));
    const owned = reads.filter((item) => !item.hasFormula &&
      typeof item.current === "string" &&
      item.current.split(/\r?\n/).some((label) =>
        label.trim().toLocaleLowerCase() === categoryDisplay.toLocaleLowerCase()
      ));
    // Repair the prior cell-text format only when its exact operation marker
    // matches this Outbox UUID. This allows the Worker to replace its own
    // legacy text in-place and keep the reason in the managed comment.
    const legacyOwned = reads.filter((item) => !item.hasFormula &&
      typeof item.current === "string" &&
      item.current.trimEnd().toLocaleLowerCase().endsWith(
        legacyMarker.toLocaleLowerCase(),
      )
    );
    // A repeated category or occupied project cell is not a synchronization
    // conflict. Keep its value and attach this operation's idempotent note.
    if (legacyOwned.length) return { ...legacyOwned[0], legacyOwned: true };
    if (owned.length) return { ...owned[0], legacyOwned: false };
    const blank = reads.find((item) => !item.hasFormula &&
      (item.current === null || item.current === undefined || item.current === ""));
    if (blank) return { ...blank, legacyOwned: false };
    const additiveText = reads.find((item) => !item.hasFormula && typeof item.current === "string");
    if (additiveText) return { ...additiveText, legacyOwned: false };
    if (reads.length) return { ...reads[0], legacyOwned: false };
    throw new Error("MS_GRAPH_NOVELTY_NO_SAFE_DESTINATION");
  }));
  const selectedTargets = selectedByDay.map((item) => item.target);

  const fillPlan: {
    sheetId: string;
    target: string;
    legend: string;
    color: string;
    currentColor: string | null;
  }[] = [];
  if (paintNovelty) {
    const legendByYear = new Map<string, { cell: string; color: string }>();
    for (const item of selectedTargets) {
      if (legendByYear.has(item.year)) continue;
      const entry = layouts.get(item.year)!;
      const cell = resolveNoveltyLegendCell(entry.layout, categoryDisplay);
      const color = await excel.readFillColor(entry.id, cell);
      if (!color || !/^#[0-9a-f]{6}$/i.test(color)) {
        throw new Error("MS_GRAPH_NOVELTY_LEGEND_COLOR_INVALID");
      }
      legendByYear.set(item.year, { cell, color: color.toUpperCase() });
    }
    for (const item of selectedTargets) {
      const legend = legendByYear.get(item.year)!;
      for (const target of [item.projectCell, item.entryCell, item.exitCell, item.hourCell]) {
        const fill = await excel.inspectFillCopy(item.sheetId, target, legend.cell, item.sheetId);
        fillPlan.push({
          sheetId: item.sheetId,
          target,
          legend: legend.cell,
          color: fill.color,
          currentColor: fill.targetColor,
        });
      }
    }
  }

  const content = buildGraphNoveltyNoteContent(event);
  const visiblePlan = await Promise.all(selectedByDay.map(async ({ target: item, current: readValue, legacyOwned }) => {
    const snapshot = await excel.readRange(item.sheetId, item.projectCell);
    const formula = snapshot.formulas?.[0]?.[0];
    const formulaCell = hasExcelFormula(formula);
    const current = snapshot.values?.[0]?.[0] ?? readValue;
    const display = buildGraphNoveltyCellText(event);
    const alreadyDisplaysCategory = typeof current === "string" &&
      current.split(/\r?\n/).some((line) =>
        line.trim().toLocaleLowerCase() === display.toLocaleLowerCase()
      );
    const cellIsEmpty = current === null || current === undefined || current === "";
    // Do not change a pre-existing value or formula. Put the category, reason,
    // period and operation identity in the traditional note on this project
    // cell instead. A blank non-formula cell may display the category.
    const desired = legacyOwned
      ? display
      : alreadyDisplaysCategory
      ? current
      : !formulaCell && cellIsEmpty
      ? display
      : current;
    return { ...item, display, current, desired, formulaCell };
  }));
  const projectionHash = await hash(JSON.stringify(
    selectedTargets.map((item) => [item.sheetName, item.day, item.projectCell]),
  ));
  // Hash the expected readback shape. The completion RPC requires this value
  // to match cell_hash after notes, fills and visible values are read back.
  const desiredHash = await hash(JSON.stringify({
    notes: selectedTargets.map(() => content),
    fills: fillPlan.map((item) => ({
      cell: item.target,
      color: item.color,
    })),
    visibleReadBack: visiblePlan.map((item) => ({
      cell: item.projectCell,
      value: item.desired,
    })),
  }));
  const previousHash = await hash(JSON.stringify(
    fillPlan.map((item) => [item.target, item.currentColor]),
  ));
  const noteWriter = options.writeManagedNote ?? upsertExcelNote;
  await assertManagedExcelNoteReady(noteWriter);
  let marked = false;
  const markBeforeWrite = async () => {
    if (marked) return;
    await beforeWrite?.({
      projection_hash: projectionHash,
      desired_hash: desiredHash,
      previous_hash: previousHash,
    });
    marked = true;
  };
  if (readOnly && fillPlan.some((item) => item.currentColor !== item.color)) {
    throw new Error("MS_GRAPH_RECONCILIATION_NOVELTY_FILL_NOT_PRESENT");
  }
  if (readOnly && visiblePlan.some((item) => item.current !== item.desired)) {
    throw new Error("MS_GRAPH_RECONCILIATION_NOVELTY_CELL_NOT_PRESENT");
  }
  for (const item of fillPlan) {
    if (item.currentColor === item.color) continue;
    if (readOnly) {
      throw new Error("MS_GRAPH_RECONCILIATION_NOVELTY_FILL_NOT_PRESENT");
    }
    await markBeforeWrite();
    await excel.copyFillFromCellPersistedAndVerified(
      item.sheetId,
      item.target,
      item.legend,
      item.sheetId,
    );
  }

  for (const item of visiblePlan) {
    if (item.current === item.desired) continue;
    if (readOnly) {
      throw new Error("MS_GRAPH_RECONCILIATION_NOVELTY_CELL_NOT_PRESENT");
    }
    await markBeforeWrite();
    const result = await excel.writeRangePersistedAndVerified(
      item.sheetId,
      item.projectCell,
      { values: [[item.desired]] },
    );
    if (result.readBack.values?.[0]?.[0] !== item.desired) {
      throw new Error("MS_GRAPH_NOVELTY_CELL_READBACK_MISMATCH");
    }
  }

  const notes: string[] = [];
  for (const item of selectedTargets) {
    const note = await noteWriter(
      excel,
      {
        sheetName: item.sheetName,
        cellAddress: item.projectCell,
        operationId,
        content,
      },
      markBeforeWrite,
      readOnly,
    );
    notes.push(note.readBack);
  }
  const verifiedFills = await Promise.all(fillPlan.map(async (item) => ({
    cell: item.target,
    color: await excel.readFillColor(item.sheetId, item.target),
  })));
  if (
    verifiedFills.some((item, index) =>
      item.color?.toUpperCase() !== fillPlan[index].color
    )
  ) throw new Error("MS_GRAPH_NOVELTY_FILL_READBACK_MISMATCH");
  const visibleReadBack = await Promise.all(visiblePlan.map(async (item) => {
    const snapshot = await excel.readRange(item.sheetId, item.projectCell);
    const value = snapshot.values?.[0]?.[0];
    if (value !== item.desired) {
      throw new Error("MS_GRAPH_NOVELTY_CELL_READBACK_MISMATCH");
    }
    return { cell: item.projectCell, value };
  }));
  const cellHash = await hash(
    JSON.stringify({ notes, fills: verifiedFills, visibleReadBack }),
  );
  return {
    sheetName: [...new Set(selectedTargets.map((item) => item.sheetName))].join(","),
    cellAddress: selectedTargets[0].projectCell,
    projectionHash,
    cellHash,
    desiredHash,
    previousHash,
    noteStatus: readOnly ? "unchanged" : "updated",
    noteReadBack: notes.join("\n"),
    noveltyCellReadBack: visibleReadBack,
    vacationFillCells: verifiedFills,
  };
}

async function hash(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
