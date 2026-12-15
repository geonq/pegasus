import { expect, test } from "@playwright/test";
import { sessionKey } from "@pi-gui/session-driver";
import type { SessionRef } from "@pi-gui/session-driver";
import type { BrowserWindow } from "electron";
import type {
  ComposerAttachment,
  DesktopAppState,
  TranscriptMessage,
} from "../../contracts/desktop-state";
import { createJiti } from "jiti";
import type { ComposerProjectionHost } from "../../electron/conversation/composer-projection";
import type { SessionMarksHost } from "../../electron/conversation/session-marks";

// The modules reach the pi SDK through session-state-map, which only loads through jiti.
const jiti = createJiti(__filename);
let ComposerProjection: typeof import("../../electron/conversation/composer-projection").ComposerProjection;
let SessionMarks: typeof import("../../electron/conversation/session-marks").SessionMarks;
let SessionStateMap: typeof import("../../electron/conversation/session-state-map").SessionStateMap;
test.beforeAll(async () => {
  ({ ComposerProjection } = await jiti.import(
    "../../electron/conversation/composer-projection.ts",
  ));
  ({ SessionMarks } = await jiti.import("../../electron/conversation/session-marks.ts"));
  ({ SessionStateMap } = await jiti.import("../../electron/conversation/session-state-map.ts"));
});

// Pins the branches of the two modules that the store-level specs cannot reach: each test names
// the behaviour it guards, and was shown to fail when that line is broken.
const s1: SessionRef = { workspaceId: "alpha", sessionId: "s1" };
const s2: SessionRef = { workspaceId: "alpha", sessionId: "s2" };
const s3: SessionRef = { workspaceId: "alpha", sessionId: "s3" };
const updatedAt = "2026-12-09T00:00:00.000Z";

function baseState(): DesktopAppState {
  return {
    activeView: "threads",
    selectedWorkspaceId: "alpha",
    selectedSessionId: "s1",
    workspaces: [
      {
        id: "alpha",
        sessions: ["s1", "s2", "s3", "gone"].map((id) => ({
          id,
          updatedAt,
          status: "idle",
          ...(id === "gone" ? { archivedAt: updatedAt } : {}),
        })),
      },
    ],
    revision: 0,
    composerDraft: "",
    composerDraftSyncSource: "state",
    composerDraftSyncNonce: 0,
    composerAttachments: [],
    queuedComposerMessages: [],
    pinnedAtBySession: {},
    pinnedSessionOrder: [],
    lastViewedAtBySession: {},
    lastInteractedAtBySession: {},
  } as unknown as DesktopAppState;
}

const visibleWindow = {
  isDestroyed: () => false,
  isMinimized: () => false,
  isVisible: () => true,
  isFocused: () => true,
} as unknown as BrowserWindow;

function marksHarness() {
  const sessionState = new SessionStateMap();
  const restored = new Set<string>();
  let current = baseState();
  const host: SessionMarksHost = {
    sessionState,
    restoredSelectedSessionKeysAwaitingSelection: restored,
    state: () => current,
    setState: (next) => {
      current = next;
    },
    initialize: async () => {},
    emit: () => current,
    persistUiState: async () => {},
    schedulePersistUiState: () => {},
    withError: async (error) => {
      current = { ...current, lastError: String(error), revision: current.revision + 1 };
      return current;
    },
    sessionFromState: (ref) =>
      current.workspaces
        .find((workspace) => workspace.id === ref.workspaceId)
        ?.sessions.find((entry) => entry.id === ref.sessionId),
    getWindow: () => visibleWindow,
  };
  return { marks: new SessionMarks(host), sessionState, restored, state: () => current };
}

function projectionHarness(initial: Partial<DesktopAppState> = {}) {
  const sessionState = new SessionStateMap();
  let current = { ...baseState(), ...initial };
  const host: ComposerProjectionHost = {
    sessionState,
    state: () => current,
    setState: (next) => {
      current = next;
    },
    isSelectedSession: (ref) =>
      ref.workspaceId === current.selectedWorkspaceId &&
      ref.sessionId === current.selectedSessionId,
  };
  return { projection: new ComposerProjection(host), sessionState, state: () => current };
}

test("viewed marks are idempotent: the same or an older time does not count as a new view", () => {
  const { marks, sessionState } = marksHarness();
  expect(marks.markSessionViewed(s2, "2026-12-10T00:00:00.000Z")).toBe(true);
  expect(marks.markSessionViewed(s2, "2026-12-10T00:00:00.000Z")).toBe(false);
  expect(marks.markSessionViewed(s2, "2026-12-09T12:00:00.000Z")).toBe(false);
  expect(sessionState.lastViewedAtBySession.get(sessionKey(s2))).toBe("2026-12-10T00:00:00.000Z");
  expect(marks.markSessionViewed(s2, "2026-12-11T00:00:00.000Z")).toBe(true);
});

