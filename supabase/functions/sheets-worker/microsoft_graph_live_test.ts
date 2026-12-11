import type { WorksheetInspection } from "./microsoft_graph_excel.ts";
import { authorizeAndConnectExcelWithPkce } from "./microsoft_graph_runtime.ts";

const REQUIRED_FILE = "PLANILLA ANUAL INDUSTRIAS 2RR (1).xlsx";
// Visits share the annual worker/date blocks and are displayed in the project
// cell; this template intentionally has no separate VISITAS worksheet.
const REQUIRED_SHEETS = ["2026", "2027"];

function missingRequiredSheets(sheets: WorksheetInspection[]): string[] {
  const names = new Set(sheets.map((sheet) => sheet.name.toLocaleUpperCase()));
  return REQUIRED_SHEETS.filter((name) => !names.has(name));
}

function formulaSnapshot(sheets: WorksheetInspection[]): string {
  return JSON.stringify(sheets.map((sheet) => ({
    id: sheet.id,
    name: sheet.name,
    rowCount: sheet.rowCount,
    columnCount: sheet.columnCount,
    formulas: sheet.formulaCells,
    numberFormats: sheet.numberFormats,
  })));
}

function lastColumn(usedRange: string): string {
  const match = /:([A-Z]+)[1-9]\d*$/i.exec(usedRange);
  if (!match) throw new Error("MS_GRAPH_INSPECTION_RANGE_INVALID");
  return match[1].toUpperCase();
}

function columnName(index: number): string {
  let value = index + 1;
  let result = "";
  while (value > 0) {
    value--;
    result = String.fromCharCode(65 + value % 26) + result;
    value = Math.floor(value / 26);
  }
  return result;
}

async function inspectSafeLayout(
  runtime: Awaited<ReturnType<typeof authorizeAndConnectExcelWithPkce>>,
  sheet: WorksheetInspection,
): Promise<Record<string, unknown>> {
  const endColumn = lastColumn(sheet.usedRange);
  const headers = await runtime.excel.readRange(
    sheet.id,
    `A1:${endColumn}2`,
  );
  const roleRange = sheet.rowCount >= 3
    ? await runtime.excel.readRange(sheet.id, `B3:B${sheet.rowCount}`)
    : { values: [] };
  const headerCells: { cell: string; value: unknown }[] = [];
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < sheet.columnCount; col++) {
      const value = headers.values?.[row]?.[col];
      if (value !== null && value !== undefined && value !== "") {
        headerCells.push({ cell: `${columnName(col)}${row + 1}`, value });
      }
    }
  }
  const roleRows: { row: number; role: string }[] = [];
  const roleCounts: Record<string, number> = {};
  roleRange.values?.forEach((row, index) => {
    const role = String(row?.[0] ?? "").trim();
    if (!role) return;
    roleRows.push({ row: index + 3, role });
    roleCounts[role] = (roleCounts[role] ?? 0) + 1;
  });
  return {
    headers: headerCells,
    roleCounts,
    roleRows,
    personalNamesOmitted: true,
  };
}

async function inspectTransferLegend(
  runtime: Awaited<ReturnType<typeof authorizeAndConnectExcelWithPkce>>,
  sheet: WorksheetInspection,
): Promise<{ address: string; label: string; color: string | null }[]> {
  const usedEnd = Number(/([1-9]\d*)$/.exec(sheet.usedRange)?.[1] ?? 0);
  if (!usedEnd) throw new Error("MS_GRAPH_INSPECTION_RANGE_INVALID");
  const range = await runtime.excel.readRange(
    sheet.id,
    `A1:B${Math.min(usedEnd, 60)}`,
  );
  const found: { address: string; label: string; color: string | null }[] = [];
  range.values?.forEach((row, rowOffset) => {
    row?.forEach((value, colOffset) => {
      if (
        String(value ?? "").trim().normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase() !== "traslado"
      ) return;
      const address = `${columnName(colOffset)}${rowOffset + 1}`;
      found.push({
        address,
        label: "Traslado",
        color: null,
      });
    });
  });
  for (const entry of found) {
    entry.color = await runtime.excel.readFillColor(sheet.id, entry.address);
  }
  return found;
}

function isBlank(range: Record<string, unknown>): boolean {
  for (const field of ["values", "formulas", "text"]) {
    const matrix = range[field];
    if (!Array.isArray(matrix)) continue;
    for (const row of matrix) {
      if (!Array.isArray(row)) continue;
      if (
        row.some((value) =>
          value !== null && value !== undefined && value !== ""
        )
      ) {
        return false;
      }
    }
  }
  return true;
}

