import { unzipSync, zipSync } from "fflate";
import { DOMParser, XMLSerializer, type Document, type Element, type Node } from "@xmldom/xmldom";

const MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const CONTENT_NS = "http://schemas.openxmlformats.org/package/2006/content-types";
const VML_NS = "urn:schemas-microsoft-com:vml";
const OFFICE_NS = "urn:schemas-microsoft-com:office:office";
const EXCEL_VML_NS = "urn:schemas-microsoft-com:office:excel";
const NOTE_AUTHOR = "Asistencia 2RR Worker";
const MARKER_PREFIX = "ASISTENCIA2RR";

export interface OpenXmlManagedCommentRequest {
  sheetName: string;
  cellAddress: string;
  operationId: string;
  content: string;
}

export interface OpenXmlManagedCommentResult {
  bytes: Uint8Array;
  status: "created" | "updated" | "unchanged";
  readBack: string;
  writePerformed: boolean;
  projectionHash: string;
  desiredHash: string;
  previousHash: string;
  changedParts: string[];
}

type XmlDoc = Document;
type XmlNode = ReturnType<XmlDoc["createElementNS"]>;

function parser(): DOMParser {
  return new DOMParser({
    errorHandler: (level) => { if (level !== "warning") return; },
  });
}

function parseXml(bytes: Uint8Array, code: string): XmlDoc {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  let error = false;
  const doc = new DOMParser({
    errorHandler: (level) => { if (level !== "warning") error = true; },
  }).parseFromString(text, "application/xml");
  if (error || !doc.documentElement || doc.getElementsByTagName("parsererror").length) {
    throw new Error(code);
  }
  return doc;
}

function xmlBytes(doc: XmlDoc): Uint8Array {
  return new TextEncoder().encode(new XMLSerializer().serializeToString(doc));
}

function childElements(node: Node): Element[] {
  const result: Element[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1) result.push(child as Element);
  }
  return result;
}

function byNs(node: Node, namespace: string, local: string): Element[] {
  const found = (node as Document | Element).getElementsByTagNameNS(namespace, local);
  return Array.from(found) as Element[];
}

function firstByNs(node: Node, namespace: string, local: string): Element | null {
  return byNs(node, namespace, local)[0] ?? null;
}

function attr(element: Element, name: string): string {
  return element.getAttribute(name) ?? "";
}

function requirePart(parts: Record<string, Uint8Array>, name: string): Uint8Array {
  const value = parts[name];
  if (!value) throw new Error("MS_GRAPH_OOXML_REQUIRED_PART_MISSING");
  return value;
}

function normalizePackagePath(path: string): string {
  const parts: string[] = [];
  for (const piece of path.replaceAll("\\", "/").split("/")) {
    if (!piece || piece === ".") continue;
    if (piece === "..") {
      if (!parts.length) throw new Error("MS_GRAPH_OOXML_RELATIONSHIP_PATH_INVALID");
      parts.pop();
    } else {
      parts.push(piece);
    }
  }
  return parts.join("/");
}

