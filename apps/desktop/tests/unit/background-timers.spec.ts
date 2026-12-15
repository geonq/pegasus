import { expect, test } from "@playwright/test";
import { createJiti } from "jiti";
import type { DesktopAppState, OrchestrationChildThread } from "../../contracts/desktop-state";
import type { BackgroundTimersHost } from "../../electron/application/background-timers";

const jiti = createJiti(__filename);
let BackgroundTimers: typeof import("../../electron/application/background-timers").BackgroundTimers;
test.beforeAll(async () => {
  ({ BackgroundTimers } = await jiti.import<
    typeof import("../../electron/application/background-timers")
  >("../../electron/application/background-timers.ts"));
});

function child(nextRunAt: string): OrchestrationChildThread {
  return {
    id: "child-1",
    supervisionLoop: { status: "monitoring", nextRunAt },
  } as unknown as OrchestrationChildThread;
}

function createHost(firstRunAt: string) {
  let children = [child(firstRunAt)];
  let reconciles = 0;
  let releaseInitialize: () => void = () => {};
  const initializing = new Promise<void>((resolve) => {
    releaseInitialize = resolve;
  });
  const host: BackgroundTimersHost = {
    orchestrationOwner: {
      reconcileDueSupervisionLoops() {
        reconciles += 1;
        // A tick moves the loop a minute out, like the real reconcile does.
        children = [child(new Date(Date.now() + 60_000).toISOString())];
        return { changed: false };
      },
    },
    state: () => ({ orchestrationChildren: children }) as unknown as DesktopAppState,
    initialize: () => initializing,
    emit: () => ({}) as DesktopAppState,
    persistUiState: async () => {},
    fireDueScheduledTasks: async () => ({}) as DesktopAppState,
  };
  return { host, reconciles: () => reconciles, releaseInitialize: () => releaseInitialize() };
}

test("a re-arm while a tick waits on startup does not arm a second tick before nextRunAt advances", async () => {
  const ctx = createHost(new Date(Date.now() + 50).toISOString());
  const timers = new BackgroundTimers(ctx.host, { userDataDir: "unused" });
  timers.scheduleOrchestrationSupervision();
  // The timer fired and its tick waits for startup to finish; startup's last step re-arms.
  await new Promise((resolve) => setTimeout(resolve, 150));
  timers.scheduleOrchestrationSupervision();
  // Old code: the re-arm used the stale nextRunAt, so its timer fires now and starts a second tick.
  await new Promise((resolve) => setTimeout(resolve, 50));
  ctx.releaseInitialize();
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(ctx.reconciles()).toBe(1);
});
