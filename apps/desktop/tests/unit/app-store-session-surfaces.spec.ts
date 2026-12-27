import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { JsonCatalogStore } from "@pi-gui/catalogs/node";
import { createJiti } from "jiti";
import { sessionKey } from "@pi-gui/session-driver";
import type {
  HostUiRequest,
  HostUiResponse,
  SessionDriverEvent,
  SessionRef,
  SessionSnapshot,
  WorkspaceRef,
} from "@pi-gui/session-driver";
import type { RuntimeCommandRecord, RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import type { PiSdkDriver } from "@pi-gui/pi-sdk-driver";
import { writePersistedUiState } from "../../electron/persistence/app-store-persistence";
import type { GitWorktreeManager } from "../../electron/platform/worktrees/worktree-manager";

// Characterisation tests: they pin what the store's extension dialogs and notices, session-command
// refresh and compatibility, and focus reconcile do today, so moving that code out of app-store.ts
// can be checked as behaviour-preserving.
const jiti = createJiti(__filename);
let DesktopAppStore: typeof import("../../electron/application/app-store").DesktopAppStore;
test.beforeAll(async () => {
  ({ DesktopAppStore } = await jiti.import<typeof import("../../electron/application/app-store")>(
    "../../electron/application/app-store.ts",
  ));
});

const sessionRef: SessionRef = { workspaceId: "alpha", sessionId: "s1" };
const key = sessionKey(sessionRef);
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

function command(name: string): RuntimeCommandRecord {
  return {
    name,
    source: "extension",
    sourceInfo: { path: `/ext/${name}.ts`, source: "fixture", scope: "user", origin: "top-level" },
  } as RuntimeCommandRecord;
}

function hostUi(request: HostUiRequest): SessionDriverEvent {
  return { type: "hostUiRequest", sessionRef, timestamp, request };
}

async function createStore(options: { keepDialogs?: () => boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "app-store-session-surfaces-"));
  const userDataDir = join(root, "user-data");
  const agentDir = join(root, "agent");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  await mkdir(agentDir, { recursive: true });
  const globalSettings = join(agentDir, "settings.json");
  await writeFile(globalSettings, "{}");
  const workspace: WorkspaceRef = {
    workspaceId: "alpha",
    path: join(root, "alpha"),
    displayName: "Alpha",
  };
  const sessionFile = join(root, "s1.jsonl");
  await writeFile(sessionFile, "{}\n");
  const catalog = new JsonCatalogStore({ catalogFilePath: join(userDataDir, "catalogs.json") });
  await mkdir(userDataDir, { recursive: true });
  await mkdir(workspace.path, { recursive: true });
  await catalog.workspaces.upsertWorkspace({ ...workspace, lastOpenedAt: timestamp, sortOrder: 0 });
  await writePersistedUiState(join(userDataDir, "ui-state.json"), {
    selectedWorkspaceId: "alpha",
    selectedSessionId: "s1",
  });

  const store = new DesktopAppStore({
    userDataDir,
    initialWorkspacePaths: [],
    ...(options.keepDialogs ? { shouldKeepSessionDialogs: options.keepDialogs } : {}),
  });
  const internals = store as unknown as {
    driver: PiSdkDriver;
    worktreeManager: GitWorktreeManager;
    workspaceOwner: { reconcileWorktrees(): Promise<void> };
    sessionState: { sessionErrorsBySession: Map<string, string> };
  };
  const driver = internals.driver as unknown as Record<string, unknown>;
  const supervisor = internals.driver.runtimeSupervisor as unknown as Record<string, unknown>;
  const counts = {
    refreshRuntime: 0,
    getTranscript: 0,
    getSessionFilePath: 0,
    getSessionCommands: 0,
    reconcileWorkspace: 0,
  };
  const responses: HostUiResponse[] = [];
  let commands: RuntimeCommandRecord[] = [command("one")];
  let commandGate: Promise<void> | undefined;

  supervisor.getRuntimeSnapshot = async (ws: WorkspaceRef) => runtime(ws);
  supervisor.getGlobalModelSettings = async () => ({ enabledModelPatterns: [] });
  supervisor.refreshRuntime = async (ws: WorkspaceRef) => {
    counts.refreshRuntime += 1;
    return runtime(ws);
  };
  supervisor.setEnableSkillCommands = async (ws: WorkspaceRef) => runtime(ws);
  driver.syncWorkspaces = async () => ({ failures: [] });
  driver.listSessions = async () => ({
    sessions: [
      {
        sessionRef,
        workspaceId: "alpha",
        title: "Thread",
        updatedAt: timestamp,
        status: "idle",
      },
    ],
  });
  driver.openSession = async (): Promise<SessionSnapshot> => ({
    ref: sessionRef,
    workspace,
    title: "Thread",
    status: "idle",
    updatedAt: timestamp,
  });
  driver.getTranscript = async () => {
    counts.getTranscript += 1;
    return [];
  };
  driver.subscribe = () => () => {};
  driver.getSessionSchemaInfo = async () => ({ writtenByNewerRuntime: false });
  driver.getSessionCommands = async () => {
    counts.getSessionCommands += 1;
    const snapshot = [...commands];
    if (commandGate) await commandGate;
    return snapshot;
  };
  driver.respondToHostUiRequest = async (_ref: SessionRef, response: HostUiResponse) => {
    responses.push(response);
  };
  driver.reconcileWorkspace = async () => {
    counts.reconcileWorkspace += 1;
    return undefined;
  };
  driver.getSessionFilePath = async () => {
    counts.getSessionFilePath += 1;
    return sessionFile;
  };
  driver.reloadSessionWhenIdle = async () => "reloaded";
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
    counts,
    responses,
    globalSettings,
    sessionFile,
    sessionErrors: internals.sessionState.sessionErrorsBySession,
    setCommands(next: RuntimeCommandRecord[]) {
      commands = next;
    },
    gateCommands() {
      let release!: () => void;
      commandGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        commandGate = undefined;
        release();
      };
    },
    /** Focus reconcile runs detached; it is done once the selected transcript file was stat'ed. */
    async focus(expectedFileStats: number) {
      const before = counts.getSessionFilePath;
      store.handleWindowActivation();
      await expect.poll(() => counts.getSessionFilePath - before).toBe(expectedFileStats);
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
    async ui() {
      return (await store.getState()).sessionExtensionUiBySession[key];
    },
    async dispose() {
      await store.flushPersistence();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("an extension dialog shows as pending and is dropped when its timeout passes", async () => {
  const ctx = await createStore();
  try {
    await ctx.store.initialize();
    await ctx.store.emitTestSessionEvent(
      hostUi({ kind: "confirm", requestId: "d1", title: "Sure?", message: "m", timeoutMs: 40 }),
    );
    expect((await ctx.ui())?.pendingDialogs.map((dialog) => dialog.requestId)).toEqual(["d1"]);
    await expect.poll(async () => (await ctx.ui())?.pendingDialogs.length).toBe(0);
  } finally {
    await ctx.dispose();
  }
});

test("answering a dialog removes it and forwards the answer to the driver", async () => {
  const ctx = await createStore();
  try {
    await ctx.store.initialize();
    await ctx.store.emitTestSessionEvent(
      hostUi({ kind: "input", requestId: "d2", title: "Name?" }),
    );
    await ctx.store.respondToHostUiRequest(sessionRef, { requestId: "d2", value: "x" });
    expect(ctx.responses).toEqual([{ requestId: "d2", value: "x" }]);
    expect((await ctx.ui())?.pendingDialogs).toEqual([]);
  } finally {
    await ctx.dispose();
  }
});

test("cancelling dialogs answers each one cancelled unless another window keeps them", async () => {
  let keep = true;
  const ctx = await createStore({ keepDialogs: () => keep });
  try {
    await ctx.store.initialize();
    await ctx.store.emitTestSessionEvent(
      hostUi({ kind: "confirm", requestId: "a", title: "A", message: "a" }),
    );
    await ctx.store.emitTestSessionEvent(
      hostUi({ kind: "select", requestId: "b", title: "B", options: ["1"] }),
    );
    await ctx.store.cancelPendingDialogsForSession(sessionRef);
    expect(ctx.responses).toEqual([]);
    expect((await ctx.ui())?.pendingDialogs).toHaveLength(2);

    await ctx.store.cancelPendingDialogsWithoutVisibleWindow(() => true);
    expect(ctx.responses).toEqual([]);

    await ctx.store.cancelPendingDialogsWithoutVisibleWindow(() => false);
    expect(ctx.responses).toEqual([
      { requestId: "a", cancelled: true },
      { requestId: "b", cancelled: true },
    ]);
    expect((await ctx.ui())?.pendingDialogs).toEqual([]);

    keep = false;
    await ctx.store.emitTestSessionEvent(
      hostUi({ kind: "confirm", requestId: "c", title: "C", message: "c" }),
    );
    await ctx.store.cancelPendingDialogsForSession(sessionRef);
    expect(ctx.responses.at(-1)).toEqual({ requestId: "c", cancelled: true });
  } finally {
    await ctx.dispose();
  }
});

test("notify, dismiss, reset and editorText reach the session's extension UI", async () => {
  const ctx = await createStore();
  try {
    await ctx.store.initialize();
    await ctx.store.emitTestSessionEvent(
      hostUi({ kind: "notify", requestId: "n1", message: "hello", level: "warning" }),
    );
    expect((await ctx.ui())?.notices.map((notice) => [notice.message, notice.level])).toEqual([
      ["hello", "warning"],
    ]);

    const failed = ctx.store.reportExtensionActionFailure(sessionRef, new Error("boom"));
    expect(failed.sessionExtensionUiBySession[key]?.notices.at(-1)?.message).toBe(
      "Couldn't run that button: boom",
    );

    await ctx.store.emitTestSessionEvent(
      hostUi({ kind: "confirm", requestId: "d3", title: "T", message: "m" }),
    );
    await ctx.store.emitTestSessionEvent(hostUi({ kind: "dismiss", requestId: "d3" }));
    expect((await ctx.ui())?.pendingDialogs).toEqual([]);

    await ctx.store.emitTestSessionEvent(
      hostUi({ kind: "editorText", requestId: "e1", text: "from extension" }),
    );
    expect((await ctx.store.getState()).composerDraft).toBe("from extension");

    await ctx.store.emitTestSessionEvent(hostUi({ kind: "reset", requestId: "r1" }));
    expect(await ctx.ui()).toBeUndefined();

    await ctx.store.emitTestSessionEvent(
      hostUi({ kind: "notify", requestId: "n2", message: "again" }),
    );
    ctx.store.clearExtensionUiForSession(sessionRef);
    expect(await ctx.ui()).toBeUndefined();
  } finally {
    await ctx.dispose();
  }
});

test("editor text from an extension is saved without waiting for a progress save", async () => {
  const ctx = await createStore();
  try {
    const { persistence } = ctx.store as unknown as {
      persistence: { schedulePersistUiState(delayMs?: number): void };
    };
    const delays: (number | undefined)[] = [];
    persistence.schedulePersistUiState = (delayMs) => {
      delays.push(delayMs);
    };
    await ctx.store.initialize();
    await expect.poll(() => delays.length, { message: "startup load saves once" }).toBe(1);
    delays.length = 0;
    await ctx.store.emitTestSessionEvent(
      hostUi({ kind: "notify", requestId: "n1", message: "hello" }),
    );
    expect(delays).toEqual([]);
    await ctx.store.emitTestSessionEvent(
      hostUi({ kind: "editorText", requestId: "e1", text: "from extension" }),
    );
    expect(delays).toEqual([undefined]);
  } finally {
    await ctx.dispose();
  }
});

test("session commands load on open and coalesce a burst of updates into one trailing refresh", async () => {
  const ctx = await createStore();
  try {
    await ctx.store.initialize();
    await ctx.store.refreshState();
    expect((await ctx.store.getState()).sessionCommandsBySession[key]?.map((c) => c.name)).toEqual([
      "one",
    ]);

    const before = ctx.counts.getSessionCommands;
    const release = ctx.gateCommands();
    const updated: SessionDriverEvent = {
      type: "sessionUpdated",
      sessionRef,
      timestamp,
      snapshot: {
        ref: sessionRef,
        workspace: { workspaceId: "alpha", path: "/x" },
        title: "Thread",
        status: "idle",
        updatedAt: timestamp,
      },
    };
    await ctx.store.emitTestSessionEvent(updated);
    ctx.setCommands([command("two")]);
    await ctx.store.emitTestSessionEvent(updated);
    await ctx.store.emitTestSessionEvent(updated);
    expect(ctx.counts.getSessionCommands - before).toBe(1);
    release();
    await expect
      .poll(async () =>
        (await ctx.store.getState()).sessionCommandsBySession[key]?.map((c) => c.name),
      )
      .toEqual(["two"]);
    expect(ctx.counts.getSessionCommands - before).toBe(2);

    ctx.setCommands([command("three")]);
    await ctx.store.refreshSessionCommandsFor(sessionRef);
    expect(ctx.counts.getSessionCommands - before).toBe(3);
  } finally {
    await ctx.dispose();
  }
});

test("a terminal-only capability blocks the running command and is learned per workspace", async () => {
  const ctx = await createStore();
  try {
    await ctx.store.initialize();
    const blocked = command("draw");
    ctx.store.beginRuntimeCommandExecution(sessionRef, blocked);
    await ctx.store.emitTestSessionEvent({
      type: "extensionCompatibilityIssue",
      sessionRef,
      timestamp,
      issue: { capability: "custom", classification: "terminal-only", message: "raw" },
    });
    const message =
      "/draw requires terminal-only custom UI and is not supported in pi-gui yet. Use pi in the terminal for this command.";
    expect(ctx.store.finishRuntimeCommandExecution(sessionRef)?.blockedMessage).toBe(message);
    expect(ctx.sessionErrors.get(key)).toBe(message);
    expect(ctx.store.getLearnedRuntimeCommandCompatibility("alpha", blocked)).toMatchObject({
      commandName: "draw",
      extensionPath: "/ext/draw.ts",
      status: "terminal-only",
      capability: "custom",
      message,
    });

    const other = command("paint");
    ctx.store.beginRuntimeCommandExecution(sessionRef, other);
    await ctx.store.emitTestSessionEvent({
      type: "extensionCompatibilityIssue",
      sessionRef,
      timestamp,
      issue: { capability: "onKeyPress", classification: "terminal-only", message: "raw" },
    });
    expect(ctx.store.finishRuntimeCommandExecution(sessionRef)?.blockedMessage).toContain(
      "terminal-only on key press",
    );

    const works = command("fine");
    ctx.store.beginRuntimeCommandExecution(sessionRef, works);
    expect(ctx.store.finishRuntimeCommandExecution(sessionRef, timestamp)?.command).toBe(works);
    expect(ctx.store.getLearnedRuntimeCommandCompatibility("alpha", works)).toEqual({
      commandName: "fine",
      extensionPath: "/ext/fine.ts",
      status: "supported",
      message: "Observed working in pi-gui.",
      capability: "gui-safe",
      updatedAt: timestamp,
    });
    expect(ctx.store.finishRuntimeCommandExecution(sessionRef)).toBeUndefined();
  } finally {
    await ctx.dispose();
  }
});

test("an issue outside a command is reported once per extension, event and capability", async () => {
  const ctx = await createStore();
  try {
    await ctx.store.initialize();
    const issue = (capability: string): SessionDriverEvent => ({
      type: "extensionCompatibilityIssue",
      sessionRef,
      timestamp,
      issue: {
        capability,
        classification: "terminal-only",
        message: `needs ${capability}`,
        extensionPath: "/ext/a.ts",
        eventName: "session_start",
      },
    });
    await ctx.store.emitTestSessionEvent(issue("setFooter"));
    expect(ctx.sessionErrors.get(key)).toBe("needs setFooter");
    ctx.sessionErrors.delete(key);
    await ctx.store.emitTestSessionEvent(issue("setFooter"));
    expect(ctx.sessionErrors.get(key)).toBeUndefined();
    await ctx.store.emitTestSessionEvent(issue("setHeader"));
    expect(ctx.sessionErrors.get(key)).toBe("needs setHeader");
  } finally {
    await ctx.dispose();
  }
});

test("focus reloads the runtime only after an outside settings edit, not after the app's own write", async () => {
  const ctx = await createStore();
  try {
    await ctx.store.initialize();
    await ctx.focus(1);
    expect(ctx.counts.reconcileWorkspace).toBe(1);
    expect(ctx.counts.refreshRuntime).toBe(0);

    const later = new Date(Date.now() + 60_000);
    await utimes(ctx.globalSettings, later, later);
    await ctx.focus(1);
    expect(ctx.counts.refreshRuntime).toBe(1);

    await ctx.focus(1);
    expect(ctx.counts.refreshRuntime).toBe(1);

    const evenLater = new Date(Date.now() + 120_000);
    await utimes(ctx.globalSettings, evenLater, evenLater);
    await ctx.store.setEnableSkillCommands("alpha", true);
    await ctx.focus(1);
    expect(ctx.counts.refreshRuntime).toBe(1);
  } finally {
    await ctx.dispose();
  }
});

test("focus republishes the selected transcript only when its file changed on disk", async () => {
  const ctx = await createStore();
  try {
    await ctx.store.initialize();
    const loads = ctx.counts.getTranscript;
    await ctx.focus(1);
    expect(ctx.counts.getTranscript).toBe(loads);

    await appendFile(ctx.sessionFile, "{}\n");
    await ctx.focus(2);
    expect(ctx.counts.getTranscript).toBe(loads + 1);

    await ctx.focus(1);
    expect(ctx.counts.getTranscript).toBe(loads + 1);
  } finally {
    await ctx.dispose();
  }
});

test("focus republishes the transcript when only its size changed, at the same mtime", async () => {
  const ctx = await createStore();
  try {
    const pinned = new Date("2026-12-01T00:00:00.000Z");
    await utimes(ctx.sessionFile, pinned, pinned);
    await ctx.store.initialize();
    const loads = ctx.counts.getTranscript;
    await ctx.focus(1);
    expect(ctx.counts.getTranscript).toBe(loads);

    await appendFile(ctx.sessionFile, "{}\n");
    await utimes(ctx.sessionFile, pinned, pinned);
    await ctx.focus(2);
    expect(ctx.counts.getTranscript).toBe(loads + 1);
  } finally {
    await ctx.dispose();
  }
});
