import { MicrosoftGraphExcelClient } from "./microsoft_graph_excel.ts";
import {
  assertManagedExcelNoteReady,
  upsertExcelNote,
} from "./microsoft_graph_excel_notes.ts";

export type GraphAttendanceSegment = {
  id: string | number;
  kind: "proyecto" | "visita";
  project: string;
  cot?: string | null;
  start: string;
  end?: string | null;
  entryObservation?: string | null;
  exitObservation?: string | null;
};

export type ExcelAttendanceBlock = {
  project: string;
  entry: string;
  exit: string;
};

export type MultiSegmentExcelPlan = {
  display: string;
  entrySerial: number;
  exitSerial: number | null;
  detail: string;
  hasTransfer: boolean;
};

const MANAGED_KEY = "ASISTENCIA_TRAMOS_GRAPH_V1";
const DAY_MS = 86_400_000;

export async function managedAttendanceNoteId(segmentId: string | number, day: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`asistencia-tramos:${day}:${segmentId}`),
    ),
  );
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = [...digest.slice(0, 16)].map((byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${
    hex.slice(16, 20)
  }-${hex.slice(20)}`;
}

function isLegacyManagedDisplay(value: unknown, project: string): boolean {
  if (typeof value !== "string") return false;
  const escapedProject = project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `^${escapedProject}\\n\\[\\[${MANAGED_KEY}:INICIO\\]\\]\\n[\\s\\S]*\\n\\[\\[${MANAGED_KEY}:FIN\\]\\]$`,
  ).test(value);
}

/** Canonical cell row used by both write intent and Graph readback hashes. */
export function canonicalAttendanceRowForHash(
  values: readonly unknown[],
): unknown[] {
  return values.map((value, index) => {
    if (value === null || value === undefined || value === "") return "";
    if (index === 1 || index === 2) {
      if (typeof value === "number" && Number.isFinite(value)) {
        return Math.round(value * 86400) / 86400;
      }
    }
    return value;
  });
}

function localParts(instant: string): { day: string; serial: number } {
  const date = new Date(instant);
  if (!Number.isFinite(date.getTime())) {
    throw new Error("MS_GRAPH_ATTENDANCE_INSTANT_INVALID");
  }
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Bogota",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(date).map((part) => [part.type, part.value]),
  );
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    serial: (
      Number(parts.hour) * 3600 + Number(parts.minute) * 60 +
      Number(parts.second)
    ) / 86400,
  };
}

export function clock(instant: string): string {
  const date = new Date(instant);
  if (!Number.isFinite(date.getTime())) {
    throw new Error("MS_GRAPH_ATTENDANCE_INSTANT_INVALID");
  }
  return new Intl.DateTimeFormat("es-CO", {
    timeZone: "America/Bogota",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

function normalized(value: unknown): string {
  return String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .trim().toLocaleLowerCase();
}

/** These novelty labels own the Project cell and its fill, while the
 * attendance times can still be recorded in the adjacent input cells. */
export function isWorkProtectedNoveltyCellValue(value: unknown): boolean {
  const label = normalized(value);
  return label === "permiso" || label === "incapacidad";
}

export function destination(segment: GraphAttendanceSegment): string {
  if (segment.kind === "visita") return `VISITA · ${segment.project.trim()}`;
  const project = segment.project.trim();
  const cot = String(segment.cot ?? "").trim();
  return cot && !normalized(project).endsWith(normalized(cot))
    ? `${project} ${cot}`
    : project;
}

function sameDestination(
  left: GraphAttendanceSegment,
  right: GraphAttendanceSegment,
): boolean {
  return left.kind === right.kind &&
    normalized(left.project) === normalized(right.project) &&
    normalized(left.cot) === normalized(right.cot);
}

function closeEnough(actual: unknown, expected: number): boolean {
  return typeof actual === "number" &&
    Math.abs(actual - expected) <= 1 / DAY_MS;
}

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || value === "";
}

function stableExpected(actual: unknown, expected: unknown): boolean {
  if (typeof expected === "number") return closeEnough(actual, expected);
  return actual === expected || (isEmpty(actual) && isEmpty(expected));
}

/**
 * Build the visible row value without changing the workbook's column layout.
 * The first segment remains in the existing project/entry/exit cells. The
 * managed comment contains later segments and observations, never a duplicate
 * copy of the first segment's ordinary project/time values.
 */
export function buildMultiSegmentExcelPlan(
  source: GraphAttendanceSegment[],
): MultiSegmentExcelPlan {
  if (source.length < 2) throw new Error("MS_GRAPH_SEGMENT_COUNT_INVALID");
  const segments = [...source].sort((a, b) =>
    Date.parse(a.start) - Date.parse(b.start) ||
    String(a.id).localeCompare(String(b.id))
  );
  if (
    segments.some((segment) =>
      !String(segment.id).trim() || !segment.project.trim() ||
      !Number.isFinite(Date.parse(segment.start)) ||
      (segment.end && !Number.isFinite(Date.parse(segment.end)))
    )
  ) throw new Error("MS_GRAPH_SEGMENT_SOURCE_INVALID");

  const localDay = localParts(segments[0].start).day;
  for (let index = 0; index < segments.length; index++) {
    const current = segments[index];
    if (localParts(current.start).day !== localDay) {
      throw new Error("MS_GRAPH_SEGMENT_CROSSES_LOCAL_DAY");
    }
    if (current.end) {
      if (localParts(current.end).day !== localDay) {
        throw new Error("MS_GRAPH_SEGMENT_CROSSES_LOCAL_DAY");
      }
      if (Date.parse(current.end) < Date.parse(current.start)) {
        throw new Error("MS_GRAPH_SEGMENT_TIME_ORDER_INVALID");
      }
    }
    // Segments are source records, not a schedule validator. An open or
    // overlapping earlier segment must not discard a later legitimate
    // attendance/visit. The first record remains visible; later records are
    // preserved in separate managed note blocks.
  }

  const first = segments[0];
  const firstStart = localParts(first.start);
  const firstEnd = first.end ? localParts(first.end).serial : null;
  const detail = [`TRAMOS DEL DÍA · ${localDay}`];
  const projectDestinations = new Set<string>();
  for (const segment of segments) {
    projectDestinations.add(`${segment.kind}:${normalized(destination(segment))}`);
  }
  // A second distinct project/destination is a transfer even if an earlier
  // segment is still open or timestamps overlap. Those are legitimate source
  // records and must not suppress the transfer marker.
  let hasTransfer = projectDestinations.size > 1;
  segments.forEach((segment, index) => {
    const prior = segments[index - 1];
    if (index > 0 && prior && !sameDestination(prior, segment)) {
      detail.push(`TRASLADO · ${destination(prior)} → ${destination(segment)}`);
    }
    if (index > 0) {
      detail.push(
        `TRAMO ${index + 1} · ${
          segment.kind === "visita" ? "VISITA" : "PROYECTO"
        } · Registro #${segment.id}`,
        `Proyecto/destino: ${destination(segment)}`,
        `Entrada: ${clock(segment.start)}`,
        `Salida: ${segment.end ? clock(segment.end) : "ABIERTA"}`,
      );
    }
    if (segment.entryObservation?.trim()) {
      detail.push(`Observación de entrada: ${segment.entryObservation.trim()}`);
    }
    if (segment.exitObservation?.trim()) {
      detail.push(`Observación de salida: ${segment.exitObservation.trim()}`);
    }
  });
  return {
    display: destination(first),
    entrySerial: firstStart.serial,
    exitSerial: firstEnd,
    detail: detail.join("\n"),
    hasTransfer,
  };
}

