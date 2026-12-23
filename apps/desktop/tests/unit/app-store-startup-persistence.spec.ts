import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import { JsonCatalogStore } from "@pi-gui/catalogs/node";
import { createJiti } from "jiti";
import { sessionKey } from "@pi-gui/session-driver";
import type { SessionRef, SessionSnapshot, WorkspaceRef } from "@pi-gui/session-driver";
import type { RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import type { PiSdkDriver } from "@pi-gui/pi-sdk-driver";
import type {
  DesktopAppState,
  OrchestrationChildThread,
  ScheduledTaskRecord,
} from "../../contracts/desktop-state";
import {
  type PersistedUiState,
  readPersistedUiState,
  writePersistedUiState,
} from "../../electron/persistence/app-store-persistence";
import { writeScheduledTasksFile } from "../../electron/scheduled-tasks/scheduled-task-store";
import type { GitWorktreeManager } from "../../electron/platform/worktrees/worktree-manager";

// Characterisation tests: they pin what the store restores after a restart, what it writes to
// ui-state.json after a change, and when its orchestration and scheduled-task timers fire, so
// moving startup, persistence and the timers out of app-store.ts can be checked as a pure move.
const jiti = createJiti(__filename);
let DesktopAppStore: typeof import("../../electron/application/app-store").DesktopAppStore;
test.beforeAll(async () => {
  ({ DesktopAppStore } = await jiti.import<typeof import("../../electron/application/app-store")>(
    "../../electron/application/app-store.ts",
  ));
});

const s1: SessionRef = { workspaceId: "alpha", sessionId: "s1" };
const s2: SessionRef = { workspaceId: "alpha", sessionId: "s2" };
const timestamp = "2026-12-09T00:00:00.000Z";

function runtime(workspace: WorkspaceRef): RuntimeSnapshot {
  return {
    workspace,
    providers: [],
    models: [],
    skills: [],
    extensions: [],
    settings: { enableSkillCommands: false, enabledModelPatterns: [] },
  };
}

function session(state: DesktopAppState, ref: SessionRef) {
  return state.workspaces
    .find((workspace) => workspace.id === ref.workspaceId)
    ?.sessions.find((entry) => entry.id === ref.sessionId);
}

interface StoreInternals {
  driver: PiSdkDriver;
  worktreeManager: GitWorktreeManager;
  workspaceOwner: { reconcileWorktrees(): Promise<void> };
  scheduledTaskOwner: { fireDueScheduledTasks(now?: Date): Promise<DesktopAppState> };
  orchestrationOwner: {
    reconcileDueSupervisionLoops(): { readonly changed: boolean };
    hydrateOrchestrationChildren(): Promise<void>;
  };
}

async function createStore(
  options: {
    readonly uiState?: PersistedUiState | string;
    readonly scheduledTasks?: readonly ScheduledTaskRecord[] | string;
    readonly initialWorkspacePaths?: readonly string[];
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "app-store-startup-persistence-"));
  const userDataDir = join(root, "user-data");
  const agentDir = join(root, "agent");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "settings.json"), "{}");
  const workspace: WorkspaceRef = {
    workspaceId: "alpha",
    path: join(root, "alpha"),
    displayName: "Alpha",
  };
  const catalog = new JsonCatalogStore({ catalogFilePath: join(userDataDir, "catalogs.json") });
  await mkdir(userDataDir, { recursive: true });
  await mkdir(workspace.path, { recursive: true });
  await catalog.workspaces.upsertWorkspace({ ...workspace, lastOpenedAt: timestamp, sortOrder: 0 });
  const uiStateFile = join(userDataDir, "ui-state.json");
  if (typeof options.uiState === "string") await writeFile(uiStateFile, options.uiState);
  else if (options.uiState) await writePersistedUiState(uiStateFile, options.uiState);
  const tasksFile = join(userDataDir, "scheduled-tasks.json");
  if (typeof options.scheduledTasks === "string")
    await writeFile(tasksFile, options.scheduledTasks);
  else if (options.scheduledTasks) await writeScheduledTasksFile(tasksFile, options.scheduledTasks);

  const store = new DesktopAppStore({
    userDataDir,
    initialWorkspacePaths: options.initialWorkspacePaths ?? [],
  });
  const internals = store as unknown as StoreInternals;
  const driver = internals.driver as unknown as Record<string, unknown>;
  const supervisor = internals.driver.runtimeSupervisor as unknown as Record<string, unknown>;
  supervisor.getRuntimeSnapshot = async (ws: WorkspaceRef) => runtime(ws);
  supervisor.getGlobalModelSettings = async () => ({ enabledModelPatterns: [] });
  supervisor.refreshRuntime = async (ws: WorkspaceRef) => runtime(ws);
  driver.syncWorkspaces = async () => ({ failures: [] });
  driver.listSessions = async () => ({
    sessions: [s1, s2].map((sessionRef) => ({
      sessionRef,
      workspaceId: "alpha",
      title: `Thread ${sessionRef.sessionId}`,
      updatedAt: timestamp,
      status: "idle",
    })),
  });
  driver.openSession = async (ref: SessionRef): Promise<SessionSnapshot> => ({
    ref,
    workspace,
    title: "Thread",
    status: "idle",
    updatedAt: timestamp,
  });
  driver.getTranscript = async () => [];
  driver.subscribe = () => () => {};
  driver.getSessionSchemaInfo = async () => ({ writtenByNewerRuntime: false });
  driver.getSessionCommands = async () => [];
  driver.reconcileWorkspace = async () => undefined;
  driver.getSessionFilePath = async () => undefined;
  internals.worktreeManager.inspectCheckouts = async (paths) =>
    paths.map((path) => ({
      path,
      canonicalPath: path,
      commonDir: join(path, ".git"),
      worktrees: [],
    }));
  internals.worktreeManager.refreshMany = async () => new Map();
  internals.workspaceOwner.reconcileWorktrees = async () => {};

  return {
    store,
    internals,
    uiStateFile,
    tasksFile,
    async saved() {
      return readPersistedUiState(uiStateFile);
    },
    async dispose() {
      await store.flushPersistence().catch(() => undefined);
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("a restart restores selection, drafts, pins, snoozes and preferences without marking the thread viewed", async () => {
  const snoozedUntil = new Date(Date.now() + 3_600_000).toISOString();
  const ctx = await createStore({
    uiState: {
      selectedWorkspaceId: "alpha",
      selectedSessionId: "s2",
      activeView: "threads",
      // What persistUiState writes: the selected thread's draft.
      composerDraft: "draft two",
      composerDraftsBySession: { [sessionKey(s1)]: "draft one", [sessionKey(s2)]: "draft two" },
      pinnedAtBySession: { [sessionKey(s1)]: timestamp, [sessionKey(s2)]: timestamp },
      pinnedSessionOrder: [sessionKey(s2), "alpha:ghost", sessionKey(s1)],
      snoozedUntilBySession: { [sessionKey(s1)]: snoozedUntil },
      lastViewedAtBySession: { [sessionKey(s2)]: "2026-01-01T00:00:00.000Z" },
      workspaceOrder: ["alpha"],
      themeMode: "dark",
      threadGrouping: "time",
      sidebarCollapsed: true,
      disabledBuiltinExtensions: ["zeta", "alpha-ext"],
    },
  });
  try {
    await ctx.store.initialize();
    const state = await ctx.store.getState();
    expect(state.selectedWorkspaceId).toBe("alpha");
    expect(state.selectedSessionId).toBe("s2");
    expect(state.composerDraft).toBe("draft two");
    expect(state.pinnedSessionOrder).toEqual([sessionKey(s2), sessionKey(s1)]);
    expect(session(state, s1)?.pinnedAt).toBe(timestamp);
    expect(session(state, s1)?.snoozedUntil).toBe(snoozedUntil);
    expect(state.lastViewedAtBySession[sessionKey(s2)]).toBe("2026-01-01T00:00:00.000Z");
    expect(state.workspaceOrder).toEqual(["alpha"]);
    expect(state.themeMode).toBe("dark");
    expect(state.threadGrouping).toBe("time");
    expect(state.sidebarCollapsed).toBe(true);
    expect(state.startupDiagnostics).toEqual([]);
    expect(state.lastError).toBeUndefined();

    const selected = await ctx.store.selectSessionFast(s1);
    expect(selected.composerDraft).toBe("draft one");

    await ctx.store.flushPersistence();
    expect(await ctx.saved()).toMatchObject({
      selectedSessionId: "s1",
      composerDraftsBySession: { [sessionKey(s1)]: "draft one", [sessionKey(s2)]: "draft two" },
      pinnedSessionOrder: [sessionKey(s2), sessionKey(s1)],
      snoozedUntilBySession: { [sessionKey(s1)]: snoozedUntil },
      disabledBuiltinExtensions: ["alpha-ext", "zeta"],
    });
  } finally {
    await ctx.dispose();
  }
});

test("a state change writes ui-state.json at once, and a draft edit writes it after the debounce", async () => {
  const ctx = await createStore({
    uiState: { selectedWorkspaceId: "alpha", selectedSessionId: "s1" },
  });
  try {
    await ctx.store.initialize();
    await ctx.store.selectSessionFast(s1);
    await ctx.store.flushPersistence();
    const before = await ctx.saved();
    expect(before.pinnedSessionOrder).toBeUndefined();
    expect(before.snoozedUntilBySession).toBeUndefined();
    expect(before.sidebarCollapsed).toBeUndefined();
    expect(before.workspaceDescriptions).toBeUndefined();

    await ctx.store.setSessionPinned(s1, true);
    expect((await ctx.saved()).pinnedSessionOrder).toEqual([sessionKey(s1)]);

    await ctx.store.updateComposerDraft(s1, "typed later");
    expect((await ctx.saved()).composerDraftsBySession?.[sessionKey(s1)]).toBeUndefined();
    await expect
      .poll(async () => (await ctx.saved()).composerDraftsBySession?.[sessionKey(s1)], {
        timeout: 5000,
      })
      .toBe("typed later");
  } finally {
    await ctx.dispose();
  }
});

test("draft changes inside the debounce window make one write, 250 ms after the last change", async () => {
  const { UiStatePersistence } = await jiti.import<
    typeof import("../../electron/persistence/ui-state-persistence")
  >("../../electron/persistence/ui-state-persistence.ts");
  const persistence = new UiStatePersistence({} as never, { userDataDir: tmpdir() });
  let writes = 0;
  persistence.persistUiState = async () => {
    writes += 1;
  };
  persistence.persistenceReadiness = "ready";
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    persistence.schedulePersistUiState();
    mock.timers.tick(200);
    persistence.schedulePersistUiState();
    mock.timers.tick(200);
    persistence.schedulePersistUiState();
    // 400 ms after the first change, but only 200 ms after the last: nothing written yet.
    mock.timers.tick(249);
    expect(writes).toBe(0);
    mock.timers.tick(1);
    expect(writes).toBe(1);
    mock.timers.tick(1000);
    expect(writes).toBe(1);
  } finally {
    mock.timers.reset();
  }
});

test("steady chat progress saves every 10 s, and a user change still saves after 250 ms", async () => {
  const { UiStatePersistence } = await jiti.import<
    typeof import("../../electron/persistence/ui-state-persistence")
  >("../../electron/persistence/ui-state-persistence.ts");
  const persistence = new UiStatePersistence({} as never, { userDataDir: tmpdir() });
  let writes = 0;
  persistence.persistUiState = async () => {
    writes += 1;
  };
  persistence.persistenceReadiness = "ready";
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    for (let second = 0; second < 30; second += 1) {
      persistence.schedulePersistProgress();
      mock.timers.tick(1000);
    }
    expect(writes).toBe(3);

    persistence.schedulePersistProgress();
    persistence.schedulePersistUiState();
    persistence.schedulePersistProgress();
    mock.timers.tick(250);
    expect(writes).toBe(4);
    mock.timers.tick(20_000);
    expect(writes).toBe(4);
  } finally {
    mock.timers.reset();
  }
});

