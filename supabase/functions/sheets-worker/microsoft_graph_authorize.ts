import { authorizeMsalWithLocalhostPkce } from "./microsoft_graph_auth_code.ts";
import {
  microsoftGraphOAuthConfigFrom,
  SupabaseEncryptedMsalCacheStore,
  supabaseMsalCacheConfigFrom,
} from "./microsoft_graph_msal.ts";

if (import.meta.main) {
  try {
    const readEnv = (name: string) => Deno.env.get(name);
    const oauth = microsoftGraphOAuthConfigFrom(readEnv);
    const cache = new SupabaseEncryptedMsalCacheStore(
      supabaseMsalCacheConfigFrom(readEnv),
    );
    console.log(
      Deno.args.includes("--no-open-browser")
        ? "Iniciando Authorization Code + PKCE sin abrir navegador. La URL se imprimirá y el código se recibirá en localhost; los tokens se guardarán únicamente cifrados en la caché configurada."
        : "Iniciando Authorization Code + PKCE. Se abrirá el navegador predeterminado; el código se recibirá en localhost y los tokens se guardarán únicamente cifrados en la caché configurada.",
    );
    await authorizeMsalWithLocalhostPkce({
      config: oauth,
      cache,
      onAuthorizationUrl: (url) => console.log(`URL de autorización: ${url}`),
      ...(Deno.args.includes("--no-open-browser")
        ? { openBrowser: async () => undefined }
        : {}),
    });
    console.log("Autorización completada y caché cifrada actualizada.");
  } catch (error) {
    console.error(
      `Autorización no completada: ${
        String((error as Error)?.message ?? "unknown").slice(0, 120)
      }`,
    );
    Deno.exitCode = 1;
  }
}
