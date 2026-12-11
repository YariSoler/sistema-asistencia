import {
  MicrosoftGraphClient,
  MicrosoftGraphError,
  MicrosoftGraphExcelClient,
  resolveSharedExcelItem,
  shareUrlToken,
} from "./microsoft_graph_excel.ts";

const tokenProvider = {
  getAccessToken: () => Promise.resolve("test-access-token"),
};
type TestFn = () => void | Promise<void>;
const testCases: [string, TestFn][] = [];
function test(name: string, fn: TestFn): void {
  testCases.push([name, fn]);
  if (!import.meta.main) Deno.test(name, fn);
}
function response(
  body: unknown,
  status = 200,
  headers: HeadersInit = {},
): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

test("share URL becomes Microsoft Graph sharing token with real URL bytes", () => {
  const url =
    "https://industrias2rr-my.sharepoint.com/:x:/r/personal/test/_layouts/15/doc2.aspx?sourcedoc=%7B00000000-0000-4000-8000-000000000000%7D&file=Test.xlsx&action=default";
  const token = shareUrlToken(url);
  assert(token.startsWith("u!"), "sharing token must use u! prefix");
  const base64 = token.slice(2).replace(/-/g, "+").replace(/_/g, "/");
  const decoded = new TextDecoder().decode(
    Uint8Array.from(atob(base64), (x) => x.charCodeAt(0)),
  );
  assert(
    decoded === new URL(url).toString(),
    "sharing token did not encode the exact URL",
  );
});

test("share resolver takes driveId and itemId from Graph, not sourcedoc", async () => {
  let requestedPath = "";
  const graph = new MicrosoftGraphClient(tokenProvider, (input, init) => {
    requestedPath = String(input);
    assert(
      new Headers(init?.headers).get("Authorization") ===
        "Bearer test-access-token",
      "Graph auth header missing",
    );
    return response({
      id: "graph-item-abc",
      name: "Test.xlsx",
      file: {
        mimeType:
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      },
      parentReference: { driveId: "graph-drive-xyz" },
      webUrl: "https://industrias2rr-my.sharepoint.com/real/item",
    });
  });
  const item = await resolveSharedExcelItem(
    graph,
    "https://industrias2rr-my.sharepoint.com/:x:/r/personal/test/_layouts/15/doc2.aspx?sourcedoc=%7B00000000-0000-4000-8000-000000000000%7D&file=Test.xlsx&action=default",
  );
  assert(
    requestedPath.includes("/shares/u!"),
    "Graph shares endpoint was not used",
  );
  assert(
    item.driveId === "graph-drive-xyz",
    "driveId was not read from Graph response",
  );
  assert(
    item.itemId === "graph-item-abc",
    "itemId was not read from Graph response",
  );
  assert(
    String(item.itemId) !== "00000000-0000-4000-8000-000000000000",
    "sourcedoc GUID was incorrectly used as itemId",
  );
});

test("sharing URL resolver rejects another host before a network call", () => {
  let message = "";
  try {
    shareUrlToken("https://example.com/book.xlsx");
  } catch (error) {
    message = String(error);
  }
  assert(
    message.includes("MS_GRAPH_SHARE_URL_HOST_INVALID"),
    "unexpected host validation result",
  );
});

test("Graph resolver rejects a non-xlsx item", async () => {
  const graph = new MicrosoftGraphClient(tokenProvider, () =>
    response({
      id: "item-1",
      name: "book.xls",
      file: { mimeType: "application/vnd.ms-excel" },
      parentReference: { driveId: "drive-1" },
    }));
  let message = "";
  try {
    await resolveSharedExcelItem(
      graph,
      "https://industrias2rr-my.sharepoint.com/book",
    );
  } catch (error) {
    message = String(error);
  }
  assert(
    message.includes("MS_GRAPH_TARGET_NOT_XLSX"),
    "non-xlsx item was not rejected",
  );
});

test("full-workbook file content and upload-session operations are disabled", async () => {
  let requests = 0;
  const graph = new MicrosoftGraphClient(tokenProvider, () => {
    requests++;
    return response({ id: "unexpected" });
  });
  for (const [path, method, operation] of [
    ["/drives/private/items/private/content", "PUT", "FILE_CONTENT"],
    ["/drives/private/items/private/createUploadSession", "POST", "CREATE_UPLOAD_SESSION"],
  ]) {
    let caught: MicrosoftGraphError | null = null;
    try {
      await graph.request(path, { method });
    } catch (error) {
      caught = error as MicrosoftGraphError;
    }
    assert(caught?.status === 0, "disabled full-workbook operation reached Graph");
    assert(caught.operation === operation, "disabled Graph operation was not identified");
    assert(caught.message === "MS_GRAPH_FILE_CONTENT_OPERATION_DISABLED", "unsafe upload was not explicitly blocked");
  }
  assert(requests === 0, "a full-workbook content request was sent");
});

