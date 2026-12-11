import { unzipSync, zipSync } from "fflate";
import { MicrosoftGraphClient, MicrosoftGraphExcelClient, type GraphFetcher } from "./microsoft_graph_excel.ts";
import {
  inspectManagedOpenXmlComment,
  upsertManagedOpenXmlComment,
  validateOpenXmlCommentMutation,
  workbookSheetPart,
} from "./microsoft_graph_openxml_comments.ts";
import { upsertExcelNote, type ManagedExcelNoteRequest } from "./microsoft_graph_excel_notes.ts";

type TestFn = () => void | Promise<void>;
const cases: [string, TestFn][] = [];
function test(name: string, fn: TestFn): void { cases.push([name, fn]); if (!import.meta.main) Deno.test(name, fn); }
function assert(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
async function rejectsCode(fn: () => Promise<unknown>, code: string): Promise<void> {
  let message = "";
  try { await fn(); } catch (error) { message = String((error as Error).message); }
  assert(message === code, `expected ${code}, got ${message}`);
}

const first: ManagedExcelNoteRequest = {
  sheetName: "2026",
  cellAddress: "C3",
  operationId: "4aa5d6da-dc42-4b39-9c25-8ec435a1e72c",
  content: "Tramo 2 · 10:00-12:00 · Proyecto A · Observación: visita en campo",
};
const second: ManagedExcelNoteRequest = {
  ...first,
  operationId: "5bb5d6da-dc42-4b39-9c25-8ec435a1e72c",
  content: "Novedad: Vacaciones · Motivo: permiso familiar · Periodo: 2026-12-10 al 2026-12-12",
};
const templateUrl = new URL("../../../planilla/templates/PLANILLA ANUAL INDUSTRIAS 2RR.xlsx", import.meta.url);

test("Open XML notes create, read, update, and retry idempotently on a real workbook copy", async () => {
  const original = await Deno.readFile(templateUrl);
  const tmp = await Deno.makeTempFile({ suffix: ".xlsx" });
  try {
    await Deno.writeFile(tmp, original);
    const created = await upsertManagedOpenXmlComment(original, first);
    assert(created.status === "created" && created.writePerformed, "first note was not created");
    validateOpenXmlCommentMutation(original, created.bytes, created.changedParts, workbookSheetPart(original, "2026"));
    await Deno.writeFile(tmp, created.bytes);
    const readCreated = await inspectManagedOpenXmlComment(await Deno.readFile(tmp), first);
    assert(readCreated.readBack === first.content, "created comment failed package readback");

    const retried = await upsertManagedOpenXmlComment(created.bytes, first);
    assert(retried.status === "unchanged" && !retried.writePerformed, "retry would duplicate/rewrite note");

    const updated = await upsertManagedOpenXmlComment(created.bytes, { ...first, content: "Tramo 2 actualizado" });
    assert(updated.status === "updated", "same operation was not updated in place");
    const updatedRead = await inspectManagedOpenXmlComment(updated.bytes, { ...first, content: "Tramo 2 actualizado" });
    assert(updatedRead.readBack === "Tramo 2 actualizado", "updated note was not readable");

    const withSecond = await upsertManagedOpenXmlComment(updated.bytes, second);
    const firstRead = await inspectManagedOpenXmlComment(withSecond.bytes, { ...first, content: "Tramo 2 actualizado" });
    const secondRead = await inspectManagedOpenXmlComment(withSecond.bytes, second);
    assert(firstRead.readBack === "Tramo 2 actualizado", "second operation overwrote first note");
    assert(secondRead.readBack === second.content, "novedad comment was not stored");
    const commentsText = secondRead.commentText ?? "";
    assert((commentsText.match(/\[\[ASISTENCIA2RR:/g) ?? []).length === 4, "managed note markers were duplicated or missing");

    await rejectsCode(
      () => upsertManagedOpenXmlComment(original, { ...first, cellAddress: "F3" }),
      "MS_GRAPH_OOXML_NOTE_TARGET_CONTAINS_FORMULA",
    );

    const beforeParts = unzipSync(original);
    const afterParts = unzipSync(withSecond.bytes);
    const allowed = new Set(withSecond.changedParts);
    for (const [path, bytes] of Object.entries(beforeParts)) {
      if (allowed.has(path)) continue;
      assert(afterParts[path] && bytes.length === afterParts[path].length && bytes.every((v, i) => v === afterParts[path][i]), `unrelated part changed: ${path}`);
    }
    assert(afterParts["xl/worksheets/sheet1.xml"], "worksheet disappeared");
    await Deno.writeFile(tmp, withSecond.bytes);
    assert((await Deno.readFile(tmp)).length > 0, "test copy was not persisted");
  } finally {
    await Deno.remove(tmp).catch(() => {});
  }
});

test("existing comments are preserved when a managed operation is appended", async () => {
  const original = await Deno.readFile(templateUrl);
  const firstCreated = await upsertManagedOpenXmlComment(original, first);
  // Simulate a comment authored outside this Worker; the append must keep it.
  const packageParts = unzipSync(firstCreated.bytes);
  const commentPart = Object.keys(packageParts).find((path) => /^xl\/comments\d+\.xml$/.test(path));
  assert(commentPart, "comment part missing");
  const xml = new TextDecoder().decode(packageParts[commentPart]);
  const commentPartNameBefore = xml;
  packageParts[commentPart] = new TextEncoder().encode(commentPartNameBefore.replace("Asistencia 2RR Worker", "Usuario Manual"));
  const withAuthor = new TextDecoder().decode(packageParts[commentPart]);
  const priorBlock = `[[ASISTENCIA2RR:${first.operationId}:BEGIN]]\n${first.content}\n[[ASISTENCIA2RR:${first.operationId}:END]]`;
  const xmlText = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  packageParts[commentPart] = new TextEncoder().encode(
    withAuthor.replace(/<text>[\s\S]*?<\/text>/, `<text><t>${xmlText(`Nota manual existente\n\n${priorBlock}`)}</t></text>`),
  );
  // Repackage only for fixture setup; the production mutation path still verifies all untouched part bytes.
  const sourceWithManual = zipSync(packageParts, { level: 6 });
  const appended = await upsertManagedOpenXmlComment(sourceWithManual, second);
  const result = await inspectManagedOpenXmlComment(appended.bytes, second);
  assert(result.commentText?.startsWith("Nota manual existente"), "existing user comment was overwritten");
  assert(result.readBack === second.content, "new managed block was not readable");
  const updatedParts = unzipSync(appended.bytes);
  const updatedXml = new TextDecoder().decode(updatedParts[commentPart]);
  assert(updatedXml.includes("Usuario Manual"), "original note author metadata was changed");
});

test("Graph direct comment write uses ETag upload session and reads back actual uploaded bytes", async () => {
  let remoteBytes = await Deno.readFile(templateUrl);
  let etag = '"v1"';
  let directUploadCount = 0;
  let observedIfMatch = "";
  const fetcher: GraphFetcher = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === "graph.microsoft.com" && url.pathname.endsWith("/items/book")) {
      return Response.json({ id: "book", eTag: etag, name: "PLANILLA ANUAL INDUSTRIAS 2RR.xlsx", parentReference: { id: "folder" }, size: remoteBytes.length });
    }
    if (url.hostname === "graph.microsoft.com" && url.pathname.endsWith("/items/book/content") && init.method !== "PUT") {
      return new Response(null, { status: 302, headers: { Location: "https://files.sharepoint.com/book-content?signature=hidden" } });
    }
    if (url.hostname === "files.sharepoint.com") return new Response(remoteBytes.slice(), { status: 200 });
    if (url.hostname === "graph.microsoft.com" && url.pathname === "/v1.0/drives/drive/items/book/content" && init.method === "PUT") {
      directUploadCount++;
      observedIfMatch = new Headers(init.headers).get("If-Match") ?? "";
      remoteBytes = new Uint8Array(init.body as Uint8Array);
      etag = '"v2"';
      return Response.json({ id: "book", eTag: etag }, { status: 201 });
    }
    throw new Error(`unexpected test request ${init.method ?? "GET"} ${url.hostname}${url.pathname}`);
  };
  const graph = new MicrosoftGraphClient({ getAccessToken: async () => "test-token" }, fetcher);
  const excel = new MicrosoftGraphExcelClient(graph, "drive", "book");
  const result = await upsertExcelNote(excel, first);
  assert(result.readBack === first.content && result.writePerformed, "Graph writer did not verify readback");
  assert(observedIfMatch === '"v1"', "upload session omitted the original ETag condition");
  assert(directUploadCount === 1, "small workbook was not uploaded directly to the existing DriveItem");
  const stored = await inspectManagedOpenXmlComment(remoteBytes, first);
  assert(stored.readBack === first.content, "remote mock workbook lacks the uploaded comment");

  const noDuplicate = await upsertExcelNote(excel, first);
  assert(noDuplicate.status === "unchanged" && !noDuplicate.writePerformed, "retry performed a duplicate upload");
  assert(directUploadCount === 1, "idempotent retry performed another upload");
});

test("Graph file operations reject concurrent workbook changes and never send bearer tokens to content hosts", async () => {
  let graphReads = 0;
  const fetcher: GraphFetcher = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === "graph.microsoft.com" && url.pathname.endsWith("/items/book")) {
      graphReads++;
      return Response.json({ id: "book", eTag: graphReads === 1 ? '"before"' : '"after"', name: "PLANILLA.xlsx", parentReference: { id: "folder" } });
    }
    if (url.hostname === "graph.microsoft.com" && url.pathname.endsWith("/items/book/content")) {
      return new Response(null, { status: 302, headers: { Location: "https://files.sharepoint.com/book-content" } });
    }
    if (url.hostname === "files.sharepoint.com") {
      assert(!new Headers(init.headers).has("Authorization"), "Graph bearer token leaked to SharePoint download URL");
      return new Response(await Deno.readFile(templateUrl));
    }
    throw new Error("unexpected request in concurrency test");
  };
  const graph = new MicrosoftGraphClient({ getAccessToken: async () => "test-token" }, fetcher);
  const excel = new MicrosoftGraphExcelClient(graph, "drive", "book");
  await rejectsCode(() => excel.downloadWorkbookPackageSnapshot(), "MS_GRAPH_ETAG_CONFLICT");
});

test("the source contains no Power Automate secret or flow implementation", async () => {
  const source = await Deno.readTextFile(new URL("./microsoft_graph_excel_notes.ts", import.meta.url));
  assert(!source.includes("MS_POWER_AUTOMATE_COMMENTS_URL"), "Power Automate URL is still required");
});

if (import.meta.main) {
  for (const [name, fn] of cases) { await fn(); console.log(`ok ${name}`); }
  console.log(`${cases.length} direct Open XML comment integration tests passed`);
}
