import {
  createMicrosoftSheetsWorker,
  recordExpiredQuarantineAttestations,
  safeInspectionDiagnostic,
  safeRetryErrorCode,
  shouldRetryNoveltyAfterAmbiguousReadback,
  selectQuarantineTerminationAttestation,
  validQuarantineRetryEvidence,
} from "./microsoft_graph_worker.ts";

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

type TestFn = () => void | Promise<void>;
const cases: [string, TestFn][] = [];
function test(name: string, fn: TestFn) {
  cases.push([name, fn]);
  if (!import.meta.main) Deno.test(name, fn);
}

test("ambiguous novelty readbacks retry idempotently instead of quarantining", () => {
  assert(
    shouldRetryNoveltyAfterAmbiguousReadback(
      "MS_GRAPH_RECONCILIATION_NOVELTY_FILL_NOT_PRESENT",
      0,
    ),
    "missing novelty fill should schedule an idempotent retry",
  );
  assert(
    shouldRetryNoveltyAfterAmbiguousReadback("GRAPH_READBACK_TIMEOUT", 423),
    "SharePoint lock during readback should retry automatically",
  );
  assert(
    !shouldRetryNoveltyAfterAmbiguousReadback("WORKER_LOOKUP_CONFLICT", 0),
    "source identity conflicts must not be hidden as transient writes",
  );
});

test("expired quarantine attestation records only the matching prior attempt and never claims it", async () => {
  const operationId = "77777777-7777-4777-8777-777777777777";
  const attemptId = "88888888-8888-4888-8888-888888888888";
  const deadline = Date.parse("2026-12-07T10:00:00Z");
  const rpcCalls: { name: string; args: Record<string, unknown> }[] = [];
  const api = {
    rest: () => Promise.resolve([{
      operacion_id: operationId,
      attempt_id: attemptId,
      estado_control: "cuarentena",
      request_deadline: new Date(deadline).toISOString(),
    }]),
    rpc: (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      return Promise.resolve({
        accepted: true,
        created: true,
        operation_id: operationId,
        attempt_id: attemptId,
        terminated_at: new Date(deadline + 10 * 60 * 1000).toISOString(),
      });
    },
  };
  const recorded = await recordExpiredQuarantineAttestations(
    api,
    () => deadline + 10 * 60 * 1000,
  );
  assert(recorded === 1, "a valid aged quarantine was not attested");
  assert(rpcCalls.length === 1, "attestation was not idempotently scoped to one row");
  assert(
    rpcCalls[0].name === "record_sheets_quarantine_termination_attestation" &&
      rpcCalls[0].args.p_operation_id === operationId &&
      rpcCalls[0].args.p_prior_attempt_id === attemptId,
    "the old operation and attempt were not bound into the attestation RPC",
  );
  assert(
    !rpcCalls.some((call) => call.name.includes("claim") || call.name.includes("retry")),
    "attestation recording claimed or retried the quarantined event",
  );
});

test("quarantine attestation fails closed before the termination grace elapses", async () => {
  let rpcCalls = 0;
  const deadline = Date.parse("2026-12-07T10:00:00Z");
  const recorded = await recordExpiredQuarantineAttestations({
    rest: () => Promise.resolve([{
      operacion_id: "77777777-7777-4777-8777-777777777777",
      attempt_id: "88888888-8888-4888-8888-888888888888",
      estado_control: "cuarentena",
      request_deadline: new Date(deadline).toISOString(),
    }]),
    rpc: () => {
      rpcCalls++;
      return Promise.resolve({});
    },
  }, () => deadline + 9 * 60 * 1000);
  assert(recorded === 0 && rpcCalls === 0, "attestation was issued too early");
});

test("quarantine retry evidence binds the exact expired attempt and partition", () => {
  const operationId = "77777777-7777-4777-8777-777777777777";
  const attemptId = "88888888-8888-4888-8888-888888888888";
  const deadline = "2026-12-07T10:00:00.000Z";
  const evidence = {
    controlState: "cuarentena",
    outboxState: "enviando",
    leaseExpired: true,
    controlAttemptId: attemptId,
    controlOwner: "owner-a",
    controlLeaseToken: "lease-a",
    requestDeadline: deadline,
    partitionState: "cuarentena",
    partitionOperationId: operationId,
    partitionAttemptId: attemptId,
    partitionOwner: "owner-a",
    partitionLeaseToken: "lease-a",
    terminationAttestation: {
      operationId,
      attemptId,
      consumedAt: null,
      terminatedAt: "2026-12-07T10:10:00.000Z",
      evidenceCode: "bound",
    },
  };
  assert(validQuarantineRetryEvidence(evidence, operationId), "matching terminated attempt was rejected");
  assert(!validQuarantineRetryEvidence(evidence, "99999999-9999-4999-8999-999999999999"), "different operation was accepted");
  assert(!validQuarantineRetryEvidence({
    ...evidence,
    terminationAttestation: { ...evidence.terminationAttestation, attemptId: "other" },
  }, operationId), "different attempt was accepted");
  assert(!validQuarantineRetryEvidence({
    ...evidence,
    terminationAttestation: { ...evidence.terminationAttestation, consumedAt: "2026-12-07T10:11:00Z" },
  }, operationId), "consumed evidence was accepted twice");
});

test("an older consumed attestation does not hide the current retry evidence", () => {
  const currentAttempt = "88888888-8888-4888-8888-888888888888";
  const selected = selectQuarantineTerminationAttestation([
    { attempt_id: "older", consumed_at: "2026-12-09T21:51:35Z" },
    { attempt_id: currentAttempt, consumed_at: null, evidence_code: "current" },
  ], currentAttempt);
  assert(selected?.evidence_code === "current", "the current unconsumed attempt attestation was hidden by audit history");
  assert(selectQuarantineTerminationAttestation([
    { attempt_id: currentAttempt, consumed_at: null },
    { attempt_id: currentAttempt, consumed_at: null },
  ], currentAttempt) === null, "ambiguous same-attempt attestations must remain fail-closed");
});

test("inspection diagnostics identify timeout stage without leaking details", () => {
  assert(
    safeInspectionDiagnostic(
      "WORKSHEET_LIST",
      new Error("Signal timed out."),
    ) ===
      "INSPECTION_WORKSHEET_LIST_REQUEST_TIMEOUT",
    "inspection timeout stage was lost",
  );
  assert(
    safeInspectionDiagnostic(
      "WORKSHEET_LIST",
      new Error("Bearer abc.def.ghi failed"),
    ) === "INSPECTION_WORKSHEET_LIST_UNCLASSIFIED_WORKER_ERROR",
    "sensitive exception text was exposed",
  );
});

test("501 error persistence keeps the sanitized Graph operation", () => {
  const graphError = Object.assign(
    new Error("MS_GRAPH_HTTP_501_NOTIMPLEMENTED"),
    { operation: "PATCH_CELL_FILL" },
  );
  assert(
    safeRetryErrorCode(graphError, 501) ===
      "MS_GRAPH_HTTP_501_NOTIMPLEMENTED_PATCH_CELL_FILL",
    "Graph 501 operation was lost from the safe retry diagnostic",
  );
  assert(
    safeRetryErrorCode(graphError, 423) === "MS_GRAPH_HTTP_423_PATCH_CELL_FILL",
    "423 diagnostic lost its Graph operation",
  );
});

test("test-only target inspection proves an empty worker/day without writing", async () => {
  const values = Array.from({ length: 4 }, () => Array(15).fill(null));
  values[0][10] = 46359;
  values[1][10] = "PROYECTO";
  values[1][11] = "INGRESO";
  values[1][12] = "SALIDA";
  values[1][13] = "HORA";
  values[2][0] = "Coordinador prueba";
  values[2][1] = "Coordinador";
  let writes = 0;
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
      MS_GRAPH_TEST_ONLY: "true",
    }[name]),
    connectExcel: () =>
      Promise.resolve({
        source: {
          driveId: "drive-test",
          itemId: "item-test",
          name: "synthetic.xlsx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          webUrl: "https://example.invalid/book.xlsx",
        },
        graph: {} as never,
        excel: {
          listWorksheets: () => Promise.resolve([{ id: "2026", name: "2026" }]),
          inspectWorksheets: () =>
            Promise.resolve([{
              id: "2026",
              name: "2026",
              usedRange: "'2026'!A1:O4",
              formulaCells: [],
            }]),
          readRange: (_sheetId: string, address: string) => {
            if (address === "A1:O4") {
              return Promise.resolve({ address, values, formulas: [] });
            }
            return Promise.resolve({
              address,
              values: [[null, null, null]],
              formulas: [[null, null, null]],
            });
          },
          writeRange: () => {
            writes++;
            return Promise.reject(new Error("unexpected write"));
          },
        } as never,
      }),
    fetcher: (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/trabajadores")) {
        if (url.searchParams.has("identificacion")) {
          return Promise.resolve(json([{ id: "19" }]));
        }
        return Promise.resolve(json([{
          id: 19,
          identificacion: "TEST-COORD-19",
          nombre: "Coordinador prueba",
          perfil: "Coordinador",
          estado: "Activo",
        }]));
      }
      if (url.pathname.endsWith("/registros_asistencia")) {
        return Promise.resolve(json([]));
      }
      if (url.pathname.endsWith("/visitas_tecnicas")) {
        return Promise.resolve(json([]));
      }
      return Promise.reject(new Error(`unexpected request ${url.pathname}`));
    },
  });
  const response = await worker.handle(
    new Request("https://worker.test", {
      method: "POST",
      headers: { authorization: "Bearer test-service-key" },
      body: JSON.stringify({
        mode: "inspect_attendance_target",
        target: { worker_id: "19", local_date: "2026-12-03" },
      }),
    }),
  );
  const body = await response.json();
  assert(response.status === 200, "target inspection failed");
  assert(
    body.target?.safeForSyntheticTest === true,
    "empty target not proven safe",
  );
  assert(body.target?.blocks?.[0]?.address === "K3:M3", "wrong target block");
  assert(
    body.writePerformed === false && writes === 0,
    "inspection wrote Excel",
  );
});

