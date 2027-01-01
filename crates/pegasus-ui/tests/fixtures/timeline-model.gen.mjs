import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { buildSync } = createRequire(import.meta.url)("esbuild");
const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const { outputFiles } = buildSync({
  entryPoints: [here("../../../../apps/desktop/src/features/conversation/timeline-turns.ts")],
  bundle: true,
  format: "esm",
  write: false,
});
const ts = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
);

let seed = 20261227;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const chance = (p) => random() < p;
const int = (n) => Math.floor(random() * n);
const pick = (list) => list[int(list.length)];

const tools = [
  "read",
  "project_read",
  "mcp__pi__project_ls",
  "mcp____x__grep",
  "Grep",
  "web_search",
  "bash",
];
const inputs = [
  undefined,
  null,
  "text",
  { path: "src/a.ts" },
  { path: "shot.PNG" },
  { path: "png" },
  { path: 7 },
];

function makeCase() {
  let ms = Date.UTC(2026, 8, 24, 12, 0, 0);
  const item = (_, index) => {
    ms += pick([0, 0, 400, 999, 1000, 5000, -300]);
    const base = {
      id: `i${index}`,
      createdAt: chance(0.03) ? "not-a-timestamp" : new Date(ms).toISOString(),
    };
    const tool = (toolName, input, status) => ({
      kind: "tool",
      ...base,
      callId: `call${index}`,
      toolName,
      status,
      label: `label ${index}`,
      ...(input === undefined ? {} : { input }),
      ...(chance(0.3) ? { output: { n: index } } : {}),
    });
    const kind = random();
    if (kind < 0.3) {
      return {
        kind: "message",
        ...base,
        role: pick(["user", "assistant", "assistant", "branchSummary", "compactionSummary"]),
        text: `text ${index}`,
        ...(chance(0.3) ? { sourceMessageId: `s${index}` } : {}),
      };
    }
    if (kind < 0.36) return { kind: "custom", ...base, customType: "ci", text: "late" };
    if (kind < 0.42) {
      const card = {
        title: "CI",
        tone: "success",
        rows: [{ label: "a", value: "b" }],
        actions: [{ type: "openFile", label: "Open", path: "a.ts", line: 3 }],
      };
      return { kind: "card", ...base, card };
    }
    if (kind < 0.54) {
      return {
        kind: "thinking",
        ...base,
        text: "hm",
        ...(chance(0.3) ? { durationMs: int(9000) } : {}),
      };
    }
    if (kind < 0.6) {
      const tone = pick(["working", "working", "neutral", undefined]);
      return { kind: "activity", ...base, label: "Thinking…", ...(tone ? { tone } : {}) };
    }
    if (kind < 0.64)
      return { kind: "summary", ...base, label: "Compacted", presentation: "divider" };
    if (kind < 0.76) {
      const key = pick(["plan", " plan ", "map", "  ", 5, undefined]);
      const input = { v: index, ...(key === undefined ? {} : { key }) };
      return tool("show_ui", input, pick(["running", "success", "error"]));
    }
    if (kind < 0.8) return tool("ask_user", {}, pick(["running", "running", "success"]));
    return tool(
      pick(tools),
      pick(inputs),
      pick(["success", "success", "success", "success", "running", "error"]),
    );
  };
  const source = Array.from({ length: int(28) }, item);
  if (chance(0.4)) {
    const look = (_, index) => ({
      kind: "tool",
      id: "look" + index,
      createdAt: new Date(ms).toISOString(),
      callId: "look" + index,
      toolName: pick(tools),
      status: "success",
      label: "look",
      input: pick(inputs),
    });
    source.splice(int(source.length + 1), 0, ...Array.from({ length: 2 + int(6) }, look));
  }
  const messages = source.filter((entry) => entry.kind === "message");
  const turnChanges = Array.from({ length: messages.length ? int(4) : 0 }, (_, index) => ({
    checkpointId: `cp${index}`,
    checkoutId: "co",
    entryIds: Array.from({ length: 1 + int(3) }, () => {
      const message = pick(messages);
      return chance(0.1) ? "gone" : (message.sourceMessageId ?? message.id);
    }),
    files: [{ path: "a.ts", lines: chance(0.5) ? { added: 1, removed: 2 } : null }],
  }));
  const options = {
    lastTurnRunning: chance(0.4),
    turnChanges,
    subagentsWorking: Array.from({ length: chance(0.4) ? 1 + int(2) : 0 }, (_, i) => `Agent ${i}`),
  };
  return { source, options, rows: ts.buildDisplayTimelineItems(source, options) };
}

const cases = Array.from({ length: 120 }, makeCase);
writeFileSync(here("timeline-model.json"), `${JSON.stringify(cases)}\n`);
