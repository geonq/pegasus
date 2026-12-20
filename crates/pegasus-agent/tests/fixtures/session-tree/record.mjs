import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import nodeCrypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const arg = process.argv[2];
const pkg =
  process.env.PI_PKG ??
  (arg && !arg.startsWith("--")
    ? arg
    : "D:/Pi/pi-gui/node_modules/@earendil-works/pi-coding-agent");
const BASE = 1766232000000;
const CWD = "C:\\work\\proj";
const OTHER_CWD = "C:\\work\\other";

let tick = BASE;
class FakeDate extends Date {
  constructor(...args) {
    if (args.length === 0) super(tick++);
    else super(...args);
  }
  static now() {
    return tick++;
  }
}
let uuidCalls = 0;
let uuidNext = 0;
let uuidLast = 0;
let byteCalls = 0;
let noRepeat = false;
const hex8 = (n) => n.toString(16).padStart(8, "0");

function install() {
  globalThis.Date = FakeDate;
  nodeCrypto.randomUUID = () => {
    uuidCalls++;
    if (!noRepeat && uuidCalls % 4 === 0) return `${hex8(uuidLast)}-0000-4000-8000-000000000000`;
    uuidLast = ++uuidNext;
    return `${hex8(uuidLast)}-0000-4000-8000-000000000000`;
  };
  syncBuiltinESMExports();
  Object.defineProperty(globalThis.crypto, "getRandomValues", {
    configurable: true,
    value: (bytes) => {
      byteCalls++;
      for (let i = 0; i < bytes.length; i++) bytes[i] = (byteCalls * 31 + i * 7 + 3) & 255;
      return bytes;
    },
  });
}

const user = (text, t) => ({ role: "user", content: text, timestamp: t });
const usage = (n) => ({
  input: n,
  output: 10,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: n + 10,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});
const assistant = (blocks, t, n = 100, stopReason = "stop") => ({
  role: "assistant",
  content: blocks,
  api: "anthropic-messages",
  provider: "anthropic",
  model: "claude-sonnet-4-5",
  usage: usage(n),
  stopReason,
  timestamp: t,
});
const say = (text) => ({ type: "text", text });
const call = (id, name, args) => ({ type: "toolCall", id, name, arguments: args });
const result = (id, name, text, t) => ({
  role: "toolResult",
  toolCallId: id,
  toolName: name,
  content: [{ type: "text", text }],
  isError: false,
  timestamp: t,
});
const big = (n) => "lorem ipsum dolor ".repeat(n);
const M = (message) => ({ op: "message", message });
const CHECK = { op: "check" };

const scenarios = [];
const scenario = (name, ops, options = {}) => scenarios.push({ name, ops, ...options });

scenario("linear", [
  { op: "create" },
  { op: "thinking", level: "high" },
  { op: "model", provider: "anthropic", modelId: "claude-sonnet-4-5" },
  CHECK,
  M(user("hello", 1)),
  M(assistant([say("hi"), call("t1", "read", { path: "a.txt" })], 2, 120, "toolUse")),
  M(result("t1", "read", "file text", 3)),
  M(assistant([say("done 😀")], 4, 150)),
  {
    op: "usage",
    kind: "summary",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: usage(5),
    note: "n",
  },
  { op: "usage", kind: "title", provider: "p", model: "m", usage: usage(6) },
  { op: "custom", customType: "ext", data: { a: 1, b: [1.5, 1e21, "x\u2028y"] } },
  { op: "custom", customType: "bare" },
  { op: "info", name: "  my\r\n\nsession  " },
  {
    op: "custom_message",
    customType: "note",
    content: "text body",
    display: true,
    details: { k: 1 },
  },
  {
    op: "custom_message",
    customType: "blocks",
    content: [{ type: "text", text: "b" }],
    display: false,
  },
  { op: "label", target: "@4", label: "start" },
  { op: "label", target: "@4", label: "" },
  { op: "label", target: "@5", label: null },
  CHECK,
]);