test("workbook layout inspection returns only occupancy, formulas and calendar headers", async () => {
  const values = Array.from({ length: 5 }, () => Array(15).fill(null));
  values[0][2] = 46359;
  values[1][2] = "PROYECTO";
  values[1][3] = "INGRESO";
  values[1][4] = "SALIDA";
  values[1][5] = "HORA";
  values[2][0] = "Persona real omitida";
  values[2][1] = "Operario";
  let writes = 0;
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
      MS_GRAPH_TEST_ONLY: "true",
    }[name]),
    connectExcel: () =>
      Promise.resolve({
        source: {
          driveId: "drive-test",
          itemId: "item-test",
          name: "synthetic.xlsx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          webUrl: "https://example.invalid/book.xlsx",
        },
        graph: {} as never,
        excel: {
          listWorksheets: () =>
            Promise.resolve([
              { id: "2026", name: "2026", visibility: "Visible" },
            ]),
          inspectWorksheets: () =>
            Promise.resolve([{
              id: "2026",
              name: "2026",
              usedRange: "'2026'!A1:O5",
              rowCount: 5,
              columnCount: 15,
            }]),
          readRange: (sheet: string, address: string) => {
            assert(
              sheet === "2026" && address === "A1:O5",
              "wrong inspection range",
            );
            return Promise.resolve({
              address,
              values,
              formulas: values.map((row) => row.map(() => null)),
            });
          },
          writeRange: () => {
            writes++;
            return Promise.reject(new Error("unexpected write"));
          },
        } as never,
      }),
  });
  const response = await worker.handle(
    new Request("https://worker.test", {
      method: "POST",
      headers: { authorization: "Bearer test-service-key" },
      body: JSON.stringify({ mode: "inspect_workbook_layout" }),
    }),
  );
  const body = await response.json();
  assert(response.status === 200, "layout inspection failed");
  assert(
    body.worksheets?.[0]?.calendarHeaders?.length === 1,
    "calendar header was not returned",
  );
  assert(
    body.worksheets?.[0]?.rows?.[0]?.nameCellOccupied === true,
    "occupied identity row was missed",
  );
  assert(
    body.worksheets?.[0]?.rows?.[1]?.nameCellOccupied === false,
    "blank row was not identified",
  );
  assert(
    body.worksheets?.[0]?.rows?.[1]?.occupiedCellCount === 0 &&
      body.worksheets?.[0]?.rows?.[1]?.formulaCellCount === 0,
    "the blank test row still contains values or formulas",
  );
  assert(
    body.worksheets?.[0]?.formulaCellCount === 0,
    "the sheet formula inventory was incomplete",
  );
  assert(
    !JSON.stringify(body).includes("Persona real omitida"),
    "inspection exposed a person's name",
  );
  assert(
    body.writePerformed === false && writes === 0,
    "layout inspection wrote Excel",
  );
});

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    headers: { "Content-Type": "application/json" },
  });
}

test("Microsoft worker preserves lease flow and protects the configured UUIDs", async () => {
  const calls: { rpc: string; body: Record<string, unknown> }[] = [];
  let connectCount = 0;
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
      SHEETS_WORKER_AUTH_TOKEN: "test-worker-token",
    }[name]),
    uuid: () => "owner-test",
    connectExcel: () => {
      connectCount++;
      return Promise.resolve({
        source: {
          driveId: "drive-test",
          itemId: "item-test",
          name: "synthetic.xlsx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          webUrl: "https://example.invalid/book.xlsx",
        },
        graph: {} as never,
        excel: {} as never,
      });
    },
    fetcher: (input, init) => {
      const url = new URL(String(input));
      const rpc = url.pathname.split("/").at(-1) ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push({ rpc, body });
      if (rpc === "claim_sheets_worker_global_lease") {
        return Promise.resolve(json([{ accepted: true }]));
      }
      if (
        rpc === "list_sheets_outbox_candidates" ||
        rpc === "list_sheets_novedad_outbox_candidates"
      ) return Promise.resolve(json([]));
      if (rpc === "claim_sheets_visitas_outbox_candidate") {
        return Promise.resolve(json([]));
      }
      return Promise.resolve(json(null));
    },
  });
  const response = await worker.handle(
    new Request("https://worker.test", {
      method: "POST",
      headers: { authorization: "Bearer test-worker-token" },
    }),
  );
  const body = await response.json();
  assert(response.status === 200, "worker request failed");
  assert(
    body.status === "idle" && body.processed === 0,
    "worker did not return idle",
  );
  assert(
    connectCount === 1,
    "Microsoft Graph was not connected before claiming work",
  );
  const list = calls.find((call) =>
    call.rpc === "list_sheets_outbox_candidates"
  );
  const excluded = list?.body.p_exclude;
  assert(
    Array.isArray(excluded),
    "protected operation list was not sent to the claim query",
  );
  for (
    const id of [
      "48639f21-6a6d-4866-96ea-2abf9d38adb1",
      "48b4542b-081e-4b0a-b595-acf5fb8a79e3",
      "40ff9688-efa2-4b29-8119-c6fd142830dc",
    ]
  ) {
    assert(
      excluded.includes(id),
      `protected UUID missing from exclusion list: ${id}`,
    );
  }
  assert(
    calls.some((call) => call.rpc === "release_sheets_worker_global_lease"),
    "global lease was not released",
  );
  assert(
    !calls.some((call) => /google|sheets\.googleapis/i.test(call.rpc)),
    "worker attempted a Google service",
  );
});

test("unauthorized request never connects Microsoft or touches the Outbox", async () => {
  let connectCount = 0;
  const worker = createMicrosoftSheetsWorker({
    env: () => undefined,
    connectExcel: () => {
      connectCount++;
      return Promise.reject(new Error("should not connect"));
    },
  });
  const response = await worker.handle(
    new Request("https://worker.test", { method: "POST" }),
  );
  assert(response.status === 401, "unauthorized request was accepted");
  assert(
    connectCount === 0,
    "Microsoft was connected for an unauthorized request",
  );
});

test("existing pg_cron service-role caller is accepted without a second token", async () => {
  let connected = false;
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    }[name]),
    connectExcel: () => {
      connected = true;
      return Promise.resolve({
        source: {
          driveId: "drive-test",
          itemId: "item-test",
          name: "synthetic.xlsx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          webUrl: "https://example.invalid/book.xlsx",
        },
        graph: {} as never,
        excel: {} as never,
      });
    },
    fetcher: (input) => {
      const endpoint = new URL(String(input)).pathname.split("/").at(-1);
      if (endpoint === "claim_sheets_worker_global_lease") {
        return Promise.resolve(json([{ accepted: false }]));
      }
      throw new Error(`unexpected database request ${endpoint}`);
    },
  });
  const response = await worker.handle(
    new Request("https://worker.test", {
      method: "POST",
      headers: { authorization: "Bearer test-service-key" },
    }),
  );
  const body = await response.json();
  assert(
    response.status === 200 && body.status === "busy" && connected,
    "the existing pg_cron service-role request was rejected before lease check",
  );
});

