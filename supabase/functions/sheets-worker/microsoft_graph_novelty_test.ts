import {
  buildGraphNoveltyNoteContent,
  excelUsedRangeReference,
  projectGraphNovelty,
} from "./microsoft_graph_novelty.ts";
import {
  resolveExcelAttendanceDayLayout,
  resolveExcelAttendanceTarget,
  resolveNoveltyLegendCell,
  resolveTransferLegendCell,
} from "./microsoft_graph_layout.ts";
import { projectGraphAttendanceDay } from "./microsoft_graph_attendance_projection.ts";
import type {
  GraphRange,
  MicrosoftGraphExcelClient,
} from "./microsoft_graph_excel.ts";

type TestFn = () => void | Promise<void>;
const cases: [string, TestFn][] = [];
function test(name: string, fn: TestFn) {
  cases.push([name, fn]);
  if (!import.meta.main) Deno.test(name, fn);
}
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function dateSerial(date: string): number {
  return (Date.parse(`${date}T00:00:00.000Z`) - Date.UTC(1899, 11, 30)) /
    86_400_000;
}

function buildNoveltyTestExcel() {
  const range: GraphRange = {
    address: "A1:K30",
    values: Array.from({ length: 30 }, (_, index) => {
      if (index === 0) return ["NOMBRES", "CARGO", dateSerial("2027-01-02"), null, null, null, null, dateSerial("2027-01-03"), null, null, null];
      if (index === 1) return ["NOMBRES", "CARGO", "PROYECTO", "INGRESO", "SALIDA", "HORA", "TOTAL", "PROYECTO", "INGRESO", "SALIDA", "HORA"];
      if (index === 2) return ["Operario prueba", "Operario"];
      if (index >= 23 && index <= 29) return [["Vacaciones", "Permiso", "Incapacidad", "Traslado", "Inasistencia injustificada", "Llegada tarde", "Horas extra"][index - 23]];
      return [];
    }),
  };
  const colors = new Map<string, string>([["A24", "#35B3B9"], ["A25", "#FF9900"], ["A26", "#FFFF00"], ["A27", "#7030A0"], ["A28", "#FF0000"], ["A29", "#F4CCCC"], ["A30", "#34A853"]]);
  const values = new Map<string, unknown>();
  const formulas = new Map<string, unknown>();
  const client = {
    listWorksheets: async () => [{ id: "s", name: "2027" }],
    inspectWorksheets: async () => [{ id: "s", usedRange: "'2027'!A1:K30" }],
    readRange: async (_sheet: string, address: string) => /^[A-Z]{1,3}[1-9]\d*$/i.test(address)
      ? ({ address, values: [[values.get(address) ?? null]], formulas: [[formulas.get(address) ?? null]] } as GraphRange)
      : range,
    writeRangePersistedAndVerified: async (_sheet: string, address: string, payload: { values?: unknown[][] }) => {
      const value = payload.values?.[0]?.[0]; values.set(address, value); return { address, readBack: { address, values: [[value]] } };
    },
    readFillColor: async (_sheet: string, address: string) => colors.get(address) ?? "#FFFFFF",
    inspectFillCopy: async (_sheet: string, target: string, legend: string) => ({ color: colors.get(legend) ?? "", targetColor: colors.get(target) ?? "#FFFFFF" }),
    copyFillFromCellPersistedAndVerified: async (_sheet: string, target: string, legend: string) => { const color = colors.get(legend) ?? ""; colors.set(target, color); return { address: target, color }; },
  } as unknown as MicrosoftGraphExcelClient;
  return { client, formulasUnchanged: () => formulas.size === 0 };
}

function createNoteTestWriter() {
  const comments = new Map<string, string>();
  const writeManagedNote = async (_excel: MicrosoftGraphExcelClient, request: { sheetName: string; cellAddress: string; operationId: string; content: string }, _beforeWrite?: unknown, readOnly = false) => {
    const key = `${request.sheetName}!${request.cellAddress}`;
    const block = `[[ASISTENCIA2RR:${request.operationId}:BEGIN]]\n${request.content}\n[[ASISTENCIA2RR:${request.operationId}:END]]`;
    const current = comments.get(key) ?? "";
    if (readOnly && !current.includes(block)) throw new Error("MS_GRAPH_RECONCILIATION_NOTE_NOT_PRESENT");
    if (!readOnly && !current.includes(block)) comments.set(key, current ? `${current}\n\n${block}` : block);
    return { ...request, status: "created" as const, readBack: request.content, writePerformed: !readOnly && !current.includes(block), projectionHash: "p", desiredHash: "d", previousHash: "" };
  };
  return { writeManagedNote, comments };
}

