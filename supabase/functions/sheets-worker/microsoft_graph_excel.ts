/** Microsoft Graph v1.0 adapter used by the existing Excel Worker. */

export const GRAPH_V1 = "https://graph.microsoft.com/v1.0";
export const EXCEL_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const TARGET_SHAREPOINT_HOST = "industrias2rr-my.sharepoint.com";

export interface GraphAccessTokenProvider {
  getAccessToken(): Promise<string>;
}

export type GraphFetcher = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Response | Promise<Response>;

export class MicrosoftGraphError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;
  readonly writeMayHaveSucceeded: boolean;
  readonly operation?: string;

  constructor(
    status: number,
    code: string,
    retryAfterSeconds?: number,
    writeMayHaveSucceeded = false,
    operation?: string,
  ) {
    super(code);
    this.name = "MicrosoftGraphError";
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.writeMayHaveSucceeded = writeMayHaveSucceeded;
    this.operation = operation;
  }
}

/** Return a fixed operation label; never include workbook IDs, ranges, or URLs. */
function graphOperation(method: string, path: string): string {
  const verb = method.toUpperCase();
  if (/\/createUploadSession(?:\?|$)/i.test(path)) {
    return "CREATE_UPLOAD_SESSION";
  }
  if (/\/workbook\/createSession(?:\?|$)/i.test(path)) {
    return "CREATE_WORKBOOK_SESSION";
  }
  if (/\/workbook\/closeSession(?:\?|$)/i.test(path)) {
    return "CLOSE_WORKBOOK_SESSION";
  }
  if (/\/range\(address=.*\)\/format\/fill(?:\?|$)/i.test(path)) {
    return verb === "PATCH" ? "PATCH_CELL_FILL" : "READ_CELL_FILL";
  }
  if (/\/range\(address=/i.test(path)) {
    return verb === "PATCH" ? "PATCH_CELL_RANGE" : "READ_CELL_RANGE";
  }
  if (/\/content(?:\?|$)/i.test(path)) return "FILE_CONTENT";
  if (/\/workbook\/worksheets(?:\/|\?|$)/i.test(path)) return "WORKSHEET";
  return `GRAPH_${verb}`;
}

function assertId(value: string, label: string): string {
  const clean = value.trim();
  if (!clean || clean.length > 512 || /[\r\n]/.test(clean)) {
    throw new Error(`MS_GRAPH_${label}_INVALID`);
  }
  return clean;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=+$/g, "").replace(/\+/g, "-")
    .replace(/\//g, "_");
}

export function shareUrlToken(sharingUrl: string): string {
  const url = new URL(sharingUrl);
  if (
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== TARGET_SHAREPOINT_HOST
  ) {
    throw new Error("MS_GRAPH_SHARE_URL_HOST_INVALID");
  }
  return `u!${toBase64Url(new TextEncoder().encode(url.toString()))}`;
}

function safeGraphCode(body: unknown): string {
  const root = asRecord(body);
  const error = asRecord(root?.error);
  const value = error?.code;
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,80}$/.test(value)
    ? value
    : "UnknownGraphError";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const when = Date.parse(value);
  return Number.isFinite(when)
    ? Math.max(0, Math.ceil((when - Date.now()) / 1000))
    : undefined;
}

function assertMicrosoftFileHost(url: URL, code: string): void {
  const host = url.hostname.toLowerCase();
  const allowed = host === "sharepoint.com" || host.endsWith(".sharepoint.com") ||
    host === "1drv.com" || host.endsWith(".1drv.com") ||
    host === "blob.core.windows.net" || host.endsWith(".blob.core.windows.net");
  if (url.protocol !== "https:" || !allowed) throw new Error(code);
}

export class MicrosoftGraphClient {
  constructor(
    private readonly tokens: GraphAccessTokenProvider,
    private readonly fetcher: GraphFetcher = fetch,
    private readonly graphBase = GRAPH_V1,
  ) {
    if (!graphBase.startsWith("https://graph.microsoft.com/")) {
      throw new Error("MS_GRAPH_BASE_URL_INVALID");
    }
  }

