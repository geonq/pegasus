// node --test --experimental-strip-types src/api/state-patch.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { diffDesktopState } from "../../../desktop/contracts/state-patch.ts";
import { initialLiveState, reduceLive, type LiveState } from "./live-state.ts";
import { decodeSnapshot, encodeSnapshot, SNAPSHOT_ROWS_PER_CHAT } from "./snapshot.ts";
import { applyStatePatch, type StatePatch } from "./state-patch.ts";
import type { DesktopAppState, SessionRecord } from "./types.ts";

const session = (id: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({
  id,
  title: id,
  updatedAt: "2026-11-20T10:00:00.000Z",
  preview: "",
  status: "idle",
  hasUnseenUpdate: false,
  ...extra,
});

const state = (revision: number, sessions: readonly SessionRecord[]): DesktopAppState => ({
  revision,
  workspaces: [
    { id: "w", name: "pegasus", path: "D:/Pi/pi-gui", kind: "primary", sessions },
    { id: "v", name: "other", path: "D:/Pi/other", kind: "primary", sessions: [session("z")] },
  ],
  selectedWorkspaceId: "w",
  selectedSessionId: "",
  pinnedSessionOrder: [],
});

/** The desktop's own diff, as the broker sends it. */
const diff = (a: DesktopAppState, b: DesktopAppState, sequence = 1) =>
  diffDesktopState(a as never, b as never, sequence) as unknown as StatePatch;

test("the phone rebuilds what the desktop diffed, keeping untouched rows", () => {
  const a = state(1, [session("a"), session("b")]);
  const b: DesktopAppState = {
    ...state(2, [session("a"), session("b", { status: "running" }), session("c")]),
    workspaces: [
      {
        ...a.workspaces[0]!,
        sessions: [
          a.workspaces[0]!.sessions[0]!,
          session("b", { status: "running" }),
          session("c"),
        ],
      },
      a.workspaces[1]!,
    ],
    pinnedSessionOrder: ["w:c"],
  };
  const next = applyStatePatch(a, diff(a, b));
  assert.deepEqual(next, b);
  assert.equal(next?.workspaces[1], a.workspaces[1], "an untouched project keeps its identity");
  assert.equal(next?.workspaces[0]?.sessions[0], a.workspaces[0]?.sessions[0]);
});

test("a patch for another base is refused", () => {
  const a = state(1, [session("a")]);
  const b = state(2, [session("a", { title: "renamed" })]);
  assert.equal(applyStatePatch(state(5, [session("a")]), diff(a, b)), null);
  assert.equal(applyStatePatch(null, diff(a, b)), null);
});

test("the reducer applies patches on the stream's state and pulls on a gap", () => {
  const a = state(1, [session("a")]);
  const b = state(2, [session("a", { status: "running" })]);
  const c = state(3, [session("a", { status: "idle", preview: "done" })]);
  let live: LiveState = reduceLive(initialLiveState, { kind: "streamOpened" }).live;
  live = reduceLive(live, { kind: "event", event: { type: "stateChanged", state: a } }).live;
  const step = reduceLive(live, {
    kind: "event",
    event: { type: "statePatch", patch: diff(a, b) },
  });
  assert.equal(step.pullState, false);
  assert.deepEqual(step.live.state, b);
  // c's patch skipped: the next one does not fit, so the phone keeps b and pulls.
  const d = state(4, [session("a", { title: "x" })]);
  const gap = reduceLive(step.live, {
    kind: "event",
    event: { type: "statePatch", patch: diff(c, d, 3) },
  });
  assert.equal(gap.pullState, true);
  assert.deepEqual(gap.live.state, b);
});

test("an action reply ahead of the stream does not break the next patch", () => {
  const a = state(1, [session("a")]);
  const b = state(2, [session("a", { pinnedAt: "2026-11-20T11:00:00.000Z" })]);
  let live: LiveState = reduceLive(initialLiveState, { kind: "streamOpened" }).live;
  live = reduceLive(live, { kind: "event", event: { type: "stateChanged", state: a } }).live;
  live = reduceLive(live, { kind: "actionState", state: b }).live;
  const step = reduceLive(live, {
    kind: "event",
    event: { type: "statePatch", patch: diff(a, b) },
  });
  assert.equal(step.pullState, false);
  assert.deepEqual(step.live.state, b);
  assert.deepEqual(step.live.streamState, b);
});

test("a restored state shows until the stream's first state replaces it", () => {
  const saved = state(40, [session("old")]);
  let live = reduceLive(initialLiveState, { kind: "restored", state: saved }).live;
  assert.equal(live.state, saved);
  live = reduceLive(live, { kind: "streamOpened" }).live;
  const fromPc = state(1, [session("new")]);
  live = reduceLive(live, { kind: "event", event: { type: "stateChanged", state: fromPc } }).live;
  assert.equal(live.state, fromPc, "a PC restart's lower revision still replaces the saved one");
  assert.equal(reduceLive(live, { kind: "restored", state: saved }).live.state, fromPc);
});

test("the snapshot is versioned, per PC, and survives garbage", () => {
  const rows = Array.from({ length: SNAPSHOT_ROWS_PER_CHAT + 5 }, (_, i) => ({
    kind: "message",
    id: `r${i}`,
  }));
  const text = encodeSnapshot("http://pc:1", {
    state: state(3, [session("a")]),
    transcripts: [{ workspaceId: "w", sessionId: "a", transcript: rows }],
  });
  const back = decodeSnapshot("http://pc:1", text);
  assert.equal(back?.state?.revision, 3);
  assert.equal(back?.transcripts[0]?.transcript.length, SNAPSHOT_ROWS_PER_CHAT);
  assert.equal(back?.transcripts[0]?.transcript.at(-1)?.id, `r${SNAPSHOT_ROWS_PER_CHAT + 4}`);
  assert.equal(decodeSnapshot("http://other:1", text), null);
  assert.equal(decodeSnapshot("http://pc:1", "{not json"), null);
  assert.equal(
    decodeSnapshot("http://pc:1", JSON.stringify({ version: 0, hostUrl: "http://pc:1" })),
    null,
  );
  assert.equal(decodeSnapshot("http://pc:1", null), null);
});
