import { basename } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  jumpTimelineToBottom,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedTranscriptMessages,
} from "../helpers/electron-app";
import {
  blurReach,
  captureProof,
  HT,
  rect,
  spreadContrast,
  windowsHitTest,
} from "../helpers/ui-chrome";

/** The shared acrylic: the opaque 32px blur filter from index.html, then saturation. */
const GLASS = /url\("#float-blur"\) saturate\(1\.8\)/;
/**
 * Sharpness of the backdrop seen through the blur alone, as a share of the bare backdrop's.
 * Measured 2026-12-02 in background mode over translucent stripes: the old CSS blur(32px) left
 * 0.065-0.184 on these surfaces (text behind still readable over window glass), the opaque
 * filter 0.000-0.003.
 */
const MAX_BLUR_REACH = 0.03;

/** The surface's own fill and blur, and every ancestor that would cut its blur off. */
async function glassOf(surface: Locator) {
  return surface.evaluate((node) => {
    const roots: string[] = [];
    for (let el = node.parentElement; el; el = el.parentElement) {
      const cs = getComputedStyle(el);
      if (
        cs.backdropFilter !== "none" ||
        cs.filter !== "none" ||
        Number(cs.opacity) < 1 ||
        cs.maskImage !== "none" ||
        /opacity|filter|mask/.test(cs.willChange)
      )
        roots.push(el.className || el.tagName);
    }
    const cs = getComputedStyle(node);
    return { backdrop: cs.backdropFilter, background: cs.backgroundColor, roots };
  });
}

/** Style checks plus the pixel check: what lies behind the surface really is smeared. */
async function expectGlass(window: Page, name: string, surface: Locator) {
  await expect(surface).toBeVisible();
  const glass = await glassOf(surface);
  expect(glass.backdrop, name).toMatch(GLASS);
  // About 86% of the surface colour: acrylic, not solid and not see-through.
  const alpha = Number(/rgba\([^)]*,\s*([\d.]+)\)/.exec(glass.background)?.[1] ?? 1);
  expect(alpha, name).toBeGreaterThanOrEqual(0.8);
  expect(alpha, name).toBeLessThanOrEqual(0.9);
  expect(glass.roots, name).toEqual([]);
  const reach = await blurReach(window, surface);
  console.log(
    `[blur] ${name}: backdrop sharpness ${reach.bare.toFixed(2)} bare, ${reach.blurred.toFixed(2)} through the blur (${reach.ratio.toFixed(3)})`,
  );
  // Stripes behind it give it something sharp to blur, or the check would prove nothing.
  expect(reach.bare, `${name} has detail behind it`).toBeGreaterThan(10);
  expect(reach.ratio, `${name} blurs its backdrop`).toBeLessThan(MAX_BLUR_REACH);
}

async function seedLongTranscript(
  harness: Parameters<typeof seedTranscriptMessages>[0],
  window: Page,
) {
  await seedTranscriptMessages(harness, window, {
    count: 24,
    textFactory: (i) =>
      `Row ${i}: the quick brown fox jumps over the lazy dog while the transcript keeps going with more readable words across the whole column width.`,
  });
  await jumpTimelineToBottom(window);
}

