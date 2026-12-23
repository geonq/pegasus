import { expect, test } from "@playwright/test";
import {
  createEmptyDesktopAppState,
  type DesktopAppState,
  type SelectedTranscriptRecord,
} from "../../contracts/desktop-state";
import type { PiDesktopApi } from "../../contracts/ipc";
import { diffDesktopState, isDesktopStatePatch } from "../../contracts/state-patch";
import { createRemoteDesktopClientApi } from "../../electron/remote/remote-desktop-client-preload";
import { likelyChats, RemoteDesktopMirror } from "../../electron/remote/remote-desktop-mirror";
import type { RemoteDesktopEvent } from "../../electron/remote/remote-desktop-protocol";

const chat = (id: string, updatedAt = "2026-12-01T00:00:00.000Z", extra = {}) => ({
  id,
  title: id,
  updatedAt,
  status: "idle",
  ...extra,
});

function hostState(revision: number, selected: string, sessions = [chat("a"), chat("b")]) {
  return {
    ...createEmptyDesktopAppState(),
    revision,
    selectedWorkspaceId: "w",
    selectedSessionId: selected,
    activeView: "threads",
    workspaces: [{ id: "w", name: "w", path: "w", sessions }],
  } as unknown as DesktopAppState;
}

const transcript = (sessionId: string): SelectedTranscriptRecord => ({
  workspaceId: "w",
  sessionId,
  transcript: [
    { kind: "activity", id: `${sessionId}-1`, createdAt: "2026-12-01T00:00:00.000Z", label: "hi" },
  ],
});

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

function fakePc(answer: (method: string, args: readonly unknown[]) => unknown) {
  let emit: (event: RemoteDesktopEvent) => void = () => undefined;
  let connect: () => void = () => undefined;
  const calls: string[] = [];
  const mirror = new RemoteDesktopMirror({
    invoke: async (method, args) => {
      calls.push(String(method));
      return answer(String(method), args as readonly unknown[]);
    },
    subscribe: (listener) => {
      emit = listener;
      return () => undefined;
    },
    onReady: (listener) => {
      connect = listener;
      return () => undefined;
    },
  });
  return {
    mirror,
    calls,
    emit: (event: RemoteDesktopEvent) => emit(event),
    connect: () => connect(),
  };
}

test("the Mac answers from its own copy and follows patches without asking the PC", async () => {
  const pc = fakePc(() => null);
  pc.connect();
  const first = hostState(1, "a");
  const second = hostState(2, "b");
  pc.emit({ type: "stateChanged", state: first });
  pc.emit({ type: "statePatch", patch: diffDesktopState(first, second, 1)! });
  expect(await pc.mirror.invoke("getState", [])).toEqual(second);
  pc.emit({ type: "selectedTranscriptChanged", transcript: transcript("b") });
  expect(await pc.mirror.invoke("getSelectedTranscript", [])).toEqual(transcript("b"));
  expect(pc.calls).toEqual(["useStatePatches"]);
  pc.mirror.close();
});

test("a patch that does not fit pulls the whole state once", async () => {
  const latest = hostState(9, "b");
  const pc = fakePc((method) => (method === "getState" ? latest : null));
  pc.connect();
  pc.emit({ type: "stateChanged", state: hostState(1, "a") });
  pc.emit({
    type: "statePatch",
    patch: diffDesktopState(hostState(8, "a"), latest, 1)!,
  });
  await settle();
  expect(pc.mirror.currentState()).toEqual(latest);
  expect(pc.calls.filter((method) => method === "getState")).toHaveLength(1);
  pc.mirror.close();
});

test("a restarted PC that counts from 1 again still moves the Mac forward", () => {
  const pc = fakePc(() => null);
  pc.connect();
  pc.emit({ type: "stateChanged", state: hostState(500, "a") });
  pc.connect();
  const restarted = hostState(1, "b");
  pc.emit({ type: "stateChanged", state: restarted });
  const held = pc.mirror.currentState()!;
  expect(held.selectedSessionId).toBe("b");
  expect(held.revision).toBeGreaterThan(500);
  pc.emit({ type: "statePatch", patch: diffDesktopState(restarted, hostState(2, "a"), 1)! });
  expect(pc.mirror.currentState()!.selectedSessionId).toBe("a");
  expect(pc.mirror.currentState()!.revision).toBeGreaterThan(held.revision);
  pc.mirror.close();
});

test("likely chats are preloaded, so opening one asks the PC for nothing", async () => {
  const pc = fakePc((method, args) =>
    method === "getTranscript" ? transcript((args[0] as { sessionId: string }).sessionId) : null,
  );
  pc.connect();
  pc.emit({ type: "stateChanged", state: hostState(1, "a") });
  await expect
    .poll(() => pc.calls.filter((method) => method === "getTranscript").length, { timeout: 5_000 })
    .toBe(2);
  const target = { workspaceId: "w", sessionId: "b" };
  expect(await pc.mirror.invoke("getTranscript", [target])).toEqual(transcript("b"));
  expect(pc.calls.filter((method) => method === "getTranscript")).toHaveLength(2);
  pc.mirror.close();
});

test("pinned and unread chats come first and archived ones are never preloaded", () => {
  const state = hostState(1, "new", [
    chat("old", "2026-01-01T00:00:00.000Z"),
    chat("new", "2026-12-02T00:00:00.000Z"),
    chat("pinned", "2026-01-02T00:00:00.000Z", { pinnedAt: "2026-01-02T00:00:00.000Z" }),
    chat("gone", "2026-12-03T00:00:00.000Z", { archivedAt: "2026-12-03T00:00:00.000Z" }),
  ]);
  expect(likelyChats(state).map((target) => target.sessionId)).toEqual(["pinned", "new", "old"]);
  expect(likelyChats(state, 1)).toHaveLength(1);
});

