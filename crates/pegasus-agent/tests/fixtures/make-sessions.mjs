import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const out = join(dirname(fileURLToPath(import.meta.url)), "sessions");
const FILES = 24;
const TURNS = 9;
const START = Date.UTC(2026, 0, 5, 9, 0, 0);

let seed = 20260105;
const random = () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 4294967296;
};
const int = (max) => Math.floor(random() * max);
const pick = (items) => items[int(items.length)];
const hex = (length) => Array.from({ length }, () => int(16).toString(16)).join("");

const words = "alpha bravo cedar delta ember fjord grove harbor island juniper".split(" ");
const sentence = (count) => Array.from({ length: count }, () => pick(words)).join(" ");
const samples = [
  "plain text",
  "line one\r\nline two\r\n",
  'tabs\tand "quotes" and back\\slashes',
  "Grüße, naïve café, 東京",
  "emoji 🚀 and 👩‍💻",
  "escape \u001b[31mred\u001b[0m and null \u0000",
  "separators \u2028 and \u2029",
  "",
];
const cwds = ["/home/demo/projects/sample", "C:\\demo\\sample project"];

function session(index) {
  let clock = START + index * 86_400_000;
  let parentId = null;
  const tick = () => (clock += 1 + int(5000));
  const id = `00000000-0000-7000-8000-${index.toString(16).padStart(12, "0")}`;
  const started = new Date(clock).toISOString();
  const lines = [{ type: "session", version: 3, id, timestamp: started, cwd: cwds[index % 2] }];
  const add = (type, fields) => {
    const entryId = hex(8);
    lines.push({
      type,
      id: entryId,
      parentId,
      timestamp: new Date(tick()).toISOString(),
      ...fields,
    });
    parentId = entryId;
  };
  const custom = (customType, data) => {
    const entryId = hex(8);
    const timestamp = new Date(tick()).toISOString();
    lines.push({ type: "custom", customType, data, id: entryId, parentId, timestamp });
    parentId = entryId;
  };
  const message = (role, fields) =>
    add("message", { message: { role, ...fields, timestamp: clock } });

  add("model_change", { provider: "demo", modelId: "demo-model" });
  add("thinking_level_change", { thinkingLevel: pick(["low", "medium", "high"]) });
  add("session_info", { name: `Sample session ${index}` });
  message("system", {
    content: "",
    sections: {
      preamble: sentence(8),
      tools: sentence(5),
      rules: sentence(5),
      cwd: cwds[index % 2],
    },
    toolsAdded: [
      {
        name: "read",
        description: sentence(6),
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    ],
  });
  custom("demo-task", { taskId: hex(8), status: "running", workflowId: hex(8) });
  for (let turn = 0; turn < TURNS; turn++) {
    const callId = `call_${hex(12)}`;
    const input = int(5000);
    const output = int(900);
    message("user", {
      content: [{ type: "text", text: `${sentence(6)} ${samples[turn % samples.length]}` }],
    });
    message("assistant", {
      content: [
        { type: "thinking", thinking: sentence(10), thinkingSignature: hex(32) },
        {
          type: "toolCall",
          id: callId,
          name: "read",
          arguments: { path: `src/${pick(words)}.ts`, offset: -1 },
        },
      ],
      api: "demo-api",
      provider: "demo",
      model: "demo-model",
      usage: {
        input,
        output,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: int(100),
        totalTokens: input + output,
        cost: {
          input: input * 0.000003,
          output: output * 0.000015,
          cacheRead: 1e-7,
          cacheWrite: 0,
          total: 0.1 + 0.2,
        },
      },
      stopReason: "toolUse",
      responseId: `resp_${hex(12)}`,
      rawStopReason: "tool_use",
      thinkingLevel: "medium",
    });
    message("toolResult", {
      toolCallId: callId,
      toolName: "read",
      content: [{ type: "text", text: samples[(turn + index) % samples.length] }],
      ...(turn % 2 ? { details: {} } : {}),
      isError: turn % 4 === 3,
    });
    message("assistant", { content: [{ type: "text", text: sentence(12) }], stopReason: "stop" });
  }
  message("toolResult", {
    toolCallId: "call_large",
    toolName: "read",
    content: [{ type: "text", text: `${sentence(20)}\r\n`.repeat(index === 0 ? 250 : 2) }],
    isError: false,
  });
  return [
    `${started.replace(/[:.]/g, "-")}_${id}.jsonl`,
    lines.map((line) => `${JSON.stringify(line)}\n`).join(""),
  ];
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (let index = 0; index < FILES; index++) {
  const [name, text] = session(index);
  writeFileSync(join(out, name), text);
}