if (import.meta.main) {
  let writeAttempted = false;
  let attemptedAddress: string | null = null;
  let attemptedMarker: string | null = null;
  try {
    const requestedCell = Deno.env.get("MS_GRAPH_TEST_CELL_2027")?.trim() ?? "";
    console.log(
      "Se abrirá el navegador predeterminado de Windows para iniciar sesión con Microsoft. La devolución OAuth llega únicamente a localhost.",
    );
    const runtime = await authorizeAndConnectExcelWithPkce(
      (name) => Deno.env.get(name),
      (url) => console.log(`URL de autorización: ${url}`),
    );
    if (runtime.source.name !== REQUIRED_FILE) {
      throw new Error("MS_GRAPH_TARGET_FILE_NAME_MISMATCH");
    }

    const sheets = await runtime.excel.inspectWorksheets();
    const formulasBefore = formulaSnapshot(sheets);

    if (!requestedCell) {
      const safeLayouts = await Promise.all(
        sheets.map((sheet) => inspectSafeLayout(runtime, sheet)),
      );
      const transferLegends = await Promise.all(
        sheets.map((sheet) => inspectTransferLegend(runtime, sheet)),
      );
      console.log(JSON.stringify({
        status: "original_workbook_inspection_only",
        source: {
          name: runtime.source.name,
          driveId: runtime.source.driveId,
          itemId: runtime.source.itemId,
        },
        missingRequiredSheets: missingRequiredSheets(sheets),
        sheets: sheets.map((sheet, index) => ({
          id: sheet.id,
          name: sheet.name,
          usedRange: sheet.usedRange,
          rowCount: sheet.rowCount,
          columnCount: sheet.columnCount,
          formulaCount: sheet.formulaCells.length,
          formulaSamples: sheet.formulaCells.slice(0, 30),
          numberFormats: sheet.numberFormats,
          safeLayout: safeLayouts[index],
          transferLegend: transferLegends[index],
        })),
        writePerformed: false,
      }));
    } else {
      if (!/^[A-Z]{1,3}[1-9][0-9]*$/i.test(requestedCell)) {
        throw new Error("MS_GRAPH_TEST_CELL_INVALID");
      }
      const target = sheets.find((sheet) =>
        sheet.name.toUpperCase() === "2027"
      );
      if (!target) throw new Error("MS_GRAPH_TEST_SHEET_2027_MISSING");
      const address = requestedCell.toUpperCase();
      const before = await runtime.excel.readRange(target.id, address);
      if (!isBlank(before)) throw new Error("MS_GRAPH_TEST_RANGE_NOT_EMPTY");

      const marker = `PRUEBA_GRAPH_${crypto.randomUUID()}`;
      attemptedAddress = `${target.name}!${address}`;
      attemptedMarker = marker;
      writeAttempted = true;
      const write = await runtime.excel.writeRangePersistedAndVerified(
        target.id,
        address,
        { values: [[marker]] },
      );
      const after = await runtime.excel.readRange(target.id, address);
      const afterSheets = await runtime.excel.inspectWorksheets();
      if (formulaSnapshot(afterSheets) !== formulasBefore) {
        throw new Error("MS_GRAPH_TEST_WRITE_CHANGED_FORMULAS");
      }
      if (
        write.readBack.values?.[0]?.[0] !== marker ||
        after.values?.[0]?.[0] !== marker
      ) {
        throw new Error("MS_GRAPH_TEST_FINAL_READBACK_MISMATCH");
      }

      console.log(JSON.stringify({
        status: "original_workbook_graph_write_readback_verified",
        source: {
          name: runtime.source.name,
          driveId: runtime.source.driveId,
          itemId: runtime.source.itemId,
        },
        marker: {
          sheet: target.name,
          address: write.address,
          value: marker,
          readBack: after.values?.[0]?.[0],
          retainedForUserReview: true,
        },
        formulasUnchanged: true,
        copiesCreated: false,
        note:
          "Direct Graph connector test only; it does not process Outbox or prove Worker integration.",
      }));
    }
  } catch (error) {
    const authError = error as Error & {
      errorCode?: unknown;
      subError?: unknown;
      statusCode?: unknown;
      correlationId?: unknown;
    };
    console.error(JSON.stringify({
      status: "MS_GRAPH_LIVE_TEST_FAILED",
      error: String(authError?.message ?? "unknown").slice(0, 180),
      errorCode: typeof authError?.errorCode === "string"
        ? authError.errorCode.slice(0, 80)
        : undefined,
      subError: typeof authError?.subError === "string"
        ? authError.subError.slice(0, 80)
        : undefined,
      statusCode: typeof authError?.statusCode === "number"
        ? authError.statusCode
        : undefined,
      correlationId: typeof authError?.correlationId === "string"
        ? authError.correlationId
        : undefined,
      writeAttempted,
      writeMayHaveSucceeded: writeAttempted,
      attemptedAddress,
      attemptedMarker,
      copiesCreated: false,
    }));
    Deno.exitCode = 1;
  }
}
