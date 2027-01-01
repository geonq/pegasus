import { expect, test } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { sessionKey } from "@pi-gui/session-driver";
import {
  callResult,
  nextMatching,
  record,
  send,
  sendCall,
  stop,
  type Worker,
} from "../fixtures/runtime-worker-client";
import { createWorkerProfile } from "../fixtures/runtime-worker-profile";
import { recordActionError, runReportingErrors } from "../../electron/application/action-errors";

test("chat actions target explicit chats and survive a worker restart", async () => {
  const profile = await createWorkerProfile();
  try {
    const worker = await profile.start();
    const first = await createSession(worker, 1, profile.workspacePath, "First chat");
    const second = await createSession(worker, 2, profile.workspacePath, "Second chat");
    const beforeInvalid = await getState(worker, 3);
    await expectRejectedWithoutChange(
      worker,
      4,
      "renameSession",
      {
        sessionRef: { workspaceId: first.workspaceId, sessionId: "missing-session" },
        title: "Nope",
      },
      beforeInvalid,
      `Unknown session: ${first.workspaceId}:missing-session`,
    );
    await expectRejectedWithoutChange(
      worker,
      6,
      "setSessionPinned",
      { sessionRef: first, pinned: "yes" },
      beforeInvalid,
      "params.pinned must be a boolean",
    );

    await expectOk(worker, 8, "renameSession", { sessionRef: first, title: "Renamed first" });
    await expectOk(worker, 9, "setSessionPinned", { sessionRef: first, pinned: true });
    await expectOk(worker, 10, "setSessionPinned", { sessionRef: second, pinned: true });
    await expectOk(worker, 11, "reorderPinnedSessions", { sessionRefs: [second, first] });
    let state = await getState(worker, 12);
    expect(state.pinnedSessionOrder).toEqual([sessionKey(second), sessionKey(first)]);

    await expectOk(worker, 13, "setSessionPinned", { sessionRef: second, pinned: false });
    await expectOk(worker, 14, "setSessionSnoozed", {
      sessionRef: first,
      until: new Date(Date.now() + 60_000).toISOString(),
    });
    state = await getState(worker, 15);
    expect(record(state.snoozedUntilBySession)?.[sessionKey(first)]).toBeTruthy();
    await expectOk(worker, 16, "setSessionSnoozed", { sessionRef: first, until: null });
    await expectOk(worker, 17, "markSessionRead", { sessionRef: first });
    await expectOk(worker, 18, "archiveSession", { sessionRef: second });
    state = await getState(worker, 19);
    expect(sessionIn(state, second)?.archivedAt).toBeTruthy();
    const archivedPinError = `Cannot pin archived session: ${second.workspaceId}:${second.sessionId}`;
    expect(
      await callResult(worker, 20, "setSessionPinned", { sessionRef: second, pinned: true }),
    ).toMatchObject({ ok: false, error: { message: archivedPinError } });
    state = await getState(worker, 21);
    expect(state.lastError).toBe(archivedPinError);
    expect(record(state.pinnedAtBySession)?.[sessionKey(second)]).toBeUndefined();
    await expectOk(worker, 22, "unarchiveSession", { sessionRef: second });
    await expectOk(worker, 23, "selectSession", { sessionRef: first });
    state = await getState(worker, 24);
    expect(state.selectedWorkspaceId).toBe(first.workspaceId);
    expect(state.selectedSessionId).toBe(first.sessionId);
    expect(sessionIn(state, first)?.title).toBe("Renamed first");
    expect(sessionIn(state, first)?.pinnedAt).toBeTruthy();
    expect(record(state.snoozedUntilBySession)?.[sessionKey(first)]).toBeUndefined();
    expect(record(state.lastViewedAtBySession)?.[sessionKey(first)]).toBeTruthy();
    expect(sessionIn(state, second)?.archivedAt).toBeUndefined();
    expect(record(state.pinnedAtBySession)?.[sessionKey(second)]).toBeUndefined();

    await stop(worker);
    const restarted = await profile.start();
    state = await getState(restarted, 1);
    expect(state.selectedSessionId).toBe(first.sessionId);
    expect(sessionIn(state, first)?.title).toBe("Renamed first");
    expect(sessionIn(state, first)?.pinnedAt).toBeTruthy();
    expect(record(state.pinnedAtBySession)?.[sessionKey(second)]).toBeUndefined();
    expect(record(state.lastViewedAtBySession)?.[sessionKey(first)]).toBeTruthy();
    expect(sessionIn(state, second)?.archivedAt).toBeUndefined();
    await stop(restarted);
  } finally {
    await profile.dispose();
  }
});

