import { mkdirSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".")) return next(`${specifier}.ts`, context);
      throw error;
    }
  },
});

const { diffDesktopState, applyDesktopStatePatch } =
  await import("../apps/desktop/contracts/state-patch.ts");
const { createEmptyDesktopAppState } = await import("../apps/desktop/contracts/desktop-state.ts");
const { transcriptChange, applyTranscriptDelta } =
  await import("../apps/desktop/electron/remote/remote-state-delta.ts");

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .map((arg) => arg.replace(/^--/, "").split("="))
    .map(([key, value]) => [key, value ?? "1"]),
);
const SEED = Number(args.seed ?? 20261221);
const CASES = Number(args.cases ?? 10000);
const OUT =
  args.out ?? fileURLToPath(new URL("../crates/target/state-patch-fuzz.ndjson", import.meta.url));

let seed = SEED >>> 0;
function random() {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const int = (n) => Math.floor(random() * n);
const chance = (p) => random() < p;
const pick = (items) => items[int(items.length)];
const word = () =>
  pick(["", "a", "ok", "tok", "Ünïcødé ✓", 'q"uote', "line\nbreak", "x".repeat(40)]);
const iso = () => `2026-12-${String(1 + int(28)).padStart(2, "0")}T0${int(10)}:00:00.000Z`;
const ids = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

function session(id) {
  const s = { id, title: word(), updatedAt: iso() };
  if (chance(0.2)) s.pinnedAt = iso();
  if (chance(0.1)) s.snoozedUntil = iso();
  if (chance(0.3)) s.lastViewedAt = iso();
  if (chance(0.2)) s.lastInteractedAt = iso();
  if (chance(0.1)) s.archivedAt = iso();
  s.preview = word();
  s.status = pick(["idle", "running", "failed"]);
  if (chance(0.2)) s.runningSince = iso();
  s.hasUnseenUpdate = chance(0.5);
  if (chance(0.3)) {
    s.config = {};
    if (chance(0.7)) s.config.provider = pick(["anthropic", "openai"]);
    if (chance(0.7)) s.config.modelId = word();
    if (chance(0.5)) s.config.thinkingLevel = pick(["low", "high"]);
  }
  if (chance(0.2)) s.currentStep = word();
  if (chance(0.2)) s.touchedFiles = ids("f", int(3));
  return s;
}

function workspace(id) {
  const w = {
    id,
    name: word(),
    path: `/w/${id}`,
    lastOpenedAt: iso(),
    kind: pick(["primary", "worktree"]),
  };
  if (chance(0.3)) w.rootWorkspaceId = "w0";
  if (chance(0.3)) w.branchName = word();
  if (chance(0.5)) w.isGitRepo = chance(0.5);
  w.sessions = ids(`${id}s`, int(4)).map(session);
  return w;
}

const shuffle = (items) => {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = int(i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
};

function stringMap() {
  return Object.fromEntries(
    ids("k", int(4))
      .filter(() => chance(0.7))
      .map((k) => [k, iso()]),
  );
}

function randomState() {
  const state = createEmptyDesktopAppState();
  state.workspaces = ids("w", int(4)).map(workspace);
  state.selectedWorkspaceId = pick(["", "w0", "w1"]);
  state.selectedSessionId = pick(["", "w0s0", "w1s1"]);
  state.activeView = pick(["threads", "new-thread", "settings"]);
  state.composerDraft = word();
  state.composerDraftSyncNonce = int(5);
  if (chance(0.3)) state.editingQueuedMessageId = word();
  state.extensionFlagsByWorkspace = Object.fromEntries(
    ids("w", int(3)).map((w) => [
      w,
      Object.fromEntries(ids("flag", int(3)).map((f) => [f, chance(0.5) ? chance(0.5) : word()])),
    ]),
  );
  state.lastViewedAtBySession = stringMap();
  state.pinnedAtBySession = stringMap();
  state.workspaceDescriptions = stringMap();
  state.pinnedSessionOrder = ids("s", int(3));
  state.workspaceOrder = shuffle(ids("w", int(4)));
  state.sidebarCollapsed = chance(0.5);
  state.themeMode = pick(["system", "light", "dark"]);
  state.collapsedWorkspaceIds = ids("w", int(3));
  state.revision = int(1000);
  if (chance(0.3)) state.lastError = word();
  return state;
}

function mutate(previous) {
  const next = structuredClone(previous);
  const edits = 1 + int(4);
  for (let i = 0; i < edits; i += 1) {
    switch (int(11)) {
      case 0:
        next.composerDraft = word();
        break;
      case 1:
        if (next.lastError === undefined) next.lastError = word();
        else delete next.lastError;
        break;
      case 2:
        next.pinnedAtBySession = stringMap();
        break;
      case 3:
        next.lastViewedAtBySession[`k${int(5)}`] = iso();
        break;
      case 4:
        next.workspaces = shuffle(next.workspaces);
        break;
      case 5:
        next.workspaces.push(workspace(`w${4 + int(3)}`));
        next.workspaces = next.workspaces.filter(
          (w, index, all) => all.findIndex((o) => o.id === w.id) === index,
        );
        break;
      case 6:
        if (next.workspaces.length) next.workspaces.splice(int(next.workspaces.length), 1);
        break;
      case 7: {
        const w = next.workspaces.length ? pick(next.workspaces) : undefined;
        if (w && w.sessions.length)
          Object.assign(pick(w.sessions), { status: "running", preview: word() });
        break;
      }
      case 8: {
        const w = next.workspaces.length ? pick(next.workspaces) : undefined;
        if (w)
          w.sessions = shuffle(w.sessions).concat(
            chance(0.5) ? [session(`${w.id}n${int(9)}`)] : [],
          );
        if (w)
          w.sessions = w.sessions.filter(
            (s, index, all) => all.findIndex((o) => o.id === s.id) === index,
          );
        break;
      }
      case 9: {
        const w = next.workspaces.length ? pick(next.workspaces) : undefined;
        if (w) w.name = word();
        break;
      }
      default:
        next.extensionFlagsByWorkspace = chance(0.5) ? {} : { w0: { flag0: word() } };
    }
  }
  next.revision = previous.revision + (chance(0.9) ? 1 + int(3) : 0);
  return next;
}

function transcriptRecord(sessionId, items) {
  return { workspaceId: "w0", sessionId, transcript: items };
}

function item(id) {
  return { id, kind: "message", role: pick(["user", "assistant"]), text: word(), createdAt: iso() };
}

function randomTranscriptPair() {
  if (chance(0.05)) return [null, chance(0.5) ? null : transcriptRecord("s0", [])];
  const before = ids("m", int(6)).map(item);
  let after = before
    .filter(() => chance(0.85))
    .map((entry) => (chance(0.2) ? { ...entry, text: word() } : entry));
  const appended = ids("n", int(3)).map(item);
  after = after.concat(appended);
  if (chance(0.1)) after = shuffle(after);
  if (chance(0.05) && before.length) after.splice(0, 0, item("mid"));
  return [transcriptRecord("s0", before), transcriptRecord(chance(0.05) ? "s1" : "s0", after)];
}

mkdirSync(dirname(OUT), { recursive: true });
const lines = [];
let patches = 0;
let lossy = 0;
for (let index = 0; index < CASES; index += 1) {
  const prev = randomState();
  const next = mutate(prev);
  const sequence = 1 + int(50);
  const patch = diffDesktopState(prev, next, sequence);
  if (patch) {
    patches += 1;
    const applied = applyDesktopStatePatch(prev, patch);
    const expected = next;
    if (!sameJsonDeep(applied, expected)) {
      throw new Error(`TS apply(prev, diff) != next at case ${index}`);
    }
  }
  const [tPrev, tNext] = randomTranscriptPair();
  const tSequence = 1 + int(50);
  const change = transcriptChange(tPrev, tNext, tSequence);
  if (typeof change !== "string" && !sameJsonDeep(applyTranscriptDelta(tPrev, change), tNext)) {
    throw new Error(`TS applyTranscriptDelta != next at case ${index}`);
  }
  const wire = patch && applyDesktopStatePatch(prev, JSON.parse(JSON.stringify(patch)));
  const wireExact = !patch || sameJsonDeep(wire, next);
  if (!wireExact) lossy += 1;
  lines.push(
    JSON.stringify({
      case: index,
      prev,
      next,
      sequence,
      patch,
      wire,
      wireExact,
      tPrev,
      tNext,
      tSequence,
      change,
    }),
  );
}
writeFileSync(OUT, `${lines.join("\n")}\n`);
console.log(
  `state-patch-fuzz: seed ${SEED}, ${CASES} cases, ${patches} non-null patches, ${lossy} lose a removed key over JSON -> ${OUT}`,
);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
}

function sameJsonDeep(a, b) {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}
