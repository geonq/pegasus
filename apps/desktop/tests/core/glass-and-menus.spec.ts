import { execFile } from "node:child_process";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  chooseReviewScope,
  createNamedThread,
  getDesktopState,
  jumpTimelineToBottom,
  launchDesktop,
  makeGitWorkspace,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  seedTranscriptMessages,
  selectSidePanel,
} from "../helpers/electron-app";
import { captureProof, edgeEnergy, rect } from "../helpers/ui-chrome";

async function clippingOf(menu: Locator) {
  return menu.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const problems: string[] = [];
    if (box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > innerHeight)
      problems.push(`outside the window: ${JSON.stringify(box)}`);
    for (const [x, y] of [
      [box.left + 8, box.top + 8],
      [box.right - 8, box.top + 8],
      [box.left + 8, box.bottom - 8],
      [box.right - 8, box.bottom - 8],
    ] as const) {
      if (!node.contains(document.elementFromPoint(x, y)))
        problems.push(`corner ${Math.round(x)},${Math.round(y)} hidden`);
    }
    return problems;
  });
}

async function setTheme(window: Page, mode: "dark" | "light") {
  await window.evaluate((next) => globalThis.window.piApp?.setThemeMode(next), mode);
  await window.waitForTimeout(300);
}

async function lum(window: Page, clip: { x: number; y: number; width: number; height: number }) {
  const { createRequire } = await import("node:module");
  const { PNG } = createRequire(__filename)("playwright-core/lib/utilsBundle") as {
    PNG: { sync: { read(b: Buffer): { data: Buffer } } };
  };
  const { data } = PNG.sync.read(await window.screenshot({ clip }));
  let sum = 0;
  for (let i = 0; i < data.length; i += 4)
    sum += 0.2126 * data[i]! + 0.7152 * data[i + 1]! + 0.0722 * data[i + 2]!;
  return sum / (data.length / 4);
}

test("the skills scope picker lists every project inside the window, in a short window too", async () => {
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  await seedAgentDir(agentDir);
  const projects: string[] = [];
  for (let i = 1; i <= 16; i += 1) projects.push(await makeWorkspace(`scope-picker-${i}`));
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: projects,
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await harness.electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1100, 520);
    });
    await window.getByRole("button", { name: "Skills", exact: true }).click();
    await expect(window.getByTestId("skills-surface")).toBeVisible();
    const trigger = window.getByRole("button", { name: "Show skills and extensions for" });
    await trigger.click();
    const menu = window.getByRole("menu", { name: "Show skills and extensions for" });
    await expect(menu).toBeVisible();
    await captureProof(window, "scope-picker-short-window.png");
    expect(await clippingOf(menu)).toEqual([]);
    const last = menu.getByRole("menuitemradio", { name: basename(projects.at(-1)!), exact: true });
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport({ ratio: 1 });
    expect(await clippingOf(menu)).toEqual([]);
    const button = await rect(trigger);
    const box = await rect(menu);
    expect(Math.abs(box.x + box.width - (button.x + button.width))).toBeLessThanOrEqual(1);
    expect(box.y).toBeGreaterThanOrEqual(button.y + button.height);
    await last.click();
    await expect(menu).toHaveCount(0);
    await expect(trigger).toContainText(basename(projects.at(-1)!));
  } finally {
    await harness.close();
  }
});

test("the scheduled-task chip floats with the composer in the same clear glass", async () => {
  test.setTimeout(120_000);
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [await makeWorkspace("chip-glass")],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Chip glass thread");
    await seedTranscriptMessages(harness, window, {
      count: 24,
      textFactory: (i) =>
        `Row ${i}: the quick brown fox jumps over the lazy dog while the transcript keeps going with more readable words.`,
    });
    const state = await getDesktopState(window);
    await window.evaluate(
      async ({ workspaceId, sessionId }) => {
        await globalThis.window.piApp!.createScheduledTask({
          title: "Glass ping",
          instruction: "Say ping",
          schedule: { kind: "interval", everyMs: 60 * 60_000 },
          target: { kind: "existing-thread", workspaceId, sessionId },
        });
      },
      { workspaceId: state.selectedWorkspaceId, sessionId: state.selectedSessionId },
    );
    const chip = window.getByTestId("scheduled-task-chip");
    await expect(chip).toBeVisible();
    await jumpTimelineToBottom(window);
    const surface = window.getByTestId("composer-surface");

    for (const mode of ["dark", "light"] as const) {
      await setTheme(window, mode);
      const [chipGlass, composerGlass] = await Promise.all([
        chip.evaluate((node) => {
          const cs = getComputedStyle(node);
          return { filter: cs.backdropFilter, fill: cs.backgroundColor, radius: cs.borderRadius };
        }),
        surface.evaluate((node) => {
          const cs = getComputedStyle(node, "::before");
          return {
            filter: cs.backdropFilter,
            fill: cs.backgroundColor,
            radius: getComputedStyle(node).borderRadius,
          };
        }),
      ]);
      expect(composerGlass.filter).toBe('url("#clear-glass")');
      expect(chipGlass).toEqual(composerGlass);
      const chipBox = await rect(chip);
      const box = await rect(surface);
      expect(Math.round(chipBox.x)).toBe(Math.round(box.x));
      expect(Math.round(chipBox.width)).toBe(Math.round(box.width));
      expect(chipBox.y + chipBox.height).toBeLessThanOrEqual(box.y);
      const last = await rect(window.locator("[data-message-id]").last());
      expect(last.y + last.height).toBeLessThanOrEqual(chipBox.y);
      await captureProof(window, `chip-glass-${mode}.png`);
    }
  } finally {
    await harness.close();
  }
});