for (const mode of ["dark", "light"] as const) {
  test(`every floating surface blurs the content behind it (${mode})`, async () => {
    test.setTimeout(150_000);
    const workspaces: string[] = [];
    for (let i = 1; i <= 8; i += 1) workspaces.push(await makeWorkspace(`floating-glass-${i}`));
    const harness = await launchDesktop(await makeUserDataDir(), {
      initialWorkspaces: workspaces,
      testMode: "background",
    });
    try {
      const window = await harness.firstWindow();
      await window.evaluate((next) => globalThis.window.piApp?.setThemeMode(next), mode);
      const first = basename(workspaces[0]!);
      await createNamedThread(window, "Glass target thread", { workspaceName: first });
      await createNamedThread(window, "Glass thread", { workspaceName: first });
      await seedLongTranscript(harness, window);

      // Slash menu over the transcript, also checked the original way: text behind it is a smear.
      const composer = window.getByTestId("composer");
      await composer.fill("/");
      const slash = window.getByTestId("slash-menu");
      await expectGlass(window, "slash menu", slash);
      await captureProof(window, `glass-slash-menu-${mode}.png`);
      const box = await rect(slash);
      const clip = { x: box.x + 16, y: box.y + 16, width: box.width - 32, height: box.height - 32 };
      await slash.evaluate((node) => {
        for (const child of Array.from(node.children))
          (child as HTMLElement).style.visibility = "hidden";
      });
      const throughGlass = spreadContrast(await window.screenshot({ clip }));
      await slash.evaluate((node) => ((node as HTMLElement).style.visibility = "hidden"));
      const bare = spreadContrast(await window.screenshot({ clip }));
      expect(bare).toBeGreaterThan(4.5);
      expect(throughGlass).toBeLessThan(1.5);
      await slash.evaluate((node) => {
        (node as HTMLElement).style.visibility = "";
        for (const child of Array.from(node.children)) (child as HTMLElement).style.visibility = "";
      });
      await composer.fill("");

      await window.locator(".model-selector__badge").first().click();
      await expectGlass(window, "model menu", window.locator(".model-selector__dropdown").first());
      await window.keyboard.press("Escape");

      await window.locator(".topbar .topbar__tooltip-wrap").hover();
      await expect(window.locator(".topbar .topbar__tooltip")).toHaveCSS("opacity", "1");
      await expectGlass(window, "header tooltip", window.locator(".topbar .topbar__tooltip"));

      // Sidebar surfaces: hover card, a chat's right-click menu, and a project's ⋯ menu over
      // the list of projects (first and last).
      const row = window.locator(".session-row", { hasText: "Glass target thread" }).first();
      await window.mouse.move(700, 400);
      await row.hover();
      const card = window.getByTestId("thread-hover-card");
      await expectGlass(window, "chat hover card", card);
      await window.mouse.move(700, 400);
      await expect(card).toHaveCount(0);
      await row.click({ button: "right" });
      await expectGlass(window, "chat menu", window.locator(".floating-menu [role=menu]"));
      await window.keyboard.press("Escape");
      for (const workspace of [workspaces[0]!, workspaces.at(-1)!]) {
        const name = basename(workspace);
        const button = window.getByRole("button", {
          name: `Workspace actions for ${name}`,
          exact: true,
        });
        await button.scrollIntoViewIfNeeded();
        await button.click();
        const menu = window.getByRole("menu", { name: `${name} actions`, exact: true });
        await expectGlass(window, `project menu (${name})`, menu);
        await captureProof(window, `glass-project-menu-${name}-${mode}.png`);
        await window.keyboard.press("Escape");
      }

      await window.keyboard.press(desktopShortcut("K"));
      await expectGlass(window, "command palette", window.getByTestId("command-palette"));
      await captureProof(window, `glass-command-palette-${mode}.png`);
      // Measuring hid its input for a moment, which took focus away; Escape goes to the input.
      await window.getByTestId("command-palette-input").press("Escape");
      await expect(window.getByTestId("command-palette")).toHaveCount(0);

      // The chat switcher, from the composer as in thread-switcher.spec.ts.
      await composer.click();
      await window.keyboard.down("Control");
      await window.keyboard.press("Tab");
      await expectGlass(window, "chat switcher", window.locator(".thread-switcher__panel"));
      await window.keyboard.press("Escape");
      await window.keyboard.up("Control");

      // Surfaces that need a long setup carry the same class rule; check each one's computed style.
      const others = await window.evaluate(() =>
        [
          "context-meter__card",
          "undo-toast",
          "attention-toast",
          "timeline-jump",
          "tree-modal",
          "extension-dialog",
          "scheduled-editor",
          "annotation-editor",
          "annotation-chip__list",
          "chart-tooltip-panel",
        ].map((name) => {
          const probe = document.createElement("div");
          probe.className = name;
          document.body.append(probe);
          const backdrop = getComputedStyle(probe).backdropFilter;
          probe.remove();
          return `${name}: ${backdrop}`;
        }),
      );
      for (const line of others) expect(line).toMatch(GLASS);

      // The glass never sits on the window's drag strips: Windows still moves the window there.
      if (process.platform === "win32") {
        const top = await rect(window.locator(".sidebar__top"));
        const header = await rect(window.getByTestId("topbar"));
        const codes = await windowsHitTest(harness, [
          { x: top.x + top.width / 2, y: top.y + 12 },
          { x: header.x + 360, y: header.y + header.height / 2 },
        ]);
        expect(codes).toEqual([HT.caption, HT.caption]);
      }
    } finally {
      await harness.close();
    }
  });
}
