import { expect, test } from "@playwright/test";
import type { WorktreeCatalogEntry, WorkspaceCatalogEntry } from "@pi-gui/catalogs";
import type { SessionConfig } from "@pi-gui/session-driver";
import type { TranscriptMessage } from "../../contracts/desktop-state";
import { buildWorkspaceRecords } from "../../electron/application/app-store-utils";

test("workspace Git capability comes from the cached worktree inventory", () => {
  const workspaces: WorkspaceCatalogEntry[] = [
    {
      workspaceId: "repo",
      path: "D:/projects/repo",
      displayName: "Repo",
      lastOpenedAt: "2026-11-25T10:00:00.000Z",
      sortOrder: 0,
    },
    {
      workspaceId: "folder",
      path: "D:/projects/folder",
      displayName: "Folder",
      lastOpenedAt: "2026-11-25T10:01:00.000Z",
      sortOrder: 1,
    },
  ];
  const primary: WorktreeCatalogEntry = {
    worktreeId: "D:/projects/repo",
    workspaceId: "repo",
    path: "D:/projects/repo",
    displayName: "Repo",
    kind: "primary",
    status: "ready",
    createdAt: "2026-11-25T10:00:00.000Z",
    updatedAt: "2026-11-25T10:00:00.000Z",
  };
  const records = buildWorkspaceRecords(
    workspaces,
    [primary],
    [],
    new Map<string, readonly TranscriptMessage[]>(),
    new Map<string, string>(),
    new Map<string, SessionConfig>(),
    new Map<string, string>(),
    new Map<string, string>(),
    new Map<string, string>(),
  );

  expect(records.map(({ id, isGitRepo }) => [id, isGitRepo])).toEqual([
    ["repo", true],
    ["folder", false],
  ]);
});
