// node --test --experimental-strip-types src/features/home/home-view.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildHome } from "../../api/chats.ts";
import type { SessionRecord, WorkspaceRecord } from "../../api/types.ts";
import { homeItems, PROJECT_FOLD } from "./home-items.ts";
import { filterHome, homeCounts, scopedHomeCounts, unreadRows } from "./home-view.ts";

const s = (id: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({
  id,
  title: id,
  updatedAt: "2026-11-10T10:00:00.000Z",
  preview: "",
  status: "idle",
  hasUnseenUpdate: false,
  ...extra,
});

const workspaces: WorkspaceRecord[] = [
  {
    id: "a",
    name: "Alpha",
    path: "/a",
    kind: "primary",
    sessions: [
      s("a-run", { status: "running" }),
      s("a-news", { hasUnseenUpdate: true }),
      s("a-fail", { status: "failed", hasUnseenUpdate: true }),
      s("a-quiet"),
      s("a-child", { hasUnseenUpdate: true }),
    ],
  },
  {
    id: "b",
    name: "Beta",
    path: "/b",
    kind: "primary",
    sessions: [s("b-news", { hasUnseenUpdate: true, pinnedAt: "2026-11-09T10:00:00.000Z" })],
  },
  {
    id: "bt",
    name: "Beta",
    path: "/bt",
    kind: "worktree",
    rootWorkspaceId: "b",
    sessions: [s("bt-quiet")],
  },
];

const home = buildHome({
  workspaces,
  orchestrationChildren: [
    {
      id: "c",
      title: "child",
      status: "complete",
      latestTranscript: "",
      parentWorkspaceId: "a",
      parentSessionId: "a-quiet",
      childWorkspaceId: "a",
      childSessionId: "a-child",
      updatedAt: "2026-11-10T10:00:00.000Z",
    },
  ],
});

const ids = (sections: ReturnType<typeof filterHome>) =>
  sections.map((section) => [section.key, section.rows.map((row) => row.session.id)]);

test("counts come from unique rows, and a subagent never counts as its own chat", () => {
  // a-fail is in Needs you (failed and unseen) and also unread; b-news is pinned and unread.
  assert.deepEqual(homeCounts(home), { needsYou: 1, working: 1, unread: 3 });
  assert.deepEqual(
    unreadRows(home)
      .map((row) => row.session.id)
      .sort(),
    ["a-fail", "a-news", "b-news"],
  );
});

test("chip counts follow project scope while global counts remain global", () => {
  assert.deepEqual(scopedHomeCounts(home, "a"), { needsYou: 1, working: 1, unread: 2 });
  assert.deepEqual(scopedHomeCounts(home), { needsYou: 1, working: 1, unread: 3 });
});

test("the Needs you and Unread filters are one flat section each; empty filters leave nothing", () => {
  assert.deepEqual(ids(filterHome(home, "needs-you")), [["needs-you", ["a-fail"]]]);
  assert.deepEqual(
    ids(filterHome(home, "unread")).map(([key]) => key),
    ["unread"],
  );
  assert.deepEqual(filterHome(buildHome({ workspaces: [workspaces[2]!] }), "unread"), []);
});

test("a project scope keeps its status rows and its own section, worktree chats included", () => {
  assert.deepEqual(ids(filterHome(home, "all", "b")), [
    ["pinned", ["b-news"]],
    ["project:b", ["bt-quiet"]],
  ]);
  // Same time, so by title; a-child is a subagent and stays out.
  assert.deepEqual(ids(filterHome(home, "unread", "a")), [["unread", ["a-fail", "a-news"]]]);
});

test("a long project folds after its newest chats until it is expanded", () => {
  const many = buildHome({
    workspaces: [
      {
        id: "p",
        name: "Pegasus",
        path: "/p",
        kind: "primary",
        sessions: Array.from({ length: PROJECT_FOLD + 3 }, (_, index) =>
          s(`c${index}`, { updatedAt: `2026-11-${String(10 + index).padStart(2, "0")}T10:00:00Z` }),
        ),
      },
    ],
  });
  const folded = homeItems(many);
  assert.equal(folded.filter((item) => item.kind === "chat").length, PROJECT_FOLD);
  const more = folded.at(-1);
  assert.equal(more?.kind, "more");
  if (more?.kind === "more") assert.equal(more.hidden, 3);
  const open = homeItems(many, new Set(["project:p"]));
  assert.equal(open.filter((item) => item.kind === "chat").length, PROJECT_FOLD + 3);
  // One extra chat is shown, not folded behind a row of its own.
  const six = buildHome({
    workspaces: [
      {
        id: "p",
        name: "Pegasus",
        path: "/p",
        kind: "primary",
        sessions: Array.from({ length: PROJECT_FOLD + 1 }, (_, index) => s(`c${index}`)),
      },
    ],
  });
  assert.equal(
    homeItems(six).some((item) => item.kind === "more"),
    false,
  );
});