test("viewing a thread clears its unseen marker and leaves the other threads' markers alone", () => {
  const { marks, state } = marksHarness();
  const unseen = (id: string) =>
    state().workspaces[0]?.sessions.find((entry) => entry.id === id)?.hasUnseenUpdate;
  const sessions = state().workspaces[0]?.sessions ?? [];
  state().workspaces[0]!.sessions = sessions.map((entry) => ({ ...entry, hasUnseenUpdate: true }));
  expect(unseen("s2")).toBe(true);
  expect(marks.markSessionViewed(s2, "2026-12-10T00:00:00.000Z")).toBe(true);
  expect(unseen("s2")).toBe(false);
  expect(unseen("s1")).toBe(true);
  expect(unseen("s3")).toBe(true);
});

test("a view is stamped no earlier than the thread's latest activity", () => {
  const { marks, sessionState, state } = marksHarness();
  // Viewing "in the past" still covers the thread's own updatedAt, so it reads as seen.
  marks.markSessionViewed(s2, "2020-01-01T00:00:00.000Z");
  expect(sessionState.lastViewedAtBySession.get(sessionKey(s2))).toBe(updatedAt);
  expect(state().workspaces[0]?.sessions.find((entry) => entry.id === "s2")?.lastViewedAt).toBe(
    updatedAt,
  );

  const lateMessage = { createdAt: "2026-12-12T00:00:00.000Z" } as TranscriptMessage;
  sessionState.transcriptCache.set(sessionKey(s3), [lateMessage]);
  marks.markSessionViewed(s3, "2026-12-10T00:00:00.000Z");
  expect(sessionState.lastViewedAtBySession.get(sessionKey(s3))).toBe(lateMessage.createdAt);

  marks.markSessionViewed(s1, "2026-12-13T00:00:00.000Z");
  expect(sessionState.lastViewedAtBySession.get(sessionKey(s1))).toBe("2026-12-13T00:00:00.000Z");
});

test("unpinning keeps the order the person arranged for the threads that stay pinned", async () => {
  const { marks, sessionState } = marksHarness();
  await marks.setSessionPinned(s1, true);
  await marks.setSessionPinned(s2, true);
  await marks.setSessionPinned(s3, true);
  expect(sessionState.pinnedSessionOrder).toEqual([sessionKey(s3), sessionKey(s2), sessionKey(s1)]);
  await marks.reorderPinnedSessions([sessionKey(s1), sessionKey(s3), sessionKey(s2)]);
  const after = await marks.setSessionPinned(s3, false);
  expect(after.pinnedSessionOrder).toEqual([sessionKey(s1), sessionKey(s2)]);
  expect(sessionState.pinnedSessionOrder).toEqual([sessionKey(s1), sessionKey(s2)]);
  expect(sessionState.pinnedAtBySession.has(sessionKey(s3))).toBe(false);
});

test("pinning an already pinned thread, or unpinning an unpinned one, changes nothing", async () => {
  const { marks, state } = marksHarness();
  await marks.setSessionPinned(s1, true);
  const pinned = state();
  const again = await marks.setSessionPinned(s1, true);
  expect(again.revision).toBe(pinned.revision);
  expect(again.pinnedAtBySession).toEqual(pinned.pinnedAtBySession);
  const before = state().revision;
  expect((await marks.setSessionPinned(s2, false)).revision).toBe(before);
});

test("marking read refuses an unknown thread without recording a view", async () => {
  const { marks, sessionState, state } = marksHarness();
  const unknown = await marks.markSessionRead({ workspaceId: "alpha", sessionId: "zz" });
  expect(unknown.lastError).toBe("Unknown session: alpha:zz");
  expect(sessionState.lastViewedAtBySession.size).toBe(0);
  expect(state().lastViewedAtBySession).toEqual({});

  const read = await marks.markSessionRead(s2);
  expect(read.lastError).toBeUndefined();
  expect(sessionState.lastViewedAtBySession.has(sessionKey(s2))).toBe(true);
});

test("a restored selection is not marked viewed until the person selects it", () => {
  const { marks, sessionState, restored } = marksHarness();
  restored.add(sessionKey(s1));
  expect(marks.markSelectedSessionViewedIfVisible()).toBe(false);
  expect(sessionState.lastViewedAtBySession.size).toBe(0);
  restored.delete(sessionKey(s1));
  expect(marks.markSelectedSessionViewedIfVisible()).toBe(true);
  expect(sessionState.lastViewedAtBySession.has(sessionKey(s1))).toBe(true);
});

test("a session error is shown until cleared, and clearing forgets it", () => {
  const { projection, sessionState } = projectionHarness();
  sessionState.sessionErrorsBySession.set(sessionKey(s1), "boom");
  expect(projection.resolveSelectedSessionError("alpha", "s1", false)).toBe("boom");
  expect(projection.resolveSelectedSessionError("alpha", "s1")).toBe("boom");
  expect(projection.resolveSelectedSessionError("alpha", "s1", true)).toBeUndefined();
  expect(sessionState.sessionErrorsBySession.has(sessionKey(s1))).toBe(false);
  expect(projection.resolveSelectedSessionError("alpha", "s1", false)).toBeUndefined();
  expect(projection.resolveSelectedSessionError("", "", true)).toBeUndefined();
});

