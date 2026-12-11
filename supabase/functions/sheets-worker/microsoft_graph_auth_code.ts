import {
  beginMsalAuthorizationCodeFlow,
  completeMsalAuthorizationCodeFlow,
  type MicrosoftGraphAuthConfig,
  type MsalCacheStore,
} from "./microsoft_graph_msal.ts";

export interface LoopbackAuthorizationOptions {
  config: MicrosoftGraphAuthConfig;
  cache: MsalCacheStore;
  onAuthorizationUrl: (url: string) => void;
  timeoutMs?: number;
  openBrowser?: (url: string) => Promise<void>;
}

interface AuthorizationCallback {
  code: string;
  state: string;
}

function callbackPage(message: string, status: number): Response {
  const html =
    `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Asistencia 2.0</title><body><p>${message}</p><p>Ya puedes cerrar esta pestaña.</p></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Pragma": "no-cache",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function openWindowsDefaultBrowser(url: string): Promise<void> {
  if (Deno.build.os !== "windows") {
    throw new Error("MS_GRAPH_WINDOWS_BROWSER_UNAVAILABLE");
  }
  const child = new Deno.Command("explorer.exe", {
    args: [url],
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  const result = await child.status;
  if (!result.success) throw new Error("MS_GRAPH_WINDOWS_BROWSER_OPEN_FAILED");
}

/** Local system-browser OAuth code flow with PKCE and state validation. */
export async function authorizeMsalWithLocalhostPkce(
  options: LoopbackAuthorizationOptions,
): Promise<void> {
  let expectedState = "";
  let callbackSettled = false;
  let resolveCallback!: (value: AuthorizationCallback) => void;
  let rejectCallback!: (reason: Error) => void;
  const callbackResult = new Promise<AuthorizationCallback>(
    (resolve, reject) => {
      resolveCallback = resolve;
      rejectCallback = reject;
    },
  );

  const server = Deno.serve(
    { hostname: "localhost", port: 0, onListen: () => undefined },
    (request) => {
      const requestUrl = new URL(request.url);
      if (request.method !== "GET" || requestUrl.pathname !== "/") {
        return Promise.resolve(callbackPage("Ruta no válida.", 404));
      }
      if (
        !requestUrl.searchParams.has("code") &&
        !requestUrl.searchParams.has("state") &&
        !requestUrl.searchParams.has("error")
      ) {
        return Promise.resolve(
          callbackPage(
            "Completa el inicio en Microsoft para volver aquí.",
            200,
          ),
        );
      }

      const returnedState = requestUrl.searchParams.get("state") ?? "";
      if (!expectedState || returnedState !== expectedState) {
        if (!callbackSettled) {
          callbackSettled = true;
          rejectCallback(new Error("MS_GRAPH_AUTHORIZATION_STATE_MISMATCH"));
        }
        return Promise.resolve(
          callbackPage(
            "No se pudo validar la respuesta de autenticación.",
            400,
          ),
        );
      }

      const oauthError = requestUrl.searchParams.get("error");
      if (oauthError) {
        if (!callbackSettled) {
          callbackSettled = true;
          const safeError = /^[A-Za-z0-9_.-]{1,80}$/.test(oauthError)
            ? oauthError
            : "unknown";
          rejectCallback(
            new Error(`MS_GRAPH_AUTHORIZATION_DENIED:${safeError}`),
          );
        }
        return Promise.resolve(
          callbackPage("Microsoft no completó la autorización.", 400),
        );
      }

      const code = requestUrl.searchParams.get("code") ?? "";
      if (!code || callbackSettled) {
        return Promise.resolve(callbackPage("Respuesta no válida.", 400));
      }
      callbackSettled = true;
      resolveCallback({ code, state: returnedState });
      return Promise.resolve(
        callbackPage(
          "Respuesta recibida. Finalizando la conexión segura.",
          200,
        ),
      );
    },
  );

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const address = server.addr;
    if (!("port" in address) || !Number.isInteger(address.port)) {
      throw new Error("MS_GRAPH_LOOPBACK_SERVER_ADDRESS_INVALID");
    }
    const redirectUri = `http://localhost:${address.port}`;
    const transaction = await beginMsalAuthorizationCodeFlow(
      options.config,
      options.cache,
      redirectUri,
    );
    expectedState = transaction.state;
    options.onAuthorizationUrl(transaction.authorizationUrl);

    const openBrowser = options.openBrowser ?? openWindowsDefaultBrowser;
    try {
      await openBrowser(transaction.authorizationUrl);
    } catch {
      // The URL is already displayed so the user can open it manually.
    }

    const timeout = new Promise<never>((_resolve, reject) => {
      timeoutId = setTimeout(() => {
        if (!callbackSettled) {
          callbackSettled = true;
          rejectCallback(new Error("MS_GRAPH_AUTHORIZATION_TIMEOUT"));
        }
        reject(new Error("MS_GRAPH_AUTHORIZATION_TIMEOUT"));
      }, options.timeoutMs ?? 10 * 60 * 1000);
    });
    const received = await Promise.race([callbackResult, timeout]);
    await completeMsalAuthorizationCodeFlow(
      transaction,
      received.code,
      received.state,
      options.config.scopes,
    );
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    await server.shutdown();
  }
}