  async request(
    path: string,
    init: RequestInit = {},
  ): Promise<Record<string, unknown> | null> {
    if (!path.startsWith("/") || path.startsWith("//")) {
      throw new Error("MS_GRAPH_PATH_INVALID");
    }
    const operation = graphOperation(String(init.method ?? "GET"), path);
    if (operation === "FILE_CONTENT" || operation === "CREATE_UPLOAD_SESSION") {
      throw new MicrosoftGraphError(
        0,
        "MS_GRAPH_FILE_CONTENT_OPERATION_DISABLED",
        undefined,
        false,
        operation,
      );
    }
    const token = await this.tokens.getAccessToken();
    if (!token.trim()) throw new Error("MS_GRAPH_ACCESS_TOKEN_MISSING");
    const response = await this.fetcher(`${this.graphBase}${path}`, {
      ...init,
      redirect: "error",
      signal: init.signal ?? AbortSignal.timeout(15000),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });
    if (!response.ok) {
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        // Keep the failure safe if Graph did not return JSON.
      }
      const graphCode = safeGraphCode(body);
      const code = response.status === 401
        ? "MS_GRAPH_AUTH_REQUIRED"
        : response.status === 403
        ? "MS_GRAPH_ACCESS_DENIED"
        : `MS_GRAPH_HTTP_${response.status}_${graphCode}`;
      throw new MicrosoftGraphError(
        response.status,
        code,
        parseRetryAfter(response.headers.get("Retry-After")),
        false,
        graphOperation(String(init.method ?? "GET"), path),
      );
    }
    if (response.status === 204) return null;
    if (response.status === 202) {
      return {
        __httpStatus: 202,
        __operationUrl: response.headers.get("Location") ?? "",
        __retryAfterSeconds: parseRetryAfter(
          response.headers.get("Retry-After"),
        ),
      };
    }
    try {
      const body = asRecord(await response.json());
      if (!body) throw new Error("MS_GRAPH_RESPONSE_INVALID");
      return body;
    } catch {
      throw new Error("MS_GRAPH_RESPONSE_INVALID");
    }
  }

  /** Download a SharePoint drive item without exposing its pre-authenticated
   * content URL or attaching the Graph bearer token to that URL. */
  async downloadDriveItemContent(path: string): Promise<Uint8Array> {
    if (!path.startsWith("/") || !/\/items\/[^/]+$/.test(path)) {
      throw new Error("MS_GRAPH_FILE_CONTENT_PATH_INVALID");
    }
    const token = await this.tokens.getAccessToken();
    const response = await this.fetcher(`${this.graphBase}${path}/content`, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${token}`, Accept: "*/*" },
    });
    if (response.status !== 302 && response.status !== 303) {
      throw new MicrosoftGraphError(
        response.status,
        response.ok ? "MS_GRAPH_FILE_CONTENT_REDIRECT_MISSING" : `MS_GRAPH_HTTP_${response.status}_FILE_CONTENT`,
        parseRetryAfter(response.headers.get("Retry-After")),
        false,
        "FILE_CONTENT",
      );
    }
    const location = response.headers.get("Location");
    if (!location) throw new Error("MS_GRAPH_FILE_CONTENT_URL_MISSING");
    const downloadUrl = new URL(location, `${this.graphBase}${path}/content`);
    assertMicrosoftFileHost(downloadUrl, "MS_GRAPH_FILE_CONTENT_URL_INVALID");
    let content: Response;
    try {
      content = await this.fetcher(downloadUrl, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(60000),
      });
    } catch {
      throw new Error("MS_GRAPH_FILE_CONTENT_DOWNLOAD_FAILED");
    }
    if (!content.ok) {
      throw new MicrosoftGraphError(content.status, `MS_GRAPH_HTTP_${content.status}_FILE_CONTENT_DOWNLOAD`, undefined, false, "FILE_CONTENT");
    }
    const bytes = new Uint8Array(await content.arrayBuffer());
    if (!bytes.length) throw new Error("MS_GRAPH_FILE_CONTENT_EMPTY");
    return bytes;
  }

  /** Replace a workbook through Graph's upload-session API using If-Match.
   * Session URLs are bearer capabilities and are never returned or logged. */
  async uploadDriveItemContentIfMatch(path: string, eTag: string, bytes: Uint8Array): Promise<void> {
    const pathMatch = /^\/drives\/([^/]+)\/items\/([^/]+)$/.exec(path);
    if (!pathMatch) throw new Error("MS_GRAPH_FILE_CONTENT_PATH_INVALID");
    if (!eTag || /[\r\n]/.test(eTag) || !bytes.length) throw new Error("MS_GRAPH_UPLOAD_PRECONDITION_INVALID");
    const itemId = assertId(decodeURIComponent(pathMatch[2]), "ITEM_ID");
    const token = await this.tokens.getAccessToken();
    if (!token.trim()) throw new Error("MS_GRAPH_ACCESS_TOKEN_MISSING");
    // The workbook is normally well below Graph's 250 MB simple-upload limit.
    // Updating the known item by ID with If-Match avoids a SharePoint
    // createUploadSession name-collision response and is still concurrency-safe.
    if (bytes.length <= 250 * 1024 * 1024) {
      const buffer = new ArrayBuffer(bytes.length);
      new Uint8Array(buffer).set(bytes);
      let response: Response;
      try {
        response = await this.fetcher(`${this.graphBase}${path}/content`, {
          method: "PUT",
          redirect: "error",
          signal: AbortSignal.timeout(60000),
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "Content-Type": EXCEL_MIME,
            "If-Match": eTag,
          },
          body: buffer,
        });
      } catch {
        throw new MicrosoftGraphError(0, "MS_GRAPH_FILE_CONTENT_OUTCOME_AMBIGUOUS", undefined, true, "FILE_CONTENT");
      }
      if (response.status === 412) throw new MicrosoftGraphError(412, "MS_GRAPH_ETAG_CONFLICT", undefined, false, "FILE_CONTENT");
      if (!response.ok) {
        let code = "UnknownGraphError";
        try { code = safeGraphCode(await response.json()); } catch { /* no detail */ }
        throw new MicrosoftGraphError(response.status, `MS_GRAPH_HTTP_${response.status}_${code}`, parseRetryAfter(response.headers.get("Retry-After")), response.status >= 500, "FILE_CONTENT");
      }
      return;
    }
    // This is an update to an existing SharePoint item. Graph's createUploadSession
    // endpoint requires the existing item ID for updates; the parent/name path is
    // for creating a new item and can return 400 InvalidRequest for this target.
    const createSessionPath = `/drives/${pathMatch[1]}/items/${encodeURIComponent(itemId)}/createUploadSession`;
    const sessionResponse = await this.fetcher(`${this.graphBase}${createSessionPath}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        "If-Match": eTag,
      },
      // Graph otherwise treats the upload as a name collision for an existing
      // DriveItem. This operation is pinned to the exact item ID and ETag above,
      // so `replace` only applies the already-validated Open XML package to that
      // same workbook; it cannot create a sibling file or overwrite a newer edit.
      body: JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": "replace" } }),
    });
    if (sessionResponse.status === 412) throw new MicrosoftGraphError(412, "MS_GRAPH_ETAG_CONFLICT", undefined, false, "CREATE_UPLOAD_SESSION");
    if (!sessionResponse.ok) {
      let code = "UnknownGraphError";
      try { code = safeGraphCode(await sessionResponse.json()); } catch { /* no detail */ }
      throw new MicrosoftGraphError(sessionResponse.status, `MS_GRAPH_HTTP_${sessionResponse.status}_${code}`, parseRetryAfter(sessionResponse.headers.get("Retry-After")), false, "CREATE_UPLOAD_SESSION");
    }
    let session: Record<string, unknown> | null = null;
    try { session = asRecord(await sessionResponse.json()); } catch { /* invalid below */ }
    if (typeof session?.uploadUrl !== "string") throw new Error("MS_GRAPH_UPLOAD_SESSION_INVALID");
    const uploadUrl = new URL(session.uploadUrl);
    assertMicrosoftFileHost(uploadUrl, "MS_GRAPH_UPLOAD_SESSION_URL_INVALID");
    const chunkSize = 5 * 1024 * 1024; // 320 KiB multiple, below Graph's limit.
    for (let start = 0; start < bytes.length; start += chunkSize) {
      const endExclusive = Math.min(start + chunkSize, bytes.length);
      const chunk = bytes.subarray(start, endExclusive);
      const chunkBuffer = new ArrayBuffer(chunk.length);
      new Uint8Array(chunkBuffer).set(chunk);
      let uploaded: Response;
      try {
        uploaded = await this.fetcher(uploadUrl, {
          method: "PUT",
          redirect: "error",
          signal: AbortSignal.timeout(60000),
          headers: {
            "Content-Length": String(chunk.length),
            "Content-Range": `bytes ${start}-${endExclusive - 1}/${bytes.length}`,
          },
          body: chunkBuffer,
        });
      } catch {
        throw new MicrosoftGraphError(0, "MS_GRAPH_UPLOAD_SESSION_OUTCOME_AMBIGUOUS", undefined, true, "UPLOAD_SESSION_PUT");
      }
      if (uploaded.status === 412) throw new MicrosoftGraphError(412, "MS_GRAPH_ETAG_CONFLICT", undefined, false, "UPLOAD_SESSION_PUT");
      if (endExclusive < bytes.length && uploaded.status !== 202) {
        let code = "UnknownGraphError";
        try { code = safeGraphCode(await uploaded.clone().json()); } catch { /* retain safe fallback */ }
        throw new MicrosoftGraphError(uploaded.status, `MS_GRAPH_UPLOAD_SESSION_CHUNK_${uploaded.status}_${code}`, parseRetryAfter(uploaded.headers.get("Retry-After")), uploaded.status >= 500, "UPLOAD_SESSION_PUT");
      }
      if (endExclusive === bytes.length && uploaded.status !== 200 && uploaded.status !== 201) {
        let code = "UnknownGraphError";
        try { code = safeGraphCode(await uploaded.clone().json()); } catch { /* retain safe fallback */ }
        throw new MicrosoftGraphError(uploaded.status, `MS_GRAPH_UPLOAD_SESSION_FINAL_${uploaded.status}_${code}`, parseRetryAfter(uploaded.headers.get("Retry-After")), uploaded.ok || uploaded.status >= 500, "UPLOAD_SESSION_PUT");
      }
    }
  }

}

