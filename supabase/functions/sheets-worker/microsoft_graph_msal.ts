/** MSAL Authorization Code + PKCE and encrypted cache for the Excel Graph client. */
import {
  CryptoProvider,
  type ICachePlugin,
  type INetworkModule,
  type IPublicClientApplication,
  type NetworkRequestOptions,
  type NetworkResponse,
  PublicClientApplication,
  type TokenCacheContext,
} from "@azure/msal-node";

export interface MsalCacheStore {
  load(): Promise<string | null>;
  save(serializedCache: string): Promise<void>;
}

const MSAL_DEFAULT_OPTIONAL_CLAIMS = {
  id_token: {
    signin_state: { essential: false },
    login_hint: { essential: false },
    tenant_region_sub_scope: { essential: false },
  },
};

function isMsalDefaultOptionalClaims(value: string): boolean {
  try {
    const parsed = JSON.parse(value);
    return JSON.stringify(parsed) ===
      JSON.stringify(MSAL_DEFAULT_OPTIONAL_CLAIMS);
  } catch {
    return false;
  }
}

/** Remove only MSAL's optional default ID-token claims, rejected by this tenant. */
export function omitUnsupportedDefaultClaims(
  url: string,
  body?: string,
): { url: string; body?: string } {
  let cleanUrl = url;
  let cleanBody = body;
  try {
    const parsed = new URL(url);
    const claims = parsed.searchParams.get("claims");
    if (claims && isMsalDefaultOptionalClaims(claims)) {
      parsed.searchParams.delete("claims");
      cleanUrl = parsed.toString();
    }
  } catch {
    // MSAL normally supplies an absolute HTTPS URL; preserve invalid inputs so
    // the fetcher reports its original transport error.
  }
  if (cleanBody) {
    const fields = new URLSearchParams(cleanBody);
    const claims = fields.get("claims");
    if (claims && isMsalDefaultOptionalClaims(claims)) {
      fields.delete("claims");
      cleanBody = fields.toString();
    }
  }
  return {
    url: cleanUrl,
    ...(cleanBody === undefined ? {} : { body: cleanBody }),
  };
}

/** Process-only cache for a local interactive inspection; never writes Supabase. */
export class InMemoryMsalCacheStore implements MsalCacheStore {
  private value: string | null = null;

  load(): Promise<string | null> {
    return Promise.resolve(this.value);
  }

  save(serializedCache: string): Promise<void> {
    if (!serializedCache.trim()) throw new Error("MS_GRAPH_CACHE_EMPTY");
    this.value = serializedCache;
    return Promise.resolve();
  }
}

export interface SupabaseMsalCacheConfig {
  supabaseUrl: string;
  serviceRoleKey: string;
  encryptionKeyBase64Url: string;
  fetcher?: typeof fetch;
}

export interface MicrosoftGraphAuthConfig {
  tenantId: string;
  clientId: string;
  scopes?: string[];
}

export interface MicrosoftGraphEnvironment extends MicrosoftGraphAuthConfig {
  supabaseUrl: string;
  serviceRoleKey: string;
  encryptionKeyBase64Url: string;
  shareUrl: string;
}

export type EnvReader = (name: string) => string | undefined;

const CACHE_ID = "ms_graph_excel_v1";
const TABLE = "ms_graph_auth_cache";
const AAD = new TextEncoder().encode(
  "asistencia2:microsoft-graph:msal-cache:v1",
);

function required(env: EnvReader, name: string): string {
  const value = env(name)?.trim();
  if (!value) throw new Error(`MS_GRAPH_CONFIG_${name}_MISSING`);
  if (/[\r\n]/.test(value)) throw new Error(`MS_GRAPH_CONFIG_${name}_INVALID`);
  return value;
}

export function microsoftGraphOAuthConfigFrom(
  env: EnvReader,
): MicrosoftGraphAuthConfig {
  return {
    tenantId: required(env, "MS_GRAPH_TENANT_ID"),
    clientId: required(env, "MS_GRAPH_CLIENT_ID"),
    scopes: ["Files.ReadWrite", "offline_access"],
  };
}