test("an unreadable ui-state.json stops startup, reports it and is never overwritten", async () => {
  const corrupt = "{ not json";
  const ctx = await createStore({ uiState: corrupt });
  try {
    await ctx.store.initialize();
    const state = await ctx.store.getState();
    expect(state.lastError).toContain("Invalid ui-state");
    expect(state.startupDiagnostics).toHaveLength(1);
    expect(state.startupDiagnostics[0]?.scope).toBe("application");
    await ctx.store.setThemeMode("dark");
    await ctx.store.flushPersistence();
    expect(await readFile(ctx.uiStateFile, "utf8")).toBe(corrupt);
  } finally {
    await ctx.dispose();
  }
});

test("startup reports a missing workspace folder and an invalid scheduled-tasks file", async () => {
  const ctx = await createStore({
    uiState: { selectedWorkspaceId: "alpha" },
    scheduledTasks: '{"version":999}',
    initialWorkspacePaths: [join(tmpdir(), "pegasus-missing-workspace-for-startup-test")],
  });
  try {
    await ctx.store.initialize();
    const state = await ctx.store.getState();
    expect(state.scheduledTasks).toEqual([]);
    const messages = state.startupDiagnostics.map((entry) => `${entry.scope}: ${entry.message}`);
    expect(messages.some((message) => message.startsWith("workspace: "))).toBe(true);
    expect(
      messages.some((message) => message.startsWith("application: Scheduled tasks could not")),
    ).toBe(true);
    await ctx.store.flushPersistence();
    expect(await readFile(ctx.tasksFile, "utf8")).toBe('{"version":999}');
  } finally {
    await ctx.dispose();
  }
});