test("folder actions add, rename, remove and reorder through the store", async () => {
  const profile = await createWorkerProfile();
  try {
    const worker = await profile.start();
    const secondPath = join(profile.root, "second-workspace");
    const thirdPath = join(profile.root, "third-workspace");
    await Promise.all([
      mkdir(secondPath, { recursive: true }),
      mkdir(thirdPath, { recursive: true }),
    ]);
    const addedSecond = await expectOk(worker, 1, "addWorkspace", { workspaceId: secondPath });
    const secondWorkspaceId = workspaceIdForPath(addedSecond, secondPath);
    const addedThird = await expectOk(worker, 2, "addWorkspace", { workspaceId: thirdPath });
    const thirdWorkspaceId = workspaceIdForPath(addedThird, thirdPath);
    const beforeInvalid = await getState(worker, 3);
    await expectRejectedWithoutChange(
      worker,
      4,
      "addWorkspace",
      { workspaceId: join(profile.root, "missing-workspace") },
      beforeInvalid,
      `Unknown workspace folder: ${join(profile.root, "missing-workspace")}`,
    );
    await expectRejectedWithoutChange(
      worker,
      6,
      "renameWorkspace",
      { workspaceId: "missing-workspace", displayName: "Nope" },
      beforeInvalid,
      "Unknown workspace: missing-workspace",
    );
    await expectRejectedWithoutChange(
      worker,
      8,
      "removeWorkspace",
      { workspaceId: 7 },
      beforeInvalid,
      "params.workspaceId must be a string",
    );

    await expectOk(worker, 10, "renameWorkspace", {
      workspaceId: secondWorkspaceId,
      displayName: "Renamed folder",
    });
    await expectOk(worker, 11, "removeWorkspace", { workspaceId: thirdWorkspaceId });
    await expectOk(worker, 12, "reorderWorkspaces", {
      workspaceIds: [secondWorkspaceId, profile.workspacePath],
    });
    let state = await getState(worker, 13);
    expect(workspaceIn(state, secondWorkspaceId)?.name).toBe("Renamed folder");
    expect(workspaceIn(state, thirdWorkspaceId)).toBeUndefined();
    expect(state.workspaceOrder).toEqual([secondWorkspaceId, profile.workspacePath]);

    await stop(worker);
    const restarted = await profile.start();
    state = await getState(restarted, 1);
    expect(workspaceIn(state, secondWorkspaceId)?.name).toBe("Renamed folder");
    expect(workspaceIn(state, thirdWorkspaceId)).toBeUndefined();
    expect(state.workspaceOrder).toEqual([secondWorkspaceId, profile.workspacePath]);
    await stop(restarted);
  } finally {
    await profile.dispose();
  }
});

