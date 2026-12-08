import test from "node:test";
import assert from "node:assert/strict";
import { toSessionTreeNodeSnapshots } from "../dist/session-tree-snapshot.js";

// Characterisation test, written when these helpers moved out of session-supervisor.ts (size
// ratchet): it pins what the desktop's session tree shows for each kind of entry.

type Node = Parameters<typeof toSessionTreeNodeSnapshots>[0][number];
const node = (entry: Record<string, unknown>, children: Node[] = [], label?: string): Node =>
  ({
    entry: { parentId: null, timestamp: "2026-12-08T10:00:00Z", ...entry },
    children,
    label,
  }) as unknown as Node;

await test("walks depth first in order and keeps id, parent, kind, label and role", () => {
  const tree = [
    node({ id: "u1", type: "message", message: { role: "user", content: "hello   there" } }, [
      node({
        id: "a1",
        parentId: "u1",
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
      }),
      node(
        { id: "m1", parentId: "u1", type: "model_change", provider: "openai", modelId: "gpt" },
        [],
        "fork",
      ),
    ]),
    node({ id: "s1", type: "session_info", name: "" }),
  ];
  const out = toSessionTreeNodeSnapshots(tree);
  assert.deepEqual(
    out.map((s) => s.id),
    ["u1", "a1", "m1", "s1"],
  );
  assert.deepEqual(out[0], {
    id: "u1",
    parentId: null,
    kind: "message",
    timestamp: "2026-12-08T10:00:00Z",
    role: "user",
    title: "User",
    preview: "hello there",
  });
  assert.equal(out[1].preview, "hi");
  assert.deepEqual([out[2].title, out[2].preview, out[2].label], ["Model", "openai:gpt", "fork"]);
  assert.deepEqual([out[3].title, out[3].preview], ["Title", "(empty)"]);
});

await test("a tool result is previewed from its tool call on an ancestor, else by its tool name", () => {
  const call = (id: string, name: string, args: Record<string, unknown>) => ({
    type: "toolCall",
    id,
    name,
    arguments: args,
  });
  const tree = [
    node(
      {
        id: "a",
        type: "message",
        message: {
          role: "assistant",
          content: [
            call("c1", "read", { path: "src/x.ts", offset: 10, limit: 5 }),
            call("c2", "bash", { command: "ls\n-la" }),
          ],
        },
      },
      [
        node({
          id: "r1",
          parentId: "a",
          type: "message",
          message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [] },
        }),
        node({
          id: "r2",
          parentId: "a",
          type: "message",
          message: { role: "toolResult", toolCallId: "c2", toolName: "bash", content: [] },
        }),
        node({
          id: "r3",
          parentId: "a",
          type: "message",
          message: { role: "toolResult", toolCallId: "zz", toolName: "grep", content: [] },
        }),
      ],
    ),
    // A sibling branch does not see the other branch's tool calls.
    node({
      id: "r4",
      type: "message",
      message: { role: "toolResult", toolCallId: "c1", content: [] },
    }),
  ];
  const preview = Object.fromEntries(
    toSessionTreeNodeSnapshots(tree).map((s) => [s.id, s.preview]),
  );
  assert.equal(preview.r1, "[read: src/x.ts:10-14]");
  assert.equal(preview.r2, "[bash: ls -la]");
  assert.equal(preview.r3, "[grep]");
  assert.equal(preview.r4, "[tool]");
});

await test("other entry kinds get their title and preview", () => {
  const out = toSessionTreeNodeSnapshots([
    node({ id: "c", type: "compaction", tokensBefore: 12_400 }),
    node({ id: "t", type: "thinking_level_change", thinkingLevel: "high" }),
    node({ id: "l", type: "label", label: undefined }),
    node({
      id: "x",
      type: "custom_message",
      customType: "card",
      content: [{ type: "text", text: "a\n b" }],
    }),
    node({ id: "e", type: "context_edit", replacement: null, targetId: "u1" }),
    node({
      id: "b",
      type: "message",
      message: { role: "bashExecution", content: [], command: "npm test" },
    }),
  ]);
  assert.deepEqual(
    out.map((s) => [s.title, s.preview, s.customType]),
    [
      ["Compaction", "12k token summary", undefined],
      ["Thinking", "high", undefined],
      ["Label", "(cleared)", undefined],
      ["card", "a b", "card"],
      ["Context edit", "Omit u1 in model context", undefined],
      ["Shell", "npm test", undefined],
    ],
  );
});

await test("a path thousands of entries deep does not overflow the stack", () => {
  let leaf = node({ id: "n0", type: "label", label: "x" });
  for (let i = 1; i < 20_000; i += 1)
    leaf = node({ id: `n${i}`, type: "label", label: "x" }, [leaf]);
  assert.equal(toSessionTreeNodeSnapshots([leaf]).length, 20_000);
});
