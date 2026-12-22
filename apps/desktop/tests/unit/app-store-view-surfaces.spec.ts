import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { JsonCatalogStore } from "@pi-gui/catalogs/node";
import { createJiti } from "jiti";
import { sessionKey } from "@pi-gui/session-driver";
import type {
  SessionDriverEvent,
  SessionQueuedMessage,
  SessionRef,
  SessionSnapshot,
  WorkspaceRef,
} from "@pi-gui/session-driver";
import type { RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import type { PiSdkDriver } from "@pi-gui/pi-sdk-driver";
import type { DesktopAppState } from "../../contracts/desktop-state";
import {
  readPersistedUiState,
  writePersistedUiState,
} from "../../electron/persistence/app-store-persistence";
import type { GitWorktreeManager } from "../../electron/platform/worktrees/worktree-manager";

// Characterisation tests: they pin what the store's UI preferences, session marks (pin, snooze,
// read, recency) and composer projection do today, so moving that code out of app-store.ts can be
// checked as behaviour-preserving.
const jiti = createJiti(__filename);
let DesktopAppStore: typeof import("../../electron/application/app-store").DesktopAppStore;
test.beforeAll(async () => {
  ({ DesktopAppStore } = await jiti.import<typeof import("../../electron/application/app-store")>(
    "../../electron/application/app-store.ts",
  ));
});

const s1: SessionRef = { workspaceId: "alpha", sessionId: "s1" };
const s2: SessionRef = { workspaceId: "alpha", sessionId: "s2" };
const s3: SessionRef = { workspaceId: "alpha", sessionId: "s3" };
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

function queued(id: string, mode: "steer" | "followUp", text: string): SessionQueuedMessage {
  return { id, mode, text, createdAt: timestamp, updatedAt: timestamp };
}

function updated(ref: SessionRef, queuedMessages: SessionQueuedMessage[]): SessionDriverEvent {
  return {
    type: "sessionUpdated",
    sessionRef: ref,
    timestamp,
    snapshot: {
      ref,
      workspace: { workspaceId: "alpha", path: "/x" },
      title: "Thread",
      status: "idle",
      updatedAt: timestamp,
      queuedMessages,
    },
  };
}

async function createStore() {
  const root = await mkdtemp(join(tmpdir(), "app-store-view-surfaces-"));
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
  await writePersistedUiState(uiStateFile, {
    selectedWorkspaceId: "alpha",
    selectedSessionId: "s1",
  });

  const store = new DesktopAppStore({ userDataDir, initialWorkspacePaths: [] });
  const internals = store as unknown as {
    driver: PiSdkDriver;
    worktreeManager: GitWorktreeManager;
    workspaceOwner: { reconcileWorktrees(): Promise<void> };
  };
  const driver = internals.driver as unknown as Record<string, unknown>;
  const supervisor = internals.driver.runtimeSupervisor as unknown as Record<string, unknown>;
  supervisor.getRuntimeSnapshot = async (ws: WorkspaceRef) => runtime(ws);
  supervisor.getGlobalModelSettings = async () => ({ enabledModelPatterns: [] });
  supervisor.refreshRuntime = async (ws: WorkspaceRef) => runtime(ws);
  driver.syncWorkspaces = async () => ({ failures: [] });
  driver.listSessions = async () => ({
    sessions: [s1, s2, s3].map((sessionRef) => ({
      sessionRef,
      workspaceId: "alpha",
      title: `Thread ${sessionRef.sessionId}`,
      updatedAt: timestamp,
      status: "idle",
      ...(sessionRef === s3 ? { archivedAt: timestamp } : {}),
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
    /** Startup hydrates the selected thread in the background; selecting it again makes that run stale. */
    async ready() {
      await store.initialize();
      await store.selectSessionFast(s1);
    },
    async saved() {
      await store.flushPersistence();
      return readPersistedUiState(uiStateFile);
    },
    async dispose() {
      await store.flushPersistence();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("UI preferences normalise their input, skip no-op writes and are saved", async () => {
  const ctx = await createStore();
  try {
    await ctx.ready();
    const { store } = ctx;

    await expect(store.setThemeMode("neon" as never)).rejects.toThrow("Unsupported theme mode");
    await expect(store.setThemePresetId("neon" as never)).rejects.toThrow(
      "Unsupported theme preset",
    );
    expect((await store.setThemeMode("dark")).themeMode).toBe("dark");
    const again = await store.setThemeMode("dark");
    expect((await store.setThemeMode("dark")).revision).toBe(again.revision);

    expect((await store.setIntegratedTerminalShell("  pwsh  ")).integratedTerminalShell).toBe(
      "pwsh",
    );
    expect(
      (await store.setWorkspaceDescription("alpha", "  docs  ")).workspaceDescriptions,
    ).toEqual({ alpha: "docs" });
    expect((await store.setWorkspaceDescription("alpha", "   ")).workspaceDescriptions).toEqual({});
    expect((await store.setWorkspaceCollapsed("alpha", true)).collapsedWorkspaceIds).toEqual([
      "alpha",
    ]);
    expect((await store.setWorkspaceCollapsed("alpha", true)).collapsedWorkspaceIds).toEqual([
      "alpha",
    ]);
    expect((await store.reorderWorkspaces(["ghost", "alpha", "alpha"])).workspaceOrder).toEqual([
      "alpha",
    ]);
    const notifications = await store.setNotificationPreferences({ backgroundFailure: false });
    expect(notifications.notificationPreferences.backgroundFailure).toBe(false);
    expect(notifications.notificationPreferences.backgroundCompletion).toBe(
      (await store.getState()).notificationPreferences.backgroundCompletion,
    );
    expect((await store.setThreadGrouping("time")).threadGrouping).toBe("time");
    expect((await store.setSidebarCollapsed(true)).sidebarCollapsed).toBe(true);
    expect((await store.setEnableTransparency(false)).enableTransparency).toBe(false);
    expect((await store.setThemePresetId("nord")).themePresetId).toBe("nord");

    expect(await ctx.saved()).toMatchObject({
      themeMode: "dark",
      themePresetId: "nord",
      integratedTerminalShell: "pwsh",
      collapsedWorkspaceIds: ["alpha"],
      workspaceOrder: ["alpha"],
      threadGrouping: "time",
      sidebarCollapsed: true,
      enableTransparency: false,
      notificationPreferences: { backgroundFailure: false },
    });
  } finally {
    await ctx.dispose();
  }
});

test("pins keep newest-first order, reorder drops unknown keys, and archived threads cannot pin", async () => {
  const ctx = await createStore();
  try {
    await ctx.ready();
    const { store } = ctx;
    await store.setSessionPinned(s1, true);
    const both = await store.setSessionPinned(s2, true);
    expect(both.pinnedSessionOrder).toEqual([sessionKey(s2), sessionKey(s1)]);
    expect(session(both, s1)?.pinnedAt).toBeTruthy();

    const reordered = await store.reorderPinnedSessions([sessionKey(s1), "alpha:ghost"]);
    expect(reordered.pinnedSessionOrder).toEqual([sessionKey(s1), sessionKey(s2)]);

    const unpinned = await store.setSessionPinned(s1, false);
    expect(unpinned.pinnedSessionOrder).toEqual([sessionKey(s2)]);
    expect(session(unpinned, s1)?.pinnedAt).toBeUndefined();

    expect((await store.setSessionPinned(s3, true)).lastError).toBe(
      "Cannot pin archived session: alpha:s3",
    );
    expect(
      (await store.setSessionPinned({ workspaceId: "alpha", sessionId: "zz" }, true)).lastError,
    ).toBe("Unknown session: alpha:zz");
    expect((await ctx.saved()).pinnedSessionOrder).toEqual([sessionKey(s2)]);
  } finally {
    await ctx.dispose();
  }
});

test("a snooze must be in the future and wakes a background thread back as unread", async () => {
  const ctx = await createStore();
  try {
    await ctx.ready();
    const { store } = ctx;
    expect(
      (await store.setSessionSnoozed(s2, new Date(Date.now() - 1000).toISOString())).lastError,
    ).toBe("Snooze until a time in the future.");

    const until = new Date(Date.now() + 60_000).toISOString();
    const snoozed = await store.setSessionSnoozed(s2, until);
    expect(session(snoozed, s2)?.snoozedUntil).toBe(until);
    expect(snoozed.snoozedUntilBySession[sessionKey(s2)]).toBe(until);

    // why: a short snooze can already be over when this call returns, so only the wake is checked.
    await store.setSessionSnoozed(s2, new Date(Date.now() + 300).toISOString());

    await expect
      .poll(async () => session(await store.getState(), s2)?.snoozedUntil, { timeout: 5000 })
      .toBeUndefined();
    const woken = await store.getState();
    expect(session(woken, s2)?.hasUnseenUpdate).toBe(true);
    expect(session(woken, s2)?.lastViewedAt).toBe(new Date(0).toISOString());

    const later = new Date(Date.now() + 60_000).toISOString();
    await store.setSessionSnoozed(s1, later);
    const awake = await store.setSessionSnoozed(s1, null);
    expect(session(awake, s1)?.snoozedUntil).toBeUndefined();
  } finally {
    await ctx.dispose();
  }
});

test("mark read and user-message recency only move forward", async () => {
  const ctx = await createStore();
  try {
    await ctx.ready();
    const { store } = ctx;
    // A woken snooze is the one way to make a background thread unread without a run.
    await store.setSessionSnoozed(s2, new Date(Date.now() + 200).toISOString());
    await expect
      .poll(async () => session(await store.getState(), s2)?.hasUnseenUpdate, { timeout: 5000 })
      .toBe(true);
    const read = await store.markSessionRead(s2);
    const viewedAt = read.lastViewedAtBySession[sessionKey(s2)];
    expect(viewedAt).toBeTruthy();
    expect(session(read, s2)?.lastViewedAt).toBe(viewedAt);
    expect(session(read, s2)?.hasUnseenUpdate).toBe(false);
    expect((await store.markSessionRead({ workspaceId: "alpha", sessionId: "zz" })).lastError).toBe(
      "Unknown session: alpha:zz",
    );

    expect(store.recordUserMessageRecency(s2, "2027-01-02T00:00:00.000Z")).toBe(true);
    expect(store.recordUserMessageRecency(s2, "2027-01-01T00:00:00.000Z")).toBe(false);
    const state = await store.getState();
    expect(state.lastInteractedAtBySession[sessionKey(s2)]).toBe("2027-01-02T00:00:00.000Z");
    expect(session(state, s2)?.lastInteractedAt).toBe("2027-01-02T00:00:00.000Z");
  } finally {
    await ctx.dispose();
  }
});

test("a window's view projects its own thread's draft, sync source, queue and error", async () => {
  const ctx = await createStore();
  try {
    await ctx.ready();
    const { store } = ctx;
    const v1 = { selectedWorkspaceId: "alpha", selectedSessionId: "s1" };
    const v2 = { selectedWorkspaceId: "alpha", selectedSessionId: "s2" };

    await store.updateComposerDraft(s2, "draft two");
    const state = await store.getState();
    expect(state.selectedSessionId).toBe("s1");
    expect(state.composerDraft).toBe("");

    const switched = store.projectStateForView(v2, state, v1);
    expect(switched.selectedSessionId).toBe("s2");
    expect(switched.composerDraft).toBe("draft two");
    expect(switched.composerDraftSyncSource).toBe("selection");
    expect(switched.composerDraftSyncNonce).toBeGreaterThan(state.composerDraftSyncNonce);
    expect(store.projectStateForView(v2, state, v2).composerDraftSyncSource).toBe("persist");
    expect(store.projectStateForView(v1, state, v1).composerDraftSyncSource).toBe("state");
    expect(
      store.projectStateForView({ selectedWorkspaceId: "ghost" }, state).selectedSessionId,
    ).toBe("s1");

    await store.emitTestSessionEvent(
      updated(s1, [queued("q1", "followUp", "later"), queued("q2", "steer", "now")]),
    );
    expect((await store.getState()).queuedComposerMessages.map((message) => message.id)).toEqual([
      "q1",
    ]);
    const editing = await store.editQueuedComposerMessage(s1, "q1");
    expect(editing.editingQueuedMessageId).toBe("q1");
    expect(editing.composerDraft).toBe("later");
    await store.emitTestSessionEvent(updated(s1, []));
    const cleared = await store.getState();
    expect(cleared.queuedComposerMessages).toEqual([]);
    expect(cleared.editingQueuedMessageId).toBeUndefined();

    await store.emitTestSessionEvent({
      type: "runFailed",
      sessionRef: s1,
      timestamp,
      error: { message: "boom" },
    });
    const failed = await store.getState();
    expect(failed.lastError).toBe("boom");
    expect(store.projectStateForView(v2, failed, v1).lastError).toBeUndefined();
  } finally {
    await ctx.dispose();
  }
});