function layout(): GraphRange {
  return {
    address: "A1:O4",
    values: [
      [
        "NOMBRES",
        "CARGO",
        dateSerial("2027-01-01"),
        null,
        null,
        null,
        null,
        dateSerial("2027-01-02"),
        null,
        null,
        null,
        dateSerial("2027-01-03"),
        null,
        null,
        null,
      ],
      [
        "NOMBRES",
        "CARGO",
        "PROYECTO",
        "INGRESO",
        "SALIDA",
        "HORA",
        "TOTAL",
        "PROYECTO",
        "INGRESO",
        "SALIDA",
        "HORA",
        "PROYECTO",
        "INGRESO",
        "SALIDA",
        "HORA",
      ],
      [
        "Coordinador 1",
        "Coordinador",
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      ],
      [
        "Operario prueba",
        "Operario",
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      ],
    ],
  };
}

test("resolves exact worker, role, date and project cell despite total column", () => {
  const target = resolveExcelAttendanceTarget(
    "2027",
    layout(),
    "Coordinador 1",
    "Coordinador",
    "2027-01-02",
  );
  assert(target.workerRow === 3, "wrong worker row");
  assert(target.projectCell === "H3", "wrong project cell");
  assert(target.entryCell === "I3" && target.exitCell === "J3", "wrong block");
});

test("resolves a unique worker by workbook name when Supabase profile differs from cargo", () => {
  const data = layout();
  data.values![2][0] = "Sst 1 prueba";
  data.values![2][1] = "Sst";
  const target = resolveExcelAttendanceTarget(
    "2027",
    data,
    "Sst 1 prueba",
    "trabajador",
    "2027-01-02",
  );
  assert(target.workerRow === 3, "worker name did not resolve to its unique row");
  assert(target.projectCell === "H3", "worker was mapped to the wrong date block");
});

test("returns every repeated daily block in the 2026 template", () => {
  const dates: unknown[] = Array.from({ length: 152 }, () => null);
  const headers: unknown[] = Array.from({ length: 152 }, () => null);
  dates[2] = dateSerial("2026-12-03");
  dates[19] = dateSerial("2026-12-03");
  ["PROYECTO", "INGRESO", "SALIDA", "HORA"].forEach((value, offset) => {
    headers[2 + offset] = value;
    headers[19 + offset] = value;
  });
  const target = resolveExcelAttendanceDayLayout(
    "2026",
    {
      address: "A1:EV3",
      values: [dates, headers, ["Coordinador 1", "Coordinador"]],
    },
    "Coordinador 1",
    "Coordinador",
    "2026-12-03",
  );
  assert(
    target.targets.length === 2,
    "same-day blocks were collapsed or rejected",
  );
  assert(target.targets[0].projectCell === "C3", "first daily block is wrong");
  assert(target.targets[1].projectCell === "T3", "second daily block is wrong");
});

test("resolves a date-anchored four-column block when its project heading is mislabeled", () => {
  const dates: unknown[] = Array.from({ length: 14 }, () => null);
  const headers: unknown[] = Array.from({ length: 14 }, () => null);
  dates[2] = dateSerial("2026-12-09");
  dates[6] = dateSerial("2026-12-10");
  dates[10] = dateSerial("2026-12-11");
  [2, 6].forEach((start) => {
    ["PROYECTO", "INGRESO", "SALIDA", "HORA"].forEach((value, offset) => {
      headers[start + offset] = value;
    });
  });
  ["INGRESO", "INGRESO", "SALIDA", "HORA"].forEach((value, offset) => {
    headers[10 + offset] = value;
  });
  const result = resolveExcelAttendanceDayLayout(
    "2026",
    { address: "A1:N3", values: [dates, headers, ["Coordinador 2", "Coordinador"]] },
    "Coordinador 2",
    "Coordinador",
    "2026-12-11",
  );
  assert(result.targets.length === 1, "the anchored date was not resolved exactly once");
  assert(result.targets[0].projectCell === "K3", "wrong project destination for the anchored date");
  assert(result.targets[0].entryCell === "L3" && result.targets[0].exitCell === "M3" && result.targets[0].hourCell === "N3", "the four-column day block was mapped incorrectly");
});

test("collapses duplicate header interpretations to one physical project cell", () => {
  const dates: unknown[] = Array.from({ length: 11 }, () => null);
  const headers: unknown[] = Array.from({ length: 11 }, () => null);
  dates[5] = dateSerial("2026-12-12");
  ["INGRESO", "SALIDA", "HORA", "PROYECTO", "INGRESO", "SALIDA", "HORA"]
    .forEach((value, offset) => { headers[2 + offset] = value; });
  const result = resolveExcelAttendanceDayLayout(
    "2026",
    { address: "A1:K3", values: [dates, headers, ["Operario prueba", "Operario"]] },
    "Operario prueba",
    "Operario",
    "2026-12-12",
  );
  assert(result.targets.length === 1, "one physical project cell was rejected as a duplicate block");
  assert(result.targets[0].projectCell === "F3", "wrong physical project cell was retained");
});

