import {
  beginMsalAuthorizationCodeFlow,
  completeMsalAuthorizationCodeFlow,
  createDenoFetchNetworkModule,
  createMsalCachePlugin,
  createMsalPublicClient,
  InMemoryMsalCacheStore,
  microsoftGraphEnvironmentFrom,
  microsoftGraphOAuthConfigFrom,
  type MsalCacheStore,
  MsalDelegatedTokenProvider,
  omitUnsupportedDefaultClaims,
  SupabaseEncryptedMsalCacheStore,
} from "./microsoft_graph_msal.ts";
import type { TokenCacheContext } from "@azure/msal-node";

type TestFn = () => void | Promise<void>;
const tests: [string, TestFn][] = [];
function test(name: string, fn: TestFn): void {
  tests.push([name, fn]);
  if (!import.meta.main) Deno.test(name, fn);
}
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
function b64url(bytes: Uint8Array): string {
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/=+$/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
const encryptionKey = b64url(Uint8Array.from({ length: 32 }, (_, i) => i + 1));

test("interactive inspection cache remains process-local", async () => {
  const cache = new InMemoryMsalCacheStore();
  assert(await cache.load() === null, "memory cache was not initially empty");
  await cache.save("serialized-test-cache");
  assert(
    await cache.load() === "serialized-test-cache",
    "memory cache did not retain the serialized cache",
  );
});

test("MSAL Deno transport preserves authorization responses", async () => {
  let sentBody = "";
  const defaultClaims = JSON.stringify({
    id_token: {
      signin_state: { essential: false },
      login_hint: { essential: false },
      tenant_region_sub_scope: { essential: false },
    },
  });
  const transport = createDenoFetchNetworkModule(async (_url, init) => {
    assert(init?.method === "POST", "MSAL transport did not preserve method");
    sentBody = String(init?.body ?? "");
    return await Promise.resolve(
      new Response(JSON.stringify({ user_code: "SYNTHETIC-CODE" }), {
        status: 200,
        headers: { "Content-Type": "application/json", "x-test": "ok" },
      }),
    );
  });
  const response = await transport.sendPostRequestAsync<{
    user_code: string;
  }>("https://login.microsoftonline.com/test/oauth2/v2.0/authorize", {
    body: new URLSearchParams({ synthetic: "request", claims: defaultClaims })
      .toString(),
  });
  assert(response.status === 200, "transport lost HTTP status");
  assert(
    response.body.user_code === "SYNTHETIC-CODE",
    "transport lost JSON body",
  );
  assert(response.headers["x-test"] === "ok", "transport lost headers");
  assert(sentBody.includes("synthetic=request"), "transport lost form data");
  assert(!sentBody.includes("claims="), "unsupported default claims were sent");
});

test("MSAL transport omits only the rejected optional ID-token claims", () => {
  const defaults = JSON.stringify({
    id_token: {
      signin_state: { essential: false },
      login_hint: { essential: false },
      tenant_region_sub_scope: { essential: false },
    },
  });
  const authorizationUrl = new URL(
    "https://login.microsoftonline.com/authorize",
  );
  authorizationUrl.searchParams.set("claims", defaults);
  const cleaned = omitUnsupportedDefaultClaims(authorizationUrl.toString());
  assert(
    !new URL(cleaned.url).searchParams.has("claims"),
    "unsupported default claims remained in the authorization URL",
  );
  const challenge = JSON.stringify({
    access_token: { acrs: { essential: true, values: ["c1"] } },
  });
  const preserved = omitUnsupportedDefaultClaims(
    "https://login.microsoftonline.com/token",
    new URLSearchParams({ grant_type: "authorization_code", claims: challenge })
      .toString(),
  );
  const fields = new URLSearchParams(preserved.body);
  assert(
    fields.get("claims") === challenge,
    "server claims challenge was stripped",
  );
});

test("OAuth settings require explicit tenant and client IDs", () => {
  let errorCode = "";
  try {
    microsoftGraphOAuthConfigFrom(() => undefined);
  } catch (error) {
    errorCode = String((error as Error).message);
  }
  assert(
    errorCode === "MS_GRAPH_CONFIG_MS_GRAPH_TENANT_ID_MISSING",
    "missing tenant was not rejected",
  );
  const env: Record<string, string> = {
    MS_GRAPH_TENANT_ID: "tenant-test",
    MS_GRAPH_CLIENT_ID: "client-test",
  };
  const config = microsoftGraphOAuthConfigFrom((key) => env[key]);
  assert(
    config.tenantId === "tenant-test" && config.clientId === "client-test",
    "explicit IDs were not read",
  );
  assert(
    config.scopes?.includes("Files.ReadWrite") &&
      config.scopes.includes("offline_access"),
    "required delegated scopes missing",
  );
});

test("environment rejects unapproved SharePoint host and retains the source link", () => {
  const env: Record<string, string> = {
    SUPABASE_URL: "https://unit-test.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-role",
    MS_GRAPH_TOKEN_ENCRYPTION_KEY: encryptionKey,
    MS_GRAPH_TENANT_ID: "tenant-test",
    MS_GRAPH_CLIENT_ID: "client-test",
    MS_GRAPH_SHARE_URL: "https://industrias2rr-my.sharepoint.com/book.xlsx",
  };
  const parsed = microsoftGraphEnvironmentFrom((key) => env[key]);
  assert(
    parsed.shareUrl === env.MS_GRAPH_SHARE_URL,
    "source SharePoint link was not retained",
  );
  env.MS_GRAPH_SHARE_URL = "https://not-sharepoint.example/book.xlsx";
  let rejected = false;
  try {
    microsoftGraphEnvironmentFrom((key) => env[key]);
  } catch {
    rejected = true;
  }
  assert(rejected, "untrusted SharePoint host was accepted");
});

test("encrypted MSAL cache round-trips through isolated Supabase REST table", async () => {
  let row: { cache_id: string; encrypted_cache: string } | null = null;
  const requests: Request[] = [];
  const fetcher = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const request = new Request(input, init);
    requests.push(request);
    if (request.method === "GET") {
      return new Response(
        JSON.stringify(row ? [{ encrypted_cache: row.encrypted_cache }] : []),
        { status: 200 },
      );
    }
    row = await request.json() as { cache_id: string; encrypted_cache: string };
    return new Response(null, { status: 204 });
  };
  const store = new SupabaseEncryptedMsalCacheStore({
    supabaseUrl: "https://unit-test.supabase.co",
    serviceRoleKey: "test-service-role",
    encryptionKeyBase64Url: encryptionKey,
    fetcher,
  });
  const serialized = JSON.stringify({ RefreshToken: "synthetic-secret-token" });
  await store.save(serialized);
  const written = row as { cache_id: string; encrypted_cache: string } | null;
  assert(written !== null, "cache was not written");
  assert(
    !JSON.stringify(written).includes("synthetic-secret-token"),
    "plaintext cache reached Supabase",
  );
  assert(
    written.encrypted_cache.startsWith("v1."),
    "versioned encryption envelope missing",
  );
  assert(
    await store.load() === serialized,
    "encrypted cache did not decrypt correctly",
  );
  const firstEnvelope = written.encrypted_cache;
  await store.save(serialized);
  const savedAgain = row as
    | { cache_id: string; encrypted_cache: string }
    | null;
  assert(
    savedAgain !== null && savedAgain.encrypted_cache !== firstEnvelope,
    "AES-GCM IV was reused for identical plaintext",
  );
  assert(
    await store.load() === serialized,
    "second encrypted cache did not round-trip",
  );
  assert(
    requests.every((request) =>
      request.headers.get("Authorization") === "Bearer test-service-role"
    ),
    "service authorization header missing",
  );
  assert(
    requests[0].url.includes("/rest/v1/ms_graph_auth_cache"),
    "cache table path was not isolated",
  );
});

