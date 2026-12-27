import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

process.env.TZ = "Etc/GMT-2";
const { buildSync } = createRequire(import.meta.url)("esbuild");
const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const { outputFiles } = buildSync({
  entryPoints: [here("../../../../apps/desktop/src/features/threads/thread-groups.ts")],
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
const subset = (list, p) => list.filter(() => chance(p));

const now = Date.UTC(2026, 8, 21, 13, 0, 0);
const midnight = new Date(2026, 8, 21).getTime();
const DAY = 86_400_000;
const time = () => {
  const edge = midnight - pick([0, 7, 30]) * DAY + pick([-1, 0, 1]);
  const ms = chance(0.25) ? edge : now - Math.floor(random() ** 2 * 45 * 24) * 3_600_000;
  return new Date(ms).toISOString();
};
const titles = ["alpha", "Alpha", "aB", "Ab", "Beta 2", "Beta 10", "beta", "Zed", "fix the build"];

function makeState() {
  const workspaces = [];
  const worktreesByWorkspace = {};
  let nextSession = 0;
  const sessions = () =>
    Array.from({ length: int(chance(0.3) ? 11 : 4) }, () => ({
      id: `s${nextSession++}`,
      title: pick(titles),
      preview: "",
      status: pick(["idle", "idle", "idle", "idle", "running", "failed"]),
      hasUnseenUpdate: chance(0.15),
      updatedAt: chance(0.03) ? "not-a-timestamp" : time(),
      ...(chance(0.6) ? { lastInteractedAt: time() } : {}),
      ...(chance(0.2) ? { pinnedAt: chance(0.1) ? "" : time() } : {}),
      ...(chance(0.12) ? { archivedAt: time() } : {}),
      ...(chance(0.15)
        ? { snoozedUntil: pick([time(), "bad", new Date(now + (1 + int(9)) * DAY).toISOString()]) }
        : {}),
    }));
  const add = (id, extra) =>
    workspaces.push({
      id,
      name: `Name ${id}`,
      path: `/tmp/${id}`,
      lastOpenedAt: "2026-01-01T00:00:00.000Z",
      sessions: sessions(),
      ...extra,
    });
  const roots = Array.from({ length: 1 + int(4) }, (_, index) => `w${index}`);
  for (const root of roots) {
    add(root, { kind: "primary" });
    for (let index = 0; index < int(3); index++) {
      const id = `${root}t${index}`;
      const branch = chance(0.6) ? { branchName: `feature/${id}` } : {};
      const linked = chance(0.8);
      if (linked) add(id, { kind: "worktree", rootWorkspaceId: root, ...branch });
      (worktreesByWorkspace[root] ??= []).push({
        id: `r${id}`,
        rootWorkspaceId: root,
        ...(linked || chance(0.5) ? { linkedWorkspaceId: id } : {}),
        name: `tree ${id}`,
        path: `/tmp/${id}`,
        status: "ready",
        updatedAt: time(),
        ...branch,
      });
    }
  }
  if (chance(0.3)) {
    add("orphan", { kind: "worktree", ...(chance(0.5) ? { rootWorkspaceId: "gone" } : {}) });
  }
  const keys = workspaces.flatMap((w) => w.sessions.map((s) => [w.id, s.id]));
  const child = (index) => {
    const [childWorkspaceId, childSessionId] = pick(keys);
    const [parentWorkspaceId, parentSessionId] = chance(0.1) ? ["gone", "gone"] : pick(keys);
    return {
      id: `c${index}`,
      parentWorkspaceId,
      parentSessionId,
      childWorkspaceId,
      childSessionId,
      title: "",
      goal: "",
      status: pick(["queued", "running", "waiting", "complete", "complete", "failed"]),
      latestTranscript: "",
      transcript: [],
      evidence: [],
      createdAt: "",
      updatedAt: "",
    };
  };
  return {
    workspaces,
    worktreesByWorkspace,
    orchestrationChildren: Array.from({ length: keys.length ? int(6) : 0 }, (_, i) => child(i)),
    pinnedSessionOrder: subset(keys, 0.3)
      .map((key) => key.join(":"))
      .sort(() => random() - 0.5),
    workspaceOrder: subset(roots, 0.6).sort(() => random() - 0.5),
  };
}

const row = (t) =>
  [
    t.folderId,
    ts.sessionThreadKey(t),
    t.environment.kind === "local"
      ? "local"
      : `${t.environment.label}@${t.environment.branchName ?? "detached"}`,
    t.contextLabel,
    t.parentKey ?? "",
    t.childCount ?? 0,
    Boolean(t.childrenRunning),
  ].join("|");
const rows = (threads) => threads.map(row);
const show = (m) => ({
  workspaceGroups: m.workspaceGroups.map((g) => [g.workspace.id, rows(g.threads)]),
  pinned: rows(m.pinnedThreads),
  needsYou: rows(m.needsYouThreads),
  working: rows(m.workingThreads),
  recency: m.recencySections.map((s) => [s.label, rows(s.threads)]),
  archived: rows(m.archivedThreads),
  snoozed: rows(m.snoozedThreads),
  recencyOrder: rows(m.recencyOrder),
});

const cases = Array.from({ length: 40 }, () => {
  const state = makeState();
  const model = ts.buildThreadSidebarModel(state, now);
  const parents = model.recencyOrder.filter((t) => t.childCount).map(ts.sessionThreadKey);
  const folded = subset(parents, 0.5);
  const foldedModel = ts.foldThreadSidebarModel(model, new Set(folded));
  const expanded = subset(
    [
      ...model.folders.map((f) => ts.workspaceHistoryExpansionKey(f.id)),
      ...["today", "last-7-days", "last-30-days", "older"].map(ts.recencyHistoryExpansionKey),
    ],
    0.3,
  );
  const options = {
    expanded,
    archivedOpen: chance(0.5),
    workingFolded: chance(0.5),
    collapsedWorkspaceIds: subset(
      model.folders.map((f) => f.id),
      0.3,
    ),
  };
  const shortcuts = (grouping) =>
    ts
      .visibleThreadShortcutOrder({
        ...options,
        expandedHistory: new Set(expanded),
        grouping,
        model: foldedModel,
      })
      .map(ts.sessionThreadKey);
  return {
    state,
    folded,
    options,
    model: show(model),
    foldedModel: show(foldedModel),
    byTime: shortcuts("time"),
    byWorkspace: shortcuts("workspace"),
  };
});
writeFileSync(
  here("sidebar-model.json"),
  `${JSON.stringify({ now, offsetSeconds: 7200, cases })}\n`,
);
