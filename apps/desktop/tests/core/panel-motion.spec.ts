import { expect, test, type Page } from "@playwright/test";
import {
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";

async function freezeSidebarMotion(page: Page, action: "close" | "open") {
  return page.evaluate(async (sideAction) => {
    const shell = document.querySelector<HTMLElement>(".shell")!;
    const main = document.querySelector<HTMLElement>(".main")!;
    const expected = sideAction === "close" ? "shell--sidebar-closing" : "shell--sidebar-opening";
    document.querySelector<HTMLElement>("[data-testid='sidebar-toggle']")!.click();
    const deadline = performance.now() + 5_000;
    while (!shell.classList.contains(expected) && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const animations = document
      .getAnimations()
      .filter(
        (animation) =>
          animation instanceof CSSAnimation &&
          (animation.animationName === "sidebar-collapse" ||
            animation.animationName === "sidebar-shell-collapse"),
      ) as CSSAnimation[];
    for (const animation of animations) {
      const duration = Number(animation.effect?.getComputedTiming().endTime ?? 0);
      animation.pause();
      animation.currentTime = sideAction === "close" ? duration : 0;
    }
    const mainBox = main.getBoundingClientRect();
    const sidebarBox = document.querySelector<HTMLElement>(".sidebar")?.getBoundingClientRect();
    return {
      reachedPhase: shell.classList.contains(expected),
      animationNames: animations.map((animation) => animation.animationName),
      mainX: mainBox.x,
      sidebarWidth: sidebarBox?.width ?? null,
    };
  }, action);
}

test("the sidebar starts and ends its animation at the layouts it settles in", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir();
  const workspacePath = await makeWorkspace("panel-motion");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspacePath],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspacePath);
    const openMain = await window.locator(".main").boundingBox();
    expect(openMain!.x).toBeGreaterThan(200);

    const closing = await freezeSidebarMotion(window, "close");
    expect(closing.reachedPhase).toBe(true);
    expect(closing.animationNames).toContain("sidebar-collapse");
    expect(closing.sidebarWidth).toBeLessThan(1);
    // The chat column already sits at the collapsed layout before the sidebar unmounts.
    expect(closing.mainX).toBeLessThan(1);
    await expect(window.locator("aside.sidebar")).toHaveCount(0);
    await expect.poll(async () => (await window.locator(".main").boundingBox())!.x).toBe(0);

    const opening = await freezeSidebarMotion(window, "open");
    expect(opening.reachedPhase).toBe(true);
    expect(opening.animationNames).toContain("sidebar-collapse");
    expect(opening.sidebarWidth).toBeLessThan(1);
    // The chat column starts from the collapsed layout and only then moves right.
    expect(opening.mainX).toBeLessThan(1);
    await expect(window.locator(".shell")).not.toHaveClass(/shell--sidebar-opening/);
    await expect
      .poll(async () => Math.round((await window.locator(".main").boundingBox())!.x))
      .toBe(Math.round(openMain!.x));
  } finally {
    await harness.close();
  }
});
