import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  selectSidePanel,
  waitForWorkspaceByPath,
  type DesktopHarness,
} from "../helpers/electron-app";

const proofDir = process.env.PI_APP_QUICK_COMMANDS_PROOF_DIR;

const usesCmd = process.platform === "win32" && !process.env.SHELL;
const shellText = {
  start: usesCmd ? "echo START=%CD%" : "printf 'START=%s\\n' \"$PWD\"",
  cd: (directory: string) => (usesCmd ? `cd /d "${directory}"` : `cd "${directory}"`),
  where: usesCmd
    ? "cd> where.txt & cd & echo QUICK_DONE_IN_PROJECT"
    : "pwd > where.txt; pwd; echo QUICK_DONE_IN_PROJECT",
};

const compact = (value: string) => value.replace(/\s+/g, "");

type QuickShell = "cmd" | "powershell" | "pwsh" | "bash" | "dash";

const windowsShellPath: Record<QuickShell, string | undefined> = {
  cmd: undefined,
  powershell: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  pwsh: "D:\\Pi\\runtime\\tools\\powershell\\pwsh.exe",
  bash: "C:\\Program Files\\Git\\bin\\bash.exe",
  dash: "C:\\Program Files\\Git\\usr\\bin\\dash.exe",
};

function quotedPowerShell(value: string): string {
  return value.replaceAll("'", "''");
}

