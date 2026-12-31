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