test("does not duplicate adjacent same-day canonical project blocks", () => {
  const dates: unknown[] = Array.from({ length: 10 }, () => null);
  const headers: unknown[] = Array.from({ length: 10 }, () => null);
  dates[2] = dateSerial("2027-01-02");
  dates[6] = dateSerial("2027-01-02");
  [2, 6].forEach((start) => {
    ["PROYECTO", "INGRESO", "SALIDA", "HORA"].forEach((value, offset) => {
      headers[start + offset] = value;
    });
  });
  const resolved = resolveExcelAttendanceDayLayout(
    "2027",
    {
      address: "A1:J3",
      values: [dates, headers, ["Coordinador 1", "Coordinador"]],
    },
    "Coordinador 1",
    "Coordinador",
    "2027-01-02",
  );
  assert(resolved.targets.length === 2, "adjacent blocks were duplicated");
  assert(
    resolved.targets[0].projectCell === "C3",
    "first adjacent block is wrong",
  );
  assert(
    resolved.targets[1].projectCell === "G3",
    "second adjacent block is wrong",
  );
});

test("resolves a future annual sheet and worker/date without a fixed year", () => {
  const range: GraphRange = {
    address: "A1:G4",
    values: [
      ["NOMBRES", "CARGO", dateSerial("2028-02-29"), null, null, null, null],
      ["NOMBRES", "CARGO", "PROYECTO", "INGRESO", "SALIDA", "HORA", "TOTAL"],
      ["Operario prueba", "Operario", null, null, null, null, null],
      ["Coordinador 1", "Coordinador", null, null, null, null, null],
    ],
  };
  const target = resolveExcelAttendanceTarget(
    "2028",
    range,
    "Coordinador 1",
    "Coordinador",
    "2028-02-29",
  );
  assert(target.sheetName === "2028", "future annual sheet was rejected");
  assert(
    target.workerRow === 4,
    "worker row was not identified by name and role",
  );
  assert(target.projectCell === "C4", "future date block was not resolved");
});

test("finds the transfer legend by label and rejects ambiguous labels", () => {
  const unique: GraphRange = {
    address: "A1:O34",
    values: Array.from(
      { length: 34 },
      (_, index) => index === 32 ? ["Traslado"] : [],
    ),
  };
  assert(resolveTransferLegendCell(unique) === "A33", "legend row was guessed");
  assert(
    resolveTransferLegendCell(unique, new Map([["A33", "#7030A0"]])) === "A33",
    "unique purple swatch was not recognized",
  );
  let nonPurpleRejected = false;
  try {
    resolveTransferLegendCell(unique, new Map([["A33", "#4A86E8"]]));
  } catch (error) {
    nonPurpleRejected = String(error).includes("PURPLE_SWATCH_NOT_FOUND");
  }
  assert(nonPurpleRejected, "non-purple swatch was accepted");
  unique.values![33] = ["Traslado"];
  assert(
    resolveTransferLegendCell(
      unique,
      new Map([
        ["A33", "#4A86E8"],
        ["A34", "#7030A0"],
      ]),
    ) === "A34",
    "purple swatch was not selected by its live fill",
  );
  let rejected = false;
  try {
    resolveTransferLegendCell(
      unique,
      new Map([
        ["A33", "#4A86E8"],
        ["A34", "#00FF00"],
      ]),
    );
  } catch (error) {
    rejected = String(error).includes("TRANSFER_LEGEND_NOT_UNIQUE");
  }
  assert(rejected, "duplicate legend label was not rejected");
});

test("finds the vacation fill from its unique live legend row", () => {
  const range: GraphRange = {
    address: "A1:O30",
    values: Array.from(
      { length: 30 },
      (_, index) => index === 23 ? ["Vacaciones"] : [],
    ),
  };
  assert(
    resolveNoveltyLegendCell(range, "Vacaciones") === "A24",
    "vacation legend row was guessed instead of found by label",
  );
  range.values![24] = ["Vacaciones"];
  let rejected = false;
  try {
    resolveNoveltyLegendCell(range, "Vacaciones");
  } catch (error) {
    rejected = String(error).includes("NOVELTY_LEGEND_NOT_UNIQUE");
  }
  assert(rejected, "duplicate vacation legend label was accepted");
});