function resolveTarget(sourcePart: string, target: string): string {
  if (!target || /[?#]/.test(target)) {
    throw new Error("MS_GRAPH_OOXML_RELATIONSHIP_TARGET_INVALID");
  }
  if (target.startsWith("/")) return normalizePackagePath(target);
  const base = sourcePart.slice(0, sourcePart.lastIndexOf("/") + 1);
  return normalizePackagePath(base + target);
}

function relsPath(sourcePart: string): string {
  const slash = sourcePart.lastIndexOf("/");
  const dir = slash < 0 ? "" : sourcePart.slice(0, slash + 1);
  const base = slash < 0 ? sourcePart : sourcePart.slice(slash + 1);
  return `${dir}_rels/${base}.rels`;
}

function relationId(element: Element): string {
  return element.getAttributeNS(REL_NS, "id") ||
    attr(element, "r:id") ||
    attr(element, "id");
}

function relationByType(doc: XmlDoc, suffix: string): Element[] {
  return byNs(doc, PACKAGE_REL_NS, "Relationship").filter((item) =>
    attr(item, "Type").endsWith(suffix) &&
    attr(item, "TargetMode") !== "External"
  );
}

function parseCellAddress(address: string): { row: number; column: number; normalized: string } {
  const match = /^([A-Z]{1,3})([1-9]\d*)$/i.exec(address.trim());
  if (!match) throw new Error("MS_GRAPH_OOXML_CELL_ADDRESS_INVALID");
  let column = 0;
  for (const char of match[1].toUpperCase()) {
    column = column * 26 + char.charCodeAt(0) - 64;
  }
  return {
    row: Number(match[2]) - 1,
    column: column - 1,
    normalized: `${match[1].toUpperCase()}${match[2]}`,
  };
}

function assertRequest(request: OpenXmlManagedCommentRequest): string {
  if (!/^\d{4}$/.test(request.sheetName)) {
    throw new Error("MS_GRAPH_OOXML_YEAR_SHEET_INVALID");
  }
  parseCellAddress(request.cellAddress);
  if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(request.operationId)) {
    throw new Error("MS_GRAPH_OOXML_OPERATION_ID_INVALID");
  }
  if (!request.content.trim() || request.content.length > 20000) {
    throw new Error("MS_GRAPH_OOXML_COMMENT_CONTENT_INVALID");
  }
  return request.operationId.toLowerCase();
}

function sha256(value: string): Promise<string> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)).then((digest) =>
    [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
  );
}

export function workbookSheetPart(workbookBytes: Uint8Array, sheetName: string): string {
  let parts: Record<string, Uint8Array>;
  try { parts = unzipSync(workbookBytes); } catch { throw new Error("MS_GRAPH_OOXML_PACKAGE_INVALID"); }
  const workbook = parseXml(requirePart(parts, "xl/workbook.xml"), "MS_GRAPH_OOXML_WORKBOOK_INVALID");
  const workbookRels = parseXml(
    requirePart(parts, "xl/_rels/workbook.xml.rels"),
    "MS_GRAPH_OOXML_WORKBOOK_RELATIONSHIPS_INVALID",
  );
  const sheets = byNs(workbook, MAIN_NS, "sheet").filter((sheet) =>
    attr(sheet, "name") === sheetName
  );
  if (sheets.length !== 1) {
    throw new Error(sheets.length ? "MS_GRAPH_OOXML_YEAR_SHEET_AMBIGUOUS" : "MS_GRAPH_OOXML_YEAR_SHEET_NOT_FOUND");
  }
  const rid = relationId(sheets[0]);
  const links = byNs(workbookRels, PACKAGE_REL_NS, "Relationship").filter((item) =>
    attr(item, "Id") === rid &&
    attr(item, "Type").endsWith("/worksheet") &&
    attr(item, "TargetMode") !== "External"
  );
  if (links.length !== 1) throw new Error("MS_GRAPH_OOXML_WORKSHEET_RELATIONSHIP_INVALID");
  return resolveTarget("xl/workbook.xml", attr(links[0], "Target"));
}

function findFormulaCell(worksheet: XmlDoc, cellAddress: string): boolean {
  const matches = byNs(worksheet, MAIN_NS, "c").filter((cell) =>
    attr(cell, "r").toUpperCase() === cellAddress
  );
  if (matches.length > 1) throw new Error("MS_GRAPH_OOXML_CELL_AMBIGUOUS");
  return matches.length === 1 && byNs(matches[0], MAIN_NS, "f").length > 0;
}

function commentBlock(operationId: string, content: string): string {
  return `[[${MARKER_PREFIX}:${operationId}:BEGIN]]\n${content}\n[[${MARKER_PREFIX}:${operationId}:END]]`;
}

interface ManagedText {
  blocks: Map<string, string>;
}

function managedText(text: string): ManagedText {
  const expression = new RegExp(
    `\\[\\[${MARKER_PREFIX}:([0-9a-f-]{36}):BEGIN\\]\\]([\\s\\S]*?)\\[\\[${MARKER_PREFIX}:\\1:END\\]\\]`,
    "gi",
  );
  const blocks = new Map<string, string>();
  let match: RegExpExecArray | null;
  while ((match = expression.exec(text)) !== null) {
    const id = match[1].toLowerCase();
    if (blocks.has(id)) throw new Error("MS_GRAPH_OOXML_COMMENT_DUPLICATE_OPERATION");
    blocks.set(id, match[2].replace(/^\r?\n|\r?\n$/g, ""));
  }
  return { blocks };
}