test("lists worksheet IDs and names from Graph v1.0", async () => {
  const graph = new MicrosoftGraphClient(tokenProvider, () =>
    response({
      value: [
        { id: "ws-2026", name: "2026", position: 0, visibility: "Visible" },
        {
          id: "ws-visitas",
          name: "VISITAS",
          position: 1,
          visibility: "Visible",
        },
      ],
    }));
  const excel = new MicrosoftGraphExcelClient(graph, "drive-1", "item-1");
  const sheets = await excel.listWorksheets();
  assert(
    sheets.length === 2 && sheets[0].id === "ws-2026",
    "worksheet list mismatch",
  );
  assert(sheets[1].name === "VISITAS", "worksheet name mismatch");
});

test("inspects worksheet dimensions and formula coordinates without reading unrelated sheets", async () => {
  const requested: string[] = [];
  const graph = new MicrosoftGraphClient(tokenProvider, (input) => {
    const url = String(input);
    requested.push(url);
    if (url.includes("/workbook/worksheets?")) {
      return response({
        value: [{
          id: "sheet-2027",
          name: "2027",
          position: 1,
          visibility: "visible",
        }],
      });
    }
    return response({
      address: "'2027'!C4:D5",
      rowCount: 2,
      columnCount: 2,
      formulas: [["=SUM(C1:C3)", null], [null, "=D4+1"]],
    });
  });
  const excel = new MicrosoftGraphExcelClient(graph, "drive-test", "item-test");
  const result = await excel.inspectWorksheets();
  assert(
    result.length === 1 && result[0].name === "2027",
    "worksheet identity was lost",
  );
  assert(
    result[0].usedRange === "'2027'!C4:D5" && result[0].rowCount === 2 &&
      result[0].columnCount === 2,
    "used range dimensions were not read",
  );
  assert(
    result[0].formulaCells.length === 2,
    "formula cells were not enumerated",
  );
  assert(
    result[0].formulaCells[0].address === "C4" &&
      result[0].formulaCells[1].address === "D5",
    "formula coordinates were incorrect",
  );
  assert(
    requested.some((url) => url.includes("usedRange(valuesOnly=false)")),
    "used range request was not made",
  );
});

test("writes a range in a persistent session and verifies it after close", async () => {
  const calls: { method: string; url: string; session: string | null }[] = [];
  let saved: unknown[][] = [];
  const graph = new MicrosoftGraphClient(tokenProvider, (input, init) => {
    const method = init?.method ?? "GET";
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ method, url, session: headers.get("workbook-session-id") });
    if (url.endsWith("/workbook/createSession")) {
      return response({ id: "session-test", persistChanges: true }, 201);
    }
    if (url.endsWith("/workbook/closeSession")) return response(null, 204);
    if (method === "PATCH") {
      saved = JSON.parse(String(init?.body)).values;
      return response({ address: "2027!E10", values: saved });
    }
    if (method === "GET") {
      return response({
        address: "2027!E10",
        values: saved,
        formulas: [[""]],
        numberFormat: [["h:mm:ss"]],
      });
    }
    return response({ error: { code: "unexpected" } }, 500);
  });
  const excel = new MicrosoftGraphExcelClient(graph, "drive-1", "item-1");
  const result = await excel.writeRangePersistedAndVerified("ws-2027", "E10", {
    values: [["08:30:00"]],
  });
  const cleared = await excel.writeRangePersistedAndVerified("ws-2027", "E10", {
    values: [[null]],
  });
  assert(result.address === "2027!E10", "range address was not returned");
  assert(
    cleared.readBack.values?.[0]?.[0] === null,
    "synthetic marker cleanup was not read back",
  );
  assert(
    calls.some((call) =>
      call.method === "PATCH" && call.session === "session-test"
    ),
    "PATCH did not use workbook session",
  );
  assert(
    calls.filter((call) => call.method === "GET").length === 4,
    "expected in-session and post-close reads for test write and cleanup",
  );
  assert(
    calls.at(-1)?.session === null,
    "post-close verification must use a fresh non-session read",
  );
  assert(
    calls.some((call) => call.url.includes("range(address='E10')")),
    "exact A1 cell range was not requested",
  );
});

test("ambiguous post-write verification is reported and never replayed", async () => {
  let patches = 0;
  const graph = new MicrosoftGraphClient(tokenProvider, (input, init) => {
    const url = String(input);
    if (url.endsWith("/workbook/createSession")) {
      return response({ id: "s", persistChanges: true }, 201);
    }
    if (url.endsWith("/workbook/closeSession")) return response(null, 204);
    if (init?.method === "PATCH") {
      patches += 1;
      return response({ address: "2027!E10" });
    }
    return response({ address: "2027!E10", values: [["different"]] });
  });
  const excel = new MicrosoftGraphExcelClient(graph, "drive-1", "item-1");
  let error: unknown;
  try {
    await excel.writeRangePersistedAndVerified("ws-2027", "E10", {
      values: [["08:30:00"]],
    });
  } catch (caught) {
    error = caught;
  }
  assert(
    error instanceof MicrosoftGraphError && error.writeMayHaveSucceeded,
    "write ambiguity was not preserved",
  );
  assert(patches === 1, "ambiguous writes must not be replayed");
});

