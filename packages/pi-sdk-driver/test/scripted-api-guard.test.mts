import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

// sendUserMessage awaits warmProviderApi(model.api) (provider-module-warmup.ts), which imports the
// real provider SDK in a worker for any api id pi-ai ships. A scripted model with such an id makes
// the first send of every test wait seconds on a cold or loaded machine, past waitFor's 5 s.
// An id is "shipped" by the same check the warmup uses: pi-ai has a module for it.
const shipped = (api: string): boolean => {
  try {
    const url = import.meta.resolve(`@earendil-works/pi-ai/api/${api}`);
    return url.startsWith("file:") && existsSync(fileURLToPath(url));
  } catch {
    return false;
  }
};

/** Tests that need a real api id, and why. They never send a message through the supervisor. */
const allowed = new Map([
  ["provider-module-warmup.test.mts", "tests the warmup itself"],
  ["runtime-supervisor-extension-providers.test.mts", "registers providers; sends no prompt"],
  ["session-extension-provider-scope.test.mts", "checks provider scope; sends no prompt"],
  ["session-supervisor-utils.test.mts", "pure helper tests on model records; sends no prompt"],
]);

await test('no test gives a scripted model an api id that pi-ai ships (use "scripted-api")', () => {
  const dir = new URL(".", import.meta.url);
  const offenders: string[] = [];
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".test.mts"))) {
    if (allowed.has(name)) continue;
    const lines = readFileSync(new URL(name, dir), "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      for (const [, api] of line.matchAll(/\bapi: "([a-z0-9-]+)"/g)) {
        if (shipped(api!)) offenders.push(`${name}:${index + 1} api: "${api}"`);
      }
    });
  }
  assert.deepEqual(
    offenders,
    [],
    'These tests use an api id pi-ai ships, so every first send waits on the real provider SDK import. Use api: "scripted-api", or add the file to `allowed` with a reason.',
  );
});