test("test-only mode accepts one explicit request allowlist and never sweeps leases", async () => {
  const markedId = "621bc126-2b2d-4352-b313-8063feac1a9c";
  const unmarkedId = "12eb08f7-e80a-4ad4-ae70-96580e0c9341";
  const calls: { rpc: string; body: Record<string, unknown> }[] = [];
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
      MS_GRAPH_TEST_ONLY: "true",
    }[name]),
    uuid: () => "test-only-owner",
    connectExcel: () =>
      Promise.resolve({
        source: {
          driveId: "drive-test",
          itemId: "item-test",
          name: "synthetic.xlsx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          webUrl: "https://example.invalid/book.xlsx",
        },
        graph: {} as never,
        excel: {} as never,
      }),
    fetcher: (input, init) => {
      const url = new URL(String(input));
      const endpoint = url.pathname.split("/").at(-1) ?? "";
      if (url.pathname.includes("/rpc/")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ rpc: endpoint, body });
        if (endpoint === "claim_sheets_worker_global_lease") {
          return Promise.resolve(json([{ accepted: true }]));
        }
        if (endpoint === "list_sheets_outbox_candidates") {
          assert(
            body.p_limit === 100,
            "test mode did not scan a bounded candidate page",
          );
          return Promise.resolve(json([
            {
              operation_id: unmarkedId,
              event_type: "entrada",
              created_at: "2026-12-01T13:00:01.000Z",
            },
            {
              operation_id: markedId,
              event_type: "entrada",
              created_at: "2026-12-01T13:00:02.000Z",
            },
          ]));
        }
        if (endpoint === "claim_sheets_outbox_batch_for_operations") {
          return Promise.resolve(json([]));
        }
        if (endpoint === "release_sheets_worker_global_lease") {
          return Promise.resolve(json(true));
        }
        throw new Error(`unexpected test RPC ${endpoint}`);
      }
      if (url.pathname.endsWith("/act06_sheets_outbox")) {
        return Promise.resolve(json([
          {
            operacion_id: unmarkedId,
            evento: { proyecto: "Proyecto interno" },
          },
          { operacion_id: markedId, evento: { proyecto: "Proyecto PRUEBA" } },
        ]));
      }
      throw new Error(`unexpected test request ${url.pathname}`);
    },
  });
  const response = await worker.handle(
    new Request("https://worker.test", {
      method: "POST",
      headers: { authorization: "Bearer test-service-key" },
      body: JSON.stringify({
        mode: "process_test_operations",
        operation_ids: [markedId],
      }),
    }),
  );
  const body = await response.json();
  const claim = calls.find((call) =>
    call.rpc === "claim_sheets_outbox_batch_for_operations"
  );
  assert(body.status === "raced", "marked candidate was not selected safely");
  assert(
    JSON.stringify(claim?.body.p_operation_ids) === JSON.stringify([markedId]),
    "test-only mode attempted to claim an unmarked event",
  );
  assert(
    !calls.some((call) => call.rpc.includes("sweep_")),
    "test-only mode recovered leases without an explicit targeted procedure",
  );
  assert(
    !calls.some((call) =>
      call.rpc === "sweep_sheets_novedad_expired_leases_since" ||
      call.rpc.includes("visitas") ||
      call.rpc === "list_sheets_novedad_outbox_candidates"
    ),
    "test-only mode swept novelty leases or claimed visits/novelties",
  );
});

test("test-only Cron selects only a PRUEBA attendance event automatically", async () => {
  const markedId = "621bc126-2b2d-4352-b313-8063feac1a9c";
  const unmarkedId = "12eb08f7-e80a-4ad4-ae70-96580e0c9341";
  const calls: { rpc: string; body: Record<string, unknown> }[] = [];
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
      MS_GRAPH_TEST_ONLY: "true",
    }[name]),
    uuid: () => "cron-test-owner",
    connectExcel: () =>
      Promise.resolve({
        source: {
          driveId: "drive-test",
          itemId: "item-test",
          name: "synthetic.xlsx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          webUrl: "https://example.invalid/book.xlsx",
        },
        graph: {} as never,
        excel: {} as never,
      }),
    fetcher: (input, init) => {
      const url = new URL(String(input));
      const endpoint = url.pathname.split("/").at(-1) ?? "";
      if (url.pathname.includes("/rpc/")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ rpc: endpoint, body });
        if (endpoint === "claim_sheets_worker_global_lease") {
          return Promise.resolve(json([{ accepted: true }]));
        }
        if (endpoint === "list_sheets_outbox_candidates") {
          assert(body.p_limit === 100, "Cron scan was not bounded");
          return Promise.resolve(json([
            {
              operation_id: unmarkedId,
              event_type: "entrada",
              created_at: "2026-12-03T13:00:01.000Z",
            },
            {
              operation_id: markedId,
              event_type: "entrada",
              created_at: "2026-12-03T13:00:02.000Z",
            },
          ]));
        }
        if (endpoint === "claim_sheets_outbox_batch_for_operations") {
          return Promise.resolve(json([]));
        }
        if (endpoint === "release_sheets_worker_global_lease") {
          return Promise.resolve(json(true));
        }
        throw new Error(`unexpected Cron test RPC ${endpoint}`);
      }
      if (url.pathname.endsWith("/act06_sheets_outbox")) {
        return Promise.resolve(json([
          { operacion_id: unmarkedId, evento: { proyecto: "Proyecto normal" } },
          { operacion_id: markedId, evento: { proyecto: "PRUEBA Graph" } },
        ]));
      }
      if (url.pathname.endsWith("/sheets_sync_control")) return Promise.resolve(json([]));
      throw new Error(`unexpected Cron test request ${url.pathname}`);
    },
  });
  const response = await worker.handle(
    new Request("https://worker.test", {
      method: "POST",
      headers: { authorization: "Bearer test-service-key" },
      body: JSON.stringify({ source: "cron" }),
    }),
  );
  const body = await response.json();
  const claim = calls.find((call) =>
    call.rpc === "claim_sheets_outbox_batch_for_operations"
  );
  assert(body.status === "raced", "Cron did not select a marked test event");
  assert(
    JSON.stringify(claim?.body.p_operation_ids) === JSON.stringify([markedId]),
    "test-only Cron selected an unmarked event",
  );
  assert(
    !calls.some((call) => call.rpc.includes("sweep_")) &&
      !calls.some((call) => call.rpc.includes("visitas")),
    "test-only Cron swept old leases or visits",
  );
});

test("read-only operation inspection resolves source and Excel cell without claiming a lease", async () => {
  const operationId = "621bc126-2b2d-4352-b313-8063feac1a9c";
  const rpcCalls: string[] = [];
  const source = {
    id: 777,
    trabajador_id: 17,
    proyecto: "PROYECTO PRUEBA",
    cot: "TEST-01",
    fecha_entrada: "2026-12-02T13:00:00.000Z",
    fecha_salida: "2026-12-02T17:00:00.000Z",
    entrada_operacion_id: operationId,
    salida_operacion_id: "8b47f7c0-4299-4b28-a70b-e46798f5a28a",
  };
  const workbookValues = Array.from(
    { length: 31 },
    (_, index) =>
      index === 0
        ? ["", "", "2026-12-02", "", "", ""]
        : index === 1
        ? ["", "", "PROYECTO", "INGRESO", "SALIDA", "HORA"]
        : index === 2
        ? ["Coordinador de prueba", "Coordinador", "", "", "", ""]
        : index === 26 || index === 30
        ? ["Traslado", "", "", "", "", ""]
        : ["", "", "", "", "", ""],
  );
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
      MS_GRAPH_TEST_ONLY: "true",
    }[name]),
    connectExcel: () =>
      Promise.resolve({
        source: {
          driveId: "drive-test",
          itemId: "item-test",
          name: "template.xlsx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          webUrl: "https://example.invalid/template.xlsx",
        },
        graph: {} as never,
        excel: {
          listWorksheets: () =>
            Promise.resolve([{ id: "sheet-2026", name: "2026" }]),
          inspectWorksheets: () =>
            Promise.resolve([{
              id: "sheet-2026",
              name: "2026",
              usedRange: "A1:F31",
            }]),
          readRange: (_sheetId: string, address: string) =>
            Promise.resolve(
              address === "A1:F31"
                ? { address, values: workbookValues, formulas: [] }
                : {
                  address,
                  values: [["PROYECTO PRUEBA", "08:00", "12:00"]],
                  formulas: [[null, null, null]],
                },
            ),
          readFillColor: (_sheetId: string, address: string) =>
            Promise.resolve(address === "A27" ? "#4A86E8" : "#7030A0"),
        } as never,
      }),
    fetcher: (input) => {
      const url = new URL(String(input));
      const endpoint = url.pathname.split("/").at(-1) ?? "";
      if (url.pathname.includes("/rpc/")) {
        rpcCalls.push(endpoint);
        throw new Error(`inspection unexpectedly called ${endpoint}`);
      }
      if (url.pathname.endsWith("/act06_sheets_outbox")) {
        return Promise.resolve(json([{
          operacion_id: operationId,
          tipo: "entrada",
          estado: "enviando",
          creado_en: "2026-12-02T13:00:00.000Z",
        }]));
      }
      if (url.pathname.endsWith("/sheets_sync_control")) {
        return Promise.resolve(json([{
          operacion_id: operationId,
          trabajador_id: 17,
          fecha_local: "2026-12-02",
          tipo: "entrada",
          estado_control: "reservada",
          intentos_control: 1,
          lease_expires_at: "2026-12-02T13:05:00.000Z",
          request_deadline: null,
        }]));
      }
      if (url.pathname.endsWith("/sheets_sync_partitions")) {
        return Promise.resolve(json([]));
      }
      if (url.pathname.endsWith("/sheets_request_attestations")) {
        return Promise.resolve(json([]));
      }
      if (url.pathname.endsWith("/registros_asistencia")) {
        return Promise.resolve(json([source]));
      }
      if (url.pathname.endsWith("/visitas_tecnicas")) {
        return Promise.resolve(json([]));
      }
      if (url.pathname.endsWith("/trabajadores")) {
        if (url.searchParams.has("identificacion")) {
          return Promise.resolve(json([{ id: "17" }]));
        }
        return Promise.resolve(json([{
          id: 17,
          identificacion: "TEST-COORD-17",
          nombre: "Coordinador de prueba",
          perfil: "Coordinador",
          estado: "activo",
        }]));
      }
      throw new Error(`unexpected inspection request ${url.pathname}`);
    },
  });
  const response = await worker.handle(
    new Request("https://worker.test", {
      method: "POST",
      headers: {
        authorization: "Bearer test-service-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        mode: "inspect_attendance",
        operation_ids: [operationId],
      }),
    }),
  );
  const body = await response.json();
  assert(response.status === 200, `inspection failed: ${JSON.stringify(body)}`);
  assert(body.writePerformed === false, "inspection performed a write");
  assert(
    body.fileName === "template.xlsx",
    "inspection missed workbook identity",
  );
  assert(
    body.operations?.[0]?.sourceRecordId === 777,
    "source row did not match event",
  );
  assert(
    body.operations?.[0]?.workerRow === 3,
    "worker row was not uniquely resolved",
  );
  assert(
    body.operations?.[0]?.blocks?.[0]?.address === "C3:E3",
    "cell block was not correctly resolved",
  );
  assert(
    body.operations?.[0]?.blocks?.[0]?.headerDate === "2026-12-02",
    "resolved block date was not verified against the header cell",
  );
  assert(
    body.operations?.[0]?.annualCalendarHeaders?.length === 1 &&
      body.operations?.[0]?.annualCalendarHeaders?.[0]?.date === "2026-12-02",
    "annual calendar date range evidence was not returned",
  );
  assert(
    body.operations?.[0]?.blocks?.[0]?.columnLabels?.[0] === "PROYECTO",
    "resolved block headers were not returned as evidence",
  );
  assert(
    body.operations?.[0]?.legendEvidence?.some((
      entry: Record<string, unknown>,
    ) =>
      entry.cell === "A31" && entry.color === "#7030A0" &&
      entry.selected === true
    ),
    "transfer color was not resolved from the actual legend cell",
  );
  assert(rpcCalls.length === 0, "inspection touched the lease or Outbox RPC");
});