function macWindow(
  select: (sessionId: string) => Promise<DesktopAppState>,
  send: () => Promise<unknown> = async () => null,
) {
  let emit: (event: RemoteDesktopEvent) => void = () => undefined;
  const calls: string[] = [];
  const preferences = {
    enableTransparency: false,
    themeMode: "light",
    themePresetId: "default",
  } as const;
  const stub = async () => createEmptyDesktopAppState();
  const api = createRemoteDesktopClientApi(
    {
      getState: stub,
      submitComposer: stub,
      selectSession: stub,
      onStateChanged: stub,
      onSelectedTranscriptChanged: stub,
    } as unknown as PiDesktopApi,
    async (method, args) => {
      const target = args[0] as { sessionId: string };
      calls.push(
        method === "sendText" ? `sendText:${String(args[0])}` : `${method}:${target?.sessionId}`,
      );
      if (method === "getState") return hostState(1, "a");
      if (method === "sendText") return send();
      if (method === "getTranscript") return transcript(target.sessionId);
      if (method === "selectSession") return select(target.sessionId);
      return null;
    },
    (listener) => {
      emit = listener;
      return () => undefined;
    },
    async () => preferences,
    async () => preferences,
  );
  return { api, calls, emit: (event: RemoteDesktopEvent) => emit(event) };
}

test("a chat opens before the PC answers and late updates do not switch it back", async () => {
  let answer: (state: DesktopAppState) => void = () => undefined;
  const mac = macWindow(() => new Promise((resolve) => (answer = resolve)));
  await mac.api.getState();
  const selections: unknown[] = [];
  const shown: (string | undefined)[] = [];
  mac.api.onStateChanged((update) =>
    selections.push(
      isDesktopStatePatch(update) ? update.set.selectedSessionId : update.selectedSessionId,
    ),
  );
  mac.api.onSelectedTranscriptChanged((record) => shown.push(record?.sessionId));

  const target = { workspaceId: "w", sessionId: "b" };
  expect(mac.api.openChatNow!(target)).toMatchObject({ selectedSessionId: "b" });
  const opened = mac.api.selectSession(target);
  await settle();
  expect(shown).toEqual(["b"]);

  const renamed = hostState(2, "a", [chat("a", "2026-12-05T00:00:00.000Z"), chat("b")]);
  mac.emit({ type: "statePatch", patch: diffDesktopState(hostState(1, "a"), renamed, 1)! });
  mac.emit({ type: "selectedTranscriptChanged", transcript: transcript("a") });
  expect(selections).toEqual(["b"]);
  expect(shown).toEqual(["b"]);

  answer(hostState(3, "b"));
  expect((await opened).selectedSessionId).toBe("b");
});

test("a message sent right after opening a chat waits until the PC has that chat open", async () => {
  let answer: (state: DesktopAppState) => void = () => undefined;
  const mac = macWindow(() => new Promise((resolve) => (answer = resolve)));
  await mac.api.getState();
  const target = { workspaceId: "w", sessionId: "b" };
  mac.api.openChatNow!(target);
  const opened = mac.api.selectSession(target);
  const sent = mac.api.submitComposer("for b");
  await settle();
  expect(mac.calls).not.toContain("sendText:for b");
  answer(hostState(2, "b"));
  await Promise.all([opened, sent]);
  expect(mac.calls.indexOf("sendText:for b")).toBeGreaterThan(mac.calls.indexOf("selectSession:b"));
});

test("a message is refused, not misdelivered, when the PC cannot open the shown chat", async () => {
  const mac = macWindow(async () => hostState(2, "a"));
  await mac.api.getState();
  mac.api.openChatNow!({ workspaceId: "w", sessionId: "b" });
  await expect(mac.api.submitComposer("for b")).rejects.toThrow("could not open this chat");
  expect(mac.calls).not.toContain("sendText:for b");
});

test("when the PC refuses to open a chat the window returns to the chat it has", async () => {
  const mac = macWindow(async () => {
    throw new Error("offline");
  });
  await mac.api.getState();
  const selections: unknown[] = [];
  mac.api.onStateChanged((update) =>
    selections.push(isDesktopStatePatch(update) ? undefined : update.selectedSessionId),
  );
  const target = { workspaceId: "w", sessionId: "b" };
  mac.api.openChatNow!(target);
  await expect(mac.api.selectSession(target)).rejects.toThrow("offline");
  expect(selections).toEqual(["a"]);
});

test("a message refused after a chat switch is reported there and its text returns to its chat", async () => {
  let refuse: (error: Error) => void = () => undefined;
  const mac = macWindow(
    async (id) => hostState(id === "b" ? 2 : 3, id),
    () => new Promise((_resolve, reject) => (refuse = reject)),
  );
  await mac.api.getState();
  const sent = mac.api.submitComposer("for a");
  await settle();
  mac.api.openChatNow!({ workspaceId: "w", sessionId: "b" });
  refuse(new Error("refused"));
  await expect(sent).rejects.toThrow('Sending your message in "a" failed');
  const opened = await mac.api.selectSession({ workspaceId: "w", sessionId: "b" });
  expect(opened.composerDraft).toBe("");
  expect(opened.lastError).toContain('Sending your message in "a" failed');
  expect(mac.api.openChatNow!({ workspaceId: "w", sessionId: "a" })).toMatchObject({
    composerDraft: "for a",
    lastError: "refused",
  });
});
