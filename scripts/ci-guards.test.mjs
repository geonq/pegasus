import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);

test("CI rejects a focused Playwright test but discovers an ordinary test", async () => {
  const fixtureDir = await mkdtemp(path.join(tmpdir(), "pi-gui-ci-guard-"));
  const configPath = path.join(fixtureDir, "playwright.config.ts");
  const specPath = path.join(fixtureDir, "guard.spec.ts");
  const desktopConfig = path.join(root, "apps/desktop/playwright.config.ts");
  const playwrightEntry = require.resolve("@playwright/test");
  await writeFile(
    configPath,
    [
      `import config from ${JSON.stringify(desktopConfig)};`,
      `export default { ...config, testDir: ${JSON.stringify(fixtureDir)} };`,
    ].join("\n"),
  );
  const runDiscovery = () =>
    spawnSync(
      process.execPath,
      [require.resolve("@playwright/test/cli"), "test", "--config", configPath, "--list"],
      { cwd: root, env: { ...process.env, CI: "true" }, encoding: "utf8", timeout: 120_000 },
    );

  await writeFile(
    specPath,
    `import { test } from ${JSON.stringify(playwrightEntry)};\ntest.only('guard fixture', () => {});\n`,
  );
  const rejected = runDiscovery();
  assert.ifError(rejected.error);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stdout + rejected.stderr, /forbidOnly/);

  await writeFile(
    specPath,
    `import { test } from ${JSON.stringify(playwrightEntry)};\ntest('guard fixture', () => {});\n`,
  );
  const accepted = runDiscovery();
  assert.ifError(accepted.error);
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  assert.match(accepted.stdout, /guard fixture/);
});
