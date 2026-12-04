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

/** A small project with a written story, so every tab and diagram has something to show. */
async function storyWorkspace(name: string): Promise<string> {
  const workspace = await makeWorkspace(name);
  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(join(workspace, ".atlas"), { recursive: true });
  await writeFile(
    join(workspace, "src", "main.ts"),
    'import { greet } from "./greet";\nimport { save } from "./store";\nsave(greet("atlas"));\n',
  );
  await writeFile(
    join(workspace, "src", "greet.ts"),
    "export function greet(name: string): string {\n  return `hello ${name}`;\n}\n",
  );
  await writeFile(
    join(workspace, "src", "store.ts"),
    "export function save(text: string): void {\n  console.log(text);\n}\n",
  );
  await writeFile(
    join(workspace, ".atlas", "story.json"),
    JSON.stringify({
      project: { name: basename(workspace), whatItIs: "Greets someone and stores the greeting." },
      areas: [
        { id: "app", name: "Greeter", col: 0, status: "live", summary: "Greets.", paths: ["src"] },
      ],
      flows: [
        {
          id: "greet",
          name: "Greeting someone",
          trigger: "The script starts",
          steps: [
            { text: "Starts the run", file: "src/main.ts" },
            { text: "Builds the greeting", file: "src/greet.ts", symbol: "greet" },
            { text: "Stores the greeting", file: "src/store.ts", symbol: "save" },
          ],
        },
      ],
    }),
  );
  return workspace;
}

test("the Atlas tabs switch inside the side panel, with back and forward", async () => {
  test.setTimeout(120_000);
  const workspace = await storyWorkspace("atlas-panel-tabs");
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [workspace],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Atlas tabs chat");
    await openAtlas(window);
    await expect(window.getByTestId("atlas-panel")).toHaveAttribute("data-state", "ready", {
      timeout: 60_000,
    });
    const frame = window.frameLocator('[data-testid="atlas-frame"]');
    const blocked: string[] = [];
    window.on("console", (message) => {
      if (message.text().includes("Not allowed to load local resource"))
        blocked.push(message.text());
    });

    for (const view of ["flows", "files", "health", "overview"]) {
      await frame.locator(`.tab[data-view="${view}"]`).click();
      await expect(frame.locator(`#v-${view}`)).toBeVisible();
      await expect(frame.locator(`.tab[data-view="${view}"]`)).toHaveAttribute(
        "aria-current",
        "page",
      );
    }
    expect(blocked).toEqual([]);

    // Back and forward walk the views visited in the panel.
    await frame.getByRole("button", { name: "Back", exact: true }).click();
    await expect(frame.locator("#v-health")).toBeVisible();
    await frame.getByRole("button", { name: "Back", exact: true }).click();
    await expect(frame.locator("#v-files")).toBeVisible();
    await frame.getByRole("button", { name: "Forward", exact: true }).click();
    await expect(frame.locator("#v-health")).toBeVisible();

    // Search: "/" opens it in the panel, and a flow result opens that flow.
    await frame.locator("#v-health h1").click();
    await window.keyboard.press("/");
    await expect(frame.locator("#q")).toBeFocused();
    await window.keyboard.type("Greeting someone");
    await window.keyboard.press("Enter");
    await expect(frame.locator("#v-flows h1")).toHaveText("Greeting someone");

    // No horizontal page overflow at the panel's width.
    const overflow = await frame
      .locator("html")
      .evaluate((html) => html.scrollWidth - html.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  } finally {
    await harness.close();
  }
});

test("a mouse drags the Atlas diagrams, and a click on a node still opens it", async () => {
  test.setTimeout(120_000);
  const workspace = await storyWorkspace("atlas-panel-drag");
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [workspace],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Atlas drag chat");
    await openAtlas(window);
    await expect(window.getByTestId("atlas-panel")).toHaveAttribute("data-state", "ready", {
      timeout: 60_000,
    });
    const frame = window.frameLocator('[data-testid="atlas-frame"]');
    await frame.locator('.tab[data-view="flows"]').click();
    const wrap = frame.locator("#fwrap");
    await expect(wrap).toBeVisible();
    // A mouse opens the diagram at a readable zoom, and the wrapper offers the grab cursor.
    await expect(wrap).toHaveCSS("cursor", "grab");
    await expect(frame.locator(".zpct").first()).not.toHaveText("100%");

    const pan = () =>
      wrap.evaluate((el) => ({
        left: el.scrollLeft,
        z: el.querySelector(".fcanvas")!.getAttribute("style"),
      }));
    const before = await pan();
    await captureProof(window, "atlas-drag-before.png");
    const box = (await wrap.boundingBox())!;
    // The drag starts on a step node: moving past the threshold pans instead of opening it.
    const node = (await frame.locator('.fnode[data-i="1"]').boundingBox())!;
    await window.mouse.move(node.x + 20, node.y + 20);
    await window.mouse.down();
    await window.mouse.move(node.x - 40, node.y + 20, { steps: 6 });
    await window.mouse.move(box.x + 10, node.y + 20, { steps: 6 });
    await window.mouse.up();
    const after = await pan();
    expect(after.left).toBeGreaterThan(before.left + 40);
    await expect(frame.locator("#fprog")).toContainText("Step 1 of 3");
    await captureProof(window, "atlas-drag-after.png");

    // A plain click on a node is still a click.
    await frame.locator('.fnode[data-i="2"]').click();
    await expect(frame.locator("#fprog")).toContainText("Step 3 of 3");

    // Keyboard zoom on the focused diagram.
    const zoomBefore = await frame.locator(".zpct").first().textContent();
    await wrap.focus();
    await window.keyboard.press("+");
    await expect(frame.locator(".zpct").first()).not.toHaveText(zoomBefore ?? "");

    // Ctrl + wheel zooms the diagram; a plain wheel still scrolls the page.
    const zoomed = await frame.locator(".zpct").first().textContent();
    await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await window.keyboard.down("Control");
    await window.mouse.wheel(0, 200);
    await window.keyboard.up("Control");
    await expect(frame.locator(".zpct").first()).not.toHaveText(zoomed ?? "");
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