function commentText(comment: Element): string {
  const textNode = firstByNs(comment, MAIN_NS, "text");
  return textNode?.textContent ?? "";
}

function commentTextContainer(doc: XmlDoc, comment: Element): Element {
  let textNode = firstByNs(comment, MAIN_NS, "text");
  if (!textNode) {
    textNode = doc.createElementNS(MAIN_NS, "text");
    comment.appendChild(textNode);
  }
  return textNode;
}

function appendManagedBlock(doc: XmlDoc, comment: Element, operationId: string, content: string): void {
  const textNode = commentTextContainer(doc, comment);
  const richRun = doc.createElementNS(MAIN_NS, "r");
  const t = doc.createElementNS(MAIN_NS, "t");
  t.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve");
  t.appendChild(doc.createTextNode(commentBlock(operationId, content)));
  richRun.appendChild(t);
  textNode.appendChild(richRun);
}

function updateManagedBlock(doc: XmlDoc, comment: Element, operationId: string, content: string): void {
  const start = `[[${MARKER_PREFIX}:${operationId.toLowerCase()}:BEGIN]]`;
  const end = `[[${MARKER_PREFIX}:${operationId.toLowerCase()}:END]]`;
  const textNodes = byNs(comment, MAIN_NS, "t").filter((item) =>
    item.textContent?.includes(start) && item.textContent.includes(end)
  );
  if (textNodes.length > 1) throw new Error("MS_GRAPH_OOXML_COMMENT_DUPLICATE_OPERATION");
  if (!textNodes.length) {
    appendManagedBlock(doc, comment, operationId, content);
    return;
  }
  const node = textNodes[0];
  const value = node.textContent ?? "";
  const expression = new RegExp(
    `\\[\\[${MARKER_PREFIX}:${operationId.toLowerCase()}:BEGIN\\]\\][\\s\\S]*?\\[\\[${MARKER_PREFIX}:${operationId.toLowerCase()}:END\\]\\]`,
    "i",
  );
  node.textContent = value.replace(expression, commentBlock(operationId, content));
}

function setCommentBlock(
  doc: XmlDoc,
  commentsPart: XmlDoc,
  cellAddress: string,
  operationId: string,
  content: string,
  readOnly: boolean,
): { status: "created" | "updated" | "unchanged"; readBack: string; changed: boolean; previous: string } {
  const root = commentsPart.documentElement;
  if (!root) throw new Error("MS_GRAPH_OOXML_COMMENTS_INVALID");
  let authors = firstByNs(root, MAIN_NS, "authors");
  let list = firstByNs(root, MAIN_NS, "commentList");
  if (!authors) {
    authors = doc.createElementNS(MAIN_NS, "authors");
    root.insertBefore(authors, list ?? null);
  }
  if (!list) {
    list = doc.createElementNS(MAIN_NS, "commentList");
    root.appendChild(list);
  }
  const authorNames = byNs(authors, MAIN_NS, "author");
  let authorId = authorNames.findIndex((author) => author.textContent === NOTE_AUTHOR);
  const targetComments = byNs(list, MAIN_NS, "comment").filter((comment) =>
    attr(comment, "ref").toUpperCase() === cellAddress
  );
  if (targetComments.length > 1) throw new Error("MS_GRAPH_OOXML_COMMENT_CELL_AMBIGUOUS");
  if (targetComments.length === 0) {
    if (readOnly) throw new Error("MS_GRAPH_RECONCILIATION_NOTE_NOT_PRESENT");
    if (authorId < 0) {
      const author = doc.createElementNS(MAIN_NS, "author");
      author.appendChild(doc.createTextNode(NOTE_AUTHOR));
      authors.appendChild(author);
      authorId = byNs(authors, MAIN_NS, "author").length - 1;
    }
    const comment = doc.createElementNS(MAIN_NS, "comment");
    comment.setAttribute("ref", cellAddress);
    comment.setAttribute("authorId", String(authorId));
    appendManagedBlock(doc, comment, operationId, content);
    list.appendChild(comment);
    return { status: "created", readBack: content, changed: true, previous: "" };
  }
  const comment = targetComments[0];
  const previous = commentText(comment);
  const parsed = managedText(previous);
  const current = parsed.blocks.get(operationId);
  if (readOnly) {
    if (current === undefined) throw new Error("MS_GRAPH_RECONCILIATION_NOTE_NOT_PRESENT");
    return { status: "unchanged", readBack: current, changed: false, previous };
  }
  if (current === content) {
    return { status: "unchanged", readBack: content, changed: false, previous };
  }
  parsed.blocks.set(operationId, content);
  updateManagedBlock(doc, comment, operationId, content);
  return { status: "updated", readBack: content, changed: true, previous };
}

