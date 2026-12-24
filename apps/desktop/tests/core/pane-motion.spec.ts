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

test("panes animate at full speed only while their window is active and someone is there", async () => {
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
    const setIdleSeconds = (seconds: number) =>
      harness.electronApp.evaluate(({ powerMonitor }, value) => {
        powerMonitor.getSystemIdleTime = () => value;
      }, seconds);
    const expectSpeed = async (full: boolean) => {
      for (const pane of panes) {
        const rate = expect.poll(() => motionRate(pane), { timeout: 10_000 });
        if (full) await rate.toBeGreaterThan(30);
        else await rate.toBeLessThan(20);
      }
    };
    await setIdleSeconds(0);
    for (const active of [true, false, true]) {
      await setActive(active);
      await expectSpeed(active);
    }
    await setIdleSeconds(120);
    await expectSpeed(false);
    await setIdleSeconds(0);
    await expectSpeed(true);
  } finally {
    await harness.close();
  }
});