test("chat model, thinking and permission actions persist", async () => {
  const profile = await createWorkerProfile({
    providerSource: `import { fauxProvider } from "@earendil-works/pi-ai";
const provider = fauxProvider({
  models: [{ id: "faux-1", reasoning: true }, { id: "faux-2", reasoning: true }],
});
export default function fakeWorkerProvider(pi) {
  pi.registerProvider(provider.provider);
  pi.on("session_start", (_event, ctx) => {
    const saved = ctx.sessionManager
      .getBranch()
      .filter((entry) => entry.type === "custom" && entry.customType === "test-permission")
      .at(-1);
    if (saved) ctx.ui.setStatus("pi-permission", saved.data.level);
  });
  pi.registerCommand("permissions", {
    description: "Set permissions",
    handler: async (args, ctx) => {
      pi.appendEntry("test-permission", { level: args.trim() });
      ctx.ui.setStatus("pi-permission", args.trim());
    },
  });
}
`,
  });
  try {
    const worker = await profile.start();
    const target = await createSession(worker, 1, profile.workspacePath, "Configured chat");
    const beforeInvalid = await getState(worker, 2);
    await expectRejectedWithoutChange(
      worker,
      3,
      "setSessionModel",
      {
        sessionRef: { workspaceId: target.workspaceId, sessionId: "missing-session" },
        provider: "faux",
        modelId: "faux-2",
      },
      beforeInvalid,
      `Unknown session: ${target.workspaceId}:missing-session`,
    );
    await expectRejectedWithoutChange(
      worker,
      5,
      "setSessionThinkingLevel",
      { sessionRef: target, thinkingLevel: "impossible" },
      beforeInvalid,
      "params.thinkingLevel must be a supported thinking level",
    );

    await expectOk(worker, 7, "setSessionModel", {
      sessionRef: target,
      provider: "faux",
      modelId: "faux-2",
    });
    await expectOk(worker, 8, "setSessionThinkingLevel", {
      sessionRef: target,
      thinkingLevel: "high",
    });
    await expectOk(worker, 9, "setSessionPermission", { sessionRef: target, permission: "ask" });
    let state = await getState(worker, 10);
    expect(sessionIn(state, target)?.config).toMatchObject({
      provider: "faux",
      modelId: "faux-2",
      thinkingLevel: "high",
    });
    expect(permissionIn(state, target)).toBe("ask");

    await stop(worker);
    const restarted = await profile.start();
    let nextId = 1;
    await expect
      .poll(async () => {
        state = await getState(restarted, nextId++);
        return {
          config: sessionIn(state, target)?.config,
          permission: permissionIn(state, target),
        };
      })
      .toEqual({
        config: { provider: "faux", modelId: "faux-2", thinkingLevel: "high" },
        permission: "ask",
      });
    await stop(restarted);
  } finally {
    await profile.dispose();
  }
});

test("settings-general and theme actions persist through the worker", async () => {
  const profile = await createWorkerProfile();
  try {
    const worker = await profile.start();
    const beforeInvalid = await getState(worker, 1);
    await expectRejectedWithoutChange(
      worker,
      2,
      "setEnableSkillCommands",
      { workspaceId: "missing-workspace", enabled: false },
      beforeInvalid,
      "Unknown workspace: missing-workspace",
    );
    await expectRejectedWithoutChange(
      worker,
      4,
      "setEnableTransparency",
      { enabled: "yes" },
      beforeInvalid,
      "params.enabled must be a boolean",
    );

    await expectOk(worker, 6, "setThemeMode", { mode: "dark" });
    await expectOk(worker, 7, "setThemePresetId", { presetId: "nord" });
    await expectOk(worker, 8, "setEnableTransparency", { enabled: true });
    await expectOk(worker, 9, "setModelSettingsScopeMode", { mode: "per-repo" });
    await expectOk(worker, 10, "setEnableSkillCommands", {
      workspaceId: profile.workspacePath,
      enabled: false,
    });
    await expectOk(worker, 11, "setIntegratedTerminalShell", { shellPath: "pwsh.exe" });
    let state = await getState(worker, 12);
    expect(state.themeMode).toBe("dark");
    expect(state.themePresetId).toBe("nord");
    expect(state.enableTransparency).toBe(true);
    expect(state.modelSettingsScopeMode).toBe("per-repo");
    expect(state.integratedTerminalShell).toBe("pwsh.exe");
    expect(runtimeSettings(state, profile.workspacePath)?.enableSkillCommands).toBe(false);

    await stop(worker);
    const restarted = await profile.start();
    state = await getState(restarted, 1);
    expect(state.themeMode).toBe("dark");
    expect(state.themePresetId).toBe("nord");
    expect(state.enableTransparency).toBe(true);
    expect(state.modelSettingsScopeMode).toBe("per-repo");
    expect(state.integratedTerminalShell).toBe("pwsh.exe");
    expect(runtimeSettings(state, profile.workspacePath)?.enableSkillCommands).toBe(false);
    await stop(restarted);
  } finally {
    await profile.dispose();
  }
});

