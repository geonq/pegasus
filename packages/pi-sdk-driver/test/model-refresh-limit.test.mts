import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import {
  createAgentSessionRuntimeWithNpmFallback,
  createTrackedModelRuntime,
} from "../dist/npm-package-fallback.js";

async function temporaryAgentDir(t: TestContext) {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-gui-refresh-limit-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  return agentDir;
}

async function trackedWithLaterRefresh(t: TestContext, later: () => Promise<never>) {
  const original = ModelRuntime.prototype.refresh;
  let hijack = false;
  t.mock.method(
    ModelRuntime.prototype,
    "refresh",
    function (this: ModelRuntime, ...args: Parameters<typeof original>) {
      return hijack ? later() : original.apply(this, args);
    },
  );
  const tracked = await createTrackedModelRuntime(await temporaryAgentDir(t));
  hijack = true;
  return tracked;
}

const isRestored = (runtime: ModelRuntime) => runtime.refresh.name.startsWith("bound ");

await test("a refresh that never finishes stops being awaited after 5 s", async (t) => {
  const tracked = await trackedWithLaterRefresh(t, () => new Promise<never>(() => {}));
  const warn = t.mock.method(console, "warn", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  tracked.modelRuntime.refresh().catch(() => undefined);
  let done = false;
  const settled = tracked.settled().then(() => {
    done = true;
  });
  t.mock.timers.tick(4_999);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(done, false);
  assert.equal(isRestored(tracked.modelRuntime), false);
  t.mock.timers.tick(1);
  await settled;
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(isRestored(tracked.modelRuntime), true);
});

await test("a refresh that fails does not fail or delay the wait", async (t) => {
  const tracked = await trackedWithLaterRefresh(t, () => Promise.reject(new Error("broken")));
  const warn = t.mock.method(console, "warn", () => {});
  tracked.modelRuntime.refresh().catch(() => undefined);
  await tracked.settled();
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(isRestored(tracked.modelRuntime), true);
});

await test("refresh is restored when creating the services throws", async (t) => {
  const original = ModelRuntime.prototype.refresh;
  let runtime: ModelRuntime | undefined;
  t.mock.method(
    ModelRuntime.prototype,
    "refresh",
    function (this: ModelRuntime, ...args: Parameters<typeof original>) {
      runtime = this;
      return original.apply(this, args);
    },
  );
  const agentDir = await temporaryAgentDir(t);
  const settingsManager = SettingsManager.inMemory();
  t.mock.method(settingsManager, "getGlobalSettings", () => {
    throw new Error("services broke");
  });
  t.mock.method(settingsManager, "reload", async () => {
    throw new Error("services broke");
  });
  await assert.rejects(
    createAgentSessionRuntimeWithNpmFallback({ cwd: agentDir, agentDir, settingsManager }),
    /services broke/,
  );
  assert.ok(runtime);
  assert.equal(isRestored(runtime), true);
});