test("novelty writes category-only cells and verifies managed comments idempotently", async () => {
  const dayRange: GraphRange = {
    address: "A1:K30",
    values: Array.from({ length: 30 }, (_, index) => {
      if (index === 0) return ["NOMBRES", "CARGO", dateSerial("2027-01-02"), null, null, null, null, dateSerial("2027-01-03"), null, null, null];
      if (index === 1) return ["NOMBRES", "CARGO", "PROYECTO", "INGRESO", "SALIDA", "HORA", "TOTAL", "PROYECTO", "INGRESO", "SALIDA", "HORA"];
      if (index === 2) return ["Operario prueba", "Operario"];
      if (index >= 23 && index <= 29) return [["Vacaciones", "Permiso", "Incapacidad", "Traslado", "Inasistencia injustificada", "Llegada tarde", "Horas extra"][index - 23]];
      return [];
    }),
  };
  const colors = new Map<string, string>([["A24", "#35B3B9"], ["A25", "#FF9900"], ["A26", "#FFFF00"], ["A27", "#7030A0"], ["A28", "#FF0000"], ["A29", "#F4CCCC"], ["A30", "#34A853"]]);
  const cellValues = new Map<string, unknown>();
  const cellFormulas = new Map<string, unknown>();
  const excel = {
    listWorksheets: async () => [{ id: "sheet-2027", name: "2027" }],
    inspectWorksheets: async () => [{ id: "sheet-2027", usedRange: "'2027'!A1:K30" }],
    readRange: async (_sheet: string, address: string) => {
      const value = cellValues.get(address);
      const formula = cellFormulas.get(address);
      if (value !== undefined || formula !== undefined) return { address, values: [[value ?? null]], formulas: [[formula ?? null]] } as GraphRange;
      if (/^[A-Z]{1,3}[1-9]\d*$/i.test(address)) return { address, values: [[null]], formulas: [[null]] } as GraphRange;
      return dayRange;
    },
    writeRangePersistedAndVerified: async (_sheet: string, address: string, payload: { values?: unknown[][] }) => {
      const value = payload.values?.[0]?.[0]; cellValues.set(address, value);
      return { address, readBack: { address, values: [[value]] } };
    },
    readFillColor: async (_sheet: string, cell: string) => colors.get(cell) ?? null,
    inspectFillCopy: async (_sheet: string, target: string, legend: string) => ({ color: colors.get(legend) ?? "", targetColor: colors.get(target) ?? null }),
    copyFillFromCellPersistedAndVerified: async (_sheet: string, target: string, legend: string) => {
      const color = colors.get(legend) ?? ""; colors.set(target, color); return { address: target, color };
    },
  } as unknown as MicrosoftGraphExcelClient;
  const comments = new Map<string, string>();
  let commentWrites = 0;
  const writeManagedNote = async (_excel: MicrosoftGraphExcelClient, request: { sheetName: string; cellAddress: string; operationId: string; content: string }, _beforeWrite?: unknown, readOnly = false) => {
    const key = `${request.sheetName}!${request.cellAddress}`;
    const current = comments.get(key) ?? "";
    const start = `[[ASISTENCIA2RR:${request.operationId}:BEGIN]]`;
    const end = `[[ASISTENCIA2RR:${request.operationId}:END]]`;
    const block = `${start}\n${request.content}\n${end}`;
    if (readOnly && !current.includes(block)) throw new Error("MS_GRAPH_RECONCILIATION_NOTE_NOT_PRESENT");
    if (!readOnly && !current.includes(block)) { comments.set(key, current ? `${current}\n\n${block}` : block); commentWrites++; }
    return { ...request, status: readOnly ? "unchanged" as const : current.includes(block) ? "unchanged" as const : current ? "updated" as const : "created" as const, readBack: request.content, writePerformed: !readOnly && !current.includes(block), projectionHash: "p", desiredHash: "d", previousHash: "" };
  };
  const event = { tipo_novedad: "vacaciones", estado_novedad: "aprobada", fecha_inicio: "2027-01-02", fecha_fin: "2027-01-03", motivo: "Descanso autorizado PRUEBA" };
  let intentWrites = 0;
  const beforeWrite = async () => { intentWrites++; };
  const writerOptions = { writeManagedNote };
  const operationId = "4aa5d6da-dc42-4b39-9c25-8ec435a1e72c";
  const first = await projectGraphNovelty(excel, event, "Operario prueba", "Operario", operationId, beforeWrite, false, writerOptions);
  assert(cellValues.get("C3") === "Vacaciones" && cellValues.get("H3") === "Vacaciones", "visible cells contain details or wrong category");
  assert(["C3", "D3", "E3", "F3", "H3", "I3", "J3", "K3"].every((cell) => colors.get(cell) === "#35B3B9"), "vacation fill did not color every cell in both daily blocks");
  assert(commentWrites === 2, "one managed comment per affected date was not written");
  assert(comments.get("2027!C3")?.includes("Motivo: Descanso autorizado PRUEBA"), "comment does not contain the reason");
  assert(!String(cellValues.get("H3")).includes("Día") && !String(cellValues.get("H3")).includes("A2R:"), "technical details leaked into the cell");
  const retry = await projectGraphNovelty(excel, event, "Operario prueba", "Operario", operationId, undefined, true, writerOptions);
  assert(retry.cellHash === first.cellHash && commentWrites === 2, "read-only reconciliation wrote or changed the projection");
  const dailyId = "5bb5d6da-dc42-4b39-9c25-8ec435a1e72c";
  const daily = await projectGraphNovelty(excel, { ...event, fecha_local: "2027-01-03" }, "Operario prueba", "Operario", dailyId, undefined, false, writerOptions);
  assert(daily.vacationFillCells.length === 4 && daily.vacationFillCells.every((fill) => ["H3", "I3", "J3", "K3"].includes(fill.cell)), "daily novelty did not color exactly the four cells in its date block");
  assert(cellValues.get("H3") === "Vacaciones", "duplicate category label appeared on retry/event");
  assert(comments.get("2027!H3")?.includes(dailyId), "daily operation was not uniquely represented in the comment");
  const commentsBeforeRepeat = commentWrites;
  await projectGraphNovelty(excel, { ...event, fecha_local: "2027-01-03" }, "Operario prueba", "Operario", dailyId, undefined, false, writerOptions);
  assert(commentWrites === commentsBeforeRepeat, "same operation created a duplicate comment block");

  cellValues.set("C3", "Proyecto existente");
  cellValues.delete("H3");
  const occupiedId = "6cc5d6da-dc42-4b39-9c25-8ec435a1e72c";
  await projectGraphNovelty(excel, { ...event, fecha_local: "2027-01-02" }, "Operario prueba", "Operario", occupiedId, undefined, false, writerOptions);
  assert(cellValues.get("C3") === "Proyecto existente", "existing project value was overwritten");
  assert(comments.get("2027!C3")?.includes(occupiedId), "occupied project cell did not receive the novelty note");

  cellValues.delete("C3"); cellFormulas.set("C3", "=SUM(A1:A2)");
  const formulaId = "7dd5d6da-dc42-4b39-9c25-8ec435a1e72c";
  await projectGraphNovelty(excel, { ...event, fecha_local: "2027-01-02" }, "Operario prueba", "Operario", formulaId, undefined, false, writerOptions);
  assert(cellFormulas.get("C3") === "=SUM(A1:A2)", "formula was overwritten");
  assert(comments.get("2027!C3")?.includes(formulaId), "formula cell prevented the note from being written");
  assert(intentWrites >= 1, "write intent was not tracked");
});

