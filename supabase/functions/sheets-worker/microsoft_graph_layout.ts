import type { GraphRange } from "./microsoft_graph_excel.ts";

export interface ExcelAttendanceTarget {
  sheetName: string;
  workerRow: number;
  projectCell: string;
  entryCell: string;
  exitCell: string;
  hourCell: string;
}

export interface ExcelAttendanceDayLayout {
  workerRow: number;
  targets: ExcelAttendanceTarget[];
  dateMatched: boolean;
}

function normalized(value: unknown): string {
  return String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .trim().toLocaleLowerCase().replace(/\s+/g, " ");
}

function dateFromExcel(value: unknown, sheetYear: string): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(Date.UTC(1899, 11, 30 + Math.floor(value)))
      .toISOString().slice(0, 10);
  }
  if (typeof value === "string") {
    const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:T.*|\s+.*)?$/.exec(value.trim());
    if (iso) {
      const year = Number(iso[1]);
      const month = Number(iso[2]);
      const day = Number(iso[3]);
      const parsed = new Date(Date.UTC(year, month - 1, day));
      if (parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day) {
        return parsed.toISOString().slice(0, 10);
      }
    }
    if (/^\d{4,6}(?:\.\d+)?$/.test(value.trim())) {
      const serial = Number(value.trim());
      if (Number.isFinite(serial)) {
        return new Date(Date.UTC(1899, 11, 30 + Math.floor(serial)))
          .toISOString().slice(0, 10);
      }
    }
    const text = value.trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .toLocaleLowerCase();
    const explicit = /^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})(?:\s+.*)?$/.exec(text);
    const monthNames: Record<string, number> = {
      ene: 1, enero: 1, feb: 2, febrero: 2, mar: 3, marzo: 3, abr: 4,
      abril: 4, may: 5, mayo: 5, jun: 6, junio: 6, jul: 7, julio: 7,
      ago: 8, agosto: 8, sep: 9, sept: 9, septiembre: 9, set: 9,
      oct: 10, octubre: 10, nov: 11, noviembre: 11, dic: 12, diciembre: 12,
    };
    // Graph may return abbreviated Excel dates or a full locale display such
    // as "miércoles, 9 de diciembre". Normalize accents above and accept both.
    const localized = /^(?:(?:lun(?:es)?|mar(?:tes)?|mi(?:e(?:rcoles)?)?|jue(?:ves)?|vie(?:rnes)?|sab(?:ado)?|dom(?:ingo)?)\.?[, ]*)?(\d{1,2})\s+de\s+([a-z]+)\.?(?:\s+de\s+(\d{4}))?$/.exec(text);
    let year = 0;
    let month = 0;
    let day = 0;
    if (explicit) {
      day = Number(explicit[1]);
      month = Number(explicit[2]);
      year = Number(explicit[3]);
    } else if (localized && monthNames[localized[2]]) {
      day = Number(localized[1]);
      month = monthNames[localized[2]];
      year = Number(localized[3] ?? sheetYear);
    }
    if (year && month && day) {
      const parsed = new Date(Date.UTC(year, month - 1, day));
      if (parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day) {
        return parsed.toISOString().slice(0, 10);
      }
    }
  }
  return "";
}

function columnName(index: number): string {
  let value = index + 1;
  let name = "";
  while (value > 0) {
    value--;
    name = String.fromCharCode(65 + value % 26) + name;
    value = Math.floor(value / 26);
  }
  return name;
}

function headerKey(value: unknown): string {
  const header = normalized(value).replace(/[\s_]+/g, " ");
  if (["proyecto", "proyectos", "destino"].includes(header)) return "proyecto";
  if (["ingreso", "entrada"].includes(header)) return "ingreso";
  if (["salida"].includes(header)) return "salida";
  if (["hora", "horas"].includes(header)) return "hora";
  return header;
}

/**
 * Resolve a worker/date to an existing project/entry/exit/hour block using the
 * actual worksheet values. The workbook's identity column is the worker name;
 * Supabase profile and the workbook's cargo labels are different taxonomies,
 * so matching is by exact normalized name and must be unique. This never
 * creates or persists row metadata and does not guess by row order.
 */
