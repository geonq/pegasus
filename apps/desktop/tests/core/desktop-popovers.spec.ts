import { basename, join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  createNamedThread,
  jumpTimelineToBottom,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  openNewThread,
  seedAgentDir,
  seedTranscriptMessages,
  writeProjectExtension,
} from "../helpers/electron-app";
import { captureProof, edgeEnergy, rect, spreadContrast } from "../helpers/ui-chrome";

// Reports "full" like the Pi permissions extension does, so the composer shows its permission chip.
const permissionExtension = String.raw`
export default function permissionExtension(pi) {
  pi.registerCommand("permissions", { description: "Set permissions", handler: async () => {} });
  pi.on("session_start", (_event, ctx) => ctx.ui.setStatus("pi-permission", "full"));
}
`;

/** Computed blur of a floating surface and every ancestor that would stop it at a backdrop root. */
async function acrylicOf(surface: Locator) {
  return surface.evaluate((node) => {
    const roots: string[] = [];
    for (let el = node.parentElement; el; el = el.parentElement) {
      const cs = getComputedStyle(el);
      if (
        cs.backdropFilter !== "none" ||
        cs.filter !== "none" ||
        Number(cs.opacity) < 1 ||
        cs.maskImage !== "none" ||
        cs.clipPath !== "none" ||
        cs.mixBlendMode !== "normal" ||
        /opacity|filter|mask/.test(cs.willChange)
      )
        roots.push(String(el.className || el.tagName));
    }
    return { backdrop: getComputedStyle(node).backdropFilter, roots };
  });
}

async function expectAcrylic(surface: Locator) {
  const acrylic = await acrylicOf(surface);
  expect(acrylic.backdrop).toMatch(/url\("#float-blur"\) saturate\(1\.8\)/);
  expect(acrylic.roots).toEqual([]);
}

/**
 * Where a menu is cut off: its box outside the window, inside an ancestor that clips its overflow,
 * or items that a click would not reach because something else is drawn on top of them.
 */
async function clippingOf(menu: Locator) {
  return menu.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const problems: string[] = [];
    if (box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > innerHeight)
      problems.push(`outside the window: ${JSON.stringify(box)}`);
    for (let el = node.parentElement; el && el !== document.body; el = el.parentElement) {
      const cs = getComputedStyle(el);
      if (cs.overflowX === "visible" && cs.overflowY === "visible" && cs.clipPath === "none")
        continue;
      const clip = el.getBoundingClientRect();
      if (
        box.left < clip.left ||
        box.top < clip.top ||
        box.right > clip.right ||
        box.bottom > clip.bottom
      )
        problems.push(`clipped by ${String(el.className || el.tagName)}`);
    }
    for (const item of Array.from(node.querySelectorAll<HTMLElement>("[role=menuitem]"))) {
      const r = item.getBoundingClientRect();
      for (const [x, y] of [
        [r.left + 2, r.top + r.height / 2],
        [r.right - 2, r.top + r.height / 2],
      ] as const) {
        if (!node.contains(document.elementFromPoint(x, y)))
          problems.push(`"${item.textContent}" covered at ${Math.round(x)},${Math.round(y)}`);
      }
    }
    return problems;
  });
}

async function setTheme(window: Page, mode: "dark" | "light") {
  await window.evaluate((next) => globalThis.window.piApp?.setThemeMode(next), mode);
  await window.waitForTimeout(300);
}

