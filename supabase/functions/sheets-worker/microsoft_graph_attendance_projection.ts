import {
  buildMultiSegmentExcelPlan,
  buildAttendanceSegmentNote,
  buildSingleSegmentExcelPlan,
  canonicalAttendanceRowForHash,
  isWorkProtectedNoveltyCellValue,
  managedAttendanceNoteId,
  type ExcelAttendanceBlock,
  type GraphAttendanceSegment,
  projectMultiSegmentDayToExcel,
} from "./microsoft_graph_attendance.ts";
import {
  assertManagedExcelNoteReady,
  upsertExcelNote,
  type ManagedExcelNoteWriter,
} from "./microsoft_graph_excel_notes.ts";
import type { MicrosoftGraphExcelClient } from "./microsoft_graph_excel.ts";
import {
  resolveExcelAttendanceDayLayout,
  resolveTransferLegendCell,
  transferLegendCells,
} from "./microsoft_graph_layout.ts";
import { excelUsedRangeReference } from "./microsoft_graph_novelty.ts";

function dayInBogota(instant: string): string {
  const date = new Date(instant);
  if (!Number.isFinite(date.getTime())) {
    throw new Error("MS_GRAPH_ATTENDANCE_INSTANT_INVALID");
  }
  const fields = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Bogota",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date).map((part) => [part.type, part.value]),
  );
  return `${fields.year}-${fields.month}-${fields.day}`;
}

function empty(value: unknown): boolean {
  return value === null || value === undefined || value === "";
}

function closeTime(actual: unknown, expected: number): boolean {
  return typeof actual === "number" &&
    Math.abs(actual - expected) <= 1 / 86400;
}

function hashText(value: unknown): Promise<string> {
  return crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(value)),
  ).then((bytes) =>
    [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")
  );
}

function blocksFromTargets(
  targets: ReturnType<typeof resolveExcelAttendanceDayLayout>["targets"],
): ExcelAttendanceBlock[] {
  return targets.map((target) => ({
    project: target.projectCell,
    entry: target.entryCell,
    exit: target.exitCell,
  }));
}

/** Projects the current Supabase day snapshot to the exact worker/date blocks.
 * Every existing block is inspected first; duplicates and manual conflicts
 * stop the write. For transfers, the purple legend is found by its label in
 * the selected annual sheet and copied by Graph to the destination cell. */
