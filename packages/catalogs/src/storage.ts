import type {
  SessionCatalogEntry,
  SessionCatalogSnapshot,
  SessionRef,
  WorkspaceCatalogEntry,
  WorkspaceCatalogSnapshot,
  WorkspaceId,
  WorktreeCatalogEntry,
  WorktreeCatalogSnapshot,
  WorktreeId,
} from "./types.js";

export interface CatalogStorage {
  workspaces: {
    listWorkspaces(): Promise<WorkspaceCatalogSnapshot>;
    getWorkspace(workspaceId: WorkspaceId): Promise<WorkspaceCatalogEntry | undefined>;
    upsertWorkspace(entry: WorkspaceCatalogEntry): Promise<void>;
    deleteWorkspace(workspaceId: WorkspaceId): Promise<void>;
  };
  sessions: {
    listSessions(workspaceId?: WorkspaceId): Promise<SessionCatalogSnapshot>;
    getSession(sessionRef: SessionRef): Promise<SessionCatalogEntry | undefined>;
    upsertSession(entry: SessionCatalogEntry): Promise<void>;
    deleteSession(sessionRef: SessionRef): Promise<void>;
  };
  worktrees: {
    listWorktrees(workspaceId?: WorkspaceId): Promise<WorktreeCatalogSnapshot>;
    getWorktree(worktreeId: WorktreeId): Promise<WorktreeCatalogEntry | undefined>;
    upsertWorktree(entry: WorktreeCatalogEntry): Promise<void>;
    deleteWorktree(worktreeId: WorktreeId): Promise<void>;
    /** Replaces each listed folder's rows in one write; writes nothing when all are unchanged. */
    replaceWorktrees(
      byWorkspace: ReadonlyMap<WorkspaceId, readonly WorktreeCatalogEntry[]>,
    ): Promise<void>;
  };
}

export interface SessionFileCatalogStorage extends CatalogStorage {
  getSessionFile(sessionRef: SessionRef): Promise<string | undefined>;
  setSessionFile(sessionRef: SessionRef, sessionFile: string): Promise<void>;
  deleteSessionFile(sessionRef: SessionRef): Promise<void>;
  replaceWorkspaceSyncBatch(
    newWorkspaces: readonly WorkspaceCatalogEntry[],
    replacements: readonly WorkspaceSessionSyncReplacement[],
  ): Promise<readonly SessionRef[]>;
  replaceWorkspaceSessions(
    workspaceId: WorkspaceId,
    entries: readonly SessionCatalogEntry[],
    sessionFiles: Readonly<Record<string, string>>,
  ): Promise<void>;
}

export interface WorkspaceSessionSyncReplacement {
  readonly workspaceId: WorkspaceId;
  readonly entries: readonly SessionCatalogEntry[];
  readonly sessionFiles: Readonly<Record<string, string>>;
  readonly baselineEntries: readonly SessionCatalogEntry[];
  readonly baselineSessionFiles: Readonly<Record<string, string>>;
}