test("a draft for a non-selected chat persists through shutdown", async () => {
  const profile = await createWorkerProfile();
  try {
    const worker = await profile.start();
    const first = await createSession(worker, 1, profile.workspacePath, "Draft target");
    await createSession(worker, 2, profile.workspacePath, "Selected chat");
    const beforeInvalid = await getState(worker, 3);
    await expectRejectedWithoutChange(
      worker,
      4,
      "updateComposerDraft",
      {
        sessionRef: { workspaceId: first.workspaceId, sessionId: "missing-session" },
        draft: "bad",
      },
      beforeInvalid,
      `Unknown session: ${first.workspaceId}:missing-session`,
    );
    await expectRejectedWithoutChange(
      worker,
      6,
      "updateComposerDraft",
      { sessionRef: first, draft: 5 },
      beforeInvalid,
      "params.draft must be a string",
    );

    await expectOk(worker, 8, "updateComposerDraft", {
      sessionRef: first,
      draft: "saved for the first chat",
    });
    let state = await getState(worker, 9);
    expect(state.selectedSessionId).not.toBe(first.sessionId);
    await expectOk(worker, 10, "selectSession", { sessionRef: first });
    state = await getState(worker, 11);
    expect(state.composerDraft).toBe("saved for the first chat");

    await stop(worker);
    const restarted = await profile.start();
    state = await getState(restarted, 1);
    expect(state.selectedSessionId).toBe(first.sessionId);
    expect(state.composerDraft).toBe("saved for the first chat");
    await stop(restarted);
  } finally {
    await profile.dispose();
  }
});

test("clean shutdown flushes a worker action that is still in flight", async () => {
  const profile = await createWorkerProfile({
    providerSource: `import { fauxProvider } from "@earendil-works/pi-ai";
const provider = fauxProvider({
  models: [{ id: "faux-1", reasoning: true }, { id: "faux-2", reasoning: true }],
});
export default function fakeWorkerProvider(pi) {
  pi.registerProvider(provider.provider);
  pi.on("session_start", (_event, ctx) => {
    const saved = ctx.sessionManager
      .getBranch()
      .filter((entry) => entry.type === "custom" && entry.customType === "test-permission")
      .at(-1);
    if (saved) ctx.ui.setStatus("pi-permission", saved.data.level);
  });
  pi.registerCommand("permissions", {
    description: "Set permissions",
    handler: async (args, ctx) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      pi.appendEntry("test-permission", { level: args.trim() });
      ctx.ui.setStatus("pi-permission", args.trim());
    },
  });
}
`,
  });
  try {
    const worker = await profile.start();
    const target = await createSession(worker, 1, profile.workspacePath, "Shutdown target");
    sendCall(worker, 2, "setSessionPermission", { sessionRef: target, permission: "ask" });
    send(worker, { type: "shutdown" });
    expect(await worker.exited).toMatchObject({ code: 0 });

    const restarted = await profile.start();
    let nextId = 1;
    await expect
      .poll(async () => permissionIn(await getState(restarted, nextId++), target))
      .toBe("ask");
    await stop(restarted);
  } finally {
    await profile.dispose();
  }
});

test("an error left by an earlier action does not fail a later one", async () => {
  const profile = await createWorkerProfile();
  try {
    const worker = await profile.start();
    const target = await createSession(worker, 1, profile.workspacePath, "Earlier error");
    const message = "Snooze until a time in the future.";
    expect(
      await callResult(worker, 2, "setSessionSnoozed", {
        sessionRef: target,
        until: "2020-01-01T00:00:00Z",
      }),
    ).toMatchObject({ ok: false, error: { message } });
    expect((await getState(worker, 3)).lastError).toBe(message);
    await expectOk(worker, 4, "setModelSettingsScopeMode", { mode: "app-global" });
    await stop(worker);
  } finally {
    await profile.dispose();
  }
});

test("only errors raised by the action itself fail it", async () => {
  let finish = () => {};
  const waiting = new Promise<void>((resolve) => (finish = resolve));
  const succeeding = runReportingErrors(async () => {
    await waiting;
    return "done";
  });
  const failing = runReportingErrors(async () => {
    await waiting;
    recordActionError("own error");
  });
  const failed = expect(failing).rejects.toThrow("own error");
  recordActionError("unrelated error");
  finish();
  expect(await succeeding).toBe("done");
  await failed;
});