test("attendance claim uses the Microsoft projection and completes only after lease acknowledgment", async () => {
  const operationId = "9247fac0-9938-4b9b-9cc8-03d469654326";
  const attemptId = "8b47f7c0-4299-4b28-a70b-e46798f5a28a";
  const calls: { rpc: string; body: Record<string, unknown> }[] = [];
  const stages: Record<string, string>[] = [];
  let projectionCount = 0;
  const event = {
    operacion_id: operationId,
    trabajador_id: 17,
    fecha_entrada: "2026-12-01T13:00:00.000Z",
    proyecto: "PROYECTO PRUEBA",
    cot: "TEST-01",
  };
  const claim = {
    operation_id: operationId,
    event_id: operationId,
    event_type: "entrada",
    payload: event,
    created_at: "2026-12-01T13:00:01.000Z",
    lease_token: "lease-test",
    lease_expires_at: "2026-12-01T14:00:00.000Z",
    attempt_id: attemptId,
    control_state: "reservada",
    lease_owner_id: "owner-flow-test",
    intentos: 0,
  };
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
      SHEETS_WORKER_AUTH_TOKEN: "test-worker-token",
    }[name]),
    uuid: () => "owner-flow-test",
    logStage: (entry) => stages.push(entry),
    connectExcel: () =>
      Promise.resolve({
        source: {
          driveId: "drive-test",
          itemId: "item-test",
          name: "synthetic.xlsx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          webUrl: "https://example.invalid/book.xlsx",
        },
        graph: {} as never,
        excel: {} as never,
      }),
    projectAttendance: async (_excel, name, role, segments, _beforeWrite) => {
      projectionCount++;
      assert(name === "Operario prueba", "wrong worker name reached projector");
      assert(role === "Operario", "wrong worker role reached projector");
      assert(
        segments.length === 1 && segments[0].id === 2901,
        "source row was not resolved",
      );
      // Simulate a retry where Excel already has the expected row/note and
      // the projector therefore does not invoke beforeWrite itself.
      return {
        projectionHash: "projection-hash",
        desiredHash: "desired-hash",
        previousHash: "previous-hash",
        cellHash: "cell-hash",
        sheetName: "2026",
        row: 3,
        address: "C3:E3",
        alreadyPresent: false,
        transferColor: undefined,
      };
    },
    fetcher: (input, init) => {
      const url = new URL(String(input));
      const endpoint = url.pathname.split("/").at(-1) ?? "";
      if (url.pathname.includes("/rpc/")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ rpc: endpoint, body });
        if (endpoint === "claim_sheets_worker_global_lease") {
          return Promise.resolve(json([{ accepted: true }]));
        }
        if (endpoint === "list_sheets_outbox_candidates") {
          return Promise.resolve(
            json([{
              operation_id: operationId,
              event_type: "entrada",
              created_at: claim.created_at,
            }]),
          );
        }
        if (endpoint === "list_sheets_novedad_outbox_candidates") {
          return Promise.resolve(json([]));
        }
        if (endpoint === "claim_sheets_outbox_batch_for_operations") {
          return Promise.resolve(json([claim]));
        }
        if (
          endpoint === "mark_sheets_sync_in_flight" ||
          endpoint === "complete_sheets_sync_event"
        ) {
          return Promise.resolve(json([{
            accepted: true,
            confirmed: true,
            event_id: operationId,
            operation_id: operationId,
            attempt_id: attemptId,
          }]));
        }
        return Promise.resolve(json(null));
      }
      if (url.pathname.includes("/rest/v1/trabajadores")) {
        if (url.searchParams.has("identificacion")) {
          return Promise.resolve(json([{ id: "17" }]));
        }
        return Promise.resolve(
          json([{
            id: 17,
            identificacion: "TEST-OPERARIO-17",
            nombre: "Operario prueba",
            perfil: "Operario",
            estado: "Activo",
          }]),
        );
      }
      if (url.pathname.includes("/rest/v1/registros_asistencia")) {
        return Promise.resolve(json([{
          id: 2901,
          proyecto: "PROYECTO PRUEBA",
          cot: "TEST-01",
          fecha_entrada: event.fecha_entrada,
          fecha_salida: null,
          entrada_operacion_id: operationId,
          salida_operacion_id: null,
        }]));
      }
      if (url.pathname.includes("/rest/v1/visitas_tecnicas")) {
        return Promise.resolve(json([]));
      }
      return Promise.reject(
        new Error(`unexpected test request ${url.pathname}`),
      );
    },
  });
  const response = await worker.handle(
    new Request("https://worker.test", {
      method: "POST",
      headers: { authorization: "Bearer test-worker-token" },
    }),
  );
  const body = await response.json();
  assert(
    response.status === 200 && body.status === "completed",
    "Outbox event did not complete",
  );
  assert(
    projectionCount === 1,
    "attendance projection was not called exactly once",
  );
  assert(
    calls.some((call) => call.rpc === "mark_sheets_sync_in_flight"),
    "current projection hashes were not acknowledged before completion",
  );
  assert(
    calls.some((call) => call.rpc === "complete_sheets_sync_event"),
    "completion was not acknowledged",
  );
  for (
    const expected of [
      "claimed",
      "source_validated",
      "graph_write_starting",
      "graph_readback_verified",
      "supabase_sync_confirmed",
    ]
  ) {
    assert(
      stages.some((entry) =>
        entry.operationId === operationId && entry.stage === expected
      ),
      `missing ${expected} processing stage`,
    );
  }
  assert(
    !calls.some((call) => /google|sheets\.googleapis/i.test(call.rpc)),
    "Worker called Google APIs",
  );
});