export function microsoftGraphShareUrlFrom(env: EnvReader): string {
  const shareUrl = required(env, "MS_GRAPH_SHARE_URL");
  const share = new URL(shareUrl);
  if (
    share.protocol !== "https:" ||
    share.hostname.toLowerCase() !== "industrias2rr-my.sharepoint.com"
  ) {
    throw new Error("MS_GRAPH_CONFIG_SHARE_URL_INVALID");
  }
  return shareUrl;
}

export function supabaseMsalCacheConfigFrom(
  env: EnvReader,
): SupabaseMsalCacheConfig {
  const url = new URL(required(env, "SUPABASE_URL"));
  if (url.protocol !== "https:" && url.hostname !== "localhost") {
    throw new Error("MS_GRAPH_CONFIG_SUPABASE_URL_INVALID");
  }
  return {
    supabaseUrl: url.origin,
    serviceRoleKey: required(env, "SUPABASE_SERVICE_ROLE_KEY"),
    encryptionKeyBase64Url: required(env, "MS_GRAPH_TOKEN_ENCRYPTION_KEY"),
  };
}

export function microsoftGraphEnvironmentFrom(
  env: EnvReader,
): MicrosoftGraphEnvironment {
  const supabaseUrl = new URL(required(env, "SUPABASE_URL"));
  if (
    supabaseUrl.protocol !== "https:" && supabaseUrl.hostname !== "localhost"
  ) {
    throw new Error("MS_GRAPH_CONFIG_SUPABASE_URL_INVALID");
  }
  const shareUrl = microsoftGraphShareUrlFrom(env);
  return {
    tenantId: required(env, "MS_GRAPH_TENANT_ID"),
    clientId: required(env, "MS_GRAPH_CLIENT_ID"),
    supabaseUrl: supabaseUrl.origin,
    serviceRoleKey: required(env, "SUPABASE_SERVICE_ROLE_KEY"),
    encryptionKeyBase64Url: required(env, "MS_GRAPH_TOKEN_ENCRYPTION_KEY"),
    shareUrl,
    scopes: ["Files.ReadWrite", "offline_access"],
  };
}

function decodeB64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error("MS_GRAPH_ENCRYPTION_KEY_INVALID");
  }
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  let raw: string;
  try {
    raw = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  } catch {
    throw new Error("MS_GRAPH_ENCRYPTION_KEY_INVALID");
  }
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