test("the project menu floats over the sidebar, whole and frosted, even on the last project", async () => {
  test.setTimeout(120_000);
  const workspaces: string[] = [];
  for (let i = 1; i <= 14; i += 1) workspaces.push(await makeWorkspace(`menu-project-${i}`));
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: workspaces,
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await setTheme(window, "dark");
    for (const index of [0, workspaces.length - 1]) {
      const name = basename(workspaces[index]!);
      const button = window.getByRole("button", {
        name: `Workspace actions for ${name}`,
        exact: true,
      });
      await button.scrollIntoViewIfNeeded();
      await button.click();
      const menu = window.getByRole("menu", { name: `${name} actions`, exact: true });
      await expect(menu).toBeVisible();
      await expect(menu.getByRole("menuitem", { name: "Remove", exact: true })).toBeVisible();
      await captureProof(window, `project-menu-${index === 0 ? "first" : "last"}-dark.png`);
      expect(await clippingOf(menu)).toEqual([]);
      await expectAcrylic(menu);
      // Anchored to its button: right edges line up, and it opens just below or just above it.
      const anchor = await rect(button);
      const box = await rect(menu);
      expect(Math.abs(box.x + box.width - (anchor.x + anchor.width))).toBeLessThanOrEqual(1);
      const below = box.y >= anchor.y + anchor.height;
      const above = box.y + box.height <= anchor.y;
      expect(below || above).toBe(true);
      // Escape closes it and gives focus back to the button.
      await window.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(button).toBeFocused();
    }

    // The other sidebar menus: a chat's right-click menu on the last row.
    await createNamedThread(window, "Menu check chat", {
      workspaceName: basename(workspaces.at(-1)!),
    });
    const row = window.locator(".session-row", { hasText: "Menu check chat" }).first();
    await row.click({ button: "right" });
    const rowMenu = window.locator(".floating-menu").getByRole("menu");
    await expect(rowMenu).toBeVisible();
    expect(await clippingOf(rowMenu)).toEqual([]);
    await expectAcrylic(rowMenu);
    await window.keyboard.press("Escape");
  } finally {
    await harness.close();
  }
});

test("popovers, the permission menu and the sidebar toggle tooltip sit where they belong", async () => {
  test.setTimeout(120_000);
  const workspace = await makeWorkspace("popover-workspace");
  await writeProjectExtension(workspace, "permission-extension.ts", permissionExtension);
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [workspace],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Popover thread");
    await seedTranscriptMessages(harness, window, {
      count: 24,
      textFactory: (i) =>
        `Row ${i}: the quick brown fox jumps over the lazy dog while the transcript keeps going with more readable words across the whole column width.`,
    });
    await jumpTimelineToBottom(window);

    for (const mode of ["dark", "light"] as const) {
      await setTheme(window, mode);

      // Sidebar toggle tooltip: beside the button, vertically centred on it, never over the rows below.
      await window.mouse.move(400, 400);
      const toggle = window.getByTestId("sidebar-toggle");
      await toggle.hover();
      const tooltip = window.locator(".sidebar-toggle__tooltip");
      await expect(tooltip).toHaveCSS("opacity", "1");
      await captureProof(window, `sidebar-toggle-tooltip-${mode}.png`);
      await expectAcrylic(tooltip);
      const button = await rect(toggle);
      const tip = await rect(tooltip);
      expect(tip.x).toBeGreaterThanOrEqual(button.x + button.width + 4);
      expect(Math.abs(tip.y + tip.height / 2 - (button.y + button.height / 2))).toBeLessThanOrEqual(
        1,
      );

      // Model picker over the transcript.
      await window.mouse.move(400, 400);
      await window.locator(".model-selector__badge").first().click();
      const dropdown = window.locator(".model-selector__dropdown").first();
      await expect(dropdown).toBeVisible();
      await captureProof(window, `model-picker-${mode}.png`);
      await expectAcrylic(dropdown);
      // With the rows hidden, only what shows through the acrylic is left: a smear, not text.
      const box = await rect(dropdown);
      await dropdown.evaluate((node) => {
        for (const child of Array.from(node.children))
          (child as HTMLElement).style.visibility = "hidden";
      });
      const through = spreadContrast(
        await window.screenshot({
          clip: { x: box.x + 8, y: box.y + 8, width: box.width - 16, height: box.height - 16 },
        }),
      );
      console.log(`[proof] ${mode} model picker see-through contrast ${through.toFixed(2)}`);
      expect(through).toBeLessThan(1.5);
      await window.keyboard.press("Escape");

      // Permission menu: every label whole, its description below it.
      const chip = window.getByRole("button", { name: /^Permissions:/ });
      await chip.click();
      const menu = window
        .locator(".model-selector", { has: chip })
        .locator(".model-selector__dropdown");
      await expect(menu).toBeVisible();
      await captureProof(window, `permission-menu-${mode}.png`);
      await expectAcrylic(menu);
      const rows = menu.locator(".model-selector__item");
      await expect(rows).toHaveCount(4);
      for (const row of await rows.all()) {
        const label = await rect(row.locator(".model-selector__item-label"));
        const meta = await rect(row.locator(".model-selector__item-meta"));
        expect(meta.y).toBeGreaterThanOrEqual(label.y + label.height - 1);
        const clipped = await row
          .locator(".model-selector__item-label")
          .evaluate((node) => node.scrollWidth > node.clientWidth);
        expect(clipped).toBe(false);
      }
      await expect(menu.getByText("Full access", { exact: true })).toBeVisible();
      await window.keyboard.press("Escape");
    }
  } finally {
    await harness.close();
  }
});