export async function projectGraphAttendanceDay(
  excel: MicrosoftGraphExcelClient,
  workerName: string,
  workerRole: string,
  segments: GraphAttendanceSegment[],
  beforeWrite?: (hashes: {
    projection_hash: string;
    desired_hash: string;
    previous_hash: string;
  }) => Promise<void>,
  options: {
    readOnly?: boolean;
    noteSheetName?: string;
    writeManagedNote?: ManagedExcelNoteWriter;
    allowMissingDateNoteOnly?: boolean;
    noteOnlySegmentId?: string | number;
  } = {},
) {
  if (!segments.length) throw new Error("MS_GRAPH_ATTENDANCE_SEGMENTS_EMPTY");
  const ordered = [...segments].sort((a, b) =>
    Date.parse(a.start) - Date.parse(b.start) ||
    String(a.id).localeCompare(String(b.id))
  );
  const day = dayInBogota(ordered[0].start);
  if (ordered.some((segment) => dayInBogota(segment.start) !== day)) {
    throw new Error("MS_GRAPH_ATTENDANCE_CROSSES_LOCAL_DAY");
  }
  const year = day.slice(0, 4);
  const noteWriter = options.writeManagedNote ?? upsertExcelNote;
  const observationNote = buildSingleSegmentObservationNote(ordered[0]);
  if (!/^\d{4}$/.test(year)) {
    throw new Error("MS_GRAPH_ANNUAL_SHEET_UNSUPPORTED");
  }
  const worksheets = await excel.listWorksheets();
  const sheetMatches = worksheets.filter((sheet) => sheet.name === year);
  if (sheetMatches.length !== 1) {
    throw new Error("MS_GRAPH_ANNUAL_SHEET_NOT_UNIQUE");
  }
  const inspections = await excel.inspectWorksheets();
  const sheetInfo = inspections.filter((sheet) =>
    sheet.id === sheetMatches[0].id
  );
  if (sheetInfo.length !== 1) {
    throw new Error("MS_GRAPH_USED_RANGE_UNAVAILABLE");
  }
  const layout = await excel.readRange(
    sheetMatches[0].id,
    excelUsedRangeReference(sheetInfo[0].usedRange),
  );
  const dayLayout = resolveExcelAttendanceDayLayout(
    year,
    layout,
    workerName,
    workerRole,
    day,
    { fallbackToFirstAvailableDate: options.allowMissingDateNoteOnly === true },
  );
  if (!dayLayout.dateMatched) {
    const segment = ordered.find((candidate) =>
      candidate.kind === "visita" &&
      String(candidate.id) === String(options.noteOnlySegmentId ?? "")
    );
    if (!options.allowMissingDateNoteOnly || !segment) {
      throw new Error("MS_GRAPH_DAY_BLOCK_NOT_UNIQUE");
    }
    const target = dayLayout.targets[0];
    const snapshot = await excel.readRange(
      sheetMatches[0].id,
      target.projectCell,
    );
    const content = "Fecha: " + day + "\nProyecto: " + segment.project +
      "\n" + buildAttendanceSegmentNote(segment);
    const operationId = await managedAttendanceNoteId(segment.id, day);
    const desiredHash = await hashText({ operationId, content });
    const projectionHash = await hashText({
      year,
      day,
      row: dayLayout.workerRow,
      address: target.projectCell,
      mode: "historical_visit_note",
    });
    const previousHash = await hashText(snapshot.values?.[0] ?? []);
    const noteWriter = options.writeManagedNote ?? upsertExcelNote;
    await assertManagedExcelNoteReady(noteWriter);
    const saved = await noteWriter(
      excel,
      {
        sheetName: options.noteSheetName ?? year,
        cellAddress: target.projectCell,
        operationId,
        content,
      },
      undefined,
      options.readOnly ?? false,
    );
    if (saved.readBack !== content) {
      throw new Error("MS_GRAPH_ATTENDANCE_NOTE_READBACK_MISMATCH");
    }
    const cellHash = await hashText({
      value: snapshot.values?.[0]?.[0] ?? "",
      notes: [[operationId, saved.readBack]],
    });
    return {
      sheetName: year,
      row: dayLayout.workerRow,
      address: target.projectCell,
      projectionHash,
      desiredHash,
      previousHash,
      cellHash,
      alreadyPresent: !saved.writePerformed,
      historicalDateNote: true,
    };
  }
  const blocks = blocksFromTargets(dayLayout.targets);
  let writeIntentMarked = false;
  const markWriteIntent = async (hashes: {
    projection_hash: string;
    desired_hash: string;
    previous_hash: string;
  }) => {
    if (!beforeWrite || writeIntentMarked) return;
    await beforeWrite(hashes);
    writeIntentMarked = true;
  };

  if (ordered.length > 1) {
    const plan = buildMultiSegmentExcelPlan(ordered);
    let transferLegendCell = "";
    const projectCellSnapshots = await Promise.all(dayLayout.targets.map((target) =>
      excel.readRange(sheetMatches[0].id, target.projectCell)
    ));
    const protectedNoveltyProject = projectCellSnapshots.some((snapshot) =>
      isWorkProtectedNoveltyCellValue(snapshot.values?.[0]?.[0])
    );
    if (plan.hasTransfer && !protectedNoveltyProject) {
      const legendCells = transferLegendCells(layout);
      const colors = await Promise.all(legendCells.map(async (cell) => [
        cell,
        await excel.readFillColor(sheetMatches[0].id, cell),
      ] as const));
      transferLegendCell = resolveTransferLegendCell(
        layout,
        new Map(colors),
      );
    }
    const result = await projectMultiSegmentDayToExcel(
      excel,
      sheetMatches[0].id,
      blocks,
      ordered,
      transferLegendCell,
      sheetMatches[0].id,
      beforeWrite,
      { ...options, noteSheetName: year },
    );
    return {
      sheetName: year,
      row: dayLayout.workerRow,
      address: result.address,
      projectionHash: result.projectionHash,
      desiredHash: result.desiredHash,
      previousHash: result.previousHash,
      cellHash: result.cellHash,
      alreadyPresent: result.alreadyPresent,
      transferColor: result.transferColor,
      detail: plan.detail,
    };
  }

  const segment = ordered[0];
  const plan = buildSingleSegmentExcelPlan(segment);
  const ranges = dayLayout.targets.map((target) =>
    `${target.projectCell}:${target.exitCell}`
  );
  const snapshots = await Promise.all(
    ranges.map((address) => excel.readRange(sheetMatches[0].id, address)),
  );
  const exact: number[] = [];
  const closable: number[] = [];
  const protectedNoveltyRows: number[] = [];
  const blanks: number[] = [];
  snapshots.forEach((snapshot, index) => {
    const values = snapshot.values?.[0] ?? [];
    const formulas = snapshot.formulas?.[0] ?? [];
    const hasFormula = formulas.some((value) =>
      typeof value === "string" && /^\s*=/.test(value)
    );
    const expectedExit = plan.exitSerial;
    if (values.length >= 3 && isWorkProtectedNoveltyCellValue(values[0])) {
      const entryFits = empty(values[1]) || closeTime(values[1], plan.entrySerial);
      const exitFits = empty(values[2]) || (expectedExit !== null && closeTime(values[2], expectedExit));
      if (entryFits && exitFits) {
        protectedNoveltyRows.push(index);
        if (closeTime(values[1], plan.entrySerial) &&
          (expectedExit === null ? empty(values[2]) : closeTime(values[2], expectedExit))) {
          exact.push(index);
        } else {
          closable.push(index);
        }
        return;
      }
    }
    if (
      values[0] === plan.display && closeTime(values[1], plan.entrySerial) &&
      (expectedExit === null
        ? empty(values[2])
        : closeTime(values[2], expectedExit))
    ) {
      exact.push(index);
    } else if (
      !hasFormula && expectedExit !== null && values[0] === plan.display &&
      closeTime(values[1], plan.entrySerial) && empty(values[2])
    ) {
      closable.push(index);
    } else if (
      !hasFormula && values.slice(0, 3).length === 3 &&
      values.slice(0, 3).every(empty)
    ) {
      blanks.push(index);
    }
  });
  const duplicateProjection = exact.length > 1 || closable.length > 1 ||
    (exact.length > 0 && closable.length > 0);
  const noteOnly = duplicateProjection ||
    (exact.length === 0 && closable.length === 0 && blanks.length === 0);
  const selected = exact[0] ?? closable[0] ?? protectedNoveltyRows[0] ?? blanks[0] ?? 0;
  const target = dayLayout.targets[selected];
  const protectedNoveltyCell = protectedNoveltyRows.includes(selected);
  const writeAddress = protectedNoveltyCell
    ? `${target.entryCell}:${target.exitCell}`
    : plan.exitSerial === null
    ? `${target.projectCell}:${target.entryCell}`
    : ranges[selected];
  const values = protectedNoveltyCell
    ? [[plan.entrySerial, plan.exitSerial]]
    : plan.exitSerial === null
    ? [[plan.display, plan.entrySerial]]
    : [[plan.display, plan.entrySerial, plan.exitSerial]];
  const snapshotRow = (snapshots[selected].values?.[0] ?? []).slice(0, 3);
  const shouldWriteCells = !noteOnly && exact.length === 0;
  const rowForHash = shouldWriteCells
    ? protectedNoveltyCell
      ? [snapshotRow[0], plan.entrySerial, plan.exitSerial]
      : [plan.display, plan.entrySerial, plan.exitSerial]
    : snapshotRow;
  const fullNote = buildAttendanceSegmentNote(segment);
  const noteContent = noteOnly || protectedNoveltyCell ? fullNote : observationNote;
  const operationId = await managedAttendanceNoteId(segment.id, day);
  const notesForHash = noteContent ? [[operationId, noteContent]] : [];
  const desiredHash = await hashText({
    row: canonicalAttendanceRowForHash(rowForHash),
    notes: notesForHash,
  });
  const projectionHash = await hashText({
    year,
    day,
    row: dayLayout.workerRow,
    address: writeAddress,
  });
  const previousHash = await hashText(snapshots[selected].values?.[0] ?? []);
  if (noteContent) await assertManagedExcelNoteReady(noteWriter);
  if (options.readOnly && shouldWriteCells) {
    throw new Error("MS_GRAPH_RECONCILIATION_NOT_PRESENT");
  }
  if (shouldWriteCells && beforeWrite) {
    await markWriteIntent({
      projection_hash: projectionHash,
      desired_hash: desiredHash,
      previous_hash: previousHash,
    });
  }
  let readBack = snapshots[selected].values ?? [];
  if (shouldWriteCells) {
    await excel.writeRangePersistedAndVerified(
      sheetMatches[0].id,
      writeAddress,
      { values },
    );
    readBack = protectedNoveltyCell
      ? (await excel.readRange(sheetMatches[0].id, ranges[selected])).values ?? []
      : (await excel.readRange(sheetMatches[0].id, ranges[selected])).values ?? [];
    if (protectedNoveltyCell &&
      (readBack?.[0]?.[0] !== snapshotRow[0] ||
        !closeTime(readBack?.[0]?.[1], plan.entrySerial) ||
        (plan.exitSerial === null ? !empty(readBack?.[0]?.[2]) : !closeTime(readBack?.[0]?.[2], plan.exitSerial)))) {
      throw new Error("MS_GRAPH_ATTENDANCE_PROTECTED_NOVELTY_TIME_READBACK_MISMATCH");
    }
  }
  let noteReadBack: [string, string][] = [];
  if (noteContent) {
    const saved = await noteWriter(
      excel,
      {
        sheetName: options.noteSheetName ?? year,
        cellAddress: target.projectCell,
        operationId,
        content: noteContent,
      },
      beforeWrite
        ? async () => await markWriteIntent({
          projection_hash: projectionHash,
          desired_hash: desiredHash,
          previous_hash: previousHash,
        })
        : undefined,
      options.readOnly ?? false,
    );
    if (saved.readBack !== noteContent) {
      throw new Error("MS_GRAPH_ATTENDANCE_NOTE_READBACK_MISMATCH");
    }
    noteReadBack = [[operationId, saved.readBack]];
  }
  if (noteContent && beforeWrite && !writeIntentMarked) {
    await markWriteIntent({
      projection_hash: projectionHash,
      desired_hash: desiredHash,
      previous_hash: previousHash,
    });
  }
  const cellHash = await hashText({
    row: canonicalAttendanceRowForHash([
      readBack?.[0]?.[0] ?? "",
      readBack?.[0]?.[1] ?? "",
      readBack?.[0]?.[2] ?? "",
    ]),
    notes: noteReadBack,
  });
  return {
    sheetName: year,
    row: dayLayout.workerRow,
    address: writeAddress,
    projectionHash,
    desiredHash,
    previousHash,
    cellHash,
    alreadyPresent: !shouldWriteCells,
    transferColor: undefined,
  };
}

function buildSingleSegmentObservationNote(segment: GraphAttendanceSegment): string | null {
  const entryObservation = segment.entryObservation?.trim() ?? "";
  const exitObservation = segment.exitObservation?.trim() ?? "";
  if (!entryObservation && !exitObservation) return null;
  return buildAttendanceSegmentNote(segment);
}