scenario("branching", [
  { op: "create" },
  M(user("u1", 1)),
  M(assistant([say("a1")], 2)),
  M(user("u2", 3)),
  M(assistant([say("a2")], 4)),
  { op: "label", target: "@3", label: "second" },
  CHECK,
  { op: "branch", to: "@2" },
  M(user("u3 on branch", 5)),
  M(assistant([say("a3")], 6)),
  CHECK,
  {
    op: "branch_summary",
    to: "@2",
    summary: "abandoned u2",
    details: { readFiles: ["x"], modifiedFiles: [] },
    fromHook: false,
    usage: usage(7),
  },
  M(user("u4", 7)),
  CHECK,
  { op: "reset_leaf" },
  M(user("new root", 8)),
  CHECK,
  { op: "branch_summary", to: null, summary: "from root" },
  { op: "branch", to: "@nope" },
  { op: "label", target: "@nope", label: "x" },
  { op: "branch_summary", to: "@nope", summary: "x" },
  CHECK,
]);

scenario("navigate", [
  { op: "create" },
  M(user("first", 1)),
  M(assistant([say("one"), call("c", "edit", { path: "m.rs" })], 2, 90, "toolUse")),
  M(result("c", "edit", "ok", 3)),
  M(user("second", 4)),
  M(assistant([say("two")], 5)),
  CHECK,
  { op: "navigate", target: "@5" },
  { op: "navigate", target: "@4" },
  CHECK,
  {
    op: "navigate",
    target: "@5",
    summary: {
      summary: "S1",
      details: { readFiles: ["r"], modifiedFiles: ["m"] },
      usage: usage(3),
      fromExtension: false,
    },
    label: "tag",
  },
  CHECK,
  { op: "navigate", target: "@2", label: "plain" },
  { op: "navigate", target: "@1", summary: { summary: "to root", fromExtension: true } },
  CHECK,
  { op: "navigate", target: "@1" },
  { op: "navigate", target: "@zzz" },
  { op: "entries_to_summarize", old: "@5", new: "@2" },
  { op: "entries_to_summarize", old: "@3", new: null },
  { op: "entries_to_summarize", old: null, new: "@2" },
]);

const longTurn = (i) => [
  M(user(`question ${i} ${big(40)}`, i * 10)),
  M(
    assistant(
      [
        say(`answer ${i} ${big(60)}`),
        call(`c${i}`, i % 2 ? "read" : "write", { path: `src/f${i % 3}.rs` }),
      ],
      i * 10 + 1,
      1000 * i,
      "toolUse",
    ),
  ),
  M(result(`c${i}`, i % 2 ? "read" : "write", big(30), i * 10 + 2)),
  M(assistant([say(`wrap ${i} ${big(20)}`)], i * 10 + 3, 1000 * i + 500)),
];

scenario("compaction", [
  { op: "create" },
  { op: "model", provider: "anthropic", modelId: "claude-sonnet-4-5" },
  { op: "thinking", level: "low" },
  ...[1, 2, 3, 4, 5, 6].flatMap(longTurn),
  CHECK,
  { op: "compaction_auto", keepRecentTokens: 600 },
  CHECK,
  ...[7, 8].flatMap(longTurn),
  CHECK,
  { op: "compaction_auto", keepRecentTokens: 600 },
  CHECK,
  {
    op: "compaction",
    summary: "manual",
    firstKept: null,
    tokensBefore: 123,
    details: { readFiles: [], modifiedFiles: [] },
    fromHook: true,
  },
  CHECK,
  { op: "compaction", summary: "pointing at a missing id", firstKept: "@nope", tokensBefore: 5 },
  CHECK,
]);

