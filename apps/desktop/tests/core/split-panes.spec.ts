import { basename } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  selectSidePanel,
  waitForWorkspaceByPath,
  type DesktopHarness,
} from "../helpers/electron-app";

// tmux-style panes (electron/windows/split-window.ts): the prefix Ctrl/Cmd+Shift+B, then a key.
const platformModifier = process.platform === "darwin" ? "meta" : "control";
/** Native windows only; each pane is a page of its own, so Playwright's page count differs. */
async function nativeWindowCount(harness: DesktopHarness): Promise<number> {
  return harness.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
}

/** The app's pages: the window's own and every pane's, with their pane marker. */
async function appPages(harness: DesktopHarness) {
  return harness.electronApp.evaluate(async ({ BrowserWindow, webContents }) => {
    const windowIds = new Set(BrowserWindow.getAllWindows().map((window) => window.webContents.id));
    const pages = webContents.getAllWebContents().filter((page) => !page.isDestroyed());
    return Promise.all(
      pages.map(async (page) => ({
        id: page.id,
        isWindowPage: windowIds.has(page.id),
        focused: page.isFocused(),
        pane: (await page
          .executeJavaScript("document.documentElement.dataset.pane ?? null", true)
          .catch(() => null)) as string | null,
        // The preload runs in every page, so the URL tells an app page from a retired one.
        hasApp: page.getURL() !== "about:blank" && page.getURL() !== "",
      })),
    );
  });
}

/** Presses the pane prefix (Ctrl/Cmd+Shift+B) and then `key` in the page with id `pageId`. */
async function paneChord(
  harness: DesktopHarness,
  pageId: number,
  key: { keyCode: string; shift?: boolean },
): Promise<void> {
  await harness.electronApp.evaluate(
    ({ webContents }, payload) => {
      const page = webContents.fromId(payload.pageId);
      page?.sendInputEvent({
        type: "keyDown",
        keyCode: "B",
        modifiers: [payload.modifier, "shift"],
      });
      page?.sendInputEvent({
        type: "keyDown",
        keyCode: payload.keyCode,
        modifiers: payload.shift ? ["shift"] : [],
      });
    },
    { pageId, modifier: platformModifier, ...key },
  );
}

test("splits a window into tmux-style panes that each show the app", async () => {
  test.setTimeout(120_000);

  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("multi-window-panes");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const workspaceName = basename(workspacePath);
    const firstWindow = await harness.firstWindow();
    await waitForWorkspaceByPath(firstWindow, workspacePath);
    await createNamedThread(firstWindow, "Pane thread", { workspaceName });
    const [windowPage] = await appPages(harness);
    expect(windowPage?.isWindowPage).toBe(true);

    // Prefix then % splits right: two panes replace the window's page, still one window.
    await paneChord(harness, windowPage!.id, { keyCode: "%", shift: true });
    await expect
      .poll(
        async () => (await appPages(harness)).filter((page) => page.pane && page.hasApp).length,
        {
          timeout: 20_000,
        },
      )
      .toBe(2);
    expect(await nativeWindowCount(harness)).toBe(1);
    // The window's own page left the app; the panes show it now.
    await expect
      .poll(
        async () => (await appPages(harness)).find((page) => page.id === windowPage!.id)?.hasApp,
      )
      .toBe(false);
    // Each pane opens the chat the window showed.
    await expect
      .poll(async () => {
        const titles: unknown[] = await harness.electronApp.evaluate(async ({ webContents }) =>
          Promise.all(
            webContents
              .getAllWebContents()
              .map((page) =>
                page
                  .executeJavaScript(
                    "document.documentElement.dataset.pane ? window.piApp.getState().then((s) => s.workspaces.flatMap((w) => w.sessions).find((c) => c.id === s.selectedSessionId)?.title ?? null) : undefined",
                    true,
                  )
                  .catch(() => undefined),
              ),
          ),
        );
        return titles.filter((title) => title !== undefined);
      })
      .toEqual(["Pane thread", "Pane thread"]);
    // Exactly one pane has the keyboard and draws the outline.
    await expect
      .poll(async () => (await appPages(harness)).filter((page) => page.pane === "focused").length)
      .toBe(1);

    // Prefix then " splits the focused pane down: three panes.
    const focusedPane = (await appPages(harness)).find((page) => page.pane === "focused")!;
    await paneChord(harness, focusedPane.id, { keyCode: '"', shift: true });
    await expect
      .poll(
        async () => (await appPages(harness)).filter((page) => page.pane && page.hasApp).length,
        {
          timeout: 20_000,
        },
      )
      .toBe(3);

    // Prefix then z zooms the focused pane to the whole window, and again restores the split.
    const newest = (await appPages(harness)).find((page) => page.pane === "focused")!;
    const paneWidths = () =>
      harness.electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]!
          .contentView.children.slice(1)
          .filter((view) => view.getVisible())
          .map((view) => view.getBounds().width),
      );
    const windowWidth = await harness.electronApp.evaluate(
      ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getContentSize()[0],
    );
    await paneChord(harness, newest.id, { keyCode: "z" });
    await expect.poll(paneWidths).toEqual([windowWidth]);
    await paneChord(harness, newest.id, { keyCode: "z" });
    await expect.poll(async () => (await paneWidths()).length).toBe(3);

    // Prefix then x closes the focused pane; the window stays with two.
    await paneChord(harness, newest.id, { keyCode: "x" });
    await expect
      .poll(async () => (await appPages(harness)).filter((page) => page.pane).length, {
        timeout: 20_000,
      })
      .toBe(2);
    expect(await nativeWindowCount(harness)).toBe(1);
  } finally {
    await harness.close();
  }
});

test("keeps a window's terminal running when the window splits into panes", async () => {
  test.setTimeout(120_000);

  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("multi-window-pane-terminal");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });

  try {
    const workspaceName = basename(workspacePath);
    const firstWindow = await harness.firstWindow();
    await waitForWorkspaceByPath(firstWindow, workspacePath);
    await createNamedThread(firstWindow, "Pane terminal thread", { workspaceName });
    await selectSidePanel(firstWindow, "Terminal");
    const terminal = firstWindow.getByTestId("integrated-terminal");
    await expect(terminal).toBeVisible();
    await terminal.locator(".xterm").click();
    await firstWindow.keyboard.type("printf 'BEFORE_SPLIT\\n'");
    await firstWindow.keyboard.press("Enter");
    await expect(terminal.locator(".xterm-rows")).toContainText("BEFORE_SPLIT", {
      timeout: 15_000,
    });

    const [windowPage] = await appPages(harness);
    await paneChord(harness, windowPage!.id, { keyCode: "%", shift: true });
    await expect
      .poll(
        async () => (await appPages(harness)).filter((page) => page.pane && page.hasApp).length,
        {
          timeout: 20_000,
        },
      )
      .toBe(2);

    // The first pane took over the window's terminal: its scrollback is still there.
    const panes = harness.electronApp.windows().filter((page) => page !== firstWindow);
    await expect
      .poll(
        async () => {
          for (const page of panes) {
            const text = await page
              .getByTestId("integrated-terminal")
              .locator(".xterm-rows")
              .textContent({ timeout: 1_000 })
              .catch(() => "");
            if (text?.includes("BEFORE_SPLIT")) return true;
          }
          return false;
        },
        { timeout: 20_000 },
      )
      .toBe(true);
  } finally {
    await harness.close();
  }
});