test("overlapping action calls keep the failed id separate from the successful result", async () => {
  const profile = await createWorkerProfile();
  try {
    const worker = await profile.start();
    const target = await createSession(worker, 1, profile.workspacePath, "Before overlap");
    const badId = 2;
    const goodId = 3;
    sendCall(worker, badId, "renameSession", {
      sessionRef: { workspaceId: target.workspaceId, sessionId: "missing-session" },
      title: "Bad result",
    });
    sendCall(worker, goodId, "renameSession", {
      sessionRef: target,
      title: "Good result",
    });
    const failed = await nextMatching(
      worker,
      (message) => message.type === "result" && message.id === badId,
    );
    const succeeded = await nextMatching(
      worker,
      (message) => message.type === "result" && message.id === goodId,
    );
    expect(failed).toMatchObject({
      type: "result",
      id: badId,
      ok: false,
      error: { message: `Unknown session: ${target.workspaceId}:missing-session` },
    });
    expect(succeeded).toMatchObject({ type: "result", id: goodId, ok: true });
    expect(sessionIn(await getState(worker, 4), target)?.title).toBe("Good result");
    await stop(worker);
  } finally {
    await profile.dispose();
  }
});

async function createSession(
  worker: Worker,
  id: number,
  workspaceId: string,
  title: string,
): Promise<{ workspaceId: string; sessionId: string }> {
  const result = await callResult(worker, id, "createSession", { workspaceId, title });
  expect(result).toMatchObject({ ok: true });
  const created = record(result.result);
  if (typeof created?.workspaceId !== "string" || typeof created.sessionId !== "string") {
    throw new Error("createSession returned no session reference");
  }
  return { workspaceId: created.workspaceId, sessionId: created.sessionId };
}

async function expectOk(
  worker: Worker,
  id: number,
  method: string,
  params: unknown,
): Promise<Record<string, unknown>> {
  const result = await callResult(worker, id, method, params);
  expect(result).toMatchObject({ ok: true });
  return result;
}

async function getState(worker: Worker, id: number): Promise<Record<string, unknown>> {
  const result = await callResult(worker, id, "getState", {});
  expect(result).toMatchObject({ ok: true });
  const state = record(result.result);
  if (!state) throw new Error("getState returned no state");
  return state;
}

async function expectRejectedWithoutChange(
  worker: Worker,
  id: number,
  method: string,
  params: unknown,
  before: Record<string, unknown>,
  message: string,
): Promise<void> {
  expect(await callResult(worker, id, method, params)).toMatchObject({
    ok: false,
    error: { message },
  });
  const after = await getState(worker, id + 1);
  expect({ ...after, revision: before.revision }).toEqual(before);
}

function sessionIn(
  state: Record<string, unknown>,
  sessionRef: { workspaceId: string; sessionId: string },
): Record<string, unknown> | undefined {
  const workspace = workspaceIn(state, sessionRef.workspaceId);
  const sessions = Array.isArray(workspace?.sessions) ? workspace.sessions.map(record) : [];
  return sessions.find((session) => session?.id === sessionRef.sessionId);
}

function workspaceIn(
  state: Record<string, unknown>,
  workspaceId: string,
): Record<string, unknown> | undefined {
  const workspaces = Array.isArray(state.workspaces) ? state.workspaces.map(record) : [];
  return workspaces.find((workspace) => workspace?.id === workspaceId);
}

function workspaceIdForPath(result: Record<string, unknown>, path: string): string {
  const state = record(result.result);
  const workspaces = Array.isArray(state?.workspaces) ? state.workspaces.map(record) : [];
  const workspace = workspaces.find((entry) => entry?.path === path);
  if (typeof workspace?.id !== "string") throw new Error(`added folder is missing: ${path}`);
  return workspace.id;
}

function permissionIn(
  state: Record<string, unknown>,
  sessionRef: { workspaceId: string; sessionId: string },
): string | undefined {
  const extensionUi = record(state.sessionExtensionUiBySession);
  const sessionUi = record(extensionUi?.[sessionKey(sessionRef)]);
  const statuses = Array.isArray(sessionUi?.statuses) ? sessionUi.statuses.map(record) : [];
  const permission = statuses.find((status) => status?.key === "pi-permission")?.text;
  return typeof permission === "string" ? permission : undefined;
}

function runtimeSettings(
  state: Record<string, unknown>,
  workspaceId: string,
): Record<string, unknown> | undefined {
  const runtimes = record(state.runtimeByWorkspace);
  const runtime = record(runtimes?.[workspaceId]);
  return record(runtime?.settings);
}