test("direct process_operation routes an eligible novelty through its own claim RPC", async () => {
  const operationId = "a9cbd133-96c4-440d-8c22-2fa1cb735b40";
  const attemptId = "d1a39154-2cb8-4bd7-85b5-b9e170bb31df";
  const calls: { rpc: string; body: Record<string, unknown> }[] = [];
  let projected = 0;
  const event = {
    operacion_id: operationId,
    trabajador_id: 21,
    fecha_local: "2026-12-04",
    fecha_inicio: "2026-12-04",
    fecha_fin: "2026-12-04",
    tipo_novedad: "permiso",
    estado_novedad: "registrada",
    motivo: "PRUEBA PERMISO",
  };
  const claim = {
    operation_id: operationId,
    event_id: operationId,
    event_type: "novedad",
    payload: event,
    created_at: "2026-12-04T13:00:00.000Z",
    lease_token: "lease-novelty-test",
    lease_expires_at: "2026-12-04T14:00:00.000Z",
    attempt_id: attemptId,
    control_state: "reservada",
    lease_owner_id: "owner-novelty-test",
    intentos: 0,
  };
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
      SHEETS_WORKER_AUTH_TOKEN: "test-worker-token",
      MS_GRAPH_TEST_ONLY: "false",
    }[name]),
    uuid: () => "owner-novelty-test",
    connectExcel: () => Promise.resolve({
      source: {
        driveId: "drive-test",
        itemId: "item-test",
        name: "synthetic.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        webUrl: "https://example.invalid/book.xlsx",
      },
      graph: {} as never,
      excel: {} as never,
    }),
    projectNovelty: async (_excel, passedEvent, name, role, passedOperationId, beforeWrite, readOnly) => {
      projected++;
      assert(passedEvent.operacion_id === event.operacion_id && passedEvent.tipo_novedad === event.tipo_novedad, "wrong novelty payload reached the projector");
      assert(name === "Coordinador 1 prueba", "worker name was not resolved from Supabase");
      assert(role === "coordinador", "worker role was not preserved");
      assert(passedOperationId === operationId, "event idempotency key changed");
      assert(readOnly === false, "eligible novelty was projected read-only");
      await beforeWrite?.({
        projection_hash: "projection-hash",
        desired_hash: "desired-hash",
        previous_hash: "previous-hash",
      });
      return {
        projectionHash: "projection-hash",
        desiredHash: "desired-hash",
        previousHash: "previous-hash",
        cellHash: "cell-hash",
      } as never;
    },
    fetcher: (input, init) => {
      const url = new URL(String(input));
      const endpoint = url.pathname.split("/").at(-1) ?? "";
      if (url.pathname.includes("/rpc/")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ rpc: endpoint, body });
        if (endpoint === "claim_sheets_worker_global_lease") {
          return Promise.resolve(json([{ accepted: true }]));
        }
        if (endpoint === "list_sheets_outbox_candidates") {
          return Promise.resolve(json([]));
        }
        if (endpoint === "list_sheets_novedad_outbox_candidates") {
          return Promise.resolve(json([{
            event_id: operationId,
            operacion_id: operationId,
            tipo_novedad: "permiso",
            creado_en: claim.created_at,
          }]));
        }
        if (endpoint === "claim_sheets_novedad_outbox_batch_for_operations") {
          assert(body.p_batch_size === 1, "novelty claim was not singular");
          assert(body.p_operation_ids?.[0] === operationId, "claim changed the event id");
          return Promise.resolve(json([claim]));
        }
        if (endpoint === "mark_sheets_novedad_sync_in_flight" || endpoint === "complete_sheets_novedad_sync_event") {
          return Promise.resolve(json([{
            accepted: true,
            confirmed: true,
            event_id: operationId,
            operation_id: operationId,
            attempt_id: attemptId,
          }]));
        }
        if (endpoint === "release_sheets_worker_global_lease") {
          return Promise.resolve(json(true));
        }
        throw new Error(`unexpected test RPC ${endpoint}`);
      }
      if (url.pathname.endsWith("/sheets_sync_control")) {
        return Promise.resolve(json([]));
      }
      if (url.pathname.endsWith("/trabajadores")) {
        if (url.searchParams.has("identificacion")) {
          return Promise.resolve(json([{ id: "21" }]));
        }
        return Promise.resolve(json([{
          id: 21,
          identificacion: "TEST-COORD-21",
          nombre: "Coordinador 1 prueba",
          perfil: "coordinador",
          estado: "activo",
        }]));
      }
      return Promise.reject(new Error(`unexpected test request ${url.pathname}`));
    },
  });
  const response = await worker.handle(new Request("https://worker.test", {
    method: "POST",
    headers: { authorization: "Bearer test-worker-token", "content-type": "application/json" },
    body: JSON.stringify({ mode: "process_operation", operation_id: operationId }),
  }));
  const body = await response.json();
  assert(response.status === 200 && body.status === "completed", "direct novelty processing did not complete");
  assert(body.operation_id === operationId && body.processed === 1, "response did not confirm the selected novelty");
  assert(projected === 1, "novelty was not projected exactly once");
  assert(calls.some((call) => call.rpc === "complete_sheets_novedad_sync_event"), "novelty lease was not confirmed");
  assert(
    calls.filter((call) => call.rpc === "list_sheets_outbox_candidates" || call.rpc === "list_sheets_novedad_outbox_candidates")
      .every((call) => Number(call.body.p_limit) <= 100),
    "direct retry exceeded the database candidate-list limit",
  );
  assert(!calls.some((call) => call.rpc === "claim_sheets_outbox_batch_for_operations"), "attendance claim RPC was used for a novelty");
});

test("ambiguous attendance write logs the safe readback cause before quarantining", async () => {
  const operationId = "e9df678d-cf8a-4a76-b2a1-f682b30a5b39";
  const attemptId = "fba2c74e-4cf2-4be2-90d5-235db6bf6c01";
  const calls: { rpc: string; body: Record<string, unknown> }[] = [];
  const log: unknown[][] = [];
  const stages: Record<string, string>[] = [];
  let projectionCount = 0;
  const readOnlyModes: boolean[] = [];
  const event = {
    operacion_id: operationId,
    trabajador_id: 17,
    fecha_entrada: "2026-12-01T13:00:00.000Z",
    proyecto: "PRUEBA lectura ambigua",
  };
  const claim = {
    operation_id: operationId,
    event_id: operationId,
    event_type: "entrada",
    payload: event,
    created_at: "2026-12-01T13:00:01.000Z",
    lease_token: "lease-readback-test",
    lease_expires_at: "2026-12-01T14:00:00.000Z",
    attempt_id: attemptId,
    control_state: "reservada",
    lease_owner_id: "owner-readback-test",
    intentos: 1,
  };
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
      SHEETS_WORKER_AUTH_TOKEN: "test-worker-token",
      MS_GRAPH_TEST_ONLY: "true",
    }[name]),
    uuid: () => "owner-readback-test",
    logStage: (entry) => stages.push(entry),
    connectExcel: () =>
      Promise.resolve({
        source: {
          driveId: "drive-test",
          itemId: "item-test",
          name: "synthetic.xlsx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          webUrl: "https://example.invalid/book.xlsx",
        },
        graph: {} as never,
        excel: {} as never,
      }),
    projectAttendance: async (
      _excel,
      _name,
      _role,
      _segments,
      beforeWrite,
      options,
    ) => {
      projectionCount++;
      readOnlyModes.push(options?.readOnly === true);
      if (projectionCount === 1) {
        await beforeWrite?.({
          projection_hash: "projection-hash",
          desired_hash: "desired-hash",
          previous_hash: "previous-hash",
        });
        throw Object.assign(new Error("GRAPH_UPLOAD_TIMEOUT"), {
          writeMayHaveSucceeded: true,
        });
      }
      throw new Error("EXCEL_READBACK_RANGE_MISMATCH");
    },
    fetcher: (input, init) => {
      const url = new URL(String(input));
      const endpoint = url.pathname.split("/").at(-1) ?? "";
      if (url.pathname.includes("/rpc/")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ rpc: endpoint, body });
        if (endpoint === "claim_sheets_worker_global_lease") {
          return Promise.resolve(json([{ accepted: true }]));
        }
        if (endpoint === "list_sheets_outbox_candidates") {
          return Promise.resolve(json([{
            operation_id: operationId,
            event_type: "entrada",
            created_at: claim.created_at,
          }]));
        }
        if (endpoint === "list_sheets_novedad_outbox_candidates") {
          return Promise.resolve(json([]));
        }
        if (endpoint === "claim_sheets_outbox_batch_for_operations") {
          return Promise.resolve(json([claim]));
        }
        if (endpoint === "mark_sheets_sync_in_flight") {
          return Promise.resolve(json([{
            accepted: true,
            confirmed: true,
            event_id: operationId,
            operation_id: operationId,
            attempt_id: attemptId,
          }]));
        }
        if (endpoint === "quarantine_sheets_sync_event") {
          return Promise.resolve(json([{
            accepted: true,
            confirmed: true,
            event_id: operationId,
            operation_id: operationId,
            attempt_id: attemptId,
          }]));
        }
        return Promise.resolve(json(true));
      }
      if (url.pathname.endsWith("/act06_sheets_outbox")) {
        return Promise.resolve(
          json([{ operacion_id: operationId, evento: event }]),
        );
      }
      if (url.pathname.endsWith("/trabajadores")) {
        if (url.searchParams.has("identificacion")) {
          return Promise.resolve(json([{ id: "17" }]));
        }
        return Promise.resolve(
          json([{
            id: 17,
            identificacion: "TEST-OPERARIO-17",
            nombre: "Operario prueba",
            perfil: "Operario",
            estado: "Activo",
          }]),
        );
      }
      if (url.pathname.endsWith("/registros_asistencia")) {
        return Promise.resolve(json([{
          id: 2902,
          proyecto: event.proyecto,
          fecha_entrada: event.fecha_entrada,
          entrada_operacion_id: operationId,
          salida_operacion_id: null,
        }]));
      }
      if (url.pathname.endsWith("/visitas_tecnicas")) {
        return Promise.resolve(json([]));
      }
      return Promise.reject(
        new Error(`unexpected test request ${url.pathname}`),
      );
    },
  });
  const originalError = console.error;
  console.error = (...args: unknown[]) => log.push(args);
  try {
    const response = await worker.handle(
      new Request("https://worker.test", {
        method: "POST",
        headers: {
          authorization: "Bearer test-service-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          mode: "process_test_operations",
          operation_ids: [operationId],
        }),
      }),
    );
    const body = await response.json();
    assert(
      response.status === 200 && body.status === "quarantined",
      "unresolved readback did not quarantine the lease",
    );
  } finally {
    console.error = originalError;
  }
  const readbackLog = log.find((args) =>
    args[0] === "Microsoft attendance readback after ambiguous write failed"
  );
  assert(Boolean(readbackLog), "readback failure cause was not logged");
  assert(
    stages.some((entry) => entry.stage === "write_outcome_ambiguous") &&
      stages.some((entry) =>
        entry.stage === "reconciliation_failed" &&
        entry.diagnostic === "EXCEL_READBACK_RANGE_MISMATCH"
      ) &&
      stages.some((entry) => entry.stage === "quarantined"),
    "ambiguous write stages/cause were not logged safely",
  );
  assert(
    JSON.stringify(readbackLog).includes("EXCEL_READBACK_RANGE_MISMATCH"),
    "readback diagnostic was not preserved",
  );
  assert(
    projectionCount === 2,
    "ambiguous write was not followed by exactly one readback",
  );
  assert(
    !readOnlyModes[0] && readOnlyModes[1],
    "ambiguous reconciliation was allowed to write again",
  );
  const quarantine = calls.find((call) =>
    call.rpc === "quarantine_sheets_sync_event"
  );
  assert(
    quarantine?.body.p_error_code === "MS_GRAPH_AMBIGUOUS_WRITE_UNRESOLVED",
    "lease was not quarantined with the existing reason code",
  );
  assert(
    !calls.some((call) => call.rpc === "complete_sheets_sync_event"),
    "ambiguous write was incorrectly marked complete",
  );
});

