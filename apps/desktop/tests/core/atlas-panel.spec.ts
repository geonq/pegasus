import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { expect, test, type Frame, type Page } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
} from "../helpers/electron-app";
import { captureProof } from "../helpers/ui-chrome";

async function openAtlas(window: Page): Promise<void> {
  const workbench = window.getByTestId("workbench");
  if (!(await workbench.isVisible())) await window.getByTestId("toggle-side-panel").click();
  const chooser = window.getByTestId("workbench-chooser");
  if (!(await chooser.isVisible())) await window.getByTestId("workbench-add-tab").click();
  await chooser.getByRole("button", { name: "Atlas", exact: true }).click();
  await expect(workbench.getByRole("tab", { name: "Atlas", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
}

async function atlasFrame(window: Page): Promise<Frame> {
  const handle = await window.getByTestId("atlas-frame").elementHandle();
  const frame = await handle?.contentFrame();
  if (!frame) throw new Error("Atlas frame has no document");
  return frame;
}

test("the Atlas tab maps the project inside the side panel, sandboxed", async () => {
  test.setTimeout(120_000);
  const workspace = await makeWorkspace("atlas-panel-workspace");
  await mkdir(join(workspace, "src"), { recursive: true });
  await writeFile(
    join(workspace, "src", "main.ts"),
    'import { greet } from "./greet";\nconsole.log(greet("atlas"));\n',
  );
  await writeFile(
    join(workspace, "src", "greet.ts"),
    "export function greet(name: string): string {\n  return `hello ${name}`;\n}\n",
  );
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [workspace],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await window.evaluate(() => globalThis.window.piApp?.setThemeMode("dark"));
    await createNamedThread(window, "Atlas chat");

    // The project menu no longer carries the map; the side panel does.
    await window
      .getByRole("button", { name: `Workspace actions for ${basename(workspace)}`, exact: true })
      .click();
    const menu = window.getByRole("menu", { name: `${basename(workspace)} actions` });
    await expect(menu.getByRole("menuitem", { name: "Open folder" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /map/i })).toHaveCount(0);
    await window.keyboard.press("Escape");

    await openAtlas(window);
    const panel = window.getByTestId("atlas-panel");
    await expect(panel).toHaveAttribute("data-state", "ready", { timeout: 60_000 });
    const frameElement = window.getByTestId("atlas-frame");
    await expect(frameElement).toHaveAttribute("sandbox", "allow-scripts");

    // The template rendered and its script ran: it filled in the project name and the file count.
    const frame = await atlasFrame(window);
    await expect(frame.locator("#main")).toBeVisible();
    await expect(frame.locator("#pname")).toHaveText(basename(workspace));
    await expect(frame.locator("#c-files")).not.toHaveText("");
    expect(await frame.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");

    // The map cannot reach Pegasus or the network.
    const boundary = await frame.evaluate(async () => {
      let parentAccess = "open";
      try {
        const parent = window.parent as unknown as { piApp?: unknown; document?: unknown };
        void parent.piApp;
        void parent.document;
      } catch {
        parentAccess = "blocked";
      }
      let network = "open";
      try {
        await fetch("https://example.com/");
      } catch {
        network = "blocked";
      }
      return {
        origin: (window as unknown as { origin: string }).origin,
        piApp: typeof (window as unknown as { piApp?: unknown }).piApp,
        parentAccess,
        network,
      };
    });
    expect(boundary).toEqual({
      origin: "null",
      piApp: "undefined",
      parentAccess: "blocked",
      network: "blocked",
    });
    await captureProof(window, "atlas-panel-dark.png");

    // The map follows Pegasus into light mode.
    await window.evaluate(() => globalThis.window.piApp?.setThemeMode("light"));
    await expect(
      window.frameLocator('[data-testid="atlas-frame"]').locator('html[data-theme="light"] #pname'),
    ).toHaveText(basename(workspace));
    await captureProof(window, "atlas-panel-light.png");
    const lightFrame = await atlasFrame(window);

    // Rebuild shows the building state, then the map again.
    // Tag the current page: a rebuilt frame is a new document without the tag.
    await lightFrame.evaluate(() =>
      document.documentElement.setAttribute("data-before-rebuild", ""),
    );
    await panel.getByRole("button", { name: "Rebuild", exact: true }).click();
    const rebuilt = window.frameLocator('[data-testid="atlas-frame"]');
    await expect(rebuilt.locator("html:not([data-before-rebuild]) #pname")).toHaveText(
      basename(workspace),
      { timeout: 60_000 },
    );

    // Describe with AI starts the describe chat in this project, as the old menu item did.
    await panel.getByRole("button", { name: "Describe with AI", exact: true }).click();
    await expect(window.locator(".chat-header__title")).toHaveText("Describe project map");
  } finally {
    await harness.close();
  }
});

test("the Atlas tab explains a failed build and offers Rebuild", async () => {
  test.setTimeout(90_000);
  const workspace = await makeWorkspace("atlas-panel-missing");
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [workspace],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Atlas failure chat");
    // A file where the map's .atlas folder goes makes the host's build fail.
    await writeFile(join(workspace, ".atlas"), "not a folder");
    await openAtlas(window);
    const panel = window.getByTestId("atlas-panel");
    await expect(panel).toHaveAttribute("data-state", "failed", { timeout: 60_000 });
    await expect(panel.getByRole("alert")).toContainText("Couldn’t build the map");
    await expect(panel.getByRole("button", { name: "Rebuild", exact: true })).toBeEnabled();
    await expect(window.getByTestId("atlas-frame")).toHaveCount(0);
  } finally {
    await harness.close();
  }
});