test("the effort menu stays whole in a short window, even after the prompt has grown", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  await seedAgentDir(agentDir);
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [await makeWorkspace("effort-menu-workspace")],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await harness.electronApp.evaluate(({ BrowserWindow }) => {
      // The window's minimum height: as short as it gets.
      BrowserWindow.getAllWindows()[0]?.setSize(1000, 400);
    });
    await expect
      .poll(() => window.evaluate(() => globalThis.window.innerHeight))
      .toBeLessThanOrEqual(600);
    await openNewThread(window);
    // A few lines of text push the composer's chips toward the window bottom.
    await window
      .getByTestId("new-thread-composer")
      .fill("line one\nline two\nline three\nline four\nline five\nline six");
    const effort = window.locator(".new-thread__hint .model-selector__badge").nth(1);
    await effort.click();
    const menu = window.locator(".new-thread__hint .model-selector__dropdown").first();
    await expect(menu).toBeVisible();
    await captureProof(window, "effort-menu-short-window.png");
    expect(await clippingOf(menu)).toEqual([]);
    await expectAcrylic(menu);
    // Every level is inside the window and clickable.
    for (const item of await menu.locator(".model-selector__item").all()) {
      await expect(item).toBeInViewport({ ratio: 1 });
    }
    await window.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  } finally {
    await harness.close();
  }
});

test("the composer is borderless glass: transcript text scrolling under it is a smear", async () => {
  test.setTimeout(90_000);
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [await makeWorkspace("composer-glass-workspace")],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Composer glass thread");
    await seedTranscriptMessages(harness, window, {
      count: 24,
      textFactory: (i) =>
        `Row ${i}: the quick brown fox jumps over the lazy dog while the transcript keeps going with more readable words across the whole column width.`,
    });
    await jumpTimelineToBottom(window);
    for (const mode of ["dark", "light"] as const) {
      await setTheme(window, mode);
      const surface = window.getByTestId("composer-surface");
      // No outline: the box is drawn by the blur alone.
      await expect(surface).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
      // At the bottom the last row ends above the composer, not under it.
      const last = await rect(window.locator("[data-message-id]").last());
      const box = await rect(surface);
      expect(last.y + last.height).toBeLessThanOrEqual(box.y);
      // Scrolled up a little, rows pass under it.
      await window.getByTestId("timeline-pane").evaluate((pane) => {
        pane.scrollTop -= 160;
      });
      await window.waitForTimeout(200);
      await captureProof(window, `composer-glass-${mode}.png`);
      const clip = {
        x: Math.round(box.x + 24),
        y: Math.round(box.y + 12),
        width: Math.round(box.width - 48),
        height: Math.round(box.height - 24),
      };
      await surface.evaluate((node) => {
        for (const child of Array.from(node.children))
          (child as HTMLElement).style.visibility = "hidden";
      });
      const through = edgeEnergy(await window.screenshot({ clip }), clip.width);
      await surface.evaluate((node) => ((node as HTMLElement).style.visibility = "hidden"));
      const bare = edgeEnergy(await window.screenshot({ clip }), clip.width);
      await surface.evaluate((node) => {
        (node as HTMLElement).style.visibility = "";
        for (const child of Array.from(node.children)) (child as HTMLElement).style.visibility = "";
      });
      console.log(
        `[proof] ${mode} composer: text behind ${bare.toFixed(2)} bare, ${through.toFixed(2)} through the glass`,
      );
      // Sharpness (edge energy) of what shows through, as a share of the bare text's.
      expect(bare).toBeGreaterThan(3);
      // why: clear glass smears only where text is, so the smear's own soft rim counts too.
      expect(through / bare).toBeLessThan(0.12);
      await jumpTimelineToBottom(window);
    }
  } finally {
    await harness.close();
  }
});
