#!/usr/bin/env node
// Checker smoke: builds the desktop app at the current checkout, runs
// apps/desktop/tests/core/verify-smoke.spec.ts in a hidden Electron window with an isolated profile
// and a local stub model, and leaves report.json + screenshots in .artifacts/verify/<sha>/.
// Usage: node scripts/verify/smoke.mjs [--no-build] [--out <dir>]
// Exit: 0 every flow passed, 1 a flow or the build failed, 2 the runner itself failed.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, openSync, closeSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

function git(...gitArgs) {
  const result = spawnSync("git", gitArgs, { cwd: root, encoding: "utf8", windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${gitArgs.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function step(name, command, commandArgs, env, logPath) {
  const fd = openSync(logPath, "a");
  const started = Date.now();
  try {
    const result = spawnSync(command, commandArgs, {
      cwd: root,
      env,
      stdio: ["ignore", fd, fd],
      windowsHide: true,
    });
    const seconds = Math.round((Date.now() - started) / 100) / 10;
    console.log(`${name}: exit ${result.status ?? result.signal} (${seconds}s) log ${logPath}`);
    return result.status ?? 1;
  } finally {
    closeSync(fd);
  }
}

// Chromium's renderer sandbox cannot start under a restricted token (a Pegasus agent shell): the
// window never leaves an empty URL. Same detector and opt-out as scripts/local-ci/run-ci.ps1.
function tokenRestricted() {
  if (process.platform !== "win32") return false;
  const cs = path.join(root, "scripts", "local-ci", "lib", "CiProcess.cs");
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Add-Type -Path '${cs}'; [CiProcess]::CurrentTokenRestricted()`,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 60_000 },
  );
  return result.status === 0 && result.stdout.trim() === "True";
}

try {
  const sha = git("rev-parse", "HEAD");
  const dirty = git("status", "--porcelain", "--untracked-files=no") !== "";
  const out = path.resolve(option("--out") ?? path.join(root, ".artifacts", "verify", sha));
  mkdirSync(out, { recursive: true });
  const env = {
    ...process.env,
    // Hidden windows (show: false) and test hooks; never the owner's profile (the spec launches
    // through tests/helpers/electron-app.ts, which scrubs owner profile and provider variables).
    PI_APP_TEST_MODE: "background",
    PI_APP_TEST_LANE: "core",
    PI_APP_REAL_AUTH: "0",
    PI_VERIFY_OUT: out,
    PI_VERIFY_SHA: sha,
    // A dev host binary built from another commit would make the smoke flaky; the UI runs without it.
    PEGASUS_HOST: process.env.PEGASUS_HOST ?? "0",
    PLAYWRIGHT_HTML_OPEN: "never",
  };
  if (env.PI_APP_TEST_NO_SANDBOX !== "1" && tokenRestricted()) {
    env.PI_APP_TEST_NO_SANDBOX = "1";
    console.log("restricted token: Electron runs with PI_APP_TEST_NO_SANDBOX=1");
  }
  // pnpm's package exports hide bin/; the repo pins it as a devDependency, so the file is there.
  const pnpm = [process.execPath, path.join(root, "node_modules", "pnpm", "bin", "pnpm.cjs")];
  if (!flag("--no-build")) {
    const code = step(
      "build",
      pnpm[0],
      [pnpm[1], "--filter", "@pi-gui/desktop", "run", "build"],
      env,
      path.join(out, "build.log"),
    );
    if (code !== 0) process.exit(1);
  } else if (!existsSync(path.join(root, "apps/desktop/out/main/main.js"))) {
    throw new Error("--no-build given but apps/desktop/out is missing; run without --no-build");
  }
  const code = step(
    "smoke",
    process.execPath,
    [
      require.resolve("@playwright/test/cli"),
      "test",
      "-c",
      "apps/desktop/playwright.config.ts",
      "apps/desktop/tests/core/verify-smoke.spec.ts",
      "--reporter=line",
      "--retries=0",
      "--output",
      path.join(out, "playwright"),
    ],
    env,
    path.join(out, "run.log"),
  );
  const reportPath = path.join(out, "report.json");
  if (!existsSync(reportPath)) {
    console.error(`no report written; see ${path.join(out, "run.log")}`);
    process.exit(code === 0 ? 2 : 1);
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  report.git = { sha, dirty, built: !flag("--no-build") };
  report.environment.noSandbox = env.PI_APP_TEST_NO_SANDBOX === "1";
  report.playwrightExit = code;
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  for (const flow of report.flows) {
    console.log(`  ${flow.status.padEnd(7)} ${flow.name} ${flow.ms}ms ${flow.screenshot ?? ""}`);
  }
  console.log(`verify smoke ${report.result}: ${reportPath}`);
  process.exit(code === 0 && report.result === "passed" ? 0 : 1);
} catch (error) {
  console.error(`verify smoke runner error: ${error instanceof Error ? error.message : error}`);
  process.exit(2);
}
