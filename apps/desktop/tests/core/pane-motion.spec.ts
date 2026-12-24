import { expect, test, type Page } from "@playwright/test";
import { launchDesktop, makeUserDataDir, makeWorkspace } from "../helpers/electron-app";
import { splitViaNewWindow } from "../helpers/panes";

async function motionRate(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const style = document.createElement("style");
    style.textContent = "@keyframes motion-probe { to { opacity: 0.5; } }";
    const probe = document.createElement("div");
    probe.style.animation = "motion-probe 1s linear infinite";
    document.body.append(style, probe);
    await new Promise((resolve) => probe.addEventListener("animationstart", resolve));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const loop = probe.getAnimations()[0]!;
    const times = new Set<unknown>();
    const end = performance.now() + 1000;
    while (performance.now() < end) {
      await new Promise(requestAnimationFrame);
      times.add(loop.currentTime);
    }
    probe.remove();
    style.remove();
    return times.size;
  });
}

test("every pane animates at full speed while its window is active and slowly while it is not", async () => {
  test.setTimeout(90_000);
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [await makeWorkspace("pane-motion")],
    testMode: "background",
  });
  try {
    await harness.firstWindow();
    const panes = await splitViaNewWindow(harness);
    const setActive = (active: boolean) =>
      harness.electronApp.evaluate(({ app, BrowserWindow }, value) => {
        const name = value ? "browser-window-focus" : "browser-window-blur";
        app.emit(name, {}, BrowserWindow.getAllWindows()[0]);
      }, active);
    for (const active of [true, false, true]) {
      await setActive(active);
      for (const pane of panes) {
        const rate = await motionRate(pane);
        if (active) expect(rate).toBeGreaterThan(30);
        else expect(rate).toBeLessThan(20);
      }
    }
  } finally {
    await harness.close();
  }
});