function quotedPosix(value: string): string {
  return `'${value.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;
}

function whereCommand(kind: QuickShell): string {
  if (kind === "cmd") return "cd> where.txt & cd & echo QUICK_DONE_IN_PROJECT";
  if (kind === "powershell" || kind === "pwsh") {
    return "(Get-Location).Path | Set-Content where.txt; (Get-Location).Path; Write-Output QUICK_DONE_IN_PROJECT";
  }
  if (kind === "bash") return "pwd -W > where.txt; pwd -W; echo QUICK_DONE_IN_PROJECT";
  return "pwd > where.txt; pwd; echo QUICK_DONE_IN_PROJECT";
}

function activeCommand(kind: QuickShell): string {
  if (kind === "cmd") {
    return "echo started> run-started.txt & ping 127.0.0.1 -n 6 >nul & echo finished> run-finished.txt";
  }
  if (kind === "powershell" || kind === "pwsh") {
    return "Set-Content run-started.txt started; Start-Sleep -Seconds 5; Set-Content run-finished.txt finished";
  }
  return "printf started > run-started.txt; sleep 5; printf finished > run-finished.txt";
}

function shellSkipReason(kind: QuickShell): string | undefined {
  if (process.platform !== "win32") return "Windows shells are covered on Windows";
  const path = windowsShellPath[kind];
  if (path && !existsSync(path)) return `${path} is not installed`;
  return undefined;
}

async function stubDPiMissing(harness: DesktopHarness): Promise<boolean> {
  return harness.electronApp.evaluate(() => {
    const getBuiltin = (process as unknown as { getBuiltinModule(id: string): unknown })
      .getBuiltinModule;
    const fs = getBuiltin("node:fs") as {
      statSync: (target: unknown, ...rest: unknown[]) => unknown;
    };
    const original = fs.statSync;
    fs.statSync = (target: unknown, ...rest: unknown[]) => {
      if (String(target).toLowerCase() === "d:\\pi") {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return original(target, ...rest);
    };
    const nodeModule = getBuiltin("node:module") as { syncBuiltinESMExports(): void };
    nodeModule.syncBuiltinESMExports();
    try {
      fs.statSync("D:\\Pi");
      return true;
    } catch {
      return false;
    }
  });
}

async function typeLine(window: Page, terminal: Locator, line: string): Promise<void> {
  const input = terminal.locator(".xterm-helper-textarea");
  await input.focus();
  await expect(input).toBeFocused();
  await window.keyboard.type(line, { delay: 5 });
  await window.keyboard.press("Enter");
}

const readPath = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim() : "");

async function openShellScenario(
  kind: QuickShell,
  prefix: string,
  hidePi = false,
): Promise<{
  harness: DesktopHarness;
  window: Page;
  workspacePath: string;
  elsewhere: string;
  terminal: Locator;
  strip: Locator;
}> {
  const workspacePath = await makeWorkspace(`${prefix}-project`);
  const elsewhere = await makeWorkspace(`${prefix}-elsewhere`);
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [workspacePath],
    testMode: "background",
    envOverrides: { SHELL: windowsShellPath[kind] },
  });
  const window = await harness.firstWindow();
  await waitForWorkspaceByPath(window, workspacePath);
  if (hidePi) expect(await stubDPiMissing(harness)).toBe(false);
  await createNamedThread(window, `${prefix} thread`);
  await selectSidePanel(window, "Terminal");
  const terminal = window.getByTestId("integrated-terminal");
  const strip = window.getByTestId("terminal-quick-commands");
  await expect(terminal.locator(".xterm-rows")).toContainText(/[>$%#]/, { timeout: 20_000 });
  return { harness, window, workspacePath, elsewhere, terminal, strip };
}

async function addWhereCommand(window: Page, strip: Locator, command: string): Promise<void> {
  await strip.getByRole("button", { name: "Add quick command" }).click();
  await strip.getByLabel("Name", { exact: true }).fill("Where");
  await strip.getByLabel("Command", { exact: true }).fill(command);
  await strip.getByRole("button", { name: "Add", exact: true }).click();
  await expect(strip.getByTestId("quick-command")).toHaveText(["Where"]);
}

async function terminalText(terminal: Locator): Promise<string> {
  return compact(await terminal.locator(".xterm-rows").innerText());
}

async function moveTerminal(
  window: Page,
  terminal: Locator,
  kind: QuickShell,
  elsewhere: string,
): Promise<void> {
  let line: string;
  let needle: string;
  if (kind === "cmd") {
    await typeLine(window, terminal, `cd /d "${elsewhere}"`);
    await window.waitForTimeout(500);
    line = "echo START=%CD%";
    needle = `START=${compact(elsewhere)}`;
  } else if (kind === "powershell" || kind === "pwsh") {
    line = `Set-Location -LiteralPath '${quotedPowerShell(elsewhere)}' -ErrorAction SilentlyContinue; if ($?) { Write-Output ('START=' + (Get-Location).Path) }`;
    needle = `START=${compact(elsewhere)}`;
  } else if (kind === "bash") {
    line = `cd ${quotedPosix(elsewhere)} && printf 'START=%s\\n' "$(pwd -W)"`;
    needle = `START=${compact(elsewhere.replaceAll("\\", "/"))}`;
  } else {
    line = `cd ${quotedPosix(elsewhere)} && printf 'START=%s\\n' "$PWD"`;
    needle = "START=/";
  }
  await typeLine(window, terminal, line);
  const expected = needle.toLowerCase();
  try {
    await expect
      .poll(async () => (await terminalText(terminal)).toLowerCase().includes(expected), {
        timeout: 20_000,
      })
      .toBe(true);
  } catch (error) {
    console.log(
      `MOVE FAIL ${kind}: expected=${JSON.stringify(expected)} rows=${JSON.stringify(await terminalText(terminal))}`,
    );
    throw error;
  }
}

test("saves quick commands per project in the host and runs one in the terminal", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("quick-commands-root");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    await createNamedThread(window, "Quick commands thread");
    await selectSidePanel(window, "Terminal");
    const terminal = window.getByTestId("integrated-terminal");
    const strip = window.getByTestId("terminal-quick-commands");
    await expect(terminal.locator(".xterm-rows")).toContainText(/[>$%#]/, { timeout: 20_000 });
    if (process.platform === "win32" && existsSync("D:\\Pi")) {
      await typeLine(window, terminal, shellText.start);
      await expect
        .poll(async () => compact(await terminal.locator(".xterm-rows").innerText()), {
          timeout: 20_000,
        })
        .toContain("START=D:\\Pi");
    }
    await expect(strip).toContainText("No quick commands for this project yet");

    await strip.getByRole("button", { name: "Add quick command" }).click();
    await strip.getByLabel("Name", { exact: true }).fill("Say hi");
    await strip.getByLabel("Command", { exact: true }).fill("echo QUICK_CMD_RAN");
    await strip.getByRole("button", { name: "Add", exact: true }).click();
    await expect(strip.getByTestId("quick-command")).toHaveText(["Say hi"]);

    // Edit renames it and changes the command.
    await strip.getByRole("button", { name: "Edit", exact: true }).click();
    await strip.getByLabel("Name", { exact: true }).fill("Greet");
    await strip
      .getByLabel("Command", { exact: true })
      .fill("echo QUICK_CMD_EDITED> quick-proof.txt");
    await strip.getByRole("button", { name: "Save", exact: true }).click();
    await expect(strip.getByTestId("quick-command")).toHaveText(["Greet"]);

    // The host stores it in the agent dir, keyed by the project folder.
    const saved = JSON.parse(
      await readFile(join(userDataDir, "agent", "pegasus-quick-commands.json"), "utf8"),
    ) as { projects: Record<string, { name: string; command: string }[]> };
    expect(Object.values(saved.projects)).toEqual([
      [
        expect.objectContaining({
          name: "Greet",
          command: "echo QUICK_CMD_EDITED> quick-proof.txt",
        }),
      ],
    ]);

    // One click: the host types it into the shell and presses Enter.
    await strip.getByTestId("quick-command").click();
    await expect(terminal.locator(".xterm-rows")).toContainText("QUICK_CMD_EDITED", {
      timeout: 15_000,
    });
    await expect
      .poll(() => readFile(join(workspacePath, "quick-proof.txt"), "utf8").catch(() => ""), {
        timeout: 15_000,
      })
      .toContain("QUICK_CMD_EDITED");
    if (proofDir) {
      await mkdir(proofDir, { recursive: true });
      await window.screenshot({ path: join(proofDir, "terminal-quick-commands.png") });
    }

    await strip.getByRole("button", { name: "Delete Greet" }).click();
    await expect(strip.getByTestId("quick-command")).toHaveCount(0);
    await expect(strip).toContainText("No quick commands for this project yet");
  } finally {
    await harness.close();
  }
});

test("starts in the project folder when D:\\Pi is missing and runs a quick command there after cd", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("quick-commands-project");
  const elsewhere = await makeWorkspace("quick-commands-elsewhere");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    expect(await stubDPiMissing(harness)).toBe(false);
    await createNamedThread(window, "Project quick command thread");
    await selectSidePanel(window, "Terminal");
    const terminal = window.getByTestId("integrated-terminal");
    const strip = window.getByTestId("terminal-quick-commands");
    await expect(terminal.locator(".xterm-rows")).toContainText(/[>$%#]/, { timeout: 20_000 });
    await typeLine(window, terminal, shellText.start);
    await expect
      .poll(async () => compact(await terminal.locator(".xterm-rows").innerText()), {
        timeout: 20_000,
      })
      .toContain(compact(`START=${workspacePath}`));

    await strip.getByRole("button", { name: "Add quick command" }).click();
    await strip.getByLabel("Name", { exact: true }).fill("Where");
    await strip.getByLabel("Command", { exact: true }).fill(shellText.where);
    await strip.getByRole("button", { name: "Add", exact: true }).click();
    await expect(strip.getByTestId("quick-command")).toHaveText(["Where"]);

    await writeFile(join(workspacePath, "where.txt"), "");
    await typeLine(window, terminal, shellText.cd(elsewhere));
    await typeLine(window, terminal, shellText.start);
    await expect
      .poll(async () => compact(await terminal.locator(".xterm-rows").innerText()), {
        timeout: 20_000,
      })
      .toContain(compact(`START=${elsewhere}`));

    await strip.getByTestId("quick-command").click();
    await expect
      .poll(async () => compact(await terminal.locator(".xterm-rows").innerText()), {
        timeout: 10_000,
      })
      .toContain("QUICK_DONE_IN_PROJECT");
    await expect
      .poll(
        () => {
          const read = (file: string) =>
            existsSync(file) ? compact(readFileSync(file, "utf8")) : "";
          return `project=${read(join(workspacePath, "where.txt"))} elsewhere=${read(join(elsewhere, "where.txt"))}`;
        },
        { timeout: 10_000 },
      )
      .toContain(`project=${compact(workspacePath)}`);
    expect(existsSync(join(elsewhere, "where.txt"))).toBe(false);
  } finally {
    await harness.close();
  }
});

for (const kind of ["cmd", "powershell", "pwsh", "bash", "dash"] as const) {
  test(`half-typed prompt text does not swallow the quick command in ${kind}`, async () => {
    const skip = shellSkipReason(kind);
    test.skip(skip !== undefined, skip ?? "");
    test.setTimeout(120_000);
    const { harness, window, workspacePath, elsewhere, terminal, strip } = await openShellScenario(
      kind,
      `quick-partial-${kind}`,
    );
    try {
      await addWhereCommand(window, strip, whereCommand(kind));
      await moveTerminal(window, terminal, kind, elsewhere);
      const projectWhere = join(workspacePath, "where.txt");
      const elsewhereWhere = join(elsewhere, "where.txt");
      rmSync(projectWhere, { force: true });
      rmSync(elsewhereWhere, { force: true });

      await terminal.locator(".xterm").click();
      await window.keyboard.type("echo HALF_TYPED");
      await window.waitForTimeout(250);
      await strip.getByTestId("quick-command").click();

      await expect
        .poll(
          async () => {
            const alerts = await window.getByRole("alert").allInnerTexts();
            return existsSync(projectWhere) || existsSync(elsewhereWhere) || alerts.length > 0;
          },
          { timeout: 15_000 },
        )
        .toBe(true);
      await window.waitForTimeout(300);
      const alerts = await window.getByRole("alert").allInnerTexts();
      const project = readPath(projectWhere);
      const elsewherePath = readPath(elsewhereWhere);
      console.log(
        `PROOF c3 half-typed ${kind}: project=${JSON.stringify(project)} elsewhere=${JSON.stringify(elsewherePath)} alerts=${JSON.stringify(alerts)}`,
      );
      expect(existsSync(projectWhere)).toBe(true);
      expect(project).not.toBe("");
      expect(existsSync(elsewhereWhere)).toBe(false);
    } finally {
      await harness.close();
    }
  });
}

for (const hidePi of [false, true] as const) {
  test(`dash runs a quick command after cd when D:\\Pi is ${hidePi ? "missing" : "present"}`, async () => {
    const skip = shellSkipReason("dash");
    test.skip(skip !== undefined, skip ?? "");
    test.setTimeout(120_000);
    const { harness, window, workspacePath, elsewhere, terminal, strip } = await openShellScenario(
      "dash",
      `quick-dash-${hidePi ? "missing" : "present"}`,
      hidePi,
    );
    try {
      await addWhereCommand(window, strip, whereCommand("dash"));
      await moveTerminal(window, terminal, "dash", elsewhere);
      const projectWhere = join(workspacePath, "where.txt");
      const elsewhereWhere = join(elsewhere, "where.txt");
      rmSync(projectWhere, { force: true });
      rmSync(elsewhereWhere, { force: true });

      await strip.getByTestId("quick-command").click();
      await expect
        .poll(
          async () => {
            const alerts = await window.getByRole("alert").allInnerTexts();
            return existsSync(projectWhere) || existsSync(elsewhereWhere) || alerts.length > 0;
          },
          { timeout: 15_000 },
        )
        .toBe(true);
      await window.waitForTimeout(300);
      const alerts = await window.getByRole("alert").allInnerTexts();
      const project = readPath(projectWhere);
      const elsewherePath = readPath(elsewhereWhere);
      console.log(
        `PROOF c3 dash ${hidePi ? "missing" : "present"} after cd: project=${JSON.stringify(project)} elsewhere=${JSON.stringify(elsewherePath)} alerts=${JSON.stringify(alerts)}`,
      );
      expect(existsSync(projectWhere)).toBe(true);
      expect(project).not.toBe("");
      expect(existsSync(elsewhereWhere)).toBe(false);
    } finally {
      await harness.close();
    }
  });
}

for (const kind of ["cmd", "powershell", "pwsh", "bash", "dash"] as const) {
  test(`clearing a quick command does not stop a running program in ${kind}`, async () => {
    const skip = shellSkipReason(kind);
    test.skip(skip !== undefined, skip ?? "");
    test.setTimeout(120_000);
    const { harness, window, workspacePath, terminal, strip } = await openShellScenario(
      kind,
      `quick-running-${kind}`,
      true,
    );
    try {
      await addWhereCommand(window, strip, whereCommand(kind));
      const started = join(workspacePath, "run-started.txt");
      const finished = join(workspacePath, "run-finished.txt");
      rmSync(started, { force: true });
      rmSync(finished, { force: true });
      await typeLine(window, terminal, activeCommand(kind));
      await expect.poll(() => existsSync(started), { timeout: 10_000 }).toBe(true);
      await strip.getByTestId("quick-command").click();
      await expect.poll(() => existsSync(finished), { timeout: 15_000 }).toBe(true);
      console.log(`PROOF c3 active program ${kind}: finished=${existsSync(finished)}`);
      expect(existsSync(finished)).toBe(true);
    } finally {
      await harness.close();
    }
  });
}

for (const kind of ["cmd", "powershell", "pwsh", "bash", "dash"] as const) {
  test(`quick command is refused in ${kind} when the change-folder line fails`, async () => {
    const skip = shellSkipReason(kind);
    test.skip(skip !== undefined, skip ?? "");
    test.setTimeout(120_000);
    const { harness, window, workspacePath, elsewhere, terminal, strip } = await openShellScenario(
      kind,
      `quick-deleted-${kind}`,
    );
    try {
      await addWhereCommand(window, strip, whereCommand(kind));
      await moveTerminal(window, terminal, kind, elsewhere);
      const elsewhereWhere = join(elsewhere, "where.txt");
      rmSync(elsewhereWhere, { force: true });
      rmSync(workspacePath, { recursive: true, force: true });

      await strip.getByTestId("quick-command").click();
      await expect
        .poll(
          async () => {
            const alerts = await window.getByRole("alert").allInnerTexts();
            const text = await terminalText(terminal);
            return (
              existsSync(elsewhereWhere) ||
              text.includes("couldnotswitchtotheprojectfolder") ||
              alerts.length > 0
            );
          },
          { timeout: 15_000 },
        )
        .toBe(true);
      await window.waitForTimeout(700);
      const alerts = await window.getByRole("alert").allInnerTexts();
      const text = await terminalText(terminal);
      const elsewherePath = readPath(elsewhereWhere);
      const refused = text.includes("couldnotswitchtotheprojectfolder");
      console.log(
        `PROOF c3 deleted-folder ${kind}: elsewhere=${JSON.stringify(elsewherePath)} refusedMessage=${refused} alerts=${JSON.stringify(alerts)}`,
      );
      expect(existsSync(elsewhereWhere)).toBe(false);
      expect(refused).toBe(true);
    } finally {
      await harness.close();
    }
  });
}