test("modified cache ciphertext is rejected by AES-GCM authentication", async () => {
  let encrypted = "";
  const store = new SupabaseEncryptedMsalCacheStore({
    supabaseUrl: "https://unit-test.supabase.co",
    serviceRoleKey: "test-service-role",
    encryptionKeyBase64Url: encryptionKey,
    fetcher: async (_input, init) => {
      if (init?.method === "GET") {
        return new Response(JSON.stringify([{ encrypted_cache: encrypted }]), {
          status: 200,
        });
      }
      encrypted = (await new Request("https://unit.test", init).json() as {
        encrypted_cache: string;
      }).encrypted_cache;
      return new Response(null, { status: 204 });
    },
  });
  await store.save("cache-fixture");
  const [version, iv, data] = encrypted.split(".");
  const base64 = data.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = Uint8Array.from(
    atob(base64 + "=".repeat((4 - base64.length % 4) % 4)),
    (c) => c.charCodeAt(0),
  );
  bytes[0] ^= 1;
  encrypted = `${version}.${iv}.${b64url(bytes)}`;
  let rejected = false;
  try {
    await store.load();
  } catch (error) {
    rejected =
      String((error as Error).message) === "MS_GRAPH_CACHE_DECRYPT_FAILED";
  }
  assert(rejected, "tampered ciphertext was accepted");
});