test("the composer is see-through glass: the window shows through, text under it smears", async () => {
  test.setTimeout(90_000);
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [await makeWorkspace("clear-glass")],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Clear glass thread");
    await seedTranscriptMessages(harness, window, {
      count: 24,
      textFactory: (i) =>
        `Row ${i}: the quick brown fox jumps over the lazy dog while the transcript keeps going with more readable words.`,
    });
    const surface = window.getByTestId("composer-surface");
    for (const mode of ["dark", "light"] as const) {
      await setTheme(window, mode);
      await jumpTimelineToBottom(window);
      await window.getByTestId("timeline-pane").evaluate((pane) => {
        pane.scrollTop -= 160;
      });
      await window.waitForTimeout(200);
      const box = await rect(surface);
      await surface.evaluate((node) => {
        for (const child of Array.from(node.children))
          (child as HTMLElement).style.visibility = "hidden";
      });
      const strip = { width: 40, height: 40, x: Math.round(box.x + box.width - 60) };
      const inside = await lum(window, { ...strip, y: Math.round(box.y + 20) });
      const outside = await lum(window, { ...strip, y: Math.round(box.y - 60) });
      const clip = {
        x: Math.round(box.x + 24),
        y: Math.round(box.y + 12),
        width: Math.round(box.width - 48),
        height: Math.round(box.height - 24),
      };
      const through = edgeEnergy(await window.screenshot({ clip }), clip.width);
      await surface.evaluate((node) => ((node as HTMLElement).style.visibility = "hidden"));
      const bare = edgeEnergy(await window.screenshot({ clip }), clip.width);
      await surface.evaluate((node) => {
        (node as HTMLElement).style.visibility = "";
        for (const child of Array.from(node.children)) (child as HTMLElement).style.visibility = "";
      });
      console.log(
        `[proof] ${mode} clear glass: empty ${inside.toFixed(0)} vs window ${outside.toFixed(0)}, text ${through.toFixed(2)} through vs ${bare.toFixed(2)} bare`,
      );
      expect(Math.abs(inside - outside)).toBeLessThan(mode === "dark" ? 10 : 25);
      expect(bare).toBeGreaterThan(3);
      expect(through / bare).toBeLessThan(0.12);
      await captureProof(window, `clear-glass-${mode}.png`);
    }
  } finally {
    await harness.close();
  }
});

test("the scheduled-task create and row menus open whole, on the last row too", async () => {
  test.setTimeout(120_000);
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [await makeWorkspace("scheduled-menus")],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await harness.electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1100, 600);
    });
    const { selectedWorkspaceId } = await getDesktopState(window);
    await window.evaluate(async (workspaceId) => {
      for (let i = 1; i <= 14; i += 1)
        await globalThis.window.piApp!.createScheduledTask({
          title: `Menu task ${i}`,
          instruction: "Say ping",
          schedule: { kind: "interval", everyMs: 60 * 60_000 },
          target: { kind: "new-thread", workspaceId },
        });
    }, selectedWorkspaceId);
    await window.getByTestId("sidebar-scheduled").click();
    const rows = window.getByTestId("scheduled-task-row");
    await expect(rows).toHaveCount(14);

    const create = window.getByTestId("scheduled-task-create");
    await create.click();
    const createMenu = window.locator(".scheduled-create__menu");
    await expect(createMenu).toBeVisible();
    await captureProof(window, "scheduled-create-menu.png");
    expect.soft(await clippingOf(createMenu)).toEqual([]);
    await create.click();
    await expect(createMenu).toHaveCount(0);

    await rows.last().scrollIntoViewIfNeeded();
    await rows
      .last()
      .getByRole("button", { name: /^Actions for/ })
      .click();
    const rowMenu = window.locator(".scheduled-task-row__menu");
    await expect(rowMenu).toBeVisible();
    await captureProof(window, "scheduled-row-menu.png");
    expect.soft(await clippingOf(rowMenu)).toEqual([]);

    // The menus sit above the editor's backdrop, so opening the editor must close them.
    const editor = window.getByTestId("scheduled-task-editor");
    await rows.last().locator(".scheduled-task-row__body").click();
    await expect(editor).toBeVisible();
    await captureProof(window, "scheduled-editor-after-row-menu.png");
    await expect.soft(rowMenu).toHaveCount(0);
    await editor.getByRole("button", { name: "Close", exact: true }).click();
    await expect(editor).toHaveCount(0);

    await create.click();
    await expect(createMenu).toBeVisible();
    await rows.first().locator(".scheduled-task-row__body").click();
    await expect(editor).toBeVisible();
    await expect.soft(createMenu).toHaveCount(0);
  } finally {
    await harness.close();
  }
});

test("the review menus open whole, with many long branch names", async () => {
  test.setTimeout(120_000);
  const workspacePath = await makeGitWorkspace("review-menus");
  const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: workspacePath });
  for (let i = 1; i <= 30; i += 1)
    await git("branch", `release/a-rather-long-branch-name-for-the-review-menu-${i}`);
  await git("switch", "-c", "feature-review");
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await harness.electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1100, 600);
    });
    await createNamedThread(window, "Review menus thread");
    await selectSidePanel(window, "Review");
    await chooseReviewScope(window, "Branch");
    for (const name of ["Review scope", "Review options", "Compare against branch"]) {
      await window.getByRole("button", { name, exact: true }).click();
      const menu = window.getByRole("menu", { name, exact: true });
      await expect(menu).toBeVisible();
      await captureProof(window, `${name.toLowerCase().replaceAll(" ", "-")}-menu.png`);
      expect.soft(await clippingOf(menu), name).toEqual([]);
      const last = menu.getByRole("menuitemradio").last();
      await last.scrollIntoViewIfNeeded();
      await expect.soft(last).toBeInViewport({ ratio: 1 });
      await window.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
    }
  } finally {
    await harness.close();
  }
});