export interface SharedExcelItem {
  driveId: string;
  itemId: string;
  name: string;
  mimeType: string;
  webUrl: string;
}

export async function resolveSharedExcelItem(
  graph: MicrosoftGraphClient,
  sharingUrl: string,
): Promise<SharedExcelItem> {
  const token = shareUrlToken(sharingUrl);
  const item = await graph.request(
    `/shares/${encodeURIComponent(token)}/driveItem` +
      "?$select=id,name,file,parentReference,webUrl",
  );
  const file = asRecord(item?.file);
  const parent = asRecord(item?.parentReference);
  const name = typeof item?.name === "string" ? item.name : "";
  const mimeType = typeof file?.mimeType === "string" ? file.mimeType : "";
  const driveId = parent?.driveId;
  const itemId = item?.id;
  if (!file || !name.toLowerCase().endsWith(".xlsx")) {
    throw new Error("MS_GRAPH_TARGET_NOT_XLSX");
  }
  if (mimeType && mimeType !== EXCEL_MIME) {
    throw new Error("MS_GRAPH_TARGET_MIME_INVALID");
  }
  if (typeof driveId !== "string" || typeof itemId !== "string") {
    throw new Error("MS_GRAPH_TARGET_IDS_MISSING");
  }
  return {
    driveId: assertId(driveId, "DRIVE_ID"),
    itemId: assertId(itemId, "ITEM_ID"),
    name,
    mimeType: mimeType || EXCEL_MIME,
    webUrl: typeof item?.webUrl === "string" ? item.webUrl : "",
  };
}

