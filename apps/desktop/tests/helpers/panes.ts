import { expect, type Page } from "@playwright/test";
import { getDesktopState, type DesktopHarness } from "./electron-app";

/**
 * Presses New window in an unsplit window. The window's own page goes blank at the first split, so
 * use the returned pages from then on: the pane that took over its chat, then the new pane. The
 * window is widened and the new pane's sidebar opened, so both panes show the full layout.
 */
export async function splitViaNewWindow(harness: DesktopHarness): Promise<[Page, Page]> {
  const existing = new Set(harness.electronApp.windows());
  await harness.electronApp.evaluate(
    ({ BrowserWindow }, modifier) => {
      const window = BrowserWindow.getAllWindows()[0];
      window?.setContentSize(2400, 980);
      window?.webContents.sendInputEvent({
        type: "keyDown",
        keyCode: "n",
        modifiers: [modifier, "shift"],
      });
    },
    process.platform === "darwin" ? ("meta" as const) : ("control" as const),
  );
  const opened = () => harness.electronApp.windows().filter((page) => !existing.has(page));
  await expect.poll(() => opened().length, { timeout: 15_000 }).toBe(2);
  const pages = opened();
  for (const page of pages) {
    await page.waitForFunction(() => Boolean(globalThis.window.piApp), undefined, {
      timeout: 15_000,
    });
  }
  const collapsed = await Promise.all(
    pages.map(async (page) => (await getDesktopState(page)).sidebarCollapsed),
  );
  const added = pages[collapsed.indexOf(true)];
  const first = pages[collapsed.indexOf(false)];
  if (!added || !first) throw new Error("Expected the first pane and one new, collapsed pane.");
  await added.evaluate(() => globalThis.window.piApp.setSidebarCollapsed(false));
  return [first, added];
}
