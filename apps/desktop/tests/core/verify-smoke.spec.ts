import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  addWorkspaceViaIpc,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  runOrchestrationRuntimeTool,
  seedLocalModelAgentDir,
  startAnsweringModelServer,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";

// The checker's smoke (scripts/verify/smoke.mjs, verify-pi-gui skill): one hidden app with an
// isolated profile and a local stub model walks the core flows and leaves a report and a
// screenshot per flow. PI_VERIFY_OUT names the evidence folder; without it (the core lane) the
// evidence goes to the test's output folder.

type FlowStatus = "passed" | "failed" | "skipped";
interface FlowRecord {
  name: string;
  status: FlowStatus;
  ms: number;
  screenshot?: string;
  note?: string;
  error?: string;
}

const REPLY = "SMOKE_REPLY_OK";
const FLOWS = [
  "app-starts",
  "open-project",
  "create-chat",
  "send-message",
  "model-picker",
  "settings",
  "child-thread-row",
] as const;

test("verify smoke: core desktop flows run in a hidden, isolated app", async ({}, testInfo) => {
  test.setTimeout(180_000);
  const out = process.env.PI_VERIFY_OUT?.trim() || testInfo.outputPath("verify");
  const shots = join(out, "screenshots");
  await mkdir(shots, { recursive: true });
  const server = await startAnsweringModelServer(REPLY);
  const userDataDir = await makeUserDataDir("pi-gui-verify-smoke-");
  const agentDir = join(userDataDir, "agent");
  await seedLocalModelAgentDir(agentDir, server.baseUrl);
  const workspacePath = await makeWorkspace("verify-smoke-project");
  const started = Date.now();
  const flows: FlowRecord[] = FLOWS.map((name) => ({ name, status: "skipped", ms: 0 }));
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const visibility: { at: string; anyWindowVisible: boolean }[] = [];
  let identity: Record<string, unknown> = {};

  const writeReport = async () => {
    const failed = flows.some((flow) => flow.status !== "passed");
    await writeFile(
      join(out, "report.json"),
      `${JSON.stringify(
        {
          sha: process.env.PI_VERIFY_SHA ?? null,
          result: failed ? "failed" : "passed",
          startedAt: new Date(started).toISOString(),
          durationMs: Date.now() - started,
          environment: {
            platform: process.platform,
            testMode: "background",
            provider: `local stub ${server.baseUrl} (fast-test/fast, replies "${REPLY}")`,
            userDataDir,
            workspacePath,
            identity,
            visibility,
          },
          flows,
          consoleErrors,
          pageErrors,
        },
        null,
        2,
      )}\n`,
    );
  };

  const harness = await launchDesktop(userDataDir, {
    agentDir,
    scrubProviderEnv: true,
    testMode: "background",
  });
  // Every window must stay hidden: the smoke runs on the owner's desktop.
  const checkHidden = async (at: string) => {
    const anyWindowVisible = await harness.electronApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().some((window) => window.isVisible()),
    );
    visibility.push({ at, anyWindowVisible });
    expect(anyWindowVisible, `a window became visible (${at})`).toBe(false);
  };

  let window: Page | undefined;
  const run = async (index: number, body: (page: Page) => Promise<string | void>) => {
    const flow = flows[index]!;
    const t0 = Date.now();
    try {
      window ??= await harness.firstWindow();
      const note = await body(window);
      if (note) flow.note = note;
      flow.screenshot = join(
        "screenshots",
        `${String(index + 1).padStart(2, "0")}-${flow.name}.png`,
      );
      await window.screenshot({ path: join(out, flow.screenshot) });
      await checkHidden(flow.name);
      flow.status = "passed";
    } catch (error) {
      flow.status = "failed";
      flow.error =
        error instanceof Error ? error.message.split("\n").slice(0, 6).join("\n") : String(error);
      if (window) {
        flow.screenshot = join(
          "screenshots",
          `${String(index + 1).padStart(2, "0")}-${flow.name}-failed.png`,
        );
        await window.screenshot({ path: join(out, flow.screenshot) }).catch(() => undefined);
      }
      throw error;
    } finally {
      flow.ms = Date.now() - t0;
      await writeReport();
    }
  };

  try {
    await run(0, async (page) => {
      page.on("console", (message) => {
        if (message.type() === "error") consoleErrors.push(message.text().slice(0, 500));
      });
      page.on("pageerror", (error) => pageErrors.push(error.message.slice(0, 500)));
      identity = await harness.electronApp.evaluate(({ app }) => ({
        pid: process.pid,
        appPath: app.getAppPath(),
        userData: app.getPath("userData"),
        testMode: process.env.PI_APP_TEST_MODE ?? null,
      }));
      // The profile must be this run's scratch folder, never the owner's.
      expect(String(identity.userData).toLowerCase()).toBe(userDataDir.toLowerCase());
      await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible({
        timeout: 30_000,
      });
    });

    await run(1, async (page) => {
      await addWorkspaceViaIpc(page, workspacePath);
      const workspace = await waitForWorkspaceByPath(page, workspacePath);
      await expect(page.getByTestId("workspace-list")).toContainText(workspace.name);
      return "added through piApp.addWorkspacePath; the native folder picker is not driven";
    });

    await run(2, async (page) => {
      await page
        .getByRole("complementary")
        .getByRole("button", { name: "New chat", exact: true })
        .click();
      const prompt = page.getByLabel("New thread prompt");
      await expect(prompt).toBeVisible({ timeout: 15_000 });
      await prompt.fill("Smoke first message");
      await page.getByRole("button", { name: "Start thread" }).click();
      await expect(page.getByTestId("composer")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("transcript")).toContainText("Smoke first message");
    });

    await run(3, async (page) => {
      const assistant = page.locator(".timeline-item--assistant .message__content");
      await expect(assistant.first()).toContainText(REPLY, { timeout: 30_000 });
      const before = server.bodies.length;
      await page.getByTestId("composer").fill("Smoke follow-up message");
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(page.getByTestId("transcript")).toContainText("Smoke follow-up message");
      await expect(assistant).toHaveCount(2, { timeout: 30_000 });
      await expect(assistant.nth(1)).toContainText(REPLY);
      expect(server.bodies.length).toBeGreaterThan(before);
      return `stub model received ${server.bodies.length} request(s)`;
    });

    await run(4, async (page) => {
      await page.locator(".model-selector__badge").first().click();
      const dropdown = page.locator(".model-selector__dropdown").first();
      await expect(dropdown).toBeVisible();
      await expect(page.getByLabel("Filter models")).toBeVisible();
      await expect(dropdown).toContainText(/fast/i);
      await page.screenshot({ path: join(shots, "05-model-picker-open.png") });
      await page.keyboard.press("Escape");
      await expect(dropdown).toBeHidden();
      return "open state saved as screenshots/05-model-picker-open.png";
    });

    await run(5, async (page) => {
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.getByRole("button", { name: "Models", exact: true }).click();
      await expect(page.locator(".view-header__title")).toHaveText("Models");
      await page.screenshot({ path: join(shots, "06-settings-models.png") });
      await page.getByRole("button", { name: "Back to app", exact: true }).click();
      await expect(page.getByTestId("composer")).toBeVisible();
      return "Models section saved as screenshots/06-settings-models.png";
    });

    await run(6, async (page) => {
      const state = await getDesktopState(page);
      const sessionRef = {
        workspaceId: state.selectedWorkspaceId!,
        sessionId: state.selectedSessionId!,
      };
      await runOrchestrationRuntimeTool(harness, {
        toolName: "create_child_thread",
        toolCallId: "verify-smoke-child",
        sessionRef,
        params: { prompt: "Smoke child task" },
      });
      await expect
        .poll(
          async () =>
            (await getDesktopState(page)).orchestrationChildren.find(
              (entry) => entry.sourceToolCallId === "verify-smoke-child",
            )?.childSessionId ?? "",
          { timeout: 15_000 },
        )
        .not.toBe("");
      await expect(page.locator(".session-row--child").first()).toBeVisible({ timeout: 15_000 });
      return "child started through the create_child_thread runtime-tool test hook";
    });
  } finally {
    await writeReport();
    await harness.close();
    await server.close();
  }
});
