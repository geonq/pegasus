import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";

await test("every new session waits for its extension provider before choosing a model", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-model-refresh-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "workspace");
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await mkdir(cwd, { recursive: true });
  await symlink(
    fileURLToPath(new URL("../../../node_modules", import.meta.url)),
    join(agentDir, "node_modules"),
    "junction",
  );
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ packages: [], defaultProvider: "faux", defaultModel: "faux-1" }),
  );
  await writeFile(
    join(agentDir, "extensions", "faux-provider.ts"),
    `import { fauxProvider } from "@earendil-works/pi-ai";
const provider = fauxProvider();
export default function faux(pi) {
  pi.registerProvider(provider.provider);
}
`,
  );
  const driver = new PiSdkDriver({
    agentDir,
    catalogFilePath: join(root, "catalogs.json"),
    createAgentSessionRuntimeImpl: (options) =>
      createAgentSessionRuntimeWithNpmFallback({ ...options!, agentDir }),
  });
  const models: string[] = [];
  for (let index = 0; index < 60; index += 1) {
    const snapshot = await driver.createSession({ workspaceId: "model-refresh", path: cwd });
    models.push(`${snapshot.config?.provider}/${snapshot.config?.modelId}`);
    await driver.closeSession(snapshot.ref);
  }
  assert.deepEqual([...new Set(models)], ["faux/faux-1"]);
});