test("MSAL cache plugin hydrates then durably saves changed cache state", async () => {
  let saved = "original-cache";
  const store: MsalCacheStore = {
    load: () => Promise.resolve(saved),
    save: (value) => {
      saved = value;
      return Promise.resolve();
    },
  };
  let hydrated = "";
  const context = {
    cacheHasChanged: true,
    tokenCache: {
      deserialize: (value: string) => {
        hydrated = value;
      },
      serialize: () => "rotated-cache",
    },
  } as unknown as TokenCacheContext;
  const plugin = createMsalCachePlugin(store);
  await plugin.beforeCacheAccess(context);
  assert(hydrated === "original-cache", "saved cache was not loaded");
  await plugin.afterCacheAccess(context);
  assert(saved === "rotated-cache", "MSAL cache rotation was not saved");
  const unchangedContext = {
    cacheHasChanged: false,
    tokenCache: context.tokenCache,
  } as typeof context;
  await plugin.afterCacheAccess(unchangedContext);
  assert(saved === "rotated-cache", "unchanged cache triggered a write");
});

test("MSAL public client is configured without a client secret", () => {
  const client = createMsalPublicClient({
    tenantId: "tenant-test",
    clientId: "client-test",
  }, {
    load: () => Promise.resolve(null),
    save: () => Promise.resolve(),
  });
  assert(
    typeof client.acquireTokenByCode === "function",
    "MSAL authorization-code flow was not loaded",
  );
  assert(
    typeof client.acquireTokenSilent === "function",
    "MSAL silent renewal was not loaded",
  );
});

test("delegated provider always asks MSAL for a silent token and reuses the live access token", async () => {
  let accountLookups = 0;
  let silentCalls = 0;
  let hydrated = "";
  const cache = {
    deserialize: (value: string) => {
      hydrated = value;
    },
    getAllAccounts: () => {
      accountLookups++;
      return Promise.resolve([{
        homeAccountId: "account-test",
        environment: "login.microsoftonline.com",
        tenantId: "tenant-test",
        username: "fixture@example.test",
        localAccountId: "local-test",
        name: "Fixture",
      }]);
    },
  };
  const app = {
    getTokenCache: () => cache,
    acquireTokenSilent: () => {
      silentCalls++;
      return Promise.resolve({
        accessToken: "fake-access-token",
        expiresOn: new Date(Date.now() + 3600000),
      });
    },
  };
  const store: MsalCacheStore = {
    load: () => Promise.resolve("serialized-msal-cache"),
    save: () => Promise.resolve(),
  };
  const provider = new MsalDelegatedTokenProvider(
    { tenantId: "tenant-test", clientId: "client-test" },
    store,
    app as never,
  );
  assert(
    await provider.getAccessToken() === "fake-access-token",
    "MSAL access token was not returned",
  );
  assert(
    await provider.getAccessToken() === "fake-access-token",
    "valid access token was not reused",
  );
  assert(
    hydrated === "serialized-msal-cache",
    "persistent MSAL cache was not hydrated",
  );
  assert(
    accountLookups === 1 && silentCalls === 1,
    "MSAL silent acquisition was not serialized/cached",
  );
});

test("delegated provider asks for interactive reauthorization when the cache has no account", async () => {
  const app = {
    getTokenCache: () => ({
      deserialize: () => undefined,
      getAllAccounts: () => Promise.resolve([]),
    }),
    acquireTokenSilent: () =>
      Promise.reject(new Error("must not acquire without an account")),
  };
  const provider = new MsalDelegatedTokenProvider(
    { tenantId: "tenant-test", clientId: "client-test" },
    { load: () => Promise.resolve(null), save: () => Promise.resolve() },
    app as never,
  );
  let code = "";
  try {
    await provider.getAccessToken();
  } catch (error) {
    code = String((error as Error).message);
  }
  assert(
    code === "MS_GRAPH_REAUTH_REQUIRED",
    "missing account did not require interactive reauthorization",
  );
});

test("delegated provider refuses to guess when multiple accounts exist in the cache", async () => {
  const app = {
    getTokenCache: () => ({
      deserialize: () => undefined,
      getAllAccounts: () =>
        Promise.resolve([{ homeAccountId: "a" }, { homeAccountId: "b" }]),
    }),
    acquireTokenSilent: () =>
      Promise.reject(new Error("must not choose an account")),
  };
  const provider = new MsalDelegatedTokenProvider(
    { tenantId: "tenant-test", clientId: "client-test" },
    {
      load: () => Promise.resolve("multi-account-cache"),
      save: () => Promise.resolve(),
    },
    app as never,
  );
  let code = "";
  try {
    await provider.getAccessToken();
  } catch (error) {
    code = String((error as Error).message);
  }
  assert(
    code === "MS_GRAPH_ACCOUNT_CACHE_AMBIGUOUS",
    "provider guessed between cached accounts",
  );
});