export interface WorksheetInfo {
  id: string;
  name: string;
  position: number;
  visibility: string;
}

export interface RangePayload {
  values?: unknown[][];
  formulas?: unknown[][];
  numberFormat?: unknown[][];
}

export interface GraphRange extends Record<string, unknown> {
  address?: string;
  values?: unknown[][];
  formulas?: unknown[][];
  numberFormat?: unknown[][];
  text?: unknown[][];
  valueTypes?: unknown[][];
  rowCount?: number;
  columnCount?: number;
}

export interface WorksheetInspection extends WorksheetInfo {
  usedRange: string;
  rowCount: number;
  columnCount: number;
  formulaCells: { address: string; formula: string }[];
  numberFormats: string[];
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

function rangeStartCell(address: string): { row: number; column: number } {
  const match = /(?:^|!)\$?([A-Z]{1,3})\$?([1-9]\d*)/i.exec(address);
  if (!match) throw new Error("MS_GRAPH_USED_RANGE_ADDRESS_INVALID");
  let column = 0;
  for (const char of match[1].toUpperCase()) {
    column = column * 26 + char.charCodeAt(0) - 64;
  }
  return { row: Number(match[2]), column };
}

function assertAddress(address: string): string {
  const value = address.trim();
  if (!/^[A-Z]{1,3}[1-9]\d*(?::[A-Z]{1,3}[1-9]\d*)?$/i.test(value)) {
    throw new Error("MS_GRAPH_RANGE_ADDRESS_INVALID");
  }
  return value.toUpperCase();
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${
      Object.keys(object).sort().map((key) =>
        `${JSON.stringify(key)}:${stable(object[key])}`
      ).join(",")
    }}`;
  }
  return JSON.stringify(value);
}

function matrixMatches(expected: unknown[][], actual: unknown): boolean {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  return expected.every((row, r) =>
    Array.isArray(actual[r]) && actual[r].length === row.length &&
    row.every((value, c) => stable(value) === stable(actual[r][c]))
  );
}

export class MicrosoftGraphExcelClient {
  readonly driveId: string;
  readonly itemId: string;

  constructor(
    private readonly graph: MicrosoftGraphClient,
    driveId: string,
    itemId: string,
  ) {
    this.driveId = assertId(driveId, "DRIVE_ID");
    this.itemId = assertId(itemId, "ITEM_ID");
  }

  private get itemPath(): string {
    return `/drives/${encodeURIComponent(this.driveId)}/items/${
      encodeURIComponent(this.itemId)
    }`;
  }

  async downloadWorkbookPackageSnapshot(): Promise<{ eTag: string; bytes: Uint8Array }> {
    const before = await this.graph.request(`${this.itemPath}?$select=id,eTag,size`);
    if (typeof before?.eTag !== "string" || !before.eTag) throw new Error("MS_GRAPH_WORKBOOK_ETAG_MISSING");
    const bytes = await this.graph.downloadDriveItemContent(this.itemPath);
    const after = await this.graph.request(`${this.itemPath}?$select=id,eTag,size`);
    if (after?.eTag !== before.eTag) throw new MicrosoftGraphError(412, "MS_GRAPH_ETAG_CONFLICT", undefined, false, "FILE_CONTENT");
    return { eTag: before.eTag, bytes };
  }

  async uploadWorkbookPackageIfMatch(eTag: string, bytes: Uint8Array): Promise<void> {
    const current = await this.graph.request(`${this.itemPath}?$select=id,eTag,name,parentReference`);
    if (current?.eTag !== eTag) {
      throw new MicrosoftGraphError(412, "MS_GRAPH_ETAG_CONFLICT", undefined, false, "CREATE_UPLOAD_SESSION");
    }
    if (typeof current.id !== "string" || current.id !== this.itemId || typeof current.name !== "string" || !current.name.toLowerCase().endsWith(".xlsx")) {
      throw new Error("MS_GRAPH_TARGET_NAME_INVALID");
    }
    await this.graph.uploadDriveItemContentIfMatch(this.itemPath, eTag, bytes);
  }

  async listWorksheets(): Promise<WorksheetInfo[]> {
    const result = await this.graph.request(
      `${this.itemPath}/workbook/worksheets?$select=id,name,position,visibility`,
    );
    const rawWorksheets = result?.value;
    if (!Array.isArray(rawWorksheets)) {
      throw new Error("MS_GRAPH_WORKSHEETS_INVALID");
    }
    const seen = new Set<string>();
    return rawWorksheets.map((entry: unknown) => {
      const sheet = asRecord(entry);
      if (typeof sheet?.id !== "string" || typeof sheet?.name !== "string") {
        throw new Error("MS_GRAPH_WORKSHEET_IDENTITY_INVALID");
      }
      const nameKey = sheet.name.toLocaleLowerCase();
      if (seen.has(nameKey)) {
        throw new Error("MS_GRAPH_WORKSHEET_NAME_AMBIGUOUS");
      }
      seen.add(nameKey);
      return {
        id: sheet.id,
        name: sheet.name,
        position: Number.isInteger(sheet.position)
          ? sheet.position as number
          : -1,
        visibility: typeof sheet.visibility === "string"
          ? sheet.visibility
          : "unknown",
      };
    });
  }

  async inspectWorksheets(
    targetWorksheets?: readonly WorksheetInfo[],
  ): Promise<WorksheetInspection[]> {
    const worksheets = targetWorksheets
      ? [...targetWorksheets]
      : await this.listWorksheets();
    const inspectOne = async (
      worksheet: WorksheetInfo,
    ): Promise<WorksheetInspection> => {
      const result = await this.graph.request(
        `${this.worksheetPath(worksheet.id)}/usedRange(valuesOnly=false)` +
          "?$select=address,rowCount,columnCount,formulas,numberFormat",
      );
      if (!result || typeof result.address !== "string") {
        throw new Error("MS_GRAPH_USED_RANGE_INVALID");
      }
      const start = rangeStartCell(result.address);
      const formulas = Array.isArray(result.formulas)
        ? result.formulas as unknown[][]
        : [];
      const numberFormatMatrix = Array.isArray(result.numberFormat)
        ? result.numberFormat as unknown[][]
        : [];
      const formulaCells: WorksheetInspection["formulaCells"] = [];
      formulas.forEach((row, rowOffset) => {
        if (!Array.isArray(row)) return;
        row.forEach((cell, columnOffset) => {
          if (typeof cell === "string" && cell.startsWith("=")) {
            formulaCells.push({
              address: `${columnName(start.column + columnOffset - 1)}${
                start.row + rowOffset
              }`,
              formula: cell,
            });
          }
        });
      });
      const numberFormats = [
        ...new Set(
          numberFormatMatrix.flat().filter((value): value is string =>
            typeof value === "string"
          ),
        ),
      ].slice(0, 100);
      return {
        ...worksheet,
        usedRange: result.address,
        rowCount: Number(result.rowCount ?? formulas.length),
        columnCount: Number(result.columnCount ?? (formulas[0]?.length ?? 0)),
        formulaCells,
        numberFormats,
      };
    };

    // Projection callers pass only the year sheet(s) they will touch. Read
    // those independently in parallel; this avoids rereading every unrelated
    // workbook tab while keeping formula/format inspection intact.
    if (targetWorksheets) return await Promise.all(worksheets.map(inspectOne));

    const inspections: WorksheetInspection[] = [];
    for (const worksheet of worksheets) inspections.push(await inspectOne(worksheet));
    return inspections;
  }

  private worksheetPath(worksheetIdOrName: string): string {
    return `${this.itemPath}/workbook/worksheets/${
      encodeURIComponent(assertId(worksheetIdOrName, "WORKSHEET_ID"))
    }`;
  }

  async readRange(
    worksheetIdOrName: string,
    address: string,
    sessionId?: string,
  ): Promise<GraphRange> {
    const ref = encodeURIComponent(assertAddress(address));
    const path =
      `${this.worksheetPath(worksheetIdOrName)}/range(address='${ref}')` +
      "?$select=address,values,formulas,numberFormat,text,valueTypes";
    const result = await this.graph.request(path, {
      headers: sessionId
        ? { "workbook-session-id": assertId(sessionId, "SESSION_ID") }
        : {},
    });
    if (!result) throw new Error("MS_GRAPH_RANGE_RESPONSE_INVALID");
    return result as GraphRange;
  }

  /** Read the exact fill color of a single Excel cell (Graph v1.0). */
  async readFillColor(
    worksheetIdOrName: string,
    address: string,
    sessionId?: string,
  ): Promise<string | null> {
    const ref = encodeURIComponent(assertAddress(address));
    const result = await this.graph.request(
      `${
        this.worksheetPath(worksheetIdOrName)
      }/range(address='${ref}')/format/fill?$select=color`,
      {
        headers: sessionId
          ? { "workbook-session-id": assertId(sessionId, "SESSION_ID") }
          : {},
      },
    );
    if (
      !result || (result.color !== null && typeof result.color !== "string")
    ) {
      throw new Error("MS_GRAPH_FILL_COLOR_INVALID");
    }
    return result.color as string | null;
  }

  /**
   * Copy the fill used by the template's transfer legend to a target cell.
   * Existing non-default formatting is treated as a conflict; only the fill
   * property is changed, leaving values, formulas, fonts, borders and number
   * formats untouched.
   */
  async copyFillFromCellPersistedAndVerified(
    worksheetIdOrName: string,
    targetAddress: string,
    legendAddress: string,
    legendWorksheetIdOrName = worksheetIdOrName,
  ): Promise<{ address: string; color: string }> {
    const target = assertAddress(targetAddress);
    const legend = assertAddress(legendAddress);
    const { color: normalizedLegend, targetColor: normalizedTarget } =
      await this.inspectFillCopy(
        worksheetIdOrName,
        target,
        legend,
        legendWorksheetIdOrName,
      );
    if (normalizedTarget === normalizedLegend) {
      return { address: target, color: normalizedLegend };
    }

    const sessionId = await this.createPersistentSession();
    let patchAttempted = false;
    let sessionClosed = false;
    try {
      const ref = encodeURIComponent(target);
      const path = `${
        this.worksheetPath(worksheetIdOrName)
      }/range(address='${ref}')/format/fill`;
      patchAttempted = true;
      await this.graph.request(path, {
        method: "PATCH",
        headers: { "workbook-session-id": sessionId },
        body: JSON.stringify({ color: normalizedLegend }),
      });
      const inSession = await this.readFillColor(
        worksheetIdOrName,
        target,
        sessionId,
      );
      if (inSession?.toUpperCase() !== normalizedLegend) {
        throw new Error("MS_GRAPH_FILL_READBACK_MISMATCH");
      }
      await this.closeSession(sessionId);
      sessionClosed = true;
      const persisted = await this.readFillColor(worksheetIdOrName, target);
      if (persisted?.toUpperCase() !== normalizedLegend) {
        throw new Error("MS_GRAPH_FILL_READBACK_MISMATCH");
      }
      return { address: target, color: normalizedLegend };
    } catch (error) {
      // A completed HTTP error is an explicit rejection, not an ambiguous
      // write. Preserve its status so the Worker can apply the normal
      // 423/429/5xx retry path instead of quarantining it as uncertain.
      if (error instanceof MicrosoftGraphError && error.status > 0) {
        throw error;
      }
      if (patchAttempted) {
        throw new MicrosoftGraphError(
          0,
          "MS_GRAPH_AMBIGUOUS_FILL_WRITE",
          undefined,
          true,
        );
      }
      throw error;
    } finally {
      if (!sessionClosed) {
        try {
          await this.closeSession(sessionId);
        } catch {
          // An attempted PATCH is surfaced as ambiguous and is never replayed.
        }
      }
    }
  }

  /** Validate a format copy before any related cell value is written. */
  async inspectFillCopy(
    worksheetIdOrName: string,
    targetAddress: string,
    legendAddress: string,
    legendWorksheetIdOrName = worksheetIdOrName,
  ): Promise<{ color: string; targetColor: string | null }> {
    const target = assertAddress(targetAddress);
    const legend = assertAddress(legendAddress);
    const [targetColor, legendColor] = await Promise.all([
      this.readFillColor(worksheetIdOrName, target),
      this.readFillColor(legendWorksheetIdOrName, legend),
    ]);
    if (!legendColor || !/^#[0-9a-f]{6}$/i.test(legendColor)) {
      throw new Error("MS_GRAPH_TRANSFER_LEGEND_COLOR_INVALID");
    }
    const normalizedLegend = legendColor.toUpperCase();
    const normalizedTarget = targetColor?.toUpperCase() ?? null;
    if (
      normalizedTarget !== normalizedLegend && normalizedTarget !== null &&
      normalizedTarget !== "#FFFFFF"
    ) throw new Error("MS_GRAPH_TARGET_FILL_CONFLICT");
    return { color: normalizedLegend, targetColor: normalizedTarget };
  }

  async createPersistentSession(): Promise<string> {
    const result = await this.graph.request(
      `${this.itemPath}/workbook/createSession`,
      {
        method: "POST",
        body: JSON.stringify({ persistChanges: true }),
      },
    );
    if (result?.__httpStatus === 202) {
      throw new Error("MS_GRAPH_SESSION_ASYNC_OPERATION_REQUIRES_POLL");
    }
    if (
      typeof result?.id !== "string" || result.persistChanges !== true
    ) {
      throw new Error("MS_GRAPH_PERSISTENT_SESSION_INVALID");
    }
    return result.id as string;
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.graph.request(`${this.itemPath}/workbook/closeSession`, {
      method: "POST",
      headers: { "workbook-session-id": assertId(sessionId, "SESSION_ID") },
    });
  }

  async writeRangePersistedAndVerified(
    worksheetIdOrName: string,
    address: string,
    payload: RangePayload,
    onStage?: (
      stage:
        | "graph_request_sent"
        | "graph_response_received"
        | "graph_persisted_readback_verified",
    ) => void,
  ): Promise<{ address: string; readBack: GraphRange }> {
    const normalizedAddress = assertAddress(address);
    if (!payload.values && !payload.formulas && !payload.numberFormat) {
      throw new Error("MS_GRAPH_RANGE_PAYLOAD_EMPTY");
    }
    const sessionId = await this.createPersistentSession();
    let patchAttempted = false;
    let sessionClosed = false;
    try {
      const ref = encodeURIComponent(normalizedAddress);
      const path = `${
        this.worksheetPath(worksheetIdOrName)
      }/range(address='${ref}')`;
      patchAttempted = true;
      onStage?.("graph_request_sent");
      await this.graph.request(path, {
        method: "PATCH",
        headers: { "workbook-session-id": sessionId },
        body: JSON.stringify(payload),
      });
      onStage?.("graph_response_received");
      const inSession = await this.readRange(
        worksheetIdOrName,
        normalizedAddress,
        sessionId,
      );
      this.assertReadBack(payload, inSession, true);
      await this.closeSession(sessionId);
      sessionClosed = true;
      const persisted = await this.readRange(
        worksheetIdOrName,
        normalizedAddress,
      );
      this.assertReadBack(payload, persisted, true);
      onStage?.("graph_persisted_readback_verified");
      return {
        address: persisted.address ?? normalizedAddress,
        readBack: persisted,
      };
    } catch (error) {
      if (patchAttempted) {
        throw new MicrosoftGraphError(
          0,
          "MS_GRAPH_AMBIGUOUS_WRITE",
          undefined,
          true,
        );
      }
      throw error;
    } finally {
      if (!sessionClosed) {
        try {
          await this.closeSession(sessionId);
        } catch {
          // If the PATCH completed, the caller receives an ambiguous-write error.
          // No automatic replay is performed here.
        }
      }
    }
  }

  private assertReadBack(
    payload: RangePayload,
    result: GraphRange,
    strict: boolean,
  ): void {
    const matches =
      (!payload.values || matrixMatches(payload.values, result?.values)) &&
      (!payload.formulas ||
        matrixMatches(payload.formulas, result?.formulas)) &&
      (!payload.numberFormat ||
        matrixMatches(payload.numberFormat, result?.numberFormat));
    if (!matches) {
      throw new MicrosoftGraphError(
        0,
        "MS_GRAPH_READBACK_MISMATCH",
        undefined,
        strict,
      );
    }
  }
}