/** Convert one source attendance segment to existing project/time cell values. */
export function buildSingleSegmentExcelPlan(
  segment: GraphAttendanceSegment,
): { display: string; entrySerial: number; exitSerial: number | null } {
  if (
    !String(segment.id).trim() || !segment.project.trim() ||
    !Number.isFinite(Date.parse(segment.start)) ||
    (segment.end && !Number.isFinite(Date.parse(segment.end)))
  ) throw new Error("MS_GRAPH_SEGMENT_SOURCE_INVALID");
  const start = localParts(segment.start);
  if (segment.end && localParts(segment.end).day !== start.day) {
    throw new Error("MS_GRAPH_SEGMENT_CROSSES_LOCAL_DAY");
  }
  if (segment.end && Date.parse(segment.end) < Date.parse(segment.start)) {
    throw new Error("MS_GRAPH_SEGMENT_TIME_ORDER_INVALID");
  }
  return {
    display: destination(segment),
    entrySerial: start.serial,
    exitSerial: segment.end ? localParts(segment.end).serial : null,
  };
}

function blockRange(block: ExcelAttendanceBlock): string {
  const match = /^([A-Z]{1,3})([1-9]\d*)$/i.exec(block.project);
  const entry = /^([A-Z]{1,3})([1-9]\d*)$/i.exec(block.entry);
  const exit = /^([A-Z]{1,3})([1-9]\d*)$/i.exec(block.exit);
  if (
    !match || !entry || !exit || match[2] !== entry[2] || match[2] !== exit[2]
  ) {
    throw new Error("MS_GRAPH_ATTENDANCE_BLOCK_INVALID");
  }
  const col = (text: string) => {
    let n = 0;
    for (const character of text.toUpperCase()) {
      n = n * 26 + character.charCodeAt(0) - 64;
    }
    return n;
  };
  if (
    col(entry[1]) !== col(match[1]) + 1 || col(exit[1]) !== col(match[1]) + 2
  ) {
    throw new Error("MS_GRAPH_ATTENDANCE_BLOCK_NOT_CONTIGUOUS");
  }
  return `${match[1]}${match[2]}:${exit[1]}${exit[2]}`.toUpperCase();
}

