import assert from "node:assert/strict";
import test from "node:test";
import { resolveForkSourceEntry } from "../dist/fork-source.js";

type Branch = Parameters<typeof resolveForkSourceEntry>[0];

const text = (value: string) => ({ type: "text", text: value });
const step = (value: string) => ({ type: "thinking", thinking: value });
const messages = [
  { role: "user", content: "First question" },
  {
    role: "assistant",
    content: [text("Looking."), step("▸ grep"), text("Reading."), step("▸ view"), text("Seven.")],
  },
  { role: "user", content: "Second question" },
  { role: "assistant", content: [text("Plain answer")] },
  { role: "user", content: "Second question" },
  { role: "assistant", content: [text("Plain answer")] },
];
const branch = messages.map((message, index) => ({
  type: "message",
  id: `entry-${index}`,
  message,
})) as unknown as Branch;

await test("every rendered row forks from the message it came from", () => {
  const forkedFrom = Array.from(
    { length: 9 },
    (_, sourceMessageIndex) => resolveForkSourceEntry(branch, messages, { sourceMessageIndex })?.id,
  );
  assert.deepEqual(forkedFrom, [
    "entry-0",
    "entry-1",
    "entry-1",
    "entry-1",
    "entry-2",
    "entry-3",
    "entry-4",
    "entry-5",
    undefined,
  ]);
});

await test("a user message after a split reply can be forked by its user index", () => {
  const forkedFrom = [0, 1, 2, 3].map(
    (userMessageIndex) => resolveForkSourceEntry(branch, messages, { userMessageIndex })?.id,
  );
  assert.deepEqual(forkedFrom, ["entry-0", "entry-2", "entry-4", undefined]);
});