test("network failure after starting a PATCH is conservatively ambiguous", async () => {
  let patches = 0;
  const graph = new MicrosoftGraphClient(tokenProvider, (input, init) => {
    const url = String(input);
    if (url.endsWith("/workbook/createSession")) {
      return response({ id: "s", persistChanges: true }, 201);
    }
    if (url.endsWith("/workbook/closeSession")) return response(null, 204);
    if (init?.method === "PATCH") {
      patches += 1;
      throw new Error("simulated connection loss");
    }
    return response({ address: "2027!E10", values: [["unknown"]] });
  });
  const excel = new MicrosoftGraphExcelClient(graph, "drive-1", "item-1");
  let error: unknown;
  try {
    await excel.writeRangePersistedAndVerified("ws-2027", "E10", {
      values: [["08:30:00"]],
    });
  } catch (caught) {
    error = caught;
  }
  assert(
    error instanceof MicrosoftGraphError && error.writeMayHaveSucceeded,
    "connection loss did not fail closed as ambiguous",
  );
  assert(patches === 1, "connection-loss write must not be replayed");
});

test("asynchronous persistent session is rejected before any range write", async () => {
  let patches = 0;
  const graph = new MicrosoftGraphClient(
    tokenProvider,
    (_input, init) => {
      if (init?.method === "POST") {
        return response(null, 202, {
          Location: "https://graph.microsoft.com/v1.0/operation/1",
        });
      }
      if (init?.method === "PATCH") patches += 1;
      return response({});
    },
  );
  const excel = new MicrosoftGraphExcelClient(graph, "drive-1", "item-1");
  let message = "";
  try {
    await excel.writeRangePersistedAndVerified("ws-2027", "E10", {
      values: [["08:30:00"]],
    });
  } catch (error) {
    message = String(error);
  }
  assert(
    message.includes("MS_GRAPH_SESSION_ASYNC_OPERATION_REQUIRES_POLL"),
    "async session creation was not surfaced clearly",
  );
  assert(
    patches === 0,
    "range write started before session creation was confirmed",
  );
});

test("explicit Graph fill rejection keeps its HTTP status for automatic retry", async () => {
  let patchCount = 0;
  let fillReadCount = 0;
  const graph = new MicrosoftGraphClient(tokenProvider, (input, init) => {
    const url = String(input);
    if (init?.method === "POST" && url.endsWith("/workbook/createSession")) {
      return response({ id: "session-fill-423", persistChanges: true });
    }
    if (init?.method === "POST" && url.endsWith("/workbook/closeSession")) {
      return response(null, 204);
    }
    if (init?.method === "PATCH" && url.includes("/format/fill")) {
      patchCount += 1;
      return response({ error: { code: "locked" } }, 423);
    }
    if (!init?.method && url.includes("/format/fill")) {
      fillReadCount += 1;
      return response({ color: fillReadCount === 1 ? "#FFFFFF" : "#00B050" });
    }
    throw new Error(`unexpected Graph request ${url}`);
  });
  const excel = new MicrosoftGraphExcelClient(graph, "drive-1", "item-1");
  let caught: unknown;
  try {
    await excel.copyFillFromCellPersistedAndVerified("ws-2026", "C3", "A24");
  } catch (error) {
    caught = error;
  }
  assert(caught instanceof MicrosoftGraphError, "HTTP rejection lost Graph error type");
  assert(caught.status === 423, "HTTP 423 was hidden as an ambiguous write");
  assert(patchCount === 1, "explicitly rejected fill write was repeated in-place");
});

test("Graph 401 and 429 errors are normalized without response text", async () => {
  for (
    const [status, expected, headers] of [
      [401, "MS_GRAPH_AUTH_REQUIRED", {}],
      [429, "MS_GRAPH_HTTP_429_throttled", { "Retry-After": "7" }],
    ] as const
  ) {
    const graph = new MicrosoftGraphClient(tokenProvider, () =>
      response(
        {
          error: {
            code: "throttled",
            message: "sensitive body must not escape",
          },
        },
        status,
        headers,
      ));
    try {
      await graph.request("/me/drive");
      throw new Error("Graph failure was not surfaced");
    } catch (error) {
      assert(error instanceof MicrosoftGraphError, "Graph error type mismatch");
      assert(error.code === expected, "Graph failure code mismatch");
      if (status === 429) {
        assert(error.retryAfterSeconds === 7, "Retry-After was not retained");
      }
      assert(
        !error.message.includes("sensitive body"),
        "Graph response body leaked into error",
      );
    }
  }
});

if (import.meta.main) {
  for (const [name, fn] of testCases) {
    await fn();
    console.log(`ok ${name}`);
  }
  console.log(`${testCases.length} tests passed (standalone Windows fallback)`);
}