test("projects every novelty category over its full date range and colors all four cells", async () => {
  const excel = buildNoveltyTestExcel();
  const writer = createNoteTestWriter();
  const result = await projectGraphNovelty(
    excel.client,
    { tipo_novedad: "incapacidad", fecha_inicio: "2027-01-02", fecha_fin: "2027-01-03", motivo: "Reposo" },
    "Operario prueba", "Operario", "a1b2c3d4-e5f6-4789-8012-123456789abc", undefined, false,
    { writeManagedNote: writer.writeManagedNote },
  );
  assert(result.vacationFillCells.length === 8, "three-day novelty did not plan four fills per day");
  assert(result.vacationFillCells.every((fill) => fill.color === "#FFFF00"), "non-vacation novelty did not use its own legend color");
  assert(result.noteReadBack.includes("Motivo: Reposo"), "novelty reason was not stored in note");
  assert(excel.formulasUnchanged(), "novelty projection changed a formula");
});

test("per-day novelty events append one note per project cell and color every selected day", async () => {
  const excel = buildNoveltyTestExcel();
  const writer = createNoteTestWriter();
  const firstId = "b1b2c3d4-e5f6-4789-8012-123456789abc";
  const secondId = "c1b2c3d4-e5f6-4789-8012-123456789abc";
  const base = { tipo_novedad: "vacaciones", estado_novedad: "registrada", fecha_inicio: "2027-01-02", fecha_fin: "2027-01-03", motivo: "Descanso autorizado" };
  const first = await projectGraphNovelty(excel.client, { ...base, fecha_local: "2027-01-02" }, "Operario prueba", "Operario", firstId, undefined, false, { writeManagedNote: writer.writeManagedNote });
  const second = await projectGraphNovelty(excel.client, { ...base, fecha_local: "2027-01-03" }, "Operario prueba", "Operario", secondId, undefined, false, { writeManagedNote: writer.writeManagedNote });
  assert(first.vacationFillCells.length === 4 && second.vacationFillCells.length === 4, "not all four cells were planned for each date");
  assert(first.vacationFillCells.every((item) => ["C3", "D3", "E3", "F3"].includes(item.cell)), "first selected day was not fully colored");
  assert(second.vacationFillCells.every((item) => ["H3", "I3", "J3", "K3"].includes(item.cell)), "second selected day was not fully colored");
  assert(writer.comments.get("2027!C3")?.includes(firstId) && writer.comments.get("2027!H3")?.includes(secondId), "each selected date did not receive its own managed note on the project cell");
});

