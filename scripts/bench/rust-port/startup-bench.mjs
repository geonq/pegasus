// App start on a copy of real sessions, hidden window (PI_APP_TEST_MODE=background).
// usage: node startup-bench.mjs <repo> <fixture> <work dir> <runs> <out.json> [cold]
// cold: a fresh profile (no index cache, no catalog) before every run; the OS file cache stays warm.
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { delimiter, join } from "node:path";

const [repo, fixture, work, runsArg = "10", out, mode] = process.argv.slice(2);
const require = createRequire(join(repo, "package.json"));
const { _electron: electron } = require("playwright-core");
const electronExe = require("electron");
const desktop = join(repo, "apps", "desktop");
const workspaces = JSON.parse(await readFile(join(fixture, "workspaces.json"), "utf8"));

const profile = join(work, "profile");
async function freshProfile() {
  await rm(profile, { recursive: true, force: true });
  await mkdir(join(profile, "agent"), { recursive: true });
  await cp(join(fixture, "sessions"), join(profile, "agent", "sessions"), { recursive: true });
  await writeFile(join(profile, "agent", "auth.json"), "{}");
}
await freshProfile();

const env = { ...process.env };
for (const k of Object.keys(env)) if (/KEY|TOKEN|SECRET|^PI_|^PEGASUS_/i.test(k)) delete env[k];
Object.assign(env, {
  PI_REMOTE_DESKTOP_CLIENT: "0",
  PI_APP_USER_DATA_DIR: join(profile, "gui"),
  PI_CODING_AGENT_DIR: join(profile, "agent"),
  PI_APP_INITIAL_WORKSPACES: workspaces.join(delimiter),
  PI_APP_TEST_MODE: "background",
  PI_APP_OPEN_DEVTOOLS: "0",
  PI_APP_STARTUP_TRACE: "1",
  PEGASUS_HOST_IDLE_SECS: "5",
});

const runs = [];
for (let i = 0; i < Number(runsArg); i++) {
  if (mode === "cold" && i > 0) await freshProfile();
  const t0 = Date.now();
  const trace = [];
  // --no-sandbox: agent shells run restricted and Chromium's renderer sandbox cannot start there (tests use the same flag).
  const app = await electron.launch({
    executablePath: electronExe,
    args: [desktop, "--no-sandbox"],
    cwd: desktop,
    env,
    timeout: 60_000,
  });
  app.process().stdout?.on("data", (b) => {
    for (const l of String(b).split(/\r?\n/))
      if (l.includes("[startup]")) trace.push(`${Date.now() - t0} ${l.trim()}`);
  });
  let page;
  while (!page) {
    if (Date.now() - t0 > 60_000)
      throw new Error(`no window after 60 s: ${trace.slice(-5).join(" | ")}`);
    page = app.windows().find((w) => w.url().startsWith("file:") || w.url().startsWith("http"));
    if (!page) await new Promise((r) => setTimeout(r, 20));
  }
  const firstWindow = Date.now() - t0;
  await page.waitForFunction(() => Boolean(window.piApp), undefined, { timeout: 60_000 });
  const bridge = Date.now() - t0;
  await page.locator(".session-row__select").first().waitFor({ timeout: 120_000 });
  const sidebar = Date.now() - t0;
  const mem = await app.evaluate(() => process.memoryUsage());
  const pid = app.process().pid;
  await app.close();
  runs.push({ firstWindow, bridge, sidebar, mainRss: mem.rss, mainHeap: mem.heapUsed, pid, trace });
  console.log(
    JSON.stringify({ i, firstWindow, bridge, sidebar, mainRssMB: Math.round(mem.rss / 2 ** 20) }),
  );
  await new Promise((r) => setTimeout(r, 6000));
}
await writeFile(out, JSON.stringify(runs, null, 2));