function nextRelationshipId(doc: XmlDoc): string {
  const ids = byNs(doc, PACKAGE_REL_NS, "Relationship").map((element) =>
    /^rId(\d+)$/.exec(attr(element, "Id"))?.[1]
  ).filter((value): value is string => value !== undefined).map(Number);
  return `rId${Math.max(0, ...ids) + 1}`;
}

function createRelationship(
  doc: XmlDoc,
  sourcePart: string,
  targetPart: string,
  typeSuffix: string,
): string {
  const root = doc.documentElement;
  if (!root) throw new Error("MS_GRAPH_OOXML_RELATIONSHIPS_INVALID");
  const existing = byNs(doc, PACKAGE_REL_NS, "Relationship").filter((link) =>
    attr(link, "Type").endsWith(typeSuffix) &&
    resolveTarget(sourcePart, attr(link, "Target")) === targetPart
  );
  if (existing.length > 1) throw new Error("MS_GRAPH_OOXML_RELATIONSHIP_AMBIGUOUS");
  if (existing.length === 1) return attr(existing[0], "Id");
  const id = nextRelationshipId(doc);
  const relation = doc.createElementNS(PACKAGE_REL_NS, "Relationship");
  relation.setAttribute("Id", id);
  relation.setAttribute("Type", `http://schemas.openxmlformats.org/officeDocument/2006/relationships${typeSuffix}`);
  const base = sourcePart.slice(0, sourcePart.lastIndexOf("/") + 1);
  const from = base.split("/").filter(Boolean);
  const to = targetPart.split("/").filter(Boolean);
  let common = 0;
  while (common < from.length && common < to.length && from[common] === to[common]) common++;
  const relative = [...from.slice(common).map(() => ".."), ...to.slice(common)].join("/");
  relation.setAttribute("Target", relative);
  root.appendChild(relation);
  return id;
}

function ensureContentTypes(
  parts: Record<string, Uint8Array>,
  commentsPath: string,
): Uint8Array {
  const path = "[Content_Types].xml";
  const doc = parseXml(requirePart(parts, path), "MS_GRAPH_OOXML_CONTENT_TYPES_INVALID");
  const root = doc.documentElement;
  if (!root) throw new Error("MS_GRAPH_OOXML_CONTENT_TYPES_INVALID");
  const commentsPartName = `/${commentsPath}`;
  const overrideExists = byNs(root, CONTENT_NS, "Override").some((item) =>
    attr(item, "PartName") === commentsPartName
  );
  if (!overrideExists) {
    const override = doc.createElementNS(CONTENT_NS, "Override");
    override.setAttribute("PartName", commentsPartName);
    override.setAttribute("ContentType", "application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml");
    root.appendChild(override);
  }
  const vmlExists = byNs(root, CONTENT_NS, "Default").some((item) =>
    attr(item, "Extension").toLowerCase() === "vml"
  );
  if (!vmlExists) {
    const entry = doc.createElementNS(CONTENT_NS, "Default");
    entry.setAttribute("Extension", "vml");
    entry.setAttribute("ContentType", "application/vnd.openxmlformats-officedocument.vmlDrawing");
    root.appendChild(entry);
  }
  return xmlBytes(doc);
}