scenario("context_edit", [
  { op: "create" },
  M(user("keep", 1)),
  M(assistant([say("answer"), call("c", "read", { path: "p" })], 2, 80, "toolUse")),
  M(result("c", "read", "big result", 3)),
  { op: "custom_message", customType: "n", content: "cm", display: true },
  { op: "context_edit", target: "@3", replacement: { content: "short" } },
  {
    op: "context_edit",
    target: "@2",
    replacement: { content: [{ type: "text", text: "rewritten" }] },
  },
  { op: "context_edit", target: "@4", replacement: { content: "cm2" } },
  CHECK,
  { op: "context_edit", target: "@1", replacement: null },
  CHECK,
  { op: "context_edit", target: "@1", replacement: { content: 5 } },
  { op: "context_edit", target: "@nope", replacement: null },
  { op: "context_edit", target: "@5", replacement: null },
  { op: "branch", to: "@1" },
  { op: "context_edit", target: "@2", replacement: null },
  M(assistant([say("late")], 9, 10, "error")),
  CHECK,
]);

const forkPrefix = () => [
  { op: "create" },
  M(user("u1", 1)),
  M(assistant([say("a1")], 2)),
  { op: "label", target: "@1", label: "L1" },
  M(user("u2", 3)),
  M(assistant([say("a2")], 4)),
  { op: "label", target: "@5", label: "L5" },
  M(user("u3", 5)),
  { op: "compaction", summary: "c", firstKept: "@4", tokensBefore: 9 },
  M(assistant([say("a3")], 6)),
  { op: "branch", to: "@2" },
  M(user("side", 7)),
  { op: "branch", to: "@9" },
];
scenario("fork_before_user", [
  ...forkPrefix(),
  { op: "fork", entry: "@7", position: "before" },
  CHECK,
]);
scenario("fork_at_entry", [...forkPrefix(), { op: "fork", entry: "@9", position: "at" }, CHECK]);
scenario("fork_at_label_target", [
  ...forkPrefix(),
  { op: "fork", entry: "@5", position: "at" },
  M(user("after", 8)),
  CHECK,
]);
scenario("fork_invalid", [
  ...forkPrefix(),
  { op: "fork", entry: "@4", position: "at" },
  { op: "fork", entry: "@nope", position: "at" },
  { op: "fork", entry: "@2", position: "before" },
  CHECK,
]);
scenario("fork_root_user", [
  ...forkPrefix(),
  { op: "fork", entry: "@1", position: "before" },
  CHECK,
  M(user("fresh", 9)),
  CHECK,
]);
scenario("fork_in_memory", [
  { op: "create_memory" },
  M(user("u1", 1)),
  M(assistant([say("a1")], 2)),
  { op: "label", target: "@1", label: "keep" },
  M(user("u2", 3)),
  CHECK,
  { op: "fork", entry: "@4", position: "before" },
  CHECK,
  { op: "fork", entry: "@1", position: "before" },
  CHECK,
]);

scenario("reopen_and_fork_from", [
  { op: "create" },
  M(user("u1", 1)),
  M(assistant([say("a1")], 2)),
  { op: "label", target: "@1", label: "L" },
  { op: "reopen" },
  CHECK,
  M(user("u2", 3)),
  { op: "reopen" },
  CHECK,
  { op: "fork_from", cwd: OTHER_CWD },
  M(user("in the fork", 4)),
  CHECK,
  {
    op: "write_raw",
    name: "torn.jsonl",
    text: `{"type":"session","version":3,"id":"torn","timestamp":"2025-12-20T12:00:00.000Z","cwd":"${CWD.replaceAll("\\", "\\\\")}"}\n\nnot json\n{"type":"message","id":"aa","parentId":null,"timestamp":"2025-12-20T12:00:00.000Z","message":{"role":"user","content":"x"}}`,
  },
  { op: "open_file", name: "torn.jsonl" },
  CHECK,
  { op: "write_raw", name: "empty.jsonl", text: "" },
  { op: "open_file", name: "empty.jsonl" },
  { op: "write_raw", name: "garbage.jsonl", text: "hello" },
  { op: "open_file", name: "garbage.jsonl" },
  { op: "create", id: "bad id!" },
  { op: "create", id: "good-id.1" },
]);

