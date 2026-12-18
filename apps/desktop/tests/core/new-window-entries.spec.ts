import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  waitForWorkspaceByPath,
  type DesktopHarness,
} from "../helpers/electron-app";

async function openWindowVia(harness: DesktopHarness, open: () => Promise<void>): Promise<Page> {
  const existing = new Set(harness.electronApp.windows());
  await open();
  await expect
    .poll(() => harness.electronApp.windows().length, { timeout: 15_000 })
    .toBe(existing.size + 1);
  const opened = harness.electronApp.windows().find((candidate) => !existing.has(candidate));
  if (!opened) throw new Error("Expected another Electron window.");
  await opened.waitForFunction(() => Boolean(globalThis.window.piApp), undefined, {
    timeout: 15_000,
  });
  return opened;
}

async function expectSelected(window: Page, workspacePath: string, title: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const state = await getDesktopState(window);
        const workspace = state.workspaces.find((entry) => entry.id === state.selectedWorkspaceId);
        const session = workspace?.sessions.find((entry) => entry.id === state.selectedSessionId);
        return { path: workspace?.path, title: session?.title };
      },
      { timeout: 15_000 },
    )
    .toEqual({ path: workspacePath, title });
  await expect(window.locator(".chat-header__title")).toHaveText(title);
}

test("opens a new window from the palette, the sidebar and a chat's menu", async () => {
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("window-entry-points");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const firstWindow = await harness.firstWindow();
    await waitForWorkspaceByPath(firstWindow, workspacePath);
    await createNamedThread(firstWindow, "Older chat");
    await createNamedThread(firstWindow, "Current chat");
    await expectSelected(firstWindow, workspacePath, "Current chat");

    const fromPalette = await openWindowVia(harness, async () => {
      await firstWindow.keyboard.press(desktopShortcut("K"));
      await firstWindow.keyboard.type("new window");
      const option = firstWindow.getByTestId("command-palette").getByRole("option").first();
      await expect(option).toContainText("New window");
      await expect(option).toContainText(
        process.platform === "darwin" ? "\u21e7\u2318N" : "Ctrl+Shift+N",
      );
      await firstWindow.keyboard.press("Enter");
    });
    await expectSelected(fromPalette, workspacePath, "Current chat");

    const fromSidebar = await openWindowVia(harness, () =>
      firstWindow.getByTestId("sidebar-new-window").click(),
    );
    await expectSelected(fromSidebar, workspacePath, "Current chat");

    const fromMenu = await openWindowVia(harness, async () => {
      await firstWindow
        .locator(".session-row", { hasText: "Older chat" })
        .first()
        .click({ button: "right" });
      await firstWindow
        .locator(".floating-menu")
        .getByRole("button", { name: "Open in new window" })
        .click();
    });
    await expectSelected(fromMenu, workspacePath, "Older chat");
    await expectSelected(firstWindow, workspacePath, "Current chat");
  } finally {
    await harness.close();
  }
});