test("SharePoint 423 file locks stay in the automatic retry queue", async () => {
  const operationId = "e80dc445-1e1c-4c90-970d-9687467f04c1";
  const attemptId = "a520264e-3a80-4fd4-9f12-25e8683e02bc";
  const calls: { rpc: string; body: Record<string, unknown> }[] = [];
  const event = {
    operacion_id: operationId,
    trabajador_id: 17,
    fecha_entrada: "2026-12-01T13:00:00.000Z",
    proyecto: "PRUEBA SharePoint lock retry",
  };
  const claim = {
    operation_id: operationId,
    event_id: operationId,
    event_type: "entrada",
    payload: event,
    created_at: "2026-12-01T13:00:01.000Z",
    lease_token: "lease-lock-test",
    lease_expires_at: "2026-12-01T14:00:00.000Z",
    attempt_id: attemptId,
    control_state: "reservada",
    lease_owner_id: "owner-lock-test",
    intentos_control: 6,
  };
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
      MS_GRAPH_TEST_ONLY: "true",
    }[name]),
    uuid: () => "owner-lock-test",
    connectExcel: () =>
      Promise.resolve({
        source: {
          driveId: "drive-test",
          itemId: "item-test",
          name: "synthetic.xlsx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          webUrl: "https://example.invalid/book.xlsx",
        },
        graph: {} as never,
        excel: {} as never,
      }),
    projectAttendance: async (_excel, _name, _role, _segments, beforeWrite) => {
      await beforeWrite?.({
        projection_hash: "projection-hash",
        desired_hash: "desired-hash",
        previous_hash: "previous-hash",
      });
      throw Object.assign(new Error("MS_GRAPH_HTTP_423_NOTALLOWED_FILE_CONTENT"), {
        status: 423,
      });
    },
    fetcher: (input, init) => {
      const url = new URL(String(input));
      const endpoint = url.pathname.split("/").at(-1) ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname.includes("/rpc/")) {
        calls.push({ rpc: endpoint, body });
        if (endpoint === "claim_sheets_worker_global_lease") {
          return Promise.resolve(json([{ accepted: true }]));
        }
        if (endpoint === "list_sheets_outbox_candidates") {
          return Promise.resolve(json([{
            operation_id: operationId,
            event_type: "entrada",
            created_at: claim.created_at,
          }]));
        }
        if (endpoint === "list_sheets_novedad_outbox_candidates") {
          return Promise.resolve(json([]));
        }
        if (endpoint === "claim_sheets_outbox_batch_for_operations") {
          return Promise.resolve(json([claim]));
        }
        if (
          endpoint === "mark_sheets_sync_in_flight" ||
          endpoint === "defer_sheets_sync_event" ||
          endpoint === "fail_sheets_sync_event"
        ) {
          return Promise.resolve(json([{
            accepted: true,
            confirmed: true,
            event_id: operationId,
            operation_id: operationId,
            attempt_id: attemptId,
          }]));
        }
        return Promise.resolve(json(true));
      }
      if (url.pathname.endsWith("/act06_sheets_outbox")) {
        return Promise.resolve(json([{
          operacion_id: operationId,
          evento: event,
        }]));
      }
      if (url.pathname.endsWith("/trabajadores")) {
        if (url.searchParams.has("identificacion")) {
          return Promise.resolve(json([{ id: "17" }]));
        }
        return Promise.resolve(json([{
          id: 17,
          identificacion: "TEST-OPERARIO-17",
          nombre: "Operario prueba",
          perfil: "Operario",
          estado: "activo",
        }]));
      }
      if (url.pathname.endsWith("/registros_asistencia")) {
        return Promise.resolve(json([{
          id: 2903,
          proyecto: event.proyecto,
          fecha_entrada: event.fecha_entrada,
          entrada_operacion_id: operationId,
          salida_operacion_id: null,
        }]));
      }
      if (url.pathname.endsWith("/visitas_tecnicas")) {
        return Promise.resolve(json([]));
      }
      return Promise.reject(new Error(`unexpected request ${url.pathname}`));
    },
  });

  const response = await worker.handle(
    new Request("https://worker.test", {
      method: "POST",
      headers: {
        authorization: "Bearer test-service-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        mode: "process_test_operations",
        operation_ids: [operationId],
      }),
    }),
  );
  const result = await response.json();
  assert(response.status === 200, "the Worker did not complete its retry scheduling cycle");
  const deferred = calls.find((call) => call.rpc === "defer_sheets_sync_event");
  assert(Boolean(deferred), "SharePoint's temporary 423 lock was not rescheduled automatically");
  assert(
    deferred?.body.p_error_code ===
      "MS_GRAPH_HTTP_423_NOTALLOWED_FILE_CONTENT_FILE_CONTENT",
    "the retry retained no exact file-content diagnostic",
  );
  assert(
    !calls.some((call) => ["fail_sheets_sync_event", "record_sheets_sync_conflict", "quarantine_sheets_sync_event"].includes(call.rpc)),
    "a temporary SharePoint file lock was made terminal",
  );
});