test("the scheduled-task timer fires when a task is due, and re-arms after a failed run", async () => {
  const dueAt = new Date(Date.now() + 400).toISOString();
  const task: ScheduledTaskRecord = {
    id: "task-1",
    title: "Ping",
    instruction: "Say ping",
    status: "active",
    schedule: { kind: "interval", everyMs: 60_000 },
    target: { kind: "existing-thread", workspaceId: "alpha", sessionId: "s1" },
    createdAt: timestamp,
    updatedAt: timestamp,
    nextRunAt: dueAt,
    runs: [],
  };
  const ctx = await createStore({
    uiState: { selectedWorkspaceId: "alpha", selectedSessionId: "s1" },
    scheduledTasks: [task],
  });
  let fired = 0;
  const internalState = ctx.store as unknown as { state: DesktopAppState };
  ctx.internals.scheduledTaskOwner.fireDueScheduledTasks = async () => {
    fired += 1;
    if (fired === 1) throw new Error("first run fails");
    // A real run moves nextRunAt on; without that the timer would re-arm at once.
    internalState.state = {
      ...internalState.state,
      scheduledTasks: [{ ...task, nextRunAt: new Date(Date.now() + 3_600_000).toISOString() }],
    };
    return ctx.store.snapshot();
  };
  try {
    await ctx.store.initialize();
    expect((await ctx.store.getState()).scheduledTasks.map(({ id }) => id)).toEqual(["task-1"]);
    expect(fired).toBe(0);
    // The failed first run re-arms the timer; the task is still due, so it fires again.
    await expect.poll(() => fired, { timeout: 5000 }).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fired).toBe(2);
    await ctx.store.flushPersistence();
    const saved = JSON.parse(await readFile(ctx.tasksFile, "utf8")) as {
      tasks: ScheduledTaskRecord[];
    };
    expect(saved.tasks.map(({ id }) => id)).toEqual(["task-1"]);
  } finally {
    await ctx.dispose();
  }
});