test("five distinct novelties on one project cell become five idempotent note entries", async () => {
  const excel = buildNoveltyTestExcel();
  const writer = createNoteTestWriter();
  const ids = [
    "e1b2c3d4-e5f6-4789-8012-123456789abc",
    "e2b2c3d4-e5f6-4789-8012-123456789abc",
    "e3b2c3d4-e5f6-4789-8012-123456789abc",
    "e4b2c3d4-e5f6-4789-8012-123456789abc",
    "e5b2c3d4-e5f6-4789-8012-123456789abc",
  ];
  for (const [index, id] of ids.entries()) {
    await projectGraphNovelty(
      excel.client,
      { tipo_novedad: "vacaciones", estado_novedad: "registrada", fecha_local: "2027-01-02", motivo: `Motivo ${index + 1}` },
      "Operario prueba",
      "Operario",
      id,
      undefined,
      false,
      { writeManagedNote: writer.writeManagedNote },
    );
  }
  const note = writer.comments.get("2027!C3") ?? "";
  assert(ids.every((id) => note.includes(id)), "one or more distinct novelty notes were lost");
  assert((note.match(/\[\[ASISTENCIA2RR:.*?:BEGIN\]\]/g) ?? []).length === 5, "the project cell does not contain exactly five note entries");
  await projectGraphNovelty(
    excel.client,
    { tipo_novedad: "vacaciones", estado_novedad: "registrada", fecha_local: "2027-01-02", motivo: "Motivo 1" },
    "Operario prueba",
    "Operario",
    ids[0],
    undefined,
    false,
    { writeManagedNote: writer.writeManagedNote },
  );
  assert((writer.comments.get("2027!C3")?.match(/\[\[ASISTENCIA2RR:.*?:BEGIN\]\]/g) ?? []).length === 5, "retry duplicated an existing novelty note");
});

test("occupied project cells and Graph literal formula values do not block a traditional note", async () => {
  const excel = buildNoveltyTestExcel();
  const writer = createNoteTestWriter();
  // Use a focused client wrapper to mirror Graph returning a text literal from
  // the `formulas` field while the project cell itself already contains data.
  const originalReadRange = excel.client.readRange.bind(excel.client);
  excel.client.readRange = async (sheet: string, address: string) => {
    const result = await originalReadRange(sheet, address);
    if (address.toUpperCase() === "C3") return { ...result, values: [["Proyecto existente"]], formulas: [["Proyecto existente"]] };
    return result;
  };
  const id = "d1b2c3d4-e5f6-4789-8012-123456789abc";
  const result = await projectGraphNovelty(excel.client, { tipo_novedad: "permiso", estado_novedad: "registrada", fecha_local: "2027-01-02", motivo: "Cita médica" }, "Operario prueba", "Operario", id, undefined, false, { writeManagedNote: writer.writeManagedNote });
  assert(result.noteReadBack.includes("Motivo: Cita médica"), "the occupied project cell did not receive the novelty note");
  assert(writer.comments.get("2027!C3")?.includes(id), "note idempotency block is missing");
  assert(result.noveltyCellReadBack.some((item) => item.cell === "C3" && item.value === "Proyecto existente"), "the existing project value was overwritten");
});

test("uses a second same-date project cell when the first contains a formula", async () => {
  const repeated: GraphRange = {
    address: "A1:K3",
    values: [
      ["NOMBRES", "CARGO", dateSerial("2027-01-02"), null, null, null, null, dateSerial("2027-01-02"), null, null, null],
      ["NOMBRES", "CARGO", "PROYECTO", "INGRESO", "SALIDA", "HORA", "TOTAL", "PROYECTO", "INGRESO", "SALIDA", "HORA"],
      ["Operario prueba", "Operario"],
    ],
  };
  const values = new Map<string, unknown>();
  const formulas = new Map<string, unknown>([["C3", "=SUM(A1:A2)"]]);
  const excel = {
    listWorksheets: async () => [{ id: "s", name: "2027" }],
    inspectWorksheets: async () => [{ id: "s", usedRange: "'2027'!A1:K3" }],
    readRange: async (_sheet: string, address: string) => /^[A-Z]{1,3}[1-9]\d*$/i.test(address)
      ? ({ address, values: [[values.get(address) ?? null]], formulas: [[formulas.get(address) ?? null]] } as GraphRange)
      : repeated,
    writeRangePersistedAndVerified: async (_sheet: string, address: string, payload: { values?: unknown[][] }) => { const value = payload.values?.[0]?.[0]; values.set(address, value); return { address, readBack: { address, values: [[value]] } }; },
  } as unknown as MicrosoftGraphExcelClient;
  const writer = async (_excel: MicrosoftGraphExcelClient, request: { content: string }) => ({ ...request, sheetName: "2027", cellAddress: "H3", operationId: "98b5d6da-dc42-4b39-9c25-8ec435a1e72c", status: "created" as const, readBack: request.content, writePerformed: true, projectionHash: "p", desiredHash: "d", previousHash: "" });
  await projectGraphNovelty(excel, { tipo_novedad: "permiso", estado_novedad: "anulada", fecha_local: "2027-01-02" }, "Operario prueba", "Operario", "98b5d6da-dc42-4b39-9c25-8ec435a1e72c", undefined, false, { writeManagedNote: writer });
  assert(formulas.get("C3") === "=SUM(A1:A2)", "first formula cell changed");
  assert(values.get("H3") === "Permiso", "safe alternate date block was not selected");
});