test("Graph session name conflict is diagnosed and deferred instead of retried each Cron cycle", async () => {
  const operationId = "8c3dca1d-c875-42d3-a204-7683cc2a1c51";
  const attemptId = "ae5f630a-3c2b-42aa-8eb4-c5384f3acc81";
  const calls: { rpc: string; body: Record<string, unknown> }[] = [];
  const event = {
    operacion_id: operationId,
    trabajador_id: 14,
    fecha_entrada: "2026-12-03T15:46:00.000Z",
    proyecto: "PRUEBA Segundo tramo Microsoft Graph",
  };
  const claim = {
    operation_id: operationId,
    event_id: operationId,
    event_type: "entrada",
    payload: event,
    created_at: "2026-12-03T15:46:00.000Z",
    lease_token: "lease-conflict-test",
    lease_expires_at: "2026-12-03T16:46:00.000Z",
    attempt_id: attemptId,
    control_state: "reservada",
    lease_owner_id: "owner-conflict-test",
    intentos_control: 6,
  };
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
      MS_GRAPH_TEST_ONLY: "true",
    }[name]),
    now: () => 1_000,
    uuid: () => "owner-conflict-test",
    connectExcel: () =>
      Promise.resolve({
        source: {
          driveId: "drive-test",
          itemId: "item-test",
          name: "synthetic.xlsx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          webUrl: "https://example.invalid/book.xlsx",
        },
        graph: {} as never,
        excel: {} as never,
      }),
    projectAttendance: async (_excel, _name, _role, _segments, beforeWrite) => {
      await beforeWrite?.({
        projection_hash: "projection-hash",
        desired_hash: "desired-hash",
        previous_hash: "previous-hash",
      });
      throw Object.assign(new Error("MS_GRAPH_HTTP_409_nameAlreadyExists"), {
        status: 409,
        operation: "CREATE_WORKBOOK_SESSION",
      });
    },
    fetcher: (input, init) => {
      const url = new URL(String(input));
      const endpoint = url.pathname.split("/").at(-1) ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname.includes("/rpc/")) {
        calls.push({ rpc: endpoint, body });
        if (endpoint === "claim_sheets_worker_global_lease") {
          return Promise.resolve(json([{ accepted: true }]));
        }
        if (endpoint === "list_sheets_outbox_candidates") {
          return Promise.resolve(
            json([{
              operation_id: operationId,
              event_type: "entrada",
              created_at: claim.created_at,
            }]),
          );
        }
        if (endpoint === "list_sheets_novedad_outbox_candidates") {
          return Promise.resolve(json([]));
        }
        if (endpoint === "claim_sheets_outbox_batch_for_operations") {
          return Promise.resolve(json([claim]));
        }
        if (
          endpoint === "mark_sheets_sync_in_flight" ||
          endpoint === "defer_sheets_sync_event"
        ) {
          return Promise.resolve(json([{
            accepted: true,
            confirmed: true,
            event_id: operationId,
            operation_id: operationId,
            attempt_id: attemptId,
          }]));
        }
        return Promise.resolve(json(true));
      }
      if (url.pathname.endsWith("/act06_sheets_outbox")) {
        return Promise.resolve(
          json([{ operacion_id: operationId, evento: event }]),
        );
      }
      if (url.pathname.endsWith("/trabajadores")) {
        if (url.searchParams.has("identificacion")) {
          return Promise.resolve(json([{ id: "14" }]));
        }
        return Promise.resolve(
          json([{
            id: 14,
            identificacion: "TEST-OPERARIO-14",
            nombre: "Operario prueba",
            perfil: "Operario",
            estado: "Activo",
          }]),
        );
      }
      if (url.pathname.endsWith("/registros_asistencia")) {
        return Promise.resolve(
          json([{
            id: 2903,
            proyecto: event.proyecto,
            fecha_entrada: event.fecha_entrada,
            entrada_operacion_id: operationId,
            salida_operacion_id: null,
          }]),
        );
      }
      if (url.pathname.endsWith("/visitas_tecnicas")) {
        return Promise.resolve(json([]));
      }
      return Promise.reject(new Error(`unexpected request ${url.pathname}`));
    },
  });
  const response = await worker.handle(
    new Request("https://worker.test", {
      method: "POST",
      headers: {
        authorization: "Bearer test-service-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        mode: "process_test_operations",
        operation_ids: [operationId],
      }),
    }),
  );
  const result = await response.json();
  const defer = calls.find((call) => call.rpc === "defer_sheets_sync_event");
  assert(
    response.status === 200 && result.status === "deferred",
    "409 session conflict was not deferred",
  );
  assert(Boolean(defer), "conflicted lease was not released");
  assert(
    defer?.body.p_error_code ===
      "MS_GRAPH_HTTP_409_CREATE_WORKBOOK_SESSION",
    "HTTP retry diagnostic lost its Graph operation",
  );
  assert(
    Date.parse(String(defer?.body.p_retry_at)) > 1_000,
    "retry was not delayed",
  );
  assert(
    !calls.some((call) => call.rpc === "record_sheets_sync_conflict"),
    "transient session conflict was recorded as a terminal conflict",
  );
});

test("claim with a verified lease but missing worker records a conflict instead of leaking the reservation", async () => {
  const operationId = "90485af1-ea2e-42f6-9bce-7d1ce91beb0b";
  const attemptId = "459bd643-23e9-48b9-9b09-d016f8ffb8d8";
  const calls: { rpc: string; body: Record<string, unknown> }[] = [];
  const event = {
    operacion_id: operationId,
    fecha_entrada: "2026-12-01T13:00:00.000Z",
  };
  const claim = {
    operation_id: operationId,
    event_id: operationId,
    event_type: "entrada",
    payload: event,
    created_at: "2026-12-01T13:00:01.000Z",
    lease_token: "lease-test",
    lease_expires_at: "2026-12-01T14:00:00.000Z",
    attempt_id: attemptId,
    control_state: "reservada",
    lease_owner_id: "owner-invalid-claim-test",
  };
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
      SHEETS_WORKER_AUTH_TOKEN: "test-worker-token",
    }[name]),
    uuid: () => "owner-invalid-claim-test",
    connectExcel: () =>
      Promise.resolve({
        source: {
          driveId: "drive-test",
          itemId: "item-test",
          name: "synthetic.xlsx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          webUrl: "https://example.invalid/book.xlsx",
        },
        graph: {} as never,
        excel: {} as never,
      }),
    projectAttendance: () =>
      Promise.reject(new Error("projector must not run")),
    fetcher: (input, init) => {
      const url = new URL(String(input));
      const endpoint = url.pathname.split("/").at(-1) ?? "";
      if (url.pathname.includes("/rpc/")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ rpc: endpoint, body });
        if (endpoint === "claim_sheets_worker_global_lease") {
          return Promise.resolve(json([{ accepted: true }]));
        }
        if (endpoint === "list_sheets_outbox_candidates") {
          return Promise.resolve(json([{
            operation_id: operationId,
            event_type: "entrada",
            created_at: claim.created_at,
          }]));
        }
        if (endpoint === "list_sheets_novedad_outbox_candidates") {
          return Promise.resolve(json([]));
        }
        if (endpoint === "claim_sheets_outbox_batch_for_operations") {
          return Promise.resolve(json([claim]));
        }
        if (endpoint === "record_sheets_sync_conflict") {
          return Promise.resolve(json([{
            accepted: true,
            confirmed: true,
            event_id: operationId,
            operation_id: operationId,
            attempt_id: attemptId,
          }]));
        }
        return Promise.resolve(json(null));
      }
      return Promise.reject(
        new Error(`unexpected test request ${url.pathname}`),
      );
    },
  });
  const response = await worker.handle(
    new Request("https://worker.test", {
      method: "POST",
      headers: { authorization: "Bearer test-worker-token" },
    }),
  );
  const body = await response.json();
  assert(
    response.status === 200 && body.status === "conflicted",
    "invalid source did not enter the conflict transition",
  );
  const conflict = calls.find((call) =>
    call.rpc === "record_sheets_sync_conflict"
  );
  assert(
    conflict?.body.p_conflict_code === "EVENT_MISSING_WORKER",
    "conflict reason was not recorded",
  );
  assert(
    !calls.some((call) => call.rpc === "complete_sheets_sync_event"),
    "invalid source was marked complete",
  );
});

test("visit claim with a missing coordinator records the visit conflict", async () => {
  const operationId = "409a7130-91d9-44ce-a4e7-184d04e1fd63";
  const calls: { rpc: string; body: Record<string, unknown> }[] = [];
  const claim = {
    operation_id: operationId,
    event_type: "entrada",
    payload: {
      operacion_id: operationId,
      ocurrio_en: "2026-12-01T13:00:00.000Z",
    },
    lease_token: "visit-lease-test",
    lease_expires_at: "2026-12-01T14:00:00.000Z",
  };
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
      SHEETS_WORKER_AUTH_TOKEN: "test-worker-token",
    }[name]),
    uuid: () => "owner-visit-invalid-test",
    connectExcel: () =>
      Promise.resolve({
        source: {
          driveId: "drive-test",
          itemId: "item-test",
          name: "synthetic.xlsx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          webUrl: "https://example.invalid/book.xlsx",
        },
        graph: {} as never,
        excel: {} as never,
      }),
    projectAttendance: () =>
      Promise.reject(new Error("projector must not run")),
    fetcher: (input, init) => {
      const url = new URL(String(input));
      const endpoint = url.pathname.split("/").at(-1) ?? "";
      if (url.pathname.includes("/rpc/")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ rpc: endpoint, body });
        if (endpoint === "claim_sheets_worker_global_lease") {
          return Promise.resolve(json([{ accepted: true }]));
        }
        if (
          endpoint === "list_sheets_outbox_candidates" ||
          endpoint === "list_sheets_novedad_outbox_candidates"
        ) return Promise.resolve(json([]));
        if (endpoint === "claim_sheets_visitas_outbox_candidate") {
          return Promise.resolve(json([claim]));
        }
        if (endpoint === "finish_sheets_visitas_outbox_event") {
          return Promise.resolve(json(true));
        }
        return Promise.resolve(json(null));
      }
      return Promise.reject(
        new Error(`unexpected test request ${url.pathname}`),
      );
    },
  });
  const response = await worker.handle(
    new Request("https://worker.test", {
      method: "POST",
      headers: { authorization: "Bearer test-worker-token" },
    }),
  );
  const body = await response.json();
  assert(
    response.status === 200 && body.status === "conflicted",
    "invalid visit source did not enter its conflict transition",
  );
  const finish = calls.find((call) =>
    call.rpc === "finish_sheets_visitas_outbox_event"
  );
  assert(
    finish?.body.p_outcome === "conflicto",
    "visit lease was not finalized as a source conflict",
  );
  assert(
    finish.body.p_error_code === "VISIT_COORDINATOR_ID_INVALID",
    "visit conflict reason was lost",
  );
});