function commentsPartPath(parts: Record<string, Uint8Array>): string {
  const used = Object.keys(parts).map((path) => /^xl\/comments(\d+)\.xml$/i.exec(path)?.[1])
    .filter((value): value is string => value !== undefined).map(Number);
  return `xl/comments${Math.max(0, ...used) + 1}.xml`;
}

function vmlPartPath(parts: Record<string, Uint8Array>): string {
  const used = Object.keys(parts).map((path) => /^xl\/drawings\/vmlDrawing(\d+)\.vml$/i.exec(path)?.[1])
    .filter((value): value is string => value !== undefined).map(Number);
  return `xl/drawings/vmlDrawing${Math.max(0, ...used) + 1}.vml`;
}

function newCommentsXml(): Uint8Array {
  return new TextEncoder().encode(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><comments xmlns="${MAIN_NS}"><authors/><commentList/></comments>`,
  );
}

function addLegacyDrawing(
  worksheet: XmlDoc,
  worksheetRels: XmlDoc,
  sheetPath: string,
  vmlPath: string,
): void {
  const legacy = byNs(worksheet, MAIN_NS, "legacyDrawing");
  if (legacy.length > 1) throw new Error("MS_GRAPH_OOXML_LEGACY_DRAWING_AMBIGUOUS");
  const relationIdForVml = createRelationship(worksheetRels, sheetPath, vmlPath, "/vmlDrawing");
  if (legacy.length === 1) {
    if (relationId(legacy[0]) !== relationIdForVml) {
      throw new Error("MS_GRAPH_OOXML_LEGACY_DRAWING_CONFLICT");
    }
    return;
  }
  const root = worksheet.documentElement;
  if (!root) throw new Error("MS_GRAPH_OOXML_WORKSHEET_INVALID");
  const element = worksheet.createElementNS(MAIN_NS, "legacyDrawing");
  element.setAttributeNS(REL_NS, "r:id", relationIdForVml);
  const lateElements = new Set([
    "legacyDrawingHF", "picture", "oleObjects", "controls", "webPublishItems", "tableParts", "extLst",
  ]);
  const next = childElements(root).find((child) => lateElements.has(child.localName ?? child.nodeName));
  root.insertBefore(element, next ?? null);
}

function vmlShape(
  shapeId: number,
  row: number,
  column: number,
): string {
  return `<v:shape id="_x0000_s${shapeId}" type="#_x0000_t202" style="position:absolute;margin-left:80pt;margin-top:5pt;width:120pt;height:60pt;z-index:1;visibility:hidden" fillcolor="#ffffe1" o:insetmode="auto"><v:fill color2="#ffffe1"/><v:shadow on="t" color="black" obscured="t"/><v:path o:connecttype="none"/><v:textbox style="mso-direction-alt:auto"><div style="text-align:left"/></v:textbox><x:ClientData ObjectType="Note"><x:MoveWithCells/><x:SizeWithCells/><x:AutoFill>False</x:AutoFill><x:Row>${row}</x:Row><x:Column>${column}</x:Column></x:ClientData></v:shape>`;
}

function appendVmlShape(
  existing: Uint8Array | undefined,
  row: number,
  column: number,
): Uint8Array {
  const source = existing
    ? new TextDecoder("utf-8", { fatal: true }).decode(existing)
    : `<?xml version="1.0" encoding="UTF-8"?><xml xmlns:v="${VML_NS}" xmlns:o="${OFFICE_NS}" xmlns:x="${EXCEL_VML_NS}"></xml>`;
  const noteShapes = [...source.matchAll(/<(?:(?:\w+):)?shape\b[\s\S]*?<(?:(?:\w+):)?ClientData\b[^>]*ObjectType=["']Note["'][^>]*>([\s\S]*?)<\/(?:(?:\w+):)?ClientData\s*>[\s\S]*?<\/(?:(?:\w+):)?shape\s*>/gi)];
  let matchingShapeCount = 0;
  for (const shape of noteShapes) {
    const body = shape[1];
    const rowMatch = /<(?:\w+:)?Row\b[^>]*>(\d+)<\/(?:\w+:)?Row>/i.exec(body);
    const colMatch = /<(?:\w+:)?Column\b[^>]*>(\d+)<\/(?:\w+:)?Column>/i.exec(body);
    if (rowMatch && colMatch && Number(rowMatch[1]) === row && Number(colMatch[1]) === column) {
      matchingShapeCount++;
    }
  }
  if (matchingShapeCount > 1) throw new Error("MS_GRAPH_OOXML_VML_SHAPE_CONFLICT");
  if (matchingShapeCount === 1) return new TextEncoder().encode(source);
  const ids = [...source.matchAll(/_x0000_s(\d+)/g)].map((match) => Number(match[1]));
  const shapeMarkup = vmlShape(Math.max(1024, ...ids) + 1, row, column);
  let output = source;
  if (!/id=["']_x0000_t202["']/.test(output)) {
    const rootStart = /<(?:(?:\w+):)?xml\b[^>]*>/i.exec(output);
    if (!rootStart) throw new Error("MS_GRAPH_OOXML_VML_ROOT_INVALID");
    const type = `<v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe"><v:stroke joinstyle="miter"/><v:path gradientshapeok="t" o:connecttype="rect"/></v:shapetype>`;
    output = output.slice(0, rootStart.index + rootStart[0].length) + type + output.slice(rootStart.index + rootStart[0].length);
  }
  const close = /<\/(?:(?:\w+):)?xml\s*>\s*$/i.exec(output);
  if (!close) throw new Error("MS_GRAPH_OOXML_VML_ROOT_INVALID");
  output = output.slice(0, close.index) + shapeMarkup + output.slice(close.index);
  return new TextEncoder().encode(output);
}

