type TestFn = () => void | Promise<void>;
const tests: [string, TestFn][] = [];

function test(name: string, run: TestFn): void {
  tests.push([name, run]);
  if (!import.meta.main) Deno.test(name, run);
}

function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

test("Edge Function entrypoint delegates only to the Microsoft Worker", async () => {
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  assert(source.includes('import { createMicrosoftSheetsWorker } from "./microsoft_graph_worker.ts";'), "Microsoft Worker import missing");
  assert(source.includes("Deno.serve((request: Request) => worker.handle(request))"), "Microsoft Worker is not served");
  assert(!/google|sheets\.googleapis/i.test(source), "Google integration remains in the active entrypoint");
});

if (import.meta.main) {
  for (const [name, run] of tests) {
    await run();
    console.log(`ok ${name}`);
  }
  console.log(`${tests.length} Microsoft entrypoint test passed`);
}