test("repairs only its exact legacy novelty marker in place and moves details to the comment", async () => {
  const operationId = "699017d8-d45b-45ac-8578-08b8cd4c53ab";
  const oldCellText = "Incapacidad · Día 1 de 1 - 2026-12-08 · Motivo: prueba comentarios [A2R:699017d8-d45b-45ac-8578-08b8cd4c53ab]";
  const sheet: GraphRange = {
    address: "A1:G3",
    values: [
      ["NOMBRES", "CARGO", dateSerial("2026-12-08"), null, null, null, null],
      ["NOMBRES", "CARGO", "PROYECTO", "INGRESO", "SALIDA", "HORA", "TOTAL"],
      ["Coordinador 2", "Coordinador", null, null, null, null, null],
    ],
  };
  const values = new Map<string, unknown>([["C3", oldCellText]]);
  const formulas = new Map<string, unknown>();
  const excel = {
    listWorksheets: async () => [{ id: "2026-sheet", name: "2026" }],
    inspectWorksheets: async () => [{ id: "2026-sheet", usedRange: "'2026'!A1:G3" }],
    readRange: async (_sheet: string, address: string) => /^([A-Z]{1,3}[1-9]\d*)$/i.test(address)
      ? ({ address, values: [[values.get(address) ?? null]], formulas: [[formulas.get(address) ?? null]] } as GraphRange)
      : sheet,
    writeRangePersistedAndVerified: async (_sheet: string, address: string, payload: { values?: unknown[][] }) => {
      const value = payload.values?.[0]?.[0]; values.set(address, value);
      return { address, readBack: { address, values: [[value]] } };
    },
    readFillColor: async () => null,
    inspectFillCopy: async () => ({ color: "", targetColor: null }),
    copyFillFromCellPersistedAndVerified: async () => { throw new Error("unexpected fill write"); },
  } as unknown as MicrosoftGraphExcelClient;
  let comment = "";
  const writer = async (_excel: MicrosoftGraphExcelClient, request: { content: string }) => {
    comment = request.content;
    return { ...request, sheetName: "2026", cellAddress: "C3", operationId, status: "created" as const, readBack: request.content, writePerformed: true, projectionHash: "p", desiredHash: "d", previousHash: "" };
  };
  await projectGraphNovelty(
    excel,
    { tipo_novedad: "incapacidad", estado_novedad: "anulada", fecha_local: "2026-12-08", motivo: "prueba comentarios" },
    "Coordinador 2",
    "Coordinador",
    operationId,
    undefined,
    false,
    { writeManagedNote: writer },
  );
  assert(values.get("C3") === "Incapacidad", "legacy details or UUID remained visible in the cell");
  assert(comment.includes("Motivo: prueba comentarios"), "legacy reason was not retained in the comment content");
  assert(formulas.size === 0, "repair touched a formula");
});

test("refuses ambiguous workers and dates absent from the workbook", () => {
  let ambiguousWorker = false;
  try {
    const data = layout();
    data.values![3][0] = "Coordinador 1";
    data.values![3][1] = "Coordinador";
    resolveExcelAttendanceTarget(
      "2027",
      data,
      "Coordinador 1",
      "Coordinador",
      "2027-01-02",
    );
  } catch (error) {
    ambiguousWorker = String(error).includes("WORKER_ROW_NOT_UNIQUE");
  }
  assert(ambiguousWorker, "ambiguous worker was not rejected");
  let missingDate = false;
  try {
    resolveExcelAttendanceTarget(
      "2027",
      layout(),
      "Coordinador 1",
      "Coordinador",
      "2027-01-04",
    );
  } catch (error) {
    missingDate = String(error).includes("DAY_BLOCK_NOT_UNIQUE");
  }
  assert(missingDate, "date outside template was not rejected");
});

test("resolves abbreviated and full Spanish Graph date headers to the annual sheet year", () => {
  const data = layout();
  for (const header of ["mi., 9 de dic", "mi., 9 de dic.", "miércoles, 9 de diciembre", "miércoles, 9 de dic.", "miercoles 9 de diciembre de 2026", "2026-12-09T00:00:00Z", "2026-12-9", "9/12/2026 00:00:00", String(dateSerial("2026-12-09"))]) {
    data.values![0][2] = header;
    const target = resolveExcelAttendanceTarget(
      "2026",
      data,
      "Coordinador 1",
      "Coordinador",
      "2026-12-09",
    );
    assert(target.projectCell === "C3", `calendar header did not resolve: ${header}`);
  }
});

test("rejects used ranges that would shift worker and date coordinates", () => {
  const shifted = layout();
  shifted.address = "B1:O4";
  let refused = false;
  try {
    resolveExcelAttendanceTarget(
      "2027",
      shifted,
      "Coordinador 1",
      "Coordinador",
      "2027-01-02",
    );
  } catch (error) {
    refused = String(error).includes("LAYOUT_RANGE_NOT_ANCHORED_AT_A1");
  }
  assert(refused, "shifted range was incorrectly treated as A1-based");
});

