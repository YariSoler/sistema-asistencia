import {
  buildMultiSegmentExcelPlan,
  type GraphAttendanceSegment,
  projectMultiSegmentDayToExcel,
} from "./microsoft_graph_attendance.ts";
import { projectGraphAttendanceDay } from "./microsoft_graph_attendance_projection.ts";
import {
  MicrosoftGraphClient,
  MicrosoftGraphExcelClient,
} from "./microsoft_graph_excel.ts";
import type { ManagedExcelNoteWriter } from "./microsoft_graph_excel_notes.ts";

type TestFn = () => void | Promise<void>;
const testCases: [string, TestFn][] = [];
function test(name: string, fn: TestFn): void {
  testCases.push([name, fn]);
  if (!import.meta.main) Deno.test(name, fn);
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function response(body: unknown, status = 200): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const mixedSegments: GraphAttendanceSegment[] = [
  {
    id: 501,
    kind: "proyecto",
    project: "Proyecto A",
    cot: "A-01",
    start: "2026-12-01T12:00:00Z",
    end: "2026-12-01T16:00:00Z",
    entryObservation: "Inicio en acceso norte",
  },
  {
    id: 502,
    kind: "visita",
    project: "Bimbo",
    start: "2026-12-01T18:00:00Z",
    end: "2026-12-01T19:00:00Z",
  },
];

test("Excel plan keeps first tranche times and visible visit/project details", () => {
  const plan = buildMultiSegmentExcelPlan(mixedSegments);
  assert(
    plan.display === "Proyecto A A-01",
    "first project was lost",
  );
  assert(
    !plan.detail.includes("TRAMO 1 · PROYECTO · Registro #501"),
    "first tranche was duplicated into the note",
  );
  assert(
    plan.detail.includes("TRAMO 2 · VISITA · Registro #502"),
    "visit tranche missing",
  );
  assert(
    plan.detail.includes("Observación de entrada: Inicio en acceso norte"),
    "first tranche observation was omitted from the note",
  );
  assert(
    plan.detail.includes("Proyecto/destino: VISITA · Bimbo"),
    "visit/project label missing",
  );
  assert(
    plan.detail.includes("TRASLADO · Proyecto A A-01 → VISITA · Bimbo"),
    "transfer detail missing",
  );
  assert(
    Math.abs(plan.entrySerial - 7 / 24) < 1 / 86400,
    "first entry was not kept in Bogota time",
  );
  assert(
    Math.abs((plan.exitSerial ?? 0) - 11 / 24) < 1 / 86400,
    "first exit was not kept in Bogota time",
  );
  assert(
    plan.hasTransfer,
    "project-to-visit movement was not recognized as a transfer",
  );
});

test("ambiguous reconciliation is read-only when the original block is absent", async () => {
  let rangeWrites = 0;
  let noteWrites = 0;
  const excel = {
    readRange: () =>
      Promise.resolve({
        values: [[null, null, null]],
        formulas: [[null, null, null]],
      }),
    inspectFillCopy: () =>
      Promise.resolve({
        color: "#7030A0",
        targetColor: "#7030A0",
      }),
    writeRangePersistedAndVerified: () => {
      rangeWrites++;
      return Promise.reject(new Error("must not write during reconciliation"));
    },
    copyFillFromCellPersistedAndVerified: () => {
      rangeWrites++;
      return Promise.reject(
        new Error("must not write fill during reconciliation"),
      );
    },
  } as never;
  let code = "";
  try {
    await projectMultiSegmentDayToExcel(
      excel,
      "ws-2026",
      [{ project: "D10", entry: "E10", exit: "F10" }],
      mixedSegments,
      "A28",
      "ws-2026",
      undefined,
      {
        readOnly: true,
        noteSheetName: "2026",
        writeManagedNote: async () => {
          noteWrites++;
          throw new Error("must not write a note during reconciliation");
        },
      },
    );
  } catch (error) {
    code = String(error);
  }
  assert(
    code.includes("MS_GRAPH_RECONCILIATION_NOT_PRESENT"),
    "missing cell did not stop read-only recovery",
  );
  assert(
    rangeWrites === 0 && noteWrites === 0,
    "read-only reconciliation wrote to Excel",
  );
});

test("same destination repeated tranches do not invent a transfer", () => {
  const plan = buildMultiSegmentExcelPlan([
    {
      id: 601,
      kind: "proyecto",
      project: "Proyecto A",
      cot: "A-01",
      start: "2026-12-01T12:00:00Z",
      end: "2026-12-01T13:00:00Z",
    },
    {
      id: 602,
      kind: "proyecto",
      project: "Proyecto A",
      cot: "A-01",
      start: "2026-12-01T14:00:00Z",
      end: "2026-12-01T15:00:00Z",
    },
  ]);
  assert(!plan.hasTransfer, "same project was marked as transfer");
  assert(
    plan.detail.includes("TRAMO 2"),
    "second segment was merged or omitted",
  );
});

test("different destinations mark a transfer even when time ranges overlap", () => {
  const plan = buildMultiSegmentExcelPlan([
    { id: "open", kind: "proyecto", project: "Proyecto A", start: "2026-12-01T12:00:00Z" },
    { id: "later", kind: "proyecto", project: "Proyecto B", start: "2026-12-01T13:00:00Z", end: "2026-12-01T15:00:00Z" },
  ]);
  assert(plan.hasTransfer, "different projects were not recognized as a transfer when the first was still open");
  assert(plan.detail.includes("TRASLADO · Proyecto A → Proyecto B"), "transfer destination detail was omitted");
});

test("first tranche stays in cells and each additional tranche gets its own traditional note", async () => {
  let cellWrites = 0;
  let noteWrites = 0;
  const noteRequests: { sheetName: string; cellAddress: string; operationId: string; content: string }[] = [];
  const excel = {
    readRange: () => Promise.resolve({ values: [[null, null, null]], formulas: [[null, null, null]] }),
    inspectFillCopy: () => Promise.resolve({ color: "#7030A0", targetColor: null }),
    writeRangePersistedAndVerified: (_sheet: string, address: string, payload: { values?: unknown[][] }) => { cellWrites++; return Promise.resolve({ address, readBack: { values: payload.values ?? [] } }); },
    copyFillFromCellPersistedAndVerified: () => { cellWrites++; return Promise.resolve({ address: "C10", color: "#7030A0" }); },
  } as unknown as MicrosoftGraphExcelClient;
  const writer = (async (_excel, request) => { noteRequests.push(request); noteWrites++; return { ...request, status: "created" as const, readBack: request.content, writePerformed: true, projectionHash: "p", desiredHash: "d", previousHash: "" }; }) as ManagedExcelNoteWriter;
  let error = "";
  try {
    await projectMultiSegmentDayToExcel(
      excel,
      "2026",
      [{ project: "C10", entry: "D10", exit: "E10" }],
      mixedSegments,
      "A31",
      "2026",
      undefined,
      { noteSheetName: "2026", writeManagedNote: writer },
    );
  } catch (caught) {
    error = String((caught as Error).message);
  }
  assert(error === "", `direct comment writer unexpectedly failed: ${error}`);
  assert(noteWrites === 2 && cellWrites >= 1, "first tranche and additional note blocks did not reach the writer");
  assert(noteRequests.every((request) => request.cellAddress === "C10"), "a tranche note was not attached to the Project cell");
  assert(new Set(noteRequests.map((request) => request.operationId)).size === 2, "additional tranche notes do not have distinct idempotency keys");
  assert(noteRequests.some((request) => request.content === "Motivo: Sin observación\nHora: Entrada 13:00:00 · Salida 14:00:00"), "the additional visit note did not keep only its reason and time");
});

test("open or overlapping source tranches are preserved instead of blocking", () => {
  for (
    const segments of [
      [
        {
          id: 1,
          kind: "proyecto" as const,
          project: "A",
          start: "2026-12-01T12:00:00Z",
          end: "2026-12-01T14:00:00Z",
        },
        {
          id: 2,
          kind: "proyecto" as const,
          project: "B",
          start: "2026-12-01T13:00:00Z",
          end: "2026-12-01T15:00:00Z",
        },
      ],
      [
        {
          id: 1,
          kind: "proyecto" as const,
          project: "A",
          start: "2026-12-01T12:00:00Z",
        },
        {
          id: 2,
          kind: "proyecto" as const,
          project: "B",
          start: "2026-12-01T14:00:00Z",
          end: "2026-12-01T15:00:00Z",
        },
      ],
    ]
  ) {
    const plan = buildMultiSegmentExcelPlan(segments);
    assert(plan.detail.includes("TRAMO 2"), "later tranche was dropped");
  }
});

test("attendance during a permit is preserved as separate notes without changing the Project cell", async () => {
  const values = Array.from({ length: 3 }, () => Array(19).fill(null));
  values[0][2] = 46365;
  values[1][2] = "PROYECTO";
  values[1][3] = "INGRESO";
  values[1][4] = "SALIDA";
  values[1][5] = "HORA";
  values[2][0] = "Operario prueba";
  values[2][1] = "Operario";
  let cellWrites = 0;
  const permitRow: unknown[] = ["Permiso", null, null];
  const notes = new Map<string, string>();
  const noteWriter = (async (_excel, request) => {
    const key = `${request.cellAddress}:${request.operationId}`;
    const previous = notes.get(key);
    if (previous !== request.content) notes.set(key, request.content);
    return { ...request, status: previous ? "unchanged" as const : "created" as const, readBack: request.content, writePerformed: !previous, projectionHash: "p", desiredHash: "d", previousHash: "h" };
  }) as ManagedExcelNoteWriter;
  const excel = {
    listWorksheets: () => Promise.resolve([{ id: "2026", name: "2026" }]),
    inspectWorksheets: () => Promise.resolve([{ id: "2026", name: "2026", usedRange: "'2026'!A1:S3", formulaCells: [] }]),
    readRange: (_sheet: string, address: string) => {
      if (address === "A1:S3") return Promise.resolve({ address, values, formulas: values.map((row) => row.map(() => null)) });
      if (address === "C3") return Promise.resolve({ address, values: [["Permiso"]], formulas: [[null]] });
      if (address === "C3:E3") return Promise.resolve({ address, values: [[...permitRow]], formulas: [[null, null, null]] });
      return Promise.resolve({ address, values: [[null, null, null]], formulas: [[null, null, null]] });
    },
    writeRangePersistedAndVerified: (_sheet: string, address: string, payload: { values?: unknown[][] }) => {
      cellWrites++;
      assert(address === "D3:E3", "project novelty cell was included in the attendance write");
      permitRow[1] = payload.values?.[0]?.[0]; permitRow[2] = payload.values?.[0]?.[1];
      return Promise.resolve({ address, readBack: { values: [[permitRow[1], permitRow[2]]] } });
    },
  } as never;
  const segments: GraphAttendanceSegment[] = [
    { id: 701, kind: "proyecto", project: "Obra A", start: "2026-12-09T20:00:00Z" },
    { id: 702, kind: "visita", project: "Sede B", start: "2026-12-09T21:00:00Z", end: "2026-12-09T21:30:00Z" },
  ];
  const result = await projectGraphAttendanceDay(excel, "Operario prueba", "Operario", segments, undefined, { noteSheetName: "2026", writeManagedNote: noteWriter });
  assert(cellWrites === 1, "first attendance times were not written beside the permit label");
  assert(permitRow[0] === "Permiso", "the permit/project label was overwritten");
  assert(Math.abs(Number(permitRow[1]) - 15 / 24) < 1 / 86400, "first attendance entry time was not written");
  assert(permitRow[2] === null, "an open attendance gained an exit time");
  assert(notes.size === 2, "the two attendance movements did not become separate notes");
  assert([...notes.keys()].every((key) => key.startsWith("C3:")), "notes were not stored on the Project cell");
  assert([...notes.values()].some((note) => note.includes("Motivo: Sin observación") && note.includes("Salida abierta")), "open first movement was not preserved in its compact note");
  assert([...notes.values()].some((note) => note.includes("Motivo: Sin observación") && note.includes("Entrada")), "additional visit was not preserved in its compact note");
  assert(result.cellHash === result.desiredHash, "verified notes could not satisfy the sync acknowledgment");
  const retry = await projectGraphAttendanceDay(excel, "Operario prueba", "Operario", segments, undefined, { readOnly: true, noteSheetName: "2026", writeManagedNote: noteWriter });
  assert(retry.cellHash === retry.desiredHash && cellWrites === 1, "read-only retry changed Excel or failed note verification");
});

test("single attendance during permission writes hours without replacing the novelty", async () => {
  const layout = Array.from({ length: 3 }, () => Array(19).fill(null));
  layout[0][2] = 46365;
  layout[1][2] = "PROYECTO"; layout[1][3] = "INGRESO"; layout[1][4] = "SALIDA"; layout[1][5] = "HORA";
  layout[2][0] = "Operario prueba"; layout[2][1] = "Operario";
  const row: unknown[] = ["Incapacidad", null, null];
  let writes = 0;
  const notes = new Map<string, string>();
  const writer = (async (_excel, request) => {
    const previous = notes.get(request.operationId);
    notes.set(request.operationId, request.content);
    return { ...request, status: previous ? "updated" as const : "created" as const, readBack: request.content, writePerformed: true, projectionHash: "p", desiredHash: "d", previousHash: "h" };
  }) as ManagedExcelNoteWriter;
  const excel = {
    listWorksheets: () => Promise.resolve([{ id: "2026", name: "2026" }]),
    inspectWorksheets: () => Promise.resolve([{ id: "2026", name: "2026", usedRange: "'2026'!A1:S3", formulaCells: [] }]),
    readRange: (_sheet: string, address: string) => {
      if (address === "A1:S3") return Promise.resolve({ address, values: layout, formulas: layout.map((r) => r.map(() => null)) });
      if (address === "C3:E3") return Promise.resolve({ address, values: [[...row]], formulas: [[null, null, null]] });
      return Promise.resolve({ address, values: [[row[1], row[2]]], formulas: [[null, null]] });
    },
    writeRangePersistedAndVerified: (_sheet: string, address: string, request: { values: unknown[][] }) => {
      writes++;
      assert(address === "D3:E3", "worker attempted to replace the novelty cell");
      row[1] = request.values[0][0]; row[2] = request.values[0][1];
      return Promise.resolve({ address, readBack: { values: [[row[1], row[2]]] } });
    },
  } as never;
  const open: GraphAttendanceSegment = { id: "work-during-incapacity", kind: "proyecto", project: "Punto A", start: "2026-12-09T12:00:00Z" };
  await projectGraphAttendanceDay(excel, "Operario prueba", "Operario", [open], undefined, { noteSheetName: "2026", writeManagedNote: writer });
  const completed = { ...open, end: "2026-12-09T15:00:00Z" };
  await projectGraphAttendanceDay(excel, "Operario prueba", "Operario", [completed], undefined, { noteSheetName: "2026", writeManagedNote: writer });
  assert(writes === 2 && row[0] === "Incapacidad", "attendance times were not retained alongside incapacity");
  assert(Math.abs(Number(row[1]) - 7 / 24) < 1 / 86400 && Math.abs(Number(row[2]) - 10 / 24) < 1 / 86400, "worked hours were not stored in the entry/exit cells");
  assert(notes.size === 1 && [...notes.values()][0].includes("Entrada: 07:00:00") && [...notes.values()][0].includes("Salida: 10:00:00"), "attendance project/time detail was not retained in its note");
});

test("ambiguous open-entry readback preserves the original completion hashes", async () => {
  const values = Array.from({ length: 3 }, () => Array(19).fill(null));
  values[0][10] = 46359;
  values[0][14] = 46359;
  for (const col of [10, 14]) {
    values[1][col] = "PROYECTO";
    values[1][col + 1] = "INGRESO";
    values[1][col + 2] = "SALIDA";
    values[1][col + 3] = "HORA";
  }
  values[2][0] = "Operario prueba";
  values[2][1] = "Operario";
  let firstBlock: unknown[] = [null, null, null];
  const excel = {
    listWorksheets: () => Promise.resolve([{ id: "2026", name: "2026" }]),
    inspectWorksheets: () =>
      Promise.resolve([{
        id: "2026",
        name: "2026",
        usedRange: "'2026'!A1:S3",
        formulaCells: [],
      }]),
    readRange: (_sheet: string, address: string) => {
      const row = address === "K3:M3"
        ? firstBlock
        : address === "O3:Q3"
        ? [null, null, null]
        : [];
      if (address === "A1:S3") {
        return Promise.resolve({
          address: "'2026'!A1:S3",
          values,
          formulas: values.map((cells) => cells.map(() => null)),
        });
      }
      return Promise.resolve({
        address,
        values: [row],
        formulas: [[null, null, null]],
      });
    },
    writeRangePersistedAndVerified: (
      _sheet: string,
      address: string,
      request: { values: unknown[][] },
    ) => {
      const graphTime = Number(
        Number(request.values[0][1]).toPrecision(15),
      );
      firstBlock = [request.values[0][0], graphTime, null];
      return Promise.resolve({
        address,
        readBack: {
          address,
          values: [[request.values[0][0], graphTime]],
          formulas: [[null, null]],
        },
      });
    },
  } as never;
  const segment: GraphAttendanceSegment = {
    id: 289,
    kind: "proyecto",
    project: "PRUEBA E2E Worker Microsoft",
    cot: "PRUEBA-20261203-W06-002",
    start: "2026-12-03T13:40:00Z",
  };
  let firstWriteHashes: Record<string, string> | undefined;
  const first = await projectGraphAttendanceDay(
    excel,
    "Operario prueba",
    "Operario",
    [segment],
    (hashes) => {
      firstWriteHashes = hashes;
      return Promise.resolve();
    },
  );
  const recovered = await projectGraphAttendanceDay(
    excel,
    "Operario prueba",
    "Operario",
    [segment],
  );
  assert(!first.alreadyPresent, "initial entry was not written");
  assert(recovered.alreadyPresent, "existing entry was not recognized");
  assert(
    firstWriteHashes?.projection_hash === recovered.projectionHash,
    "recovery changed the claimed projection range hash",
  );
  assert(
    firstWriteHashes?.desired_hash === recovered.desiredHash,
    "recovery changed the desired values hash",
  );
  assert(
    recovered.desiredHash === recovered.cellHash,
    "exact readback hash does not satisfy the Supabase completion check",
  );
  assert(
    first.cellHash === first.desiredHash,
    "first-write readback hash differs from the desired values hash",
  );
});

test("Graph projection writes first times, copies legend purple, reads back, and retries idempotently", async () => {
  const values = new Map<string, unknown[]>([
    ["D10:F10", [null, null, null]],
  ]);
  const fills = new Map<string, string | null>([
    ["D10", "#FFFFFF"],
    ["A28", "#7030A0"],
  ]);
  const calls: { method: string; path: string }[] = [];
  let sessionCount = 0;
  let rangeWrites = 0;
  const noteRequests: {
    sheetName: string;
    cellAddress: string;
    operationId: string;
    content: string;
  }[] = [];
  const noteStore = new Map<string, string>();
  const noteStatuses: string[] = [];
  const writeManagedNote = async (
    _excel: unknown,
    request: {
      sheetName: string;
      cellAddress: string;
      operationId: string;
      content: string;
    },
  ) => {
    noteRequests.push(request);
    const key =
      `${request.sheetName}!${request.cellAddress}:${request.operationId}`;
    const previous = noteStore.get(key);
    const status = previous === request.content
      ? "unchanged" as const
      : previous === undefined
      ? "created" as const
      : "updated" as const;
    if (status !== "unchanged") noteStore.set(key, request.content);
    noteStatuses.push(status);
    return {
      ...request,
      status,
      readBack: request.content,
      writePerformed: status !== "unchanged",
      projectionHash: "projection",
      desiredHash: "desired",
      previousHash: "previous",
    };
  };
  const graph = new MicrosoftGraphClient(
    { getAccessToken: () => Promise.resolve("test-token") },
    (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const path = url.pathname + url.search;
      calls.push({ method, path });
      if (path.endsWith("/workbook/createSession")) {
        sessionCount += 1;
        return response(
          { id: `session-${sessionCount}`, persistChanges: true },
          201,
        );
      }
      if (path.endsWith("/workbook/closeSession")) return response(null, 204);
      const address = decodeURIComponent(
        /range\(address='([^']+)'\)/.exec(path)?.[1] ?? "",
      );
      if (path.includes("/format/fill")) {
        if (method === "PATCH") {
          const body = JSON.parse(String(init?.body));
          fills.set(address, body.color);
          return response({ color: body.color });
        }
        return response({ color: fills.get(address) ?? null });
      }
      if (method === "PATCH") {
        rangeWrites += 1;
        const body = JSON.parse(String(init?.body));
        values.set(address, body.values[0]);
        return response({ address: `2026!${address}`, values: body.values });
      }
      return response({
        address: `2026!${address}`,
        values: [values.get(address) ?? [null, null, null]],
        formulas: [[null, null, null]],
      });
    },
  );
  const excel = new MicrosoftGraphExcelClient(graph, "drive-1", "item-1");
  const blocks = [{ project: "D10", entry: "E10", exit: "F10" }];
  const first = await projectMultiSegmentDayToExcel(
    excel,
    "ws-2026",
    blocks,
    mixedSegments,
    "A28",
    "ws-2026",
    undefined,
    { noteSheetName: "2026", writeManagedNote },
  );
  assert(
    !first.alreadyPresent,
    "first projection was incorrectly treated as already present",
  );
  assert(
    first.transferColor === "#7030A0",
    "the template transfer legend color was not copied",
  );
  assert(values.get("D10:F10")?.[1] === 7 / 24, "first entry time changed");
  assert(values.get("D10:F10")?.[2] === 11 / 24, "first exit time changed");
  assert(
    fills.get("D10") === "#7030A0",
    "purple transfer color was not persisted",
  );
  const readBack = await excel.readRange("ws-2026", "D10:F10");
  assert(
    readBack.values?.[0]?.[0] === "Proyecto A A-01",
    "first project cell contains details that belong in a note",
  );
  assert(
    noteRequests[1]?.cellAddress === "D10" &&
      noteRequests[1]?.content.includes("Registro #502") &&
      noteRequests[1]?.content.includes("VISITA · Bimbo"),
    "additional visit was not sent as its own Project cell note",
  );
  const second = await projectMultiSegmentDayToExcel(
    excel,
    "ws-2026",
    blocks,
    mixedSegments,
    "A28",
    "ws-2026",
    undefined,
    { noteSheetName: "2026", writeManagedNote },
  );
  assert(second.alreadyPresent, "identical replay was not idempotent");
  assert(
    noteRequests.length === 4 &&
      noteRequests[0].operationId === noteRequests[2].operationId &&
      noteRequests[1].operationId === noteRequests[3].operationId &&
      noteStatuses[2] === "unchanged" && noteStatuses[3] === "unchanged",
    "managed day note idempotency was not preserved on retry",
  );
  assert(
    rangeWrites === 1,
    `identical replay made ${rangeWrites} value-range writes`,
  );
  assert(
    sessionCount === 2,
    "only the first value write and first fill write should create sessions",
  );
  assert(
    calls.some((call) =>
      call.method === "GET" && call.path.includes("/format/fill")
    ),
    "fill readback was not performed",
  );
});

