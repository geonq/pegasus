import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";

await test("a provider whose refresh never finishes does not block a new session", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-hung-refresh-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "workspace");
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await mkdir(cwd, { recursive: true });
  await symlink(
    fileURLToPath(new URL("../../../node_modules", import.meta.url)),
    join(agentDir, "node_modules"),
    "junction",
  );
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [] }));
  await writeFile(
    join(agentDir, "extensions", "hung-provider.ts"),
    `import { fauxProvider } from "@earendil-works/pi-ai";
const provider = fauxProvider();
export default function hung(pi) {
  pi.registerProvider({ ...provider.provider, refreshModels: () => new Promise(() => {}) });
}
`,
  );
  const warn = t.mock.method(console, "warn", () => {});
  const driver = new PiSdkDriver({
    agentDir,
    catalogFilePath: join(root, "catalogs.json"),
    createAgentSessionRuntimeImpl: (options) =>
      createAgentSessionRuntimeWithNpmFallback({ ...options!, agentDir }),
  });
  const started = performance.now();
  const snapshot = await driver.createSession({ workspaceId: "hung-refresh", path: cwd });
  const waited = performance.now() - started;
  await driver.closeSession(snapshot.ref);
  assert.ok(waited >= 4_900, `waited ${waited} ms`);
  assert.ok(warn.mock.calls.some((call) => String(call.arguments[0]).includes("Model refresh")));
});
