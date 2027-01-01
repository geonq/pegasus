import { expect, test } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { launchDesktop, makeUserDataDir, spawnDesktopProcess } from "../helpers/electron-app";

const lease = (pid: number) =>
  JSON.stringify({
    pid,
    hostname: hostname(),
    startedAt: new Date().toISOString(),
    surface: "pi-gui",
    token: "someone-else",
  });

test("a lock left by a dead process is taken over and released on quit", async () => {
  const userDataDir = await makeUserDataDir();
  const leasePath = join(userDataDir, ".pi-gui-profile.lease");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  await writeFile(leasePath, lease(dead));

  const desktop = await launchDesktop(userDataDir);
  await desktop.firstWindow();
  const pid = await desktop.electronApp.evaluate(() => process.pid);
  await expect
    .poll(async () => await readFile(leasePath, "utf8"))
    .toMatch(new RegExp(`"pid":\\s*${pid}\\b`));
  await desktop.close();

  await expect(readFile(leasePath, "utf8")).rejects.toThrow("ENOENT");
});

const fixture = (name: string) => join(__dirname, "..", "fixtures", name);

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("quitting during startup releases the lock", async () => {
  const userDataDir = await makeUserDataDir();
  const child = await spawnDesktopProcess(userDataDir, {
    testMode: "background",
    preload: fixture("quit-during-startup.cjs"),
  });
  const code = await new Promise((resolve) => child.once("exit", resolve));

  expect(code).toBe(0);
  for (const file of [".pi-gui-profile.lease", "ui-state.json"]) {
    await expect(readFile(join(userDataDir, file), "utf8")).rejects.toThrow("ENOENT");
  }
});

test("losing the lock while running stops the child processes and exits", async () => {
  test.setTimeout(180_000);
  const userDataDir = await makeUserDataDir();
  const leasePath = join(userDataDir, ".pi-gui-profile.lease");
  const app = await spawnDesktopProcess(userDataDir, {
    testMode: "background",
    preload: fixture("sleeping-child.cjs"),
  });
  const exited = new Promise((resolve) => app.once("exit", resolve));
  let sleeper = 0;
  try {
    await expect
      .poll(async () => await readFile(leasePath, "utf8").catch(() => ""), { timeout: 30_000 })
      .toMatch(
        // why: only Windows and macOS record a start time, and that late write must not race the theft below.
        ["win32", "darwin"].includes(process.platform)
          ? /"processStartedAt"/
          : new RegExp(`"pid":\\s*${app.pid}\\b`),
      );
    const pidFile = join(userDataDir, "sleeper.pid");
    await expect
      .poll(async () => (sleeper = Number(await readFile(pidFile, "utf8").catch(() => ""))))
      .toBeGreaterThan(0);
    expect(alive(sleeper)).toBe(true);
    const stolen = lease(process.pid);
    await writeFile(leasePath, stolen);

    expect(await exited).toBe(1);
    await expect.poll(() => alive(sleeper)).toBe(false);
    expect(await readFile(leasePath, "utf8")).toBe(stolen);
    expect(await readFile(join(userDataDir, "logs", "events.ndjson"), "utf8")).toContain(
      "profile.lost",
    );
  } finally {
    if (sleeper && alive(sleeper)) process.kill(sleeper);
    if (app.exitCode === null) app.kill();
  }
});

test("a profile held by a live process is left untouched and the app quits", async () => {
  const userDataDir = await makeUserDataDir();
  const leasePath = join(userDataDir, ".pi-gui-profile.lease");
  const held = lease(process.pid);
  await writeFile(leasePath, held);

  const child = await spawnDesktopProcess(userDataDir);
  const code = await new Promise((resolve) => child.once("exit", resolve));

  expect(code).toBe(1);
  expect(await readFile(leasePath, "utf8")).toBe(held);
  for (const file of ["ui-state.json", "catalogs.json"]) {
    await expect(readFile(join(userDataDir, file), "utf8")).rejects.toThrow("ENOENT");
  }
});