test("normalizes Graph's sheet-qualified used-range address before reading", () => {
  assert(
    excelUsedRangeReference("'2026'!A1:EV31") === "A1:EV31",
    "qualified Graph range was not normalized",
  );
  let unsafe = false;
  try {
    excelUsedRangeReference("'2026'!B2:EV31");
  } catch (error) {
    unsafe = String(error).includes("LAYOUT_RANGE_NOT_ANCHORED_AT_A1");
  }
  assert(unsafe, "range offset was not rejected");
});

test("formats novelty note with only reason and registration time", () => {
  const content = buildGraphNoveltyNoteContent({
    tipo_novedad: "incapacidad",
    estado_novedad: "registrada",
    fecha_inicio: "2027-01-02",
    fecha_fin: "2027-01-03",
    motivo: "Atención médica PRUEBA",
    creado_en: "2026-12-10T19:49:00.000Z",
  });
  assert(content === "Motivo: Atención médica PRUEBA\nHora: 10/12/2026, 2:49 p. m.", "note must contain only the reason and Colombia registration time");
  const observationOnly = buildGraphNoveltyNoteContent({
    tipo_novedad: "permiso",
    estado_novedad: "registrada",
    fecha_local: "2027-01-04",
    observaciones: "Cita personal PRUEBA",
  });
  assert(
    observationOnly.includes("Motivo: Cita personal PRUEBA"),
    "observaciones fallback missing",
  );
  const cancelled = buildGraphNoveltyNoteContent({
    tipo_novedad: "vacaciones",
    estado: "anulada",
    fecha: "2027-01-02",
  });
  assert(cancelled === "Motivo: Sin motivo registrado\nHora: No registrada", "note must not include category or cancellation metadata");
});

test("writes a historical visit as an idempotent date-stamped Project note without changing cells", async () => {
  const excel = buildNoveltyTestExcel().client;
  let cellWrites = 0;
  const originalWrite = excel.writeRangePersistedAndVerified.bind(excel);
  excel.writeRangePersistedAndVerified = async (...args) => {
    cellWrites++;
    return await originalWrite(...args);
  };
  const stored = new Map<string, string>();
  let noteWrites = 0;
  const writer = async (_excel: MicrosoftGraphExcelClient, request: {sheetName:string;cellAddress:string;operationId:string;content:string}, _before?: unknown, readOnly=false) => {
    const key = request.sheetName + "!" + request.cellAddress + "!" + request.operationId;
    const old = stored.get(key) ?? "";
    if (readOnly && !old) throw new Error("MS_GRAPH_RECONCILIATION_NOTE_NOT_PRESENT");
    if (!readOnly && old !== request.content) {
      stored.set(key, request.content);
      noteWrites++;
    }
    return { ...request, status: old ? "updated" as const : "created" as const, readBack: stored.get(key) ?? old, writePerformed: old !== request.content, projectionHash: "projection", desiredHash: "desired", previousHash: "previous" };
  };
  const segment = {
    id: 321,
    kind: "visita" as const,
    project: "Proyecto histórico",
    start: "2027-01-04T12:00:00.000Z",
    end: "2027-01-04T13:15:00.000Z",
    entryObservation: "revisión de equipo",
    exitObservation: "finalizada",
  };
  const options = { noteSheetName: "2027", writeManagedNote: writer, allowMissingDateNoteOnly: true, noteOnlySegmentId: 321 };
  const first = await projectGraphAttendanceDay(excel, "Operario prueba", "Operario", [segment], undefined, options);
  const second = await projectGraphAttendanceDay(excel, "Operario prueba", "Operario", [segment], undefined, options);
  const saved = [...stored.values()][0] ?? "";
  assert(first.historicalDateNote === true && second.historicalDateNote === true, "historical visit did not use note-only fallback");
  assert(first.address === "C3" && second.address === "C3", "note did not use the first existing Project cell for that worker");
  assert(saved.includes("Fecha: 2027-01-04") && saved.includes("Proyecto: Proyecto histórico") && saved.includes("revisión de equipo") && saved.includes("Entrada") && saved.includes("Salida"), "historical note omitted its date, project, observations or times");
  assert(stored.size === 1 && noteWrites === 1, "retry duplicated the historical note");
  assert(cellWrites === 0, "historical fallback changed worksheet cell values");
});

if (import.meta.main) {
  let failed = 0;
  for (const [name, fn] of cases) {
    try {
      await fn();
      console.log(`ok ${name}`);
    } catch (error) {
      failed++;
      console.error(`not ok ${name}: ${String(error)}`);
    }
  }
  if (failed) throw new Error(`${failed} novelty tests failed`);
  console.log(`${cases.length} novelty tests passed`);
}