export function resolveExcelAttendanceDayLayout(
  sheetName: string,
  range: GraphRange,
  workerName: string,
  workerRole: string,
  localDate: string,
  options: { fallbackToFirstAvailableDate?: boolean } = {},
): ExcelAttendanceDayLayout {
  if (!/^\d{4}$/.test(sheetName)) {
    throw new Error("MS_GRAPH_ANNUAL_SHEET_UNSUPPORTED");
  }
  if (
    !/^(?:'[^']+'!)?\$?A\$?1:/i.test(String(range.address ?? ""))
  ) throw new Error("MS_GRAPH_LAYOUT_RANGE_NOT_ANCHORED_AT_A1");
  const values = range.values;
  if (
    !Array.isArray(values) || values.length < 3 ||
    !values.every((row) => Array.isArray(row))
  ) {
    throw new Error("MS_GRAPH_LAYOUT_VALUES_INVALID");
  }
  // Keep the role argument for API compatibility and caller-side identity
  // validation, but do not compare it with the workbook cargo cell.
  void workerRole;
  if (!normalized(workerName)) {
    throw new Error("MS_GRAPH_WORKER_IDENTITY_INVALID");
  }
  const headings = values[1];
  const dateRow = values[0];
  const headerGroups: {
    date: string;
    projectCol: number;
    entryCol: number;
    exitCol: number;
    hourCol: number;
  }[] = [];
  for (let col = 2; col < headings.length; col++) {
    const label = headerKey(headings[col]);
    let projectCol = -1;
    let entryCol = -1;
    let exitCol = -1;
    let hourCol = -1;
    if (label === "proyecto") {
      projectCol = col;
      if (
        headerKey(headings[col + 1]) === "ingreso" &&
        headerKey(headings[col + 2]) === "salida" &&
        headerKey(headings[col + 3]) === "hora"
      ) {
        entryCol = col + 1;
        exitCol = col + 2;
        hourCol = col + 3;
      }
    } else if (
      // Do not reinterpret the entry column of a canonical
      // PROJECT / ENTRY / EXIT / HOURS block as a rotated block whose
      // project cell is the next day's first column. This overlap appears in
      // contiguous daily layouts and otherwise creates a duplicate target.
      headerKey(headings[col - 1]) !== "proyecto" &&
      label === "ingreso" &&
      headerKey(headings[col + 1]) === "salida" &&
      headerKey(headings[col + 2]) === "hora" &&
      headerKey(headings[col + 3]) === "proyecto"
    ) {
      entryCol = col;
      exitCol = col + 1;
      hourCol = col + 2;
      projectCol = col + 3;
    }
    if (projectCol >= 0) {
      const date = dateFromExcel(dateRow[projectCol], sheetName);
      if (date) {
        headerGroups.push({ date, projectCol, entryCol, exitCol, hourCol });
      }
    }
  }
  // Some yearly templates contain a mislabeled first header for an otherwise
  // intact four-column day block (for example INGRESO / INGRESO / SALIDA / HORA
  // instead of PROYECTO / INGRESO / SALIDA / HORA). The date row still anchors
  // each day at C + 4n. Use that stable geometry as a fallback so a header typo
  // cannot make a valid date disappear; callers still protect formulas and
  // preserve cell values before writing.
  for (let projectCol = 2; projectCol + 3 < headings.length; projectCol += 4) {
    const date = dateFromExcel(dateRow[projectCol], sheetName);
    if (date && !headerGroups.some((group) => group.projectCol === projectCol)) {
      headerGroups.push({
        date,
        projectCol,
        entryCol: projectCol + 1,
        exitCol: projectCol + 2,
        hourCol: projectCol + 3,
      });
    }
  }
  let daily = headerGroups.filter((group) => group.date === localDate)
    .sort((left, right) => left.projectCol - right.projectCol);
  const dateMatched = daily.length > 0;
  if (!daily.length && options.fallbackToFirstAvailableDate) {
    const first = headerGroups.sort((left, right) =>
      left.projectCol - right.projectCol
    )[0];
    if (first) daily = [first];
  }
  if (!daily.length) throw new Error("MS_GRAPH_DAY_BLOCK_NOT_UNIQUE");

  const workers = values.slice(2).map((row, index) => ({
    row,
    sheetRow: index + 3,
  })).filter(({ row }) => normalized(row[0]) === normalized(workerName));
  if (workers.length !== 1) throw new Error("MS_GRAPH_WORKER_ROW_NOT_UNIQUE");
  const workerRow = workers[0].sheetRow;
  const resolvedTargets = daily.map((target) => ({
    sheetName,
    workerRow,
    projectCell: `${columnName(target.projectCol)}${workerRow}`,
    entryCell: `${columnName(target.entryCol)}${workerRow}`,
    exitCell: `${columnName(target.exitCol)}${workerRow}`,
    hourCell: `${columnName(target.hourCol)}${workerRow}`,
  }));
  // Some legacy workbook headers are recognizable both as a rotated block
  // and as a canonical block. They resolve to the same physical project cell.
  // Keep its first occurrence; repeated legitimate events are preserved by
  // their operation-specific notes on that cell, not rejected as duplicates.
  const targets = [...new Map(
    resolvedTargets.map((target) => [target.projectCell, target]),
  ).values()];
  return { workerRow, targets, dateMatched };
}

