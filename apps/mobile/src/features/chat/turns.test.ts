// Plain Node tests for the chat's turn fold and tool sentences: node --test --experimental-strip-types
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TranscriptItem } from "../../api/types.ts";
import {
  buildChatRows,
  canSendComposer,
  canSendToCurrentChat,
  currentRunKey,
  isLimitFailure,
  isStopRequestedForRun,
  newTranscriptRows,
  reuseChatRowIdentities,
  shouldTickStream,
  toolPatch,
  toolRunSentence,
  turnLabel,
  humanToolName,
} from "./turns.ts";
import { humanToolName as desktopHumanToolName } from "../../../../desktop/contracts/tool-labels.ts";

test("tool names read like the desktop's tool rows", () => {
  for (const name of [
    "bash",
    "read",
    "mcp__github__get_issue",
    "project_shell",
    "web-search",
    "",
  ]) {
    assert.equal(humanToolName(name), desktopHumanToolName(name), name);
  }
  assert.equal(humanToolName("bash"), "Bash");
});

const t = (s: number) => new Date(Date.UTC(2026, 10, 25, 10, 0, s)).toISOString();
const user = (id: string, s: number): TranscriptItem =>
  ({ kind: "message", id, role: "user", text: id, createdAt: t(s) }) as TranscriptItem;
const reply = (id: string, s: number): TranscriptItem =>
  ({ kind: "message", id, role: "assistant", text: id, createdAt: t(s) }) as TranscriptItem;
const tool = (id: string, s: number, toolName = "read", status = "success"): TranscriptItem =>
  ({ kind: "tool", id, toolName, status, label: id, createdAt: t(s) }) as TranscriptItem;
const activity = (id: string, s: number, label: string, tone?: string): TranscriptItem =>
  ({ kind: "activity", id, label, createdAt: t(s), ...(tone ? { tone } : {}) }) as TranscriptItem;

const none = new Set<string>();

test("resending is allowed only when this chat is live and current", () => {
  assert.equal(canSendToCurrentChat(true, false), true);
  assert.equal(canSendToCurrentChat(false, false), false);
  assert.equal(canSendToCurrentChat(true, true), false);
});

test("Send waits for queued-message removal and another send to settle", () => {
  const ready = { live: true, sending: false, editingQueued: false, hasContent: true };
  assert.equal(canSendComposer(ready), true);
  assert.equal(canSendComposer({ ...ready, editingQueued: true }), false);
  assert.equal(canSendComposer({ ...ready, sending: true }), false);
  assert.equal(canSendComposer({ ...ready, hasContent: false }), false);
  assert.equal(canSendComposer({ ...ready, live: false }), false);
});

test("Stop is scoped to the chat run, not only the running boolean", () => {
  const first = currentRunKey("w:s", true, "2026-11-25T10:00:00Z", "u1");
  const replacement = currentRunKey("w:s", true, "2026-11-25T10:01:00Z", "u2");
  assert.equal(first, "w:s:2026-11-25T10:00:00Z");
  assert.equal(isStopRequestedForRun(first, replacement), false);
  assert.equal(isStopRequestedForRun(first, first), true);
  assert.equal(currentRunKey("w:s", true, undefined, "u3"), "w:s:u3");
  assert.equal(currentRunKey("w:s", false, "2026-11-25T10:02:00Z"), null);
});

test("the New divider counts transcript arrivals, not streamed growth or folded rows", () => {
  const prompt = user("u1", 0);
  const oldTool = tool("a", 1);
  const newTool = tool("b", 2);
  const items = [prompt, oldTool, newTool];
  const seen = new Set([prompt.id, oldTool.id]);
  const folded = buildChatRows(items, { running: false, expanded: none });
  const marked = newTranscriptRows(folded, items, seen);
  assert.equal(marked.unread, 1);
  assert.deepEqual(
    marked.rows.map((row) => row.kind),
    ["message", "new", "turn"],
  );

  const expanded = buildChatRows(items, { running: false, expanded: new Set(["turn:u1"]) });
  assert.equal(newTranscriptRows(expanded, items, new Set(items.map((item) => item.id))).unread, 0);

  const streamed = { ...reply("r1", 3), text: "r1 with more streamed text" };
  const streamRows = buildChatRows([prompt, streamed], { running: true, expanded: none });
  assert.equal(newTranscriptRows(streamRows, [prompt, streamed], new Set(["u1", "r1"])).unread, 0);
});

test("unchanged transcript rows keep their object identity across a streamed delta", () => {
  const previousItems = [
    user("u1", 0),
    tool("a", 1),
    reply("r1", 2),
    user("u2", 3),
    tool("b", 4),
    reply("r2", 5),
  ];
  const nextItems = [...previousItems.slice(0, -1), { ...reply("r2", 5), text: "r2 growing" }];
  const options = { running: true, runningSince: t(3), expanded: none };
  const previous = buildChatRows(previousItems, options);
  const next = reuseChatRowIdentities(buildChatRows(nextItems, options), previous);
  for (const id of ["u1", "turn:u1", "r1", "u2", "turn:u2", "tools:b"]) {
    assert.equal(
      next.find((row) => row.id === id),
      previous.find((row) => row.id === id),
    );
  }
  assert.notEqual(
    next.find((row) => row.id === "r2"),
    previous.find((row) => row.id === "r2"),
  );
});