function encodeB64Url(bytes: Uint8Array): string {
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/=+$/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

export class SupabaseEncryptedMsalCacheStore implements MsalCacheStore {
  private readonly key: Promise<CryptoKey>;
  private readonly endpoint: string;
  private readonly fetcher: typeof fetch;

  constructor(private readonly config: SupabaseMsalCacheConfig) {
    const url = new URL(config.supabaseUrl);
    if (url.protocol !== "https:" && url.hostname !== "localhost") {
      throw new Error("MS_GRAPH_SUPABASE_URL_INVALID");
    }
    if (!config.serviceRoleKey.trim()) {
      throw new Error("MS_GRAPH_SUPABASE_SERVICE_KEY_MISSING");
    }
    if (decodeB64Url(config.encryptionKeyBase64Url).byteLength !== 32) {
      throw new Error("MS_GRAPH_ENCRYPTION_KEY_INVALID");
    }
    this.endpoint = new URL(`/rest/v1/${TABLE}`, url.origin).toString();
    this.fetcher = config.fetcher ?? fetch;
    const rawKey = decodeB64Url(config.encryptionKeyBase64Url);
    this.key = crypto.subtle.importKey(
      "raw",
      rawKey.slice().buffer as ArrayBuffer,
      { name: "AES-GCM" },
      false,
      ["encrypt", "decrypt"],
    );
  }

  private headers(values: HeadersInit = {}): Headers {
    const headers = new Headers(values);
    headers.set("apikey", this.config.serviceRoleKey);
    headers.set("Authorization", `Bearer ${this.config.serviceRoleKey}`);
    headers.set("Accept", "application/json");
    return headers;
  }

  async load(): Promise<string | null> {
    const url = new URL(this.endpoint);
    url.searchParams.set("select", "encrypted_cache");
    url.searchParams.set("cache_id", `eq.${CACHE_ID}`);
    const response = await this.fetcher(url, {
      method: "GET",
      redirect: "error",
      headers: this.headers(),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      throw new Error(`MS_GRAPH_CACHE_READ_HTTP_${response.status}`);
    }
    const rows: unknown = await response.json().catch(() => null);
    if (!Array.isArray(rows) || rows.length > 1) {
      throw new Error("MS_GRAPH_CACHE_RESPONSE_INVALID");
    }
    if (!rows.length) return null;
    const envelope = (rows[0] as Record<string, unknown>).encrypted_cache;
    if (typeof envelope !== "string") {
      throw new Error("MS_GRAPH_CACHE_RESPONSE_INVALID");
    }
    return await this.decrypt(envelope);
  }

  async save(serializedCache: string): Promise<void> {
    if (!serializedCache.trim()) throw new Error("MS_GRAPH_CACHE_EMPTY");
    const encryptedCache = await this.encrypt(serializedCache);
    const url = new URL(this.endpoint);
    url.searchParams.set("on_conflict", "cache_id");
    const response = await this.fetcher(url, {
      method: "POST",
      redirect: "error",
      headers: this.headers({
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      }),
      body: JSON.stringify({
        cache_id: CACHE_ID,
        encrypted_cache: encryptedCache,
        updated_at: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      throw new Error(`MS_GRAPH_CACHE_WRITE_HTTP_${response.status}`);
    }
  }

  private async encrypt(value: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = new TextEncoder().encode(value);
    const data = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: iv.buffer as ArrayBuffer,
        additionalData: AAD.buffer as ArrayBuffer,
        tagLength: 128,
      },
      await this.key,
      plain.buffer as ArrayBuffer,
    );
    return `v1.${encodeB64Url(iv)}.${encodeB64Url(new Uint8Array(data))}`;
  }

  private async decrypt(value: string): Promise<string> {
    const [version, ivText, dataText, extra] = value.split(".");
    if (version !== "v1" || !ivText || !dataText || extra !== undefined) {
      throw new Error("MS_GRAPH_CACHE_ENVELOPE_INVALID");
    }
    const iv = decodeB64Url(ivText);
    const data = decodeB64Url(dataText);
    if (iv.byteLength !== 12) {
      throw new Error("MS_GRAPH_CACHE_ENVELOPE_INVALID");
    }
    try {
      const clear = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: iv.buffer as ArrayBuffer,
          additionalData: AAD.buffer as ArrayBuffer,
          tagLength: 128,
        },
        await this.key,
        data.buffer as ArrayBuffer,
      );
      return new TextDecoder("utf-8", { fatal: true }).decode(clear);
    } catch {
      throw new Error("MS_GRAPH_CACHE_DECRYPT_FAILED");
    }
  }
}

export function createMsalCachePlugin(store: MsalCacheStore): ICachePlugin {
  return {
    beforeCacheAccess: async (context: TokenCacheContext) => {
      const saved = await store.load();
      if (saved) context.tokenCache.deserialize(saved);
    },
    afterCacheAccess: async (context: TokenCacheContext) => {
      if (context.cacheHasChanged) {
        await store.save(context.tokenCache.serialize());
      }
    },
  };
}

/** Deno-native transport for MSAL, including Edge Function runtimes. */
export function createDenoFetchNetworkModule(
  fetcher: typeof fetch = fetch,
): INetworkModule {
  const send = async <T>(
    method: "GET" | "POST",
    url: string,
    options: NetworkRequestOptions = {},
  ): Promise<NetworkResponse<T>> => {
    const safeRequest = omitUnsupportedDefaultClaims(url, options.body);
    const headers = new Headers(options.headers ?? {});
    const response = await fetcher(safeRequest.url, {
      method,
      headers,
      ...(method === "POST" && safeRequest.body !== undefined
        ? { body: safeRequest.body }
        : {}),
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    const text = await response.text();
    let body: unknown = text;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        // Preserve non-JSON response text for MSAL's normal error handling.
      }
    }
    if (!response.ok) {
      const parsed = typeof body === "object" && body !== null
        ? body as Record<string, unknown>
        : {};
      const code = typeof parsed.error === "string" ? parsed.error : "unknown";
      if (code !== "authorization_pending" && code !== "slow_down") {
        const description = typeof parsed.error_description === "string"
          ? parsed.error_description.replace(/[\r\n]+/g, " ").slice(0, 200)
          : "";
        console.error(
          `MSAL HTTP ${response.status} ${new URL(url).pathname}: ${code}${
            description ? ` — ${description}` : ""
          }`,
        );
      }
    }
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      body: body as T,
    };
  };
  return {
    sendGetRequestAsync: <T>(
      url: string,
      options?: NetworkRequestOptions,
    ) => send<T>("GET", url, options),
    sendPostRequestAsync: <T>(
      url: string,
      options?: NetworkRequestOptions,
    ) => send<T>("POST", url, options),
  };
}