function cellEntries(doc: XmlDoc): { ref: string; text: string; authorId: string }[] {
  const list = firstByNs(doc, MAIN_NS, "commentList");
  if (!list) throw new Error("MS_GRAPH_OOXML_COMMENTS_INVALID");
  return byNs(list, MAIN_NS, "comment").map((comment) => ({
    ref: attr(comment, "ref").toUpperCase(),
    text: commentText(comment),
    authorId: attr(comment, "authorId"),
  }));
}

function worksheetRelsXml(): Uint8Array {
  return new TextEncoder().encode(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PACKAGE_REL_NS}"/>`,
  );
}

function worksheetWithoutLegacyDrawing(xml: Uint8Array): string {
  const doc = parseXml(xml, "MS_GRAPH_OOXML_WORKSHEET_INVALID");
  for (const legacy of byNs(doc, MAIN_NS, "legacyDrawing")) {
    legacy.parentNode?.removeChild(legacy);
  }
  return new XMLSerializer().serializeToString(doc);
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function validateOpenXmlCommentMutation(
  originalBytes: Uint8Array,
  updatedBytes: Uint8Array,
  allowedChangedParts: string[],
  sheetPart: string,
): void {
  let original: Record<string, Uint8Array>;
  let updated: Record<string, Uint8Array>;
  try {
    original = unzipSync(originalBytes);
    updated = unzipSync(updatedBytes);
  } catch {
    throw new Error("MS_GRAPH_OOXML_PACKAGE_INVALID");
  }
  const allowed = new Set(allowedChangedParts);
  for (const path of Object.keys(original)) {
    if (!updated[path]) throw new Error("MS_GRAPH_OOXML_PACKAGE_PART_REMOVED");
    if (!allowed.has(path) && !equalBytes(original[path], updated[path])) {
      throw new Error("MS_GRAPH_OOXML_UNRELATED_PART_CHANGED");
    }
  }
  for (const path of Object.keys(updated)) {
    if (!original[path] && !allowed.has(path)) {
      throw new Error("MS_GRAPH_OOXML_UNEXPECTED_PART_ADDED");
    }
  }
  if (worksheetWithoutLegacyDrawing(original[sheetPart]) !== worksheetWithoutLegacyDrawing(updated[sheetPart])) {
    throw new Error("MS_GRAPH_OOXML_CELL_OR_FORMULA_CHANGED");
  }
}

export async function inspectManagedOpenXmlComment(
  bytes: Uint8Array,
  request: OpenXmlManagedCommentRequest,
): Promise<{ sheetPart: string; commentPart: string | null; readBack: string | null; commentText: string | null }> {
  const operationId = assertRequest(request);
  const cellAddress = parseCellAddress(request.cellAddress).normalized;
  let parts: Record<string, Uint8Array>;
  try {
    parts = unzipSync(bytes);
  } catch {
    throw new Error("MS_GRAPH_OOXML_PACKAGE_INVALID");
  }
  const sheetPart = workbookSheetPart(bytes, request.sheetName);
  const sheetRelsFile = relsPath(sheetPart);
  const sheetRelsBytes = parts[sheetRelsFile];
  let commentsPath: string | null = null;
  if (sheetRelsBytes) {
    const rels = parseXml(sheetRelsBytes, "MS_GRAPH_OOXML_SHEET_RELATIONSHIPS_INVALID");
    const comments = relationByType(rels, "/comments");
    if (comments.length > 1) throw new Error("MS_GRAPH_OOXML_COMMENTS_RELATIONSHIP_AMBIGUOUS");
    if (comments.length === 1) commentsPath = resolveTarget(sheetPart, attr(comments[0], "Target"));
  }
  if (!commentsPath || !parts[commentsPath]) {
    return { sheetPart, commentPart: commentsPath, readBack: null, commentText: null };
  }
  const commentsDoc = parseXml(parts[commentsPath], "MS_GRAPH_OOXML_COMMENTS_INVALID");
  const entries = cellEntries(commentsDoc).filter((entry) => entry.ref === cellAddress);
  if (entries.length > 1) throw new Error("MS_GRAPH_OOXML_COMMENT_CELL_AMBIGUOUS");
  if (!entries.length) return { sheetPart, commentPart: commentsPath, readBack: null, commentText: null };
  const parsed = managedText(entries[0].text);
  return {
    sheetPart,
    commentPart: commentsPath,
    readBack: parsed.blocks.get(operationId) ?? null,
    commentText: entries[0].text,
  };
}

export async function upsertManagedOpenXmlComment(
  originalBytes: Uint8Array,
  request: OpenXmlManagedCommentRequest,
  readOnly = false,
): Promise<OpenXmlManagedCommentResult> {
  const operationId = assertRequest(request);
  const address = parseCellAddress(request.cellAddress);
  let parts: Record<string, Uint8Array>;
  try {
    parts = unzipSync(originalBytes);
  } catch {
    throw new Error("MS_GRAPH_OOXML_PACKAGE_INVALID");
  }
  const sheetPart = workbookSheetPart(originalBytes, request.sheetName);
  const worksheet = parseXml(requirePart(parts, sheetPart), "MS_GRAPH_OOXML_WORKSHEET_INVALID");
  if (findFormulaCell(worksheet, address.normalized)) {
    throw new Error("MS_GRAPH_OOXML_NOTE_TARGET_CONTAINS_FORMULA");
  }
  const originalSheet = parts[sheetPart];
  const sheetRelsFile = relsPath(sheetPart);
  const originalSheetRels = parts[sheetRelsFile];
  let sheetRels = originalSheetRels
    ? parseXml(originalSheetRels, "MS_GRAPH_OOXML_SHEET_RELATIONSHIPS_INVALID")
    : parser().parseFromString(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PACKAGE_REL_NS}"/>`,
      "application/xml",
    );
  let commentsLinks = relationByType(sheetRels, "/comments");
  if (commentsLinks.length > 1) throw new Error("MS_GRAPH_OOXML_COMMENTS_RELATIONSHIP_AMBIGUOUS");
  let commentsPath = commentsLinks.length
    ? resolveTarget(sheetPart, attr(commentsLinks[0], "Target"))
    : commentsPartPath(parts);
  let commentsDoc = parts[commentsPath]
    ? parseXml(parts[commentsPath], "MS_GRAPH_OOXML_COMMENTS_INVALID")
    : parser().parseFromString(
      new TextDecoder().decode(newCommentsXml()),
      "application/xml",
    );
  if (!parts[commentsPath] && readOnly) {
    throw new Error("MS_GRAPH_RECONCILIATION_NOTE_NOT_PRESENT");
  }
  const commentsChanged = setCommentBlock(
    commentsDoc,
    commentsDoc,
    address.normalized,
    operationId,
    request.content,
    readOnly,
  );
  const oldCommentRead = commentsChanged.previous;
  if (readOnly) {
    return {
      bytes: originalBytes,
      status: "unchanged",
      readBack: commentsChanged.readBack,
      writePerformed: false,
      projectionHash: await sha256(`${request.sheetName}!${address.normalized}`),
      desiredHash: await sha256(`${operationId}:${request.content}`),
      previousHash: await sha256(oldCommentRead),
      changedParts: [],
    };
  }
  if (!commentsChanged.changed) {
    return {
      bytes: originalBytes,
      status: "unchanged",
      readBack: commentsChanged.readBack,
      writePerformed: false,
      projectionHash: await sha256(`${request.sheetName}!${address.normalized}`),
      desiredHash: await sha256(`${operationId}:${request.content}`),
      previousHash: await sha256(oldCommentRead),
      changedParts: [],
    };
  }

  parts[commentsPath] = xmlBytes(commentsDoc);
  let vmlLinks = relationByType(sheetRels, "/vmlDrawing");
  if (vmlLinks.length > 1) throw new Error("MS_GRAPH_OOXML_VML_RELATIONSHIP_AMBIGUOUS");
  let vmlPath = vmlLinks.length
    ? resolveTarget(sheetPart, attr(vmlLinks[0], "Target"))
    : vmlPartPath(parts);
  const vmlOriginal = parts[vmlPath];
  if (!vmlOriginal) {
    const vmlId = createRelationship(sheetRels, sheetPart, vmlPath, "/vmlDrawing");
    const legacy = byNs(worksheet, MAIN_NS, "legacyDrawing");
    if (legacy.length) throw new Error("MS_GRAPH_OOXML_LEGACY_DRAWING_CONFLICT");
    const element = worksheet.createElementNS(MAIN_NS, "legacyDrawing");
    element.setAttributeNS(REL_NS, "r:id", vmlId);
    const lateElements = new Set([
      "legacyDrawingHF", "picture", "oleObjects", "controls", "webPublishItems", "tableParts", "extLst",
    ]);
    const worksheetRoot = worksheet.documentElement;
    if (!worksheetRoot) throw new Error("MS_GRAPH_OOXML_WORKSHEET_INVALID");
    const next = childElements(worksheetRoot).find((child) => lateElements.has(child.localName ?? child.nodeName));
    worksheetRoot.insertBefore(element, next ?? null);
    parts[vmlPath] = appendVmlShape(undefined, address.row, address.column);
  } else {
    addLegacyDrawing(worksheet, sheetRels, sheetPart, vmlPath);
    parts[vmlPath] = appendVmlShape(vmlOriginal, address.row, address.column);
  }
  if (!commentsLinks.length) {
    createRelationship(sheetRels, sheetPart, commentsPath, "/comments");
  }
  parts[sheetRelsFile] = xmlBytes(sheetRels);
  parts[sheetPart] = xmlBytes(worksheet);
  parts["[Content_Types].xml"] = ensureContentTypes(parts, commentsPath);
  const updatedBytes = zipSync(parts, { level: 6 });
  const changedParts = [
    "[Content_Types].xml",
    sheetPart,
    sheetRelsFile,
    commentsPath,
    vmlPath,
  ];
  validateOpenXmlCommentMutation(originalBytes, updatedBytes, changedParts, sheetPart);
  const readBack = await inspectManagedOpenXmlComment(updatedBytes, request);
  if (readBack.readBack !== request.content) {
    throw new Error("MS_GRAPH_OOXML_COMMENT_READBACK_MISMATCH");
  }
  return {
    bytes: updatedBytes,
    status: commentsChanged.status,
    readBack: request.content,
    writePerformed: true,
    projectionHash: await sha256(`${request.sheetName}!${address.normalized}`),
    desiredHash: await sha256(`${operationId}:${request.content}`),
    previousHash: await sha256(oldCommentRead),
    changedParts,
  };
}