test("MSAL authorization URL uses PKCE, state, nonce, and delegated scope", async () => {
  const authRequests: Record<string, unknown>[] = [];
  const exchangeRequests: Record<string, unknown>[] = [];
  const fakeApp = {
    getAuthCodeUrl: (request: Record<string, unknown>) => {
      authRequests.push(request);
      const url = new URL("https://login.microsoftonline.com/authorize");
      url.searchParams.set(
        "claims",
        JSON.stringify({
          id_token: {
            signin_state: { essential: false },
            login_hint: { essential: false },
            tenant_region_sub_scope: { essential: false },
          },
        }),
      );
      return Promise.resolve(url.toString());
    },
    acquireTokenByCode: (request: Record<string, unknown>) => {
      exchangeRequests.push(request);
      return Promise.resolve({
        accessToken: "must-not-be-printed",
        account: { username: "fixture" },
      });
    },
  };
  const transaction = await beginMsalAuthorizationCodeFlow(
    { tenantId: "tenant-test", clientId: "client-test" },
    { load: () => Promise.resolve(null), save: () => Promise.resolve() },
    "http://localhost:42317",
    () => fakeApp as never,
    {
      generatePkceCodes: () =>
        Promise.resolve({
          verifier: "private-verifier",
          challenge: "public-challenge",
        }),
      createNewGuid: (() => {
        let next = 0;
        return () => `test-guid-${++next}`;
      })(),
    } as never,
  );
  assert(
    transaction.authorizationUrl ===
      "https://login.microsoftonline.com/authorize",
    "authorization URL was not produced",
  );
  const authRequest = authRequests[0];
  assert(authRequest, "MSAL did not receive an authorization request");
  assert(
    authRequest.codeChallenge === "public-challenge" &&
      authRequest.codeChallengeMethod === "S256",
    "PKCE challenge was not configured",
  );
  assert(
    Array.isArray(authRequest.scopes) &&
      authRequest.scopes.includes("Files.ReadWrite"),
    "Graph delegated write scope was not requested",
  );
  assert(
    authRequest.state === transaction.state &&
      authRequest.nonce === transaction.nonce,
    "state or nonce were not included in the authorization request",
  );
  let mismatchRejected = false;
  try {
    await completeMsalAuthorizationCodeFlow(
      transaction,
      "synthetic-code",
      "wrong-state",
    );
  } catch (error) {
    mismatchRejected = String((error as Error).message) ===
      "MS_GRAPH_AUTHORIZATION_STATE_MISMATCH";
  }
  assert(
    mismatchRejected && exchangeRequests.length === 0,
    "state mismatch reached token exchange",
  );
  await completeMsalAuthorizationCodeFlow(
    transaction,
    "synthetic-code",
    transaction.state,
  );
  const exchangeRequest = exchangeRequests[0];
  assert(exchangeRequest, "MSAL did not receive the authorization code");
  assert(
    exchangeRequest.codeVerifier === "private-verifier" &&
      exchangeRequest.code === "synthetic-code" &&
      exchangeRequest.redirectUri === "http://localhost:42317",
    "authorization-code exchange omitted PKCE verifier or callback values",
  );
  assert(
    !JSON.stringify({ authRequest, exchangeRequest }).includes(
      "must-not-be-printed",
    ),
    "token appeared in request diagnostics",
  );
});

test("cache rejects a weak key before any request is sent", () => {
  let rejected = false;
  try {
    new SupabaseEncryptedMsalCacheStore({
      supabaseUrl: "https://unit-test.supabase.co",
      serviceRoleKey: "test-service-role",
      encryptionKeyBase64Url: b64url(new Uint8Array(31)),
      fetcher: () => {
        throw new Error("unexpected network call");
      },
    });
  } catch (error) {
    rejected =
      String((error as Error).message) === "MS_GRAPH_ENCRYPTION_KEY_INVALID";
  }
  assert(rejected, "31-byte encryption key was accepted");
});

if (import.meta.main) {
  for (const [name, fn] of tests) {
    await fn();
    console.log(`ok ${name}`);
  }
  console.log(
    `${tests.length} MSAL/cache tests passed (standalone Windows fallback)`,
  );
}