test("the orchestration supervision timer fires when a child's loop is due and saves the change", async () => {
  const child: OrchestrationChildThread = {
    id: "child-1",
    parentWorkspaceId: "alpha",
    parentSessionId: "s1",
    childWorkspaceId: "alpha",
    // Not in the session list: the child keeps its saved "running" status, so its loop stays due.
    childSessionId: "s9",
    title: "Child",
    goal: "Do the thing",
    status: "running",
    latestTranscript: "Do the thing",
    transcript: [],
    evidence: [],
    supervisionLoop: {
      id: "loop-1",
      status: "monitoring",
      gate: "continue",
      intervalMs: 60_000,
      iterationCount: 0,
      lastCheckedAt: timestamp,
      nextRunAt: new Date(Date.now() + 400).toISOString(),
      reason: "Watching",
      lastChildStatus: "running",
    },
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const ctx = await createStore({
    uiState: {
      selectedWorkspaceId: "alpha",
      selectedSessionId: "s1",
      orchestrationChildren: [child],
    },
  });
  let ticks = 0;
  ctx.internals.orchestrationOwner.hydrateOrchestrationChildren = async () => {};
  const reconcile = ctx.internals.orchestrationOwner.reconcileDueSupervisionLoops;
  ctx.internals.orchestrationOwner.reconcileDueSupervisionLoops = () => {
    ticks += 1;
    return reconcile();
  };
  try {
    await ctx.store.initialize();
    expect(ticks).toBe(0);
    await expect.poll(() => ticks, { timeout: 5000 }).toBe(1);
    // The tick advanced the loop by its interval and saved it; the timer re-armed a minute out.
    await expect
      .poll(
        async () => (await ctx.saved()).orchestrationChildren?.[0]?.supervisionLoop?.iterationCount,
        { timeout: 5000 },
      )
      .toBe(1);
    const loop = (await ctx.store.getState()).orchestrationChildren[0]?.supervisionLoop;
    expect(Date.parse(loop?.nextRunAt ?? "") - Date.now()).toBeGreaterThan(30_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(ticks).toBe(1);
  } finally {
    await ctx.dispose();
  }
});

test("flushing waits for the deferred startup refresh, which writes ui-state.json, to finish", async () => {
  const ctx = await createStore({
    uiState: { selectedWorkspaceId: "alpha", selectedSessionId: "s1" },
  });
  let releaseRefresh!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  let refreshDone = false;
  ctx.internals.worktreeManager.refreshMany = async () => {
    await gate;
    refreshDone = true;
    return new Map();
  };
  try {
    await ctx.store.initialize();
    const flush = ctx.store.flushPersistence().then(() => "flushed" as const);
    const early = await Promise.race([
      flush,
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 200)),
    ]);
    expect(early).toBe("pending");
    releaseRefresh();
    await flush;
    expect(refreshDone).toBe(true);
  } finally {
    releaseRefresh();
    await ctx.dispose();
  }
});