test("an existing fill is preserved and does not block additional notes", async () => {
  let rangeWrites = 0;
  let noteWrites = 0;
  const graph = new MicrosoftGraphClient(
    { getAccessToken: () => Promise.resolve("test-token") },
    (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname + url.search;
      const address = decodeURIComponent(
        /range\(address='([^']+)'\)/.exec(path)?.[1] ?? "",
      );
      if (init?.method === "PATCH") rangeWrites += 1;
      return response({
        address: `2026!${address}`,
        values: [["Proyecto A A-01", 7 / 24, 11 / 24]],
        formulas: [[null, null, null]],
      });
    },
  );
  const excel = new MicrosoftGraphExcelClient(graph, "drive-1", "item-1");
  const result = await projectMultiSegmentDayToExcel(
    excel,
    "ws-2026",
    [{ project: "D10", entry: "E10", exit: "F10" }],
    mixedSegments,
    "A28",
    "ws-2026",
    undefined,
    {
      noteSheetName: "2026",
      writeManagedNote: (async (_excel, request) => {
        noteWrites++;
        return { ...request, status: "unchanged" as const, readBack: request.content, writePerformed: false, projectionHash: "p", desiredHash: "d", previousHash: "h" };
      }) as ManagedExcelNoteWriter,
    },
  );
  assert(result.alreadyPresent, "existing cell row was not recognized");
  assert(noteWrites === 2, "additional movement notes were blocked");
  assert(rangeWrites === 0, "the existing cell values or fill were overwritten");
});

if (import.meta.main) {
  for (const [name, fn] of testCases) {
    await fn();
    console.log(`ok ${name}`);
  }
  console.log(`${testCases.length} tests passed (standalone Windows fallback)`);
}