/** Finds transfer-color candidates by visible label in column A. */
export function transferLegendCells(range: GraphRange): string[] {
  if (!/^(?:'[^']+'!)?\$?A\$?1:/i.test(String(range.address ?? ""))) {
    throw new Error("MS_GRAPH_LAYOUT_RANGE_NOT_ANCHORED_AT_A1");
  }
  const matches = (range.values ?? []).flatMap((row, index) =>
    normalized(row?.[0]) === "traslado" ? [`A${index + 1}`] : []
  );
  return matches;
}

/** Finds a uniquely labeled legend swatch in column A without assuming a row. */
export function resolveNoveltyLegendCell(
  range: GraphRange,
  label: string,
): string {
  if (!/^(?:'[^']+'!)?\$?A\$?1:/i.test(String(range.address ?? ""))) {
    throw new Error("MS_GRAPH_LAYOUT_RANGE_NOT_ANCHORED_AT_A1");
  }
  const wanted = normalized(label);
  const matches = (range.values ?? []).flatMap((row, index) =>
    normalized(row?.[0]) === wanted ? [`A${index + 1}`] : []
  );
  if (matches.length !== 1) {
    throw new Error("MS_GRAPH_NOVELTY_LEGEND_NOT_UNIQUE");
  }
  return matches[0];
}

function isPurpleFill(value: string | null | undefined): boolean {
  return String(value ?? "").trim().toUpperCase() === "#7030A0";
}

/** Selects the exact transfer color #7030A0 when the template repeats labels. */
export function resolveTransferLegendCell(
  range: GraphRange,
  fillColors?: ReadonlyMap<string, string | null>,
): string {
  const candidates = transferLegendCells(range);
  if (!candidates.length) {
    throw new Error("MS_GRAPH_TRANSFER_LEGEND_NOT_FOUND");
  }
  if (candidates.length === 1) {
    const only = candidates[0];
    if (!fillColors) return only;
    if (isPurpleFill(fillColors.get(only))) return only;
    throw new Error("MS_GRAPH_TRANSFER_PURPLE_SWATCH_NOT_FOUND");
  }
  const purple = candidates.filter((cell) => isPurpleFill(fillColors?.get(cell)));
  if (purple.length !== 1) {
    throw new Error("MS_GRAPH_TRANSFER_LEGEND_NOT_UNIQUE");
  }
  return purple[0];
}

/** The first project column is the template's canonical cell for date-level
 * annotations. Attendance writers should consume the complete block list. */
export function resolveExcelAttendanceTarget(
  sheetName: string,
  range: GraphRange,
  workerName: string,
  workerRole: string,
  localDate: string,
): ExcelAttendanceTarget {
  return resolveExcelAttendanceDayLayout(
    sheetName,
    range,
    workerName,
    workerRole,
    localDate,
  ).targets[0];
}