const L = (o) => JSON.stringify(o);
scenario(
  "migrate",
  [
    {
      op: "write_raw",
      name: "v1.jsonl",
      text:
        [
          L({ type: "session", id: "v1", timestamp: "2025-01-01T00:00:00.000Z", cwd: CWD }),
          L({
            type: "message",
            timestamp: "2025-01-01T00:00:01.000Z",
            message: { role: "user", content: "a" },
          }),
          L({
            type: "message",
            timestamp: "2025-01-01T00:00:02.000Z",
            message: { role: "hookMessage", content: "h" },
          }),
          L({
            type: "message",
            timestamp: "2025-01-01T00:00:03.000Z",
            message: { role: "assistant", content: [say("b")] },
          }),
          L({
            type: "compaction",
            timestamp: "2025-01-01T00:00:04.000Z",
            summary: "s",
            firstKeptEntryIndex: 2,
            tokensBefore: 3,
          }),
          L({
            type: "compaction",
            timestamp: "2025-01-01T00:00:05.000Z",
            summary: "s2",
            firstKeptEntryIndex: 0,
            tokensBefore: 3,
          }),
        ].join("\n") + "\n",
    },
    { op: "open_file", name: "v1.jsonl" },
    CHECK,
    {
      op: "write_raw",
      name: "v2.jsonl",
      text:
        [
          L({
            type: "session",
            version: 2,
            id: "v2",
            timestamp: "2025-01-01T00:00:00.000Z",
            cwd: CWD,
          }),
          L({
            type: "message",
            id: "m1",
            parentId: null,
            timestamp: "2025-01-01T00:00:01.000Z",
            message: { role: "hookMessage", content: "h" },
          }),
          L({
            type: "message",
            id: "m2",
            parentId: "m1",
            timestamp: "2025-01-01T00:00:02.000Z",
            message: { role: "user", content: "u" },
          }),
        ].join("\n") + "\n",
    },
    { op: "open_file", name: "v2.jsonl" },
    CHECK,
  ],
  { noRepeat: true },
);

const load = (p) => import(pathToFileURL(join(pkg, "dist", p)).href);

const deepResolve = (value, results) => {
  if (typeof value === "string" && /^@\d+$/.test(value))
    return results[Number(value.slice(1))] ?? "@missing";
  if (typeof value === "string" && value.startsWith("@")) return value;
  if (Array.isArray(value)) return value.map((v) => deepResolve(v, results));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deepResolve(v, results)]));
  return value;
};

const norm = (text, dir) => {
  const escaped = JSON.stringify(dir).slice(1, -1);
  return text
    .replaceAll(escaped, "$DIR")
    .replaceAll(dir, "$DIR")
    .replaceAll("$DIR\\\\", "$DIR/")
    .replaceAll("$DIR\\", "$DIR/");
};

const extractUserMessageText = (content) =>
  typeof content === "string"
    ? content
    : content
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text)
        .join("");

