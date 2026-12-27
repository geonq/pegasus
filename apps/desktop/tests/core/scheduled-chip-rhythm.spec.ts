import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  seedTranscriptMessages,
} from "../helpers/electron-app";
import { captureProof, rect } from "../helpers/ui-chrome";

const TIMELINE_GAP = 16;

test("the scheduled-task chip docks above the composer at its width; transcript rows keep their gap", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [await makeWorkspace("scheduled-chip-rhythm")],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Chip rhythm thread");
    await seedTranscriptMessages(harness, window, { count: 2 });
    const state = await getDesktopState(window);
    await window.evaluate(
      async ({ workspaceId, sessionId }) => {
        await globalThis.window.piApp!.createScheduledTask({
          title: "Rhythm ping",
          instruction: "Say ping",
          schedule: { kind: "interval", everyMs: 60 * 60_000 },
          target: { kind: "existing-thread", workspaceId, sessionId },
        });
      },
      { workspaceId: state.selectedWorkspaceId, sessionId: state.selectedSessionId },
    );
    const chip = window.getByTestId("scheduled-task-chip");
    await expect(chip).toBeVisible();

    const rows = window.locator(".timeline__virtual-row");
    const first = await rect(rows.nth(0));
    const second = await rect(rows.nth(1));
    expect(Math.round(second.y - (first.y + first.height))).toBe(TIMELINE_GAP);

    const composer = await rect(window.getByTestId("composer-surface"));
    const box = await rect(chip);
    expect(Math.round(box.x)).toBe(Math.round(composer.x));
    expect(Math.round(box.width)).toBe(Math.round(composer.width));
    expect(box.y + box.height).toBeLessThanOrEqual(composer.y);
    await captureProof(window, "05-scheduled-chip.png");
  } finally {
    await harness.close();
  }
});
