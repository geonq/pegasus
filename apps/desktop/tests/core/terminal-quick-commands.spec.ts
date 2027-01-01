import { existsSync, readFileSync } from "node:fs";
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

async function typeLine(window: Page, terminal: Locator, line: string): Promise<void> {
  await terminal.locator(".xterm").click();
  await window.keyboard.type(line);
  await window.keyboard.press("Enter");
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
    const piVisible = await harness.electronApp.evaluate(() => {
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
    expect(piVisible).toBe(false);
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