async function runScenario(name) {
  const { scenario: sc, dir } = JSON.parse(readFileSync(process.argv[4], "utf8"));
  noRepeat = !!sc.noRepeat;
  install();
  const { SessionManager } = await load("core/session-manager.js");
  const { prepareCompaction, compact, DEFAULT_COMPACTION_SETTINGS } = await load(
    "core/compaction/compaction.js",
  );
  const { collectEntriesForBranchSummary } = await load("core/compaction/branch-summarization.js");
  const { contentText } = await import(
    pathToFileURL(join(pkg, "..", "pi-ai", "dist", "index.js")).href
  ).catch(() => ({}));
  const text =
    contentText ??
    ((c, sep = "") =>
      typeof c === "string"
        ? c
        : c
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join(sep));
  void compact;
  let sm;
  const results = [];
  const checks = [];

  const snapshot = () => {
    const ctx = sm.buildSessionContext();
    const node = (n) => ({
      id: n.entry.id,
      label: n.label,
      labelTimestamp: n.labelTimestamp,
      children: n.children.map(node),
    });
    let prepare = null;
    const prep = prepareCompaction(sm.getBranch(), DEFAULT_COMPACTION_SETTINGS);
    if (prep) {
      prepare = {
        firstKeptEntryId: prep.firstKeptEntryId,
        messagesToSummarize: prep.messagesToSummarize,
        turnPrefixMessages: prep.turnPrefixMessages,
        isSplitTurn: prep.isSplitTurn,
        tokensBefore: prep.tokensBefore,
        previousSummary: prep.previousSummary,
        fileOps: {
          read: [...prep.fileOps.read],
          written: [...prep.fileOps.written],
          edited: [...prep.fileOps.edited],
        },
      };
    }
    return JSON.parse(
      JSON.stringify({
        leafId: sm.getLeafId(),
        sessionId: sm.getSessionId(),
        entryCount: sm.getEntryCount(),
        persisted: sm.isPersisted(),
        branch: sm.getBranch().map((e) => e.id),
        name: sm.getSessionName() ?? null,
        context: { messages: ctx.messages, thinkingLevel: ctx.thinkingLevel, model: ctx.model },
        contextEntries: sm.buildContextEntries().map((e) => e.id),
        header: sm.getHeader(),
        tree: sm.getTree().map(node),
        prepare,
      }),
    );
  };

  const run = async (op) => {
    const o = deepResolve(op, results);
    switch (o.op) {
      case "create":
        sm = SessionManager.create(CWD, dir, o.id ? { id: o.id } : undefined);
        return null;
      case "create_memory":
        sm = SessionManager.inMemory(CWD);
        return null;
      case "message":
        return sm.appendMessage(o.message);
      case "thinking":
        return sm.appendThinkingLevelChange(o.level);
      case "model":
        return sm.appendModelChange(o.provider, o.modelId);
      case "usage":
        return sm.appendUsage(o.kind, o.provider, o.model, o.usage, o.note).id;
      case "compaction":
        return sm.appendCompaction(
          o.summary,
          o.firstKept ?? undefined,
          o.tokensBefore,
          o.details,
          o.fromHook,
          o.usage,
        );
      case "compaction_auto": {
        const prep = prepareCompaction(sm.getBranch(), {
          ...DEFAULT_COMPACTION_SETTINGS,
          keepRecentTokens: o.keepRecentTokens,
        });
        if (!prep) return null;
        const { computeFileLists, formatFileOperations } = await load("core/compaction/utils.js");
        const lists = computeFileLists(prep.fileOps);
        const summary = `auto summary of ${prep.messagesToSummarize.length}+${prep.turnPrefixMessages.length}${formatFileOperations(lists.readFiles, lists.modifiedFiles)}`;
        return sm.appendCompaction(summary, prep.firstKeptEntryId, prep.tokensBefore, {
          readFiles: lists.readFiles,
          modifiedFiles: lists.modifiedFiles,
        });
      }
      case "custom":
        return sm.appendCustomEntry(o.customType, o.data);
      case "info":
        return sm.appendSessionInfo(o.name);
      case "custom_message":
        return sm.appendCustomMessageEntry(o.customType, o.content, o.display, o.details);
      case "context_edit":
        return sm.appendContextEdit(o.target, o.replacement);
      case "label":
        return sm.appendLabelChange(o.target, o.label ?? undefined);
      case "branch":
        sm.branch(o.to);
        return null;
      case "reset_leaf":
        sm.resetLeaf();
        return null;
      case "branch_summary":
        return sm.branchWithSummary(o.to, o.summary, o.details, o.fromHook, o.usage);
      case "entries_to_summarize": {
        const r = collectEntriesForBranchSummary(sm, o.old, o.new);
        return JSON.stringify({
          ids: r.entries.map((e) => e.id),
          commonAncestorId: r.commonAncestorId,
        });
      }
      case "navigate":
        return navigate(o);
      case "fork":
        return fork(o);
      case "reopen":
        sm = SessionManager.open(sm.getSessionFile(), dir);
        return null;
      case "fork_from":
        sm = SessionManager.forkFrom(sm.getSessionFile(), o.cwd, dir);
        return null;
      case "write_raw":
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, o.name), o.text);
        return null;
      case "open_file":
        sm = SessionManager.open(join(dir, o.name), dir, CWD);
        return null;
      case "check":
        checks.push(snapshot());
        return null;
      default:
        throw new Error(`unknown op ${o.op}`);
    }
  };

  const navigate = (o) => {
    const oldLeafId = sm.getLeafId();
    if (o.target === oldLeafId) return JSON.stringify({});
    const targetEntry = sm.getEntry(o.target);
    if (!targetEntry) throw new Error(`Entry ${o.target} not found`);
    let newLeafId;
    let editorText;
    if (targetEntry.type === "message" && targetEntry.message.role === "user") {
      newLeafId = targetEntry.parentId;
      editorText = text(targetEntry.message.content, "");
    } else if (targetEntry.type === "custom_message") {
      newLeafId = targetEntry.parentId;
      editorText = text(targetEntry.content, "");
    } else newLeafId = o.target;
    const s = o.summary;
    let summaryId;
    if (s?.summary) {
      summaryId = sm.branchWithSummary(newLeafId, s.summary, s.details, !!s.fromExtension, s.usage);
      if (o.label) sm.appendLabelChange(summaryId, o.label);
    } else if (newLeafId === null) sm.resetLeaf();
    else sm.branch(newLeafId);
    if (o.label && !s?.summary) sm.appendLabelChange(o.target, o.label);
    return JSON.stringify({ editorText, summaryId });
  };

  const fork = (o) => {
    const selected = sm.getEntry(o.entry);
    if (!selected) throw new Error("Invalid entry ID for forking");
    let target;
    let selectedText;
    if (o.position === "at") target = selected.id;
    else {
      if (selected.type !== "message" || selected.message.role !== "user")
        throw new Error("Invalid entry ID for forking");
      target = selected.parentId;
      selectedText = extractUserMessageText(selected.message.content);
    }
    const previous = sm.getSessionFile();
    if (sm.isPersisted()) {
      const sessionDir = sm.getSessionDir();
      if (!target) {
        const next = SessionManager.create(CWD, sessionDir);
        next.newSession({ parentSession: previous });
        sm = next;
        return JSON.stringify({ selectedText });
      }
      if (!existsSync(previous))
        throw new Error(
          "This session has not been saved yet. Send a message before cloning or forking it.",
        );
      const next = SessionManager.open(previous, sessionDir);
      if (!next.createBranchedSession(target)) throw new Error("Failed to create forked session");
      sm = next;
      return JSON.stringify({ selectedText });
    }
    if (!target) sm.newSession({ parentSession: previous });
    else sm.createBranchedSession(target);
    return JSON.stringify({ selectedText });
  };

  for (const op of sc.ops) {
    try {
      results.push((await run(op)) ?? null);
    } catch (e) {
      results.push({ error: norm(String(e.message), dir) });
      if (process.env.P502_DEBUG) console.error(e.stack);
    }
  }
  const files = {};
  for (const f of (existsSync(dir) ? readdirSync(dir) : []).sort())
    if (f.endsWith(".jsonl")) files[f] = norm(readFileSync(join(dir, f), "utf8"), dir);
  const out = {
    results: results.map((r) => (typeof r === "string" ? norm(r, dir) : r)),
    checks: checks.map((c) => JSON.parse(norm(JSON.stringify(c), dir))),
    files,
    ticks: tick - BASE,
    uuidCalls,
    byteCalls,
  };
  writeFileSync(process.argv[5], JSON.stringify(out));
  void name;
}

