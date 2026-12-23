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

const nativeWindowCount = (harness: DesktopHarness) =>
  harness.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

/** The pages that show the app as a pane; the window's own page is blank once it is split. */
async function panes(harness: DesktopHarness): Promise<Page[]> {
  const pages = harness.electronApp.windows();
  const marks = await Promise.all(
    pages.map((page) =>
      page.evaluate(() => Boolean(document.documentElement.dataset.pane)).catch(() => false),
    ),
  );
  return pages.filter((_page, index) => marks[index]);
}

async function selectedTitle(page: Page): Promise<string | undefined> {
  const state = await getDesktopState(page);
  return state.workspaces
    .flatMap((workspace) => workspace.sessions)
    .find((session) => session.id === state.selectedSessionId)?.title;
}

async function expectPanes(harness: DesktopHarness, titles: string[]): Promise<Page[]> {
  await expect
    .poll(
      async () =>
        (
          await Promise.all(
            (await panes(harness)).map((page) => selectedTitle(page).catch(() => undefined)),
          )
        ).sort(),
      { timeout: 20_000 },
    )
    .toEqual([...titles].sort());
  expect(await nativeWindowCount(harness)).toBe(1);
  return panes(harness);
}

test("New window opens panes inside the window, and each pane closes on its own", async ({}, testInfo) => {
  test.setTimeout(180_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("window-entry-points");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  const capture = async (name: string) => {
    const png = await harness.electronApp.evaluate(async ({ BrowserWindow, desktopCapturer }) => {
      const id = BrowserWindow.getAllWindows()[0]!.getMediaSourceId();
      const sources = await desktopCapturer.getSources({
        types: ["window"],
        thumbnailSize: { width: 1600, height: 1200 },
      });
      return sources
        .find((source) => source.id === id)
        ?.thumbnail.toPNG()
        .toString("base64");
    });
    if (png)
      await testInfo.attach(name, { body: Buffer.from(png, "base64"), contentType: "image/png" });
  };

  try {
    const firstWindow = await harness.firstWindow();
    await waitForWorkspaceByPath(firstWindow, workspacePath);
    await createNamedThread(firstWindow, "Older chat");
    await createNamedThread(firstWindow, "Current chat");
    // One pane only: no close-pane button.
    await expect(firstWindow.getByRole("button", { name: "Close pane" })).toBeHidden();

    await firstWindow.keyboard.press(desktopShortcut("K"));
    await firstWindow.keyboard.type("new window");
    const option = firstWindow.getByTestId("command-palette").getByRole("option").first();
    await expect(option).toContainText("New window");
    await firstWindow.keyboard.press("Enter");
    const two = await expectPanes(harness, ["Current chat", "Current chat"]);
    for (const pane of two)
      await expect(pane.getByRole("button", { name: "Close pane" })).toBeVisible();
    await capture("two-panes");

    // The first pane keeps the sidebar; its entries add more panes to the same window.
    const main = two.find((pane) => pane !== firstWindow)!;
    let sidebarPane = main;
    for (const pane of two)
      if (await pane.getByTestId("sidebar-new-window").isVisible()) sidebarPane = pane;
    await sidebarPane
      .locator(".session-row", { hasText: "Older chat" })
      .first()
      .click({ button: "right" });
    await sidebarPane
      .locator(".floating-menu")
      .getByRole("button", { name: "Open in new window" })
      .click();
    await expectPanes(harness, ["Current chat", "Current chat", "Older chat"]);

    await sidebarPane.getByTestId("sidebar-new-window").click();
    const four = await expectPanes(harness, [
      "Current chat",
      "Current chat",
      "Current chat",
      "Older chat",
    ]);
    await capture("four-panes");
    // Only the pane in the top right corner carries the window's own buttons.
    if (process.platform === "win32") {
      const captions = await Promise.all(
        four.map((pane) => pane.getByRole("button", { name: "Minimize" }).isVisible()),
      );
      expect(captions.filter(Boolean)).toHaveLength(1);
    }

    for (const pane of four)
      if ((await selectedTitle(pane)) === "Older chat")
        await pane.getByRole("button", { name: "Close pane" }).click();
    const three = await expectPanes(harness, ["Current chat", "Current chat", "Current chat"]);

    // Ctrl/Cmd+W closes the pane it is pressed in.
    const target = three.find((pane) => pane !== sidebarPane)!;
    // Playwright's own key presses skip before-input-event, where main handles this shortcut.
    await target.evaluate(() => Object.assign(globalThis, { closeThisPane: true }));
    await harness.electronApp.evaluate(
      async ({ webContents }, modifier) => {
        for (const page of webContents.getAllWebContents()) {
          const marked: unknown = await page
            .executeJavaScript("globalThis.closeThisPane === true")
            .catch(() => false);
          if (!marked) continue;
          page.focus();
          page.sendInputEvent({ type: "keyDown", keyCode: "w", modifiers: [modifier] });
        }
      },
      process.platform === "darwin" ? ("meta" as const) : ("control" as const),
    );
    await expectPanes(harness, ["Current chat", "Current chat"]);
    await expect.poll(() => target.isClosed()).toBe(true);
  } finally {
    await harness.close();
  }

  // New panes start without a sidebar; that must not become the saved choice.
  const relaunched = await launchDesktop(userDataDir, { testMode: "background" });
  try {
    const window = await relaunched.firstWindow();
    expect((await getDesktopState(window)).sidebarCollapsed).toBe(false);
  } finally {
    await relaunched.close();
  }
});
