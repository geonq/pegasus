import test from "node:test";
import assert from "node:assert/strict";
import { warmProviderApi } from "../dist/provider-module-warmup.js";

// The first request of a run imports pi-ai's provider module synchronously; on a cold disk that
// held Electron's main thread for seconds. The warmup imports it in a worker first.

await test("warms one of pi-ai's apis in a worker once, and later callers share it", async () => {
  const first = warmProviderApi("openai-completions");
  assert.equal(warmProviderApi("openai-completions"), first);
  await first;
});

await test("an api pi-ai does not ship, or no api, resolves at once without a worker", async () => {
  for (const api of [undefined, "", "title-ext-test", "../../evil", "Openai"]) {
    const started = performance.now();
    await warmProviderApi(api);
    assert.ok(performance.now() - started < 200, `${String(api)} waited`);
  }
});
