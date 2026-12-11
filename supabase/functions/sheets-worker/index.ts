import { createMicrosoftSheetsWorker } from "./microsoft_graph_worker.ts";

if (import.meta.main) {
  const worker = createMicrosoftSheetsWorker();
  Deno.serve((request: Request) => worker.handle(request));
}
