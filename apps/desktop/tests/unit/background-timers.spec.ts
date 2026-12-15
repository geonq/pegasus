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
  return {
    host,
    reconciles: () => reconciles,
    initializes: () => initializes,
    releaseInitialize: () => releaseInitialize(),
  };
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

// A host whose startup and reconcile can fail on the first call; each successful reconcile moves the
// loop `advanceMs` out, like the real one.
function createFlakyHost(options: {
  readonly advanceMs: number;
  readonly alwaysFailInitialize?: boolean;
  readonly failInitializeOnce?: boolean;
  readonly failReconcileOnce?: boolean;
}) {
  let children = [child(new Date(Date.now() + 30).toISOString())];
  let reconciles = 0;
  let initializes = 0;
  let reconcileCalls = 0;
  const host: BackgroundTimersHost = {
    orchestrationOwner: {
      reconcileDueSupervisionLoops() {
        reconcileCalls += 1;
        if (options.failReconcileOnce && reconcileCalls === 1) throw new Error("reconcile failed");
        reconciles += 1;
        children = [child(new Date(Date.now() + options.advanceMs).toISOString())];
        return { changed: false };
      },
    },
    state: () => ({ orchestrationChildren: children }) as unknown as DesktopAppState,
    initialize: async () => {
      initializes += 1;
      if (options.alwaysFailInitialize || (options.failInitializeOnce && initializes === 1))
        throw new Error("initialize failed");
    },
    emit: () => ({}) as DesktopAppState,
    persistUiState: async () => {},
    fireDueScheduledTasks: async () => ({}) as DesktopAppState,
  };
  return {
    host,
    reconciles: () => reconciles,
    initializes: () => initializes,
    nextRunAt: () => children[0]?.supervisionLoop?.nextRunAt,
  };
}

test("after a tick completes, the timer is re-armed at the advanced nextRunAt and fires again", async () => {
  const ctx = createFlakyHost({ advanceMs: 100 });
  const timers = new BackgroundTimers(ctx.host, { userDataDir: "unused" });
  timers.scheduleOrchestrationSupervision();
  await expect.poll(() => ctx.reconciles(), { timeout: 3000 }).toBeGreaterThanOrEqual(2);
});

for (const failing of ["failInitializeOnce", "failReconcileOnce"] as const) {
  test(`a tick whose ${failing === "failInitializeOnce" ? "initialize" : "reconcile"} throws resets the guard, so the next tick still fires`, async () => {
    const errors = console.error;
    console.error = () => {};
    try {
      const ctx = createFlakyHost({ advanceMs: 60_000, [failing]: true });
      const timers = new BackgroundTimers(ctx.host, {
        userDataDir: "unused",
        supervisionRetryBackoffMs: 40,
      });
      timers.scheduleOrchestrationSupervision();
      await expect.poll(() => ctx.reconciles(), { timeout: 3000 }).toBe(1);
    } finally {
      console.error = errors;
    }
  });
}

test("a tick that keeps failing retries on a backoff instead of spinning", async () => {
  const errors = console.error;
  console.error = () => {};
  try {
    const ctx = createFlakyHost({ advanceMs: 60_000, alwaysFailInitialize: true });
    const timers = new BackgroundTimers(ctx.host, {
      userDataDir: "unused",
      supervisionRetryBackoffMs: 200,
    });
    timers.scheduleOrchestrationSupervision();
    await new Promise((resolve) => setTimeout(resolve, 500));
    // First try at ~30 ms, then retries at +200 ms and +400 ms: three at most, not hundreds.
    expect(ctx.initializes()).toBeLessThanOrEqual(4);
    expect(ctx.initializes()).toBeGreaterThanOrEqual(2);
  } finally {
    console.error = errors;
  }
});