async function recordSlices() {
  install();
  const { SessionManager } = await load("core/session-manager.js");
  const { prepareCompaction, DEFAULT_COMPACTION_SETTINGS } = await load(
    "core/compaction/compaction.js",
  );
  const srcDir = join(here, "..", "sessions");
  const work = mkdtempSync(join(tmpdir(), "p502-slices-"));
  const fnv = (s) => {
    let h = 0xcbf29ce484222325n;
    for (const b of Buffer.from(s, "utf8"))
      h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
    return h.toString(16).padStart(16, "0");
  };
  const out = {};
  for (const f of readdirSync(srcDir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort()) {
    const copy = join(work, f);
    copyFileSync(join(srcDir, f), copy);
    const sm = SessionManager.open(copy, work);
    const ctx = sm.buildSessionContext();
    const prep = prepareCompaction(sm.getBranch(), DEFAULT_COMPACTION_SETTINGS);
    const node = (n) => `${n.entry.id}(${n.label ?? ""})[${n.children.map(node).join(",")}]`;
    out[f] = {
      leafId: sm.getLeafId(),
      entries: sm.getEntryCount(),
      branch: sm.getBranch().length,
      messages: ctx.messages.length,
      thinkingLevel: ctx.thinkingLevel,
      contextHash: fnv(JSON.stringify(ctx)),
      contextEntries: sm.buildContextEntries().length,
      treeHash: fnv(sm.getTree().map(node).join("|")),
      prepare: prep
        ? {
            firstKeptEntryId: prep.firstKeptEntryId,
            tokensBefore: prep.tokensBefore,
            isSplitTurn: prep.isSplitTurn,
            toSummarize: prep.messagesToSummarize.length,
            prefix: prep.turnPrefixMessages.length,
            hash: fnv(
              JSON.stringify([
                prep.messagesToSummarize,
                prep.turnPrefixMessages,
                [...prep.fileOps.read],
                [...prep.fileOps.written],
                [...prep.fileOps.edited],
                prep.previousSummary ?? null,
              ]),
            ),
          }
        : null,
    };
  }
  rmSync(work, { recursive: true, force: true });
  writeFileSync(process.argv[4], JSON.stringify(out, null, 1));
}

const mode = process.argv[2];
if (mode === "--one") {
  await runScenario(process.argv[3]);
} else if (mode === "--slices") {
  await recordSlices();
} else {
  const version = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version;
  const doc = {
    source: `pi-coding-agent ${version}`,
    base: BASE,
    cwd: CWD,
    otherCwd: OTHER_CWD,
    scenarios: [],
  };
  const tmp = mkdtempSync(join(tmpdir(), "p502-"));
  for (const sc of scenarios) {
    const dir = join(tmp, sc.name, "sessions");
    mkdirSync(dirname(dir), { recursive: true });
    const input = join(tmp, `${sc.name}.in.json`);
    const output = join(tmp, `${sc.name}.out.json`);
    writeFileSync(input, JSON.stringify({ scenario: sc, dir }));
    execFileSync(
      process.execPath,
      [fileURLToPath(import.meta.url), "--one", sc.name, input, output, pkg],
      { stdio: "inherit", env: { ...process.env, PI_PKG: pkg } },
    );
    doc.scenarios.push({
      name: sc.name,
      noRepeat: !!sc.noRepeat,
      ops: sc.ops,
      expected: JSON.parse(readFileSync(output, "utf8")),
    });
  }
  const slices = join(tmp, "slices.json");
  execFileSync(process.execPath, [fileURLToPath(import.meta.url), "--slices", "x", slices, pkg], {
    stdio: "inherit",
    env: { ...process.env, PI_PKG: pkg },
  });
  writeFileSync(join(here, "scenarios.json"), JSON.stringify(doc, null, 1) + "\n");
  const sliceText = readFileSync(slices, "utf8");
  writeFileSync(join(here, "slices.json"), sliceText);
  rmSync(tmp, { recursive: true, force: true });
  console.log(
    `${doc.source}: ${doc.scenarios.length} scenarios, slices ${Object.keys(JSON.parse(sliceText)).length}`,
  );
}