test("ambiguous visit write uses read-only reconciliation before quarantine", async () => {
  const operationId = "bd37d43f-b8d4-45cc-b76e-473f33a4c251";
  const calls: { rpc: string; body: Record<string, unknown> }[] = [];
  let projectionCount = 0;
  const readOnlyModes: boolean[] = [];
  const event = {
    operacion_id: operationId,
    coordinador_id: 19,
    entrada_ocurrio_en: "2026-12-01T13:00:00.000Z",
  };
  const claim = {
    operation_id: operationId,
    event_type: "entrada",
    payload: event,
    lease_token: "visit-lease-test",
    lease_expires_at: "2026-12-01T14:00:00.000Z",
  };
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
      SHEETS_WORKER_AUTH_TOKEN: "test-worker-token",
    }[name]),
    uuid: () => "owner-visit-test",
    connectExcel: () =>
      Promise.resolve({
        source: {
          driveId: "drive-test",
          itemId: "item-test",
          name: "synthetic.xlsx",
          mimeType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          webUrl: "https://example.invalid/book.xlsx",
        },
        graph: {} as never,
        excel: {} as never,
      }),
    projectAttendance: (
      _excel,
      _name,
      _role,
      _segments,
      _beforeWrite,
      options,
    ) => {
      projectionCount++;
      readOnlyModes.push(options?.readOnly === true);
      if (projectionCount === 1) {
        return Promise.reject(
          Object.assign(new Error("GRAPH_READBACK_TIMEOUT"), {
            writeMayHaveSucceeded: true,
          }),
        );
      }
      return Promise.resolve({
        projectionHash: "projection-visit",
        desiredHash: "desired-visit",
        previousHash: "previous-visit",
        cellHash: "cell-visit",
        sheetName: "2026",
        row: 10,
        address: "C10:E10",
        alreadyPresent: true,
        transferColor: undefined,
      });
    },
    fetcher: (input, init) => {
      const url = new URL(String(input));
      const endpoint = url.pathname.split("/").at(-1) ?? "";
      if (url.pathname.includes("/rpc/")) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        calls.push({ rpc: endpoint, body });
        if (endpoint === "claim_sheets_worker_global_lease") {
          return Promise.resolve(json([{ accepted: true }]));
        }
        if (
          endpoint === "list_sheets_outbox_candidates" ||
          endpoint === "list_sheets_novedad_outbox_candidates"
        ) return Promise.resolve(json([]));
        if (endpoint === "claim_sheets_visitas_outbox_candidate") {
          return Promise.resolve(json([claim]));
        }
        if (endpoint === "finish_sheets_visitas_outbox_event") {
          return Promise.resolve(json(true));
        }
        return Promise.resolve(json(null));
      }
      if (url.pathname.includes("/rest/v1/trabajadores")) {
        if (url.searchParams.has("identificacion")) {
          return Promise.resolve(json([{ id: "19" }]));
        }
        return Promise.resolve(json([{
          id: 19,
          identificacion: "TEST-COORD-19",
          nombre: "Coordinadora prueba",
          perfil: "Coordinador",
          estado: "Activo",
        }]));
      }
      if (url.pathname.includes("/rest/v1/registros_asistencia")) {
        return Promise.resolve(json([]));
      }
      if (url.pathname.includes("/rest/v1/visitas_tecnicas")) {
        return Promise.resolve(json([{
          id: 8901,
          proyecto: "VISITA PRUEBA",
          ocurrio_en: event.entrada_ocurrio_en,
          salida_ocurrio_en: null,
          idempotency_key: operationId,
          salida_operacion_id: null,
        }]));
      }
      if (url.pathname.includes("/rest/v1/sheets_visitas_outbox")) {
        return Promise.resolve(json([]));
      }
      return Promise.reject(
        new Error(`unexpected test request ${url.pathname}`),
      );
    },
  });
  const response = await worker.handle(
    new Request("https://worker.test", {
      method: "POST",
      headers: { authorization: "Bearer test-worker-token" },
    }),
  );
  const body = await response.json();
  assert(
    response.status === 200 && body.status === "completed",
    "reconciled visit did not complete",
  );
  assert(
    projectionCount === 2,
    "ambiguous visit did not perform exactly one read-only reinspection",
  );
  assert(
    !readOnlyModes[0] && readOnlyModes[1],
    "ambiguous visit reconciliation was allowed to write again",
  );
  const finish = calls.find((call) =>
    call.rpc === "finish_sheets_visitas_outbox_event"
  );
  assert(
    finish?.body.p_outcome === "sincronizado",
    "visit lease did not finish as synchronized after readback",
  );
  assert(
    !calls.some((call) => call.body.p_outcome === "cuarentena"),
    "confirmed visit write was incorrectly quarantined",
  );
});

test("worker execution history records start, no-events result, finish and count", async () => {
  const writes: { method: string; path: string; body: Record<string, unknown> }[] = [];
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
      MS_GRAPH_TEST_ONLY: "true",
    }[name]),
    uuid: () => "55555555-5555-4555-8555-555555555555",
    now: () => Date.parse("2026-12-07T15:00:00Z"),
    connectExcel: () => Promise.resolve({
      source: { driveId: "test", itemId: "test", name: "test.xlsx", mimeType: "xlsx", webUrl: "https://example.invalid" },
      graph: {} as never,
      excel: {} as never,
    }),
    fetcher: (input, init) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname.endsWith("/sheets_worker_runs")) {
        writes.push({ method: init?.method || "GET", path: url.pathname, body });
        return Promise.resolve(new Response(null, { status: init?.method === "POST" ? 201 : 204 }));
      }
      if (url.pathname.endsWith("/sheets_sync_control")) return Promise.resolve(json([]));
      if (url.pathname.endsWith("/rpc/claim_sheets_worker_global_lease")) return Promise.resolve(json([{ accepted: true }]));
      if (url.pathname.endsWith("/rpc/list_sheets_outbox_candidates") || url.pathname.endsWith("/rpc/list_sheets_novedad_outbox_candidates")) return Promise.resolve(json([]));
      if (url.pathname.endsWith("/rpc/claim_sheets_worker_global_lease") || url.pathname.endsWith("/rpc/release_sheets_worker_global_lease")) return Promise.resolve(json(true));
      return Promise.reject(new Error(`unexpected request ${url.pathname}`));
    },
  });
  const response = await worker.handle(new Request("https://worker.test", {
    method: "POST",
    headers: { authorization: "Bearer test-service-key", "content-type": "application/json" },
    body: JSON.stringify({ source: "cron" }),
  }));
  const result = await response.json();
  assert(result.status === "idle", "empty cycle result was not preserved");
  const start = writes.find((item) => item.method === "POST");
  const finish = writes.find((item) => item.method === "PATCH");
  assert(start?.body.status === "running", "run start was not recorded");
  assert(finish?.body.status === "no_events", "no-events result was not recorded");
  assert(finish?.body.processed_count === 0, "processed event count is inaccurate");
  assert(finish?.body.response_status === 200, "response status was not saved");
});

test("worker execution history closes connection failures as failed", async () => {
  const writes: { method: string; body: Record<string, unknown> }[] = [];
  const worker = createMicrosoftSheetsWorker({
    env: (name) => ({ SUPABASE_URL: "https://test.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "test-service-key" }[name]),
    uuid: () => "66666666-6666-4666-8666-666666666666",
    now: () => Date.parse("2026-12-07T15:05:00Z"),
    connectExcel: () => Promise.reject(new Error("offline")),
    fetcher: (input, init) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname.endsWith("/sheets_worker_runs")) {
        writes.push({ method: init?.method || "GET", body });
        return Promise.resolve(new Response(null, { status: init?.method === "POST" ? 201 : 204 }));
      }
      if (url.pathname.endsWith("/sheets_sync_control")) return Promise.resolve(json([]));
      return Promise.reject(new Error(`unexpected request ${url.pathname}`));
    },
  });
  const response = await worker.handle(new Request("https://worker.test", {
    method: "POST",
    headers: { authorization: "Bearer test-service-key", "content-type": "application/json" },
    body: JSON.stringify({ source: "cron" }),
  }));
  assert(response.status === 503, "connection failure status changed");
  const finish = writes.find((item) => item.method === "PATCH");
  assert(finish?.body.status === "failed", "connection failure left an open execution");
  assert(finish?.body.response_status === 503, "connection failure status was not saved");
});

if (import.meta.main) {
  for (const [name, fn] of cases) {
    await fn();
    console.log(`ok ${name}`);
  }
  console.log(`${cases.length} Microsoft worker tests passed`);
}