test("sync nonces only grow, from the larger of the caller's base and the last one handed out", () => {
  const { projection } = projectionHarness({ composerDraftSyncNonce: 3 });
  expect(projection.allocateComposerDraftSyncNonce(100)).toBe(101);
  // The default base is the state's nonce (3), which is below what was already handed out.
  expect(projection.allocateComposerDraftSyncNonce()).toBe(102);
  expect(projection.allocateComposerDraftSyncNonce(50)).toBe(103);
  expect(projection.allocateComposerDraftSyncNonce(500)).toBe(501);
});

test("refreshing draft sync keeps the nonce unless the source or the selection changed", () => {
  const { projection } = projectionHarness({
    composerDraftSyncNonce: 7,
    composerDraftSyncSource: "persist",
  });
  expect(projection.resolveComposerDraftSync("alpha", "s1", {})).toEqual({
    source: "persist",
    nonce: 7,
  });
  const explicit = projection.resolveComposerDraftSync("alpha", "s1", {
    composerDraftSyncSource: "command",
  });
  expect(explicit.source).toBe("command");
  expect(explicit.nonce).toBeGreaterThan(7);
  const moved = projection.resolveComposerDraftSync("alpha", "s2", {});
  expect(moved.source).toBe("selection");
  expect(moved.nonce).toBeGreaterThan(explicit.nonce);
});

test("a view switch reuses the nonce of a selection sync that is already in state", () => {
  const view1 = { selectedWorkspaceId: "alpha", selectedSessionId: "s1" };
  const view2 = { selectedWorkspaceId: "alpha", selectedSessionId: "s2" };
  const carried = projectionHarness({
    selectedSessionId: "s2",
    composerDraftSyncSource: "selection",
    composerDraftSyncNonce: 9,
  });
  const reused = carried.projection.projectStateForView(view2, carried.state(), view1);
  expect(reused.composerDraftSyncSource).toBe("selection");
  expect(reused.composerDraftSyncNonce).toBe(9);

  const other = projectionHarness({
    selectedSessionId: "s2",
    composerDraftSyncSource: "persist",
    composerDraftSyncNonce: 9,
  });
  const fresh = other.projection.projectStateForView(view2, other.state(), view1);
  expect(fresh.composerDraftSyncNonce).toBeGreaterThan(9);
});

test("an explicit draft is remembered for its thread and an empty one forgets it", () => {
  const { projection, sessionState } = projectionHarness();
  const key = sessionKey(s2);
  expect(projection.resolveComposerDraft("alpha", "s2", "typed")).toBe("typed");
  expect(sessionState.composerDraftsBySession.get(key)).toBe("typed");
  expect(projection.resolveComposerDraft("alpha", "s2")).toBe("typed");
  expect(projection.resolveComposerDraft("alpha", "s2", "")).toBe("");
  expect(sessionState.composerDraftsBySession.has(key)).toBe(false);
  // Without a thread there is nowhere to keep it, but the text still comes back.
  expect(projection.resolveComposerDraft("", "", "orphan")).toBe("orphan");
  expect(sessionState.composerDraftsBySession.size).toBe(0);
});

test("setting a draft from outside stores it, mirrors it for the open thread and drops empties", () => {
  const { projection, sessionState, state } = projectionHarness({ composerDraftSyncNonce: 4 });
  projection.setComposerDraftForSession(s2, "for two", "command");
  expect(sessionState.composerDraftsBySession.get(sessionKey(s2))).toBe("for two");
  expect(state().composerDraft).toBe("");
  expect(state().composerDraftSyncSource).toBe("command");
  expect(state().composerDraftSyncNonce).toBeGreaterThan(4);

  projection.setComposerDraftForSession(s1, "for one", "persist");
  expect(state().composerDraft).toBe("for one");
  projection.setComposerDraftForSession(s1, "", "persist");
  expect(sessionState.composerDraftsBySession.has(sessionKey(s1))).toBe(false);
  expect(state().composerDraft).toBe("");
});

test("projected attachments are copies, so a window cannot edit the stored ones", () => {
  const { projection, sessionState } = projectionHarness();
  const stored = {
    kind: "file",
    id: "a1",
    name: "notes.txt",
    path: "/tmp/notes.txt",
  } as unknown as ComposerAttachment;
  sessionState.composerAttachmentsBySession.set(sessionKey(s1), [stored]);
  const [copy] = projection.resolveComposerAttachments("alpha", "s1");
  expect(copy).toEqual(stored);
  expect(copy).not.toBe(stored);
  (copy as { name: string }).name = "changed";
  expect((stored as { name: string }).name).toBe("notes.txt");
  expect(projection.resolveComposerAttachments("", "")).toEqual([]);
});