export function createMsalPublicClient(
  config: MicrosoftGraphAuthConfig,
  store: MsalCacheStore,
  networkClient: INetworkModule = createDenoFetchNetworkModule(),
): IPublicClientApplication {
  const tenantId = config.tenantId.trim();
  const clientId = config.clientId.trim();
  if (!tenantId || !clientId || /[\r\n]/.test(tenantId + clientId)) {
    throw new Error("MS_GRAPH_OAUTH_CONFIG_INVALID");
  }
  return new PublicClientApplication({
    auth: {
      clientId,
      authority: `https://login.microsoftonline.com/${
        encodeURIComponent(tenantId)
      }`,
    },
    cache: { cachePlugin: createMsalCachePlugin(store) },
    system: {
      networkClient,
      loggerOptions: {
        piiLoggingEnabled: false,
        loggerCallback: () => undefined,
      },
    },
  });
}

export class MsalDelegatedTokenProvider {
  private readonly pending = new Map<string, Promise<string>>();
  private readonly tokenByScope = new Map<
    string,
    { token: string; expiresAt: number }
  >();
  private cacheHydration: Promise<void> | null = null;
  private readonly app: IPublicClientApplication;

  constructor(
    private readonly config: MicrosoftGraphAuthConfig,
    private readonly store: MsalCacheStore,
    app?: IPublicClientApplication,
  ) {
    this.app = app ?? createMsalPublicClient(config, store);
  }

  async getAccessToken(): Promise<string> {
    return await this.getAccessTokenForScopes(
      this.config.scopes ?? ["Files.ReadWrite", "offline_access"],
    );
  }

  /** Acquire a silent delegated token for an explicitly configured resource
   * while reusing the same encrypted MSAL cache. */
  async getAccessTokenForScopes(scopes: string[]): Promise<string> {
    const normalizedScopes = [...new Set(scopes.map((scope) => scope.trim()))]
      .sort();
    if (!normalizedScopes.length || normalizedScopes.some((scope) =>
      !scope || /[\r\n]/.test(scope)
    )) throw new Error("MS_GRAPH_SCOPE_REQUEST_INVALID");
    const key = normalizedScopes.join(" ");
    const cached = this.tokenByScope.get(key);
    if (cached && cached.expiresAt - Date.now() > 120000) {
      return cached.token;
    }
    const ongoing = this.pending.get(key);
    if (ongoing) return await ongoing;
    const request = this.acquireSilently(normalizedScopes, key).finally(() => {
      this.pending.delete(key);
    });
    this.pending.set(key, request);
    return await request;
  }

