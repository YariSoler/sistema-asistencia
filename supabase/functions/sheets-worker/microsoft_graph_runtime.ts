import {
  type GraphFetcher,
  MicrosoftGraphClient,
  MicrosoftGraphExcelClient,
  resolveSharedExcelItem,
  type SharedExcelItem,
} from "./microsoft_graph_excel.ts";
import {
  type EnvReader,
  InMemoryMsalCacheStore,
  microsoftGraphEnvironmentFrom,
  microsoftGraphOAuthConfigFrom,
  microsoftGraphShareUrlFrom,
  MsalDelegatedTokenProvider,
  SupabaseEncryptedMsalCacheStore,
} from "./microsoft_graph_msal.ts";
import { authorizeMsalWithLocalhostPkce } from "./microsoft_graph_auth_code.ts";
import {
  openXmlWorkbookCommentWriter,
  type ManagedExcelNoteWriter,
} from "./microsoft_graph_excel_notes.ts";

export interface MicrosoftGraphExcelRuntime {
  source: SharedExcelItem;
  graph: MicrosoftGraphClient;
  excel: MicrosoftGraphExcelClient;
  writeManagedNote?: ManagedExcelNoteWriter;
}

/** Build an authenticated, read/write client from Edge Function secrets.
 * It does not claim an Outbox event or perform any workbook write.
 */
export async function connectConfiguredExcel(
  env: EnvReader,
  fetcher?: GraphFetcher,
): Promise<MicrosoftGraphExcelRuntime> {
  const config = microsoftGraphEnvironmentFrom(env);
  const cache = new SupabaseEncryptedMsalCacheStore({
    supabaseUrl: config.supabaseUrl,
    serviceRoleKey: config.serviceRoleKey,
    encryptionKeyBase64Url: config.encryptionKeyBase64Url,
    fetcher: fetcher as typeof fetch | undefined,
  });
  const tokens = new MsalDelegatedTokenProvider(config, cache);
  const graph = new MicrosoftGraphClient(tokens, fetcher);
  const writeManagedNote = openXmlWorkbookCommentWriter;
  const source = await resolveSharedExcelItem(graph, config.shareUrl);
  return {
    source,
    graph,
    excel: new MicrosoftGraphExcelClient(graph, source.driveId, source.itemId),
    writeManagedNote,
  };
}

/**
 * Local-only interactive connection used to inspect the real workbook before
 * a test Supabase cache exists. Tokens remain in this process's memory.
 */
export async function authorizeAndConnectExcelWithPkce(
  env: EnvReader,
  onAuthorizationUrl: (url: string) => void,
  fetcher?: GraphFetcher,
): Promise<MicrosoftGraphExcelRuntime> {
  const oauth = microsoftGraphOAuthConfigFrom(env);
  const shareUrl = microsoftGraphShareUrlFrom(env);
  const cache = new InMemoryMsalCacheStore();
  await authorizeMsalWithLocalhostPkce({
    config: oauth,
    cache,
    onAuthorizationUrl,
  });
  const tokens = new MsalDelegatedTokenProvider(oauth, cache);
  const graph = new MicrosoftGraphClient(tokens, fetcher);
  const writeManagedNote = openXmlWorkbookCommentWriter;
  const source = await resolveSharedExcelItem(graph, shareUrl);
  return {
    source,
    graph,
    excel: new MicrosoftGraphExcelClient(graph, source.driveId, source.itemId),
    writeManagedNote,
  };
}