test("streaming into an existing transcript item does not count as a new arrival", () => {
  const prompt = user("u1", 0);
  const answer = reply("r1", 1);
  const grown = { ...answer, text: "streamed more text" };
  const rows = buildChatRows([prompt, grown], { running: true, expanded: none });
  const result = newTranscriptRows(rows, [prompt, grown], new Set([prompt.id, answer.id]));
  assert.equal(result.unread, 0);
  assert.equal(
    result.rows.some((row) => row.kind === "new"),
    false,
  );
});

test("a finished turn folds its work behind one bar and keeps the final reply", () => {
  const rows = buildChatRows(
    [user("u1", 0), tool("a", 2), reply("mid", 3), tool("b", 5), reply("end", 9)],
    { running: false, expanded: none },
  );
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["message", "turn", "message"],
  );
  const bar = rows[1];
  if (bar?.kind !== "turn") throw new Error("expected a bar");
  assert.equal(bar.verdict, "worked");
  assert.equal(bar.durationMs, 9000);
  assert.equal(bar.folded, 3);
  assert.equal(rows[2]?.id, "end");
});

test("an opened bar shows the turn in order", () => {
  const rows = buildChatRows([user("u1", 0), tool("a", 2), reply("end", 9)], {
    running: false,
    expanded: new Set(["turn:u1"]),
  });
  assert.deepEqual(
    rows.map((row) => row.id),
    ["u1", "turn:u1", "tools:a", "end"],
  );
});

test("a stopped turn says so and drops the Stopped row; a failed one keeps its error", () => {
  const stopped = buildChatRows([user("u1", 0), tool("a", 4), activity("s", 18, "Stopped")], {
    running: false,
    expanded: none,
  });
  const bar = stopped[1];
  if (bar?.kind !== "turn") throw new Error("expected a bar");
  assert.equal(bar.verdict, "stopped");
  assert.equal(turnLabel(bar.verdict, bar.durationMs ?? 0), "Stopped after 18s");
  assert.ok(!stopped.some((row) => row.id === "s"));

  const failed = buildChatRows(
    [user("u1", 0), tool("a", 4), activity("e", 6, "Usage limit reached", "error")],
    { running: false, expanded: none },
  );
  assert.deepEqual(
    failed.map((row) => row.kind),
    ["message", "turn", "error"],
  );
  const failedBar = failed[1];
  if (failedBar?.kind !== "turn") throw new Error("expected a bar");
  assert.equal(failedBar.verdict, "failed");
});

test("the running turn folds nothing and turns its working activity into the live line", () => {
  const rows = buildChatRows(
    [
      reply("old", 0),
      user("u1", 1),
      tool("a", 2, "bash", "running"),
      activity("w", 1, "Running a command", "working"),
    ],
    { running: true, runningSince: t(1), expanded: none },
  );
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["message", "message", "turn", "tools", "live"],
  );
  const bar = rows[2];
  if (bar?.kind !== "turn") throw new Error("expected a bar");
  assert.equal(bar.verdict, "working");
  assert.equal(bar.durationMs, undefined);
});

test("a working activity left over in a finished turn is not drawn", () => {
  const rows = buildChatRows([user("u1", 0), activity("w", 1, "Thinking…", "working")], {
    running: false,
    expanded: none,
  });
  assert.ok(!rows.some((row) => row.kind === "live" || row.id === "w"));
});

test("tool runs read as one sentence in first-use order, live or done", () => {
  const tools = [
    tool("a", 0, "read"),
    tool("b", 1, "bash"),
    tool("c", 2, "read"),
    tool("d", 3, "edit"),
  ] as never[];
  assert.equal(toolRunSentence(tools, false), "Read 2 files, ran 1 command and edited 1 file");
  assert.equal(toolRunSentence([tool("x", 0, "bash")] as never[], true), "Running a command");
  assert.equal(toolRunSentence([tool("x", 0, "mystery")] as never[], false), "Used 1 tool");
});

test("an edit call's patch comes from its output details", () => {
  const edit = {
    ...(tool("e", 0, "edit") as object),
    output: { details: { patch: "@@ -1 +1 @@\n-a\n+b\n" } },
  } as never;
  assert.equal(toolPatch(edit), "@@ -1 +1 @@\n-a\n+b\n");
  assert.equal(toolPatch(tool("r", 0) as never), undefined);
});

test("stream haptics: a new reply ticks, growth ticks at most every 320 ms", () => {
  assert.equal(shouldTickStream(null, { id: "a", length: 3 }, 0, 1000), true);
  assert.equal(shouldTickStream({ id: "a", length: 3 }, { id: "a", length: 9 }, 900, 1000), false);
  assert.equal(shouldTickStream({ id: "a", length: 3 }, { id: "a", length: 9 }, 600, 1000), true);
  assert.equal(shouldTickStream({ id: "a", length: 9 }, { id: "a", length: 9 }, 0, 1000), false);
  assert.equal(shouldTickStream({ id: "a", length: 9 }, null, 0, 1000), false);
});

test("usage-limit failures are recognised; other errors are not", () => {
  assert.equal(isLimitFailure("Claude usage limit reached. Try again at 3pm."), true);
  assert.equal(isLimitFailure("429 Too Many Requests"), true);
  assert.equal(isLimitFailure("xcodebuild exited with 65"), false);
});