  private async acquireSilently(scopes: string[], key: string): Promise<string> {
    if (!this.cacheHydration) {
      this.cacheHydration = (async () => {
        const saved = await this.store.load();
        if (saved) this.app.getTokenCache().deserialize(saved);
      })();
    }
    await this.cacheHydration;
    const accounts = await this.app.getTokenCache().getAllAccounts();
    if (!accounts.length) throw new Error("MS_GRAPH_REAUTH_REQUIRED");
    if (accounts.length !== 1) {
      throw new Error("MS_GRAPH_ACCOUNT_CACHE_AMBIGUOUS");
    }
    const result = await this.app.acquireTokenSilent({
      account: accounts[0],
      scopes,
    });
    if (!result?.accessToken) throw new Error("MS_GRAPH_REAUTH_REQUIRED");
    this.tokenByScope.set(key, {
      token: result.accessToken,
      expiresAt: result.expiresOn?.getTime() ?? 0,
    });
    return result.accessToken;
  }
}

export interface MsalAuthorizationCodeTransaction {
  app: IPublicClientApplication;
  redirectUri: string;
  state: string;
  nonce: string;
  codeVerifier: string;
  authorizationUrl: string;
}

export async function beginMsalAuthorizationCodeFlow(
  config: MicrosoftGraphAuthConfig,
  store: MsalCacheStore,
  redirectUri: string,
  createClient: (
    config: MicrosoftGraphAuthConfig,
    store: MsalCacheStore,
    networkClient?: INetworkModule,
  ) => IPublicClientApplication = createMsalPublicClient,
  cryptoProvider: CryptoProvider = new CryptoProvider(),
): Promise<MsalAuthorizationCodeTransaction> {
  const redirect = new URL(redirectUri);
  if (
    redirect.protocol !== "http:" || redirect.hostname !== "localhost" ||
    redirect.pathname !== "/" || redirect.search || redirect.hash
  ) {
    throw new Error("MS_GRAPH_REDIRECT_URI_INVALID");
  }
  const app = createClient(config, store, createDenoFetchNetworkModule());
  const pkce = await cryptoProvider.generatePkceCodes();
  const state = cryptoProvider.createNewGuid();
  const nonce = cryptoProvider.createNewGuid();
  const authorizationUrl = await app.getAuthCodeUrl({
    scopes: config.scopes ?? ["Files.ReadWrite", "offline_access"],
    redirectUri: redirect.toString().replace(/\/$/, ""),
    codeChallenge: pkce.challenge,
    codeChallengeMethod: "S256",
    state,
    nonce,
    prompt: "select_account",
  });
  const cleanAuthorizationUrl = omitUnsupportedDefaultClaims(authorizationUrl)
    .url;
  return {
    app,
    redirectUri: redirect.toString().replace(/\/$/, ""),
    state,
    nonce,
    codeVerifier: pkce.verifier,
    authorizationUrl: cleanAuthorizationUrl,
  };
}

/** Exchange the callback code exactly once and keep its tokens in the MSAL cache. */
export async function completeMsalAuthorizationCodeFlow(
  transaction: MsalAuthorizationCodeTransaction,
  authorizationCode: string,
  returnedState: string,
  scopes: string[] = ["Files.ReadWrite", "offline_access"],
): Promise<void> {
  if (!authorizationCode.trim()) {
    throw new Error("MS_GRAPH_AUTHORIZATION_CODE_MISSING");
  }
  if (returnedState !== transaction.state) {
    throw new Error("MS_GRAPH_AUTHORIZATION_STATE_MISMATCH");
  }
  const result = await transaction.app.acquireTokenByCode({
    code: authorizationCode,
    codeVerifier: transaction.codeVerifier,
    redirectUri: transaction.redirectUri,
    scopes,
    state: transaction.state,
    nonce: transaction.nonce,
  });
  if (!result?.accessToken || !result.account) {
    throw new Error("MS_GRAPH_AUTHORIZATION_CODE_EXCHANGE_FAILED");
  }
}