/**
 * Safely projects multiple same-day attendance/visit records to Excel.
 * A caller must pass the worker's already-validated row and all daily blocks.
 * No name-based worker-row assignment is performed here.
 */
export async function projectMultiSegmentDayToExcel(
  excel: MicrosoftGraphExcelClient,
  worksheetId: string,
  blocks: ExcelAttendanceBlock[],
  segments: GraphAttendanceSegment[],
  transferLegendAddress: string,
  transferLegendWorksheetIdOrName = worksheetId,
  beforeWrite?: (hashes: {
    projection_hash: string;
    desired_hash: string;
    previous_hash: string;
  }) => Promise<void>,
  options: {
    readOnly?: boolean;
    noteSheetName?: string;
    writeManagedNote?: typeof upsertExcelNote;
  } = {},
): Promise<{
  address: string;
  readBack: unknown[][];
  transferColor?: string;
  alreadyPresent: boolean;
  cellHash: string;
  projectionHash: string;
  desiredHash: string;
  previousHash: string;
}> {
  const plan = buildMultiSegmentExcelPlan(segments);
  if (!blocks.length) throw new Error("MS_GRAPH_ATTENDANCE_DAY_BLOCK_MISSING");

  // A malformed/overlapping day layout must not turn a legitimate attendance
  // into a blocked outbox event. Keep the first physical block for each range;
  // later records can still be preserved in managed Project-cell notes.
  const uniqueBlocks: typeof blocks = [];
  const seenAddresses = new Set<string>();
  for (const block of blocks) {
    const address = blockRange(block);
    if (seenAddresses.has(address)) continue;
    seenAddresses.add(address);
    uniqueBlocks.push(block);
  }
  blocks = uniqueBlocks;
  const addresses = blocks.map(blockRange);
  const snapshots = await Promise.all(
    blocks.map((_block, index) =>
      excel.readRange(worksheetId, addresses[index])
    ),
  );
  const expected = [plan.display, plan.entrySerial, plan.exitSerial];
  const matches: number[] = [];
  const legacyMatches: number[] = [];
  const empty: number[] = [];
  const protectedNoveltyRows = new Set<number>();
  const firstBase = destination(
    [...segments].sort((a, b) =>
      Date.parse(a.start) - Date.parse(b.start) ||
      String(a.id).localeCompare(String(b.id))
    )[0],
  );
  for (let index = 0; index < snapshots.length; index++) {
    const snapshot = snapshots[index];
    const values = snapshot.values?.[0] ?? [];
    const formulas = snapshot.formulas?.[0] ?? [];
    const hasFormula = formulas.some((formula) =>
      typeof formula === "string" && /^\s*=/.test(formula)
    );
    const candidate = values.length === 3 &&
      values.every((value, offset) => stableExpected(value, expected[offset]));
    const legacy = values.length === 3 &&
      isLegacyManagedDisplay(values[0], plan.display) &&
      closeEnough(values[1], plan.entrySerial) &&
      stableExpected(values[2], plan.exitSerial);
    if (candidate || legacy) {
      matches.push(index);
      if (legacy) legacyMatches.push(index);
      continue;
    }
    if (values.length === 3 && isWorkProtectedNoveltyCellValue(values[0])) {
      const entryFits = isEmpty(values[1]) || closeEnough(values[1], plan.entrySerial);
      const exitFits = isEmpty(values[2]) || (plan.exitSerial !== null && closeEnough(values[2], plan.exitSerial));
      if (entryFits && exitFits) {
        matches.push(index);
        protectedNoveltyRows.add(index);
        continue;
      }
    }
    const currentEntry = values[1];
    if (closeEnough(currentEntry, plan.entrySerial)) {
      if (
        values[0] !== firstBase ||
        (!isEmpty(values[2]) && !stableExpected(values[2], plan.exitSerial))
      ) {
        // A different entry already occupies this row. Preserve it and write
        // this operation as a separate note instead of treating it as a fatal
        // conflict or overwriting the existing attendance.
        continue;
      }
      matches.push(index);
      continue;
    }
    if (!hasFormula && values.length === 3 && values.every(isEmpty)) {
      empty.push(index);
    }
  }
  // Duplicate-looking rows and occupied/formula cells are preserved. They
  // are not a reason to block the event: the source event is recorded in a
  // traditional note on the day's Project cell instead of overwriting cells.
  const noteOnly = matches.length === 0 && empty.length === 0;
  const chosen = matches[0] ?? empty[0] ?? 0;
  if (!options.noteSheetName) {
    throw new Error("MS_GRAPH_NOTE_SHEET_NAME_REQUIRED");
  }
  const noteWriter = options.writeManagedNote ?? upsertExcelNote;
  await assertManagedExcelNoteReady(noteWriter);
  const alreadyPresent = matches.length > 0 &&
    !legacyMatches.includes(chosen) &&
    (snapshots[chosen].values?.[0]?.[0] === plan.display ||
      protectedNoveltyRows.has(chosen)) &&
    closeEnough(snapshots[chosen].values?.[0]?.[1], plan.entrySerial) &&
    stableExpected(snapshots[chosen].values?.[0]?.[2], plan.exitSerial);
  const writeFirstSegment = !alreadyPresent && !noteOnly &&
    !protectedNoveltyRows.has(chosen);
  const protectedNoveltyCell = protectedNoveltyRows.has(chosen);
  let fillAlreadyPresent = true;
  if (plan.hasTransfer && writeFirstSegment && !protectedNoveltyCell) {
    // Detect an unknown legend color or pre-existing cell style conflict
    // before changing any workbook values.
    const fill = await excel.inspectFillCopy(
      worksheetId,
      blocks[chosen].project,
      transferLegendAddress,
      transferLegendWorksheetIdOrName,
    );
    fillAlreadyPresent = fill.targetColor === fill.color;
  }

  const transferNeedsWrite = plan.hasTransfer && writeFirstSegment && !protectedNoveltyCell &&
    !fillAlreadyPresent;
  const protectedTimesNeedWrite = protectedNoveltyCell && !alreadyPresent;
  const needsWrite = writeFirstSegment || protectedTimesNeedWrite || transferNeedsWrite;
  if (options.readOnly && needsWrite) {
    throw new Error("MS_GRAPH_RECONCILIATION_NOT_PRESENT");
  }
  const selectedRow = /[1-9]\d*$/.exec(blocks[chosen].project)?.[0] ?? "";
  const beforeValues = snapshots[chosen].values?.[0] ?? [];
  const priorHashPayload = beforeValues;
  const day = localParts(segments[0].start).day;
  const orderedSegments = [...segments].sort((a, b) =>
    Date.parse(a.start) - Date.parse(b.start) ||
    String(a.id).localeCompare(String(b.id))
  );
  const segmentNotes: { operationId: string; content: string }[] = [];
  for (const [index, segment] of orderedSegments.entries()) {
    const hasObservation = Boolean(
      segment.entryObservation?.trim() || segment.exitObservation?.trim(),
    );
    if (!noteOnly && matches.length <= 1 && index === 0 && !hasObservation && !protectedNoveltyCell) {
      continue;
    }
    segmentNotes.push({
      operationId: await managedAttendanceNoteId(segment.id, day),
      content: buildAttendanceSegmentNote(segment),
    });
  }
  const currentProjectValue = snapshots[chosen].values?.[0]?.[0] ?? "";
  const resultingRow = writeFirstSegment
    ? [plan.display, plan.entrySerial, plan.exitSerial]
    : protectedTimesNeedWrite
    ? [currentProjectValue, plan.entrySerial, plan.exitSerial]
    : (snapshots[chosen].values?.[0] ?? [null, null, null]).slice(0, 3);
  const desiredHash = await digest({
    row: canonicalAttendanceRowForHash(resultingRow),
    notes: segmentNotes.map(({ operationId, content }) => [operationId, content]),
  });
  const hashes = {
    projection_hash: await digest({
      sheet: worksheetId,
      date: day,
      row: Number(selectedRow),
      range: addresses[chosen],
    }),
    desired_hash: desiredHash,
    previous_hash: await digest(priorHashPayload),
  };
  let markedInFlight = false;
  const markInFlight = async () => {
    if (markedInFlight) return;
    if (beforeWrite) await beforeWrite(hashes);
    markedInFlight = true;
  };
  if (needsWrite) await markInFlight();

  let readBack = snapshots[chosen].values ?? [];
  if (writeFirstSegment || protectedTimesNeedWrite) {
    const block = blocks[chosen];
    const range = blockRange(block);
    const writeAddress = protectedNoveltyCell
      ? `${block.entry}:${block.exit}`
      : range;
    const writeValues = protectedNoveltyCell
      ? [[plan.entrySerial, plan.exitSerial]]
      : [[plan.display, plan.entrySerial, plan.exitSerial]];
    const written = await excel.writeRangePersistedAndVerified(
      worksheetId,
      writeAddress,
      { values: writeValues },
    );
    if (protectedNoveltyCell) {
      readBack = (await excel.readRange(worksheetId, range)).values ?? [];
      if (!stableExpected(readBack?.[0]?.[0], currentProjectValue) ||
        !closeEnough(readBack?.[0]?.[1], plan.entrySerial) ||
        (plan.exitSerial === null ? !isEmpty(readBack?.[0]?.[2]) : !closeEnough(readBack?.[0]?.[2], plan.exitSerial))) {
        throw new Error("MS_GRAPH_ATTENDANCE_PROTECTED_NOVELTY_TIME_READBACK_MISMATCH");
      }
    } else {
      readBack = written.readBack.values ?? [];
    }
  }

  let transferColor: string | undefined;
  if (transferNeedsWrite) {
    const color = await excel.copyFillFromCellPersistedAndVerified(
      worksheetId,
      blocks[chosen].project,
      transferLegendAddress,
      transferLegendWorksheetIdOrName,
    );
    transferColor = color.color;
  }
  const notesReadBack: [string, string][] = [];
  for (const note of segmentNotes) {
    const saved = await noteWriter(
      excel,
      {
        sheetName: options.noteSheetName,
        cellAddress: blocks[chosen].project,
        operationId: note.operationId,
        content: note.content,
      },
      markInFlight,
      options.readOnly ?? false,
    );
    if (saved.readBack !== note.content) {
      throw new Error("MS_GRAPH_ATTENDANCE_NOTE_READBACK_MISMATCH");
    }
    notesReadBack.push([note.operationId, saved.readBack]);
  }
  const cellHash = await digest({
    row: canonicalAttendanceRowForHash(readBack?.[0] ?? []),
    notes: notesReadBack,
  });
  return {
    address: blockRange(blocks[chosen]),
    readBack,
    transferColor,
    alreadyPresent: alreadyPresent && !transferNeedsWrite,
    cellHash,
    projectionHash: hashes.projection_hash,
    desiredHash: hashes.desired_hash,
    previousHash: hashes.previous_hash,
  };
}

export function buildAttendanceSegmentNote(segment: GraphAttendanceSegment): string {
  const observations = [
    segment.entryObservation?.trim(),
    segment.exitObservation?.trim(),
  ].filter((value): value is string => Boolean(value));
  const reason = observations.length
    ? observations.join(" · ")
    : "Sin observación";
  const hours = [`Entrada ${clock(segment.start)}`];
  if (segment.end) hours.push(`Salida ${clock(segment.end)}`);
  else hours.push("Salida abierta");
  return `Motivo: ${reason}\nHora: ${hours.join(" · ")}`;
}

async function digest(value: unknown): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify(value)),
    ),
  );
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
