import { execFile } from "node:child_process";
import { mkdir, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  CatalogStorage,
  WorktreeCatalogEntry,
  WorktreeCatalogSnapshot,
} from "@pi-gui/catalogs";
import type { GitCheckout } from "@pi-gui/host-protocol";
import { sharedHost } from "@pi-gui/host-protocol/shared";
import type { WorkspaceRef } from "@pi-gui/session-driver";
import type { WorktreeSetupRecord } from "../../../contracts/desktop-state";
import { prepareWorktree, readWorktreeSetupConfig, trustSetupCommand } from "./worktree-setup";

const execFileAsync = promisify(execFile);

export interface GitWorktreeManagerOptions {
  readonly catalogStorage: CatalogStorage;
  /**
   * Which linked worktrees the app created and may list or remove. Others are
   * the user's own checkouts and are left out of every folder's worktree list.
   * Defaults to every linked worktree.
   */
  readonly isAppWorktreePath?: (path: string) => Promise<boolean>;
  /** Where approved repo setup commands are remembered. Without it no setup command ever runs. */
  readonly setupTrustFilePath?: string;
  /** Called whenever a worktree's background setup changes, so the UI can show it. */
  readonly onSetupChange?: () => void;
}

export interface CreateWorktreeOptions {
  readonly path: string;
  readonly branchName?: string;
  readonly startPoint?: string;
  readonly displayName?: string;
}

interface RemoveWorktreeOptions {
  readonly force?: boolean;
}

export interface DestroyCreatedWorktreeInput {
  readonly path: string;
  readonly branchName?: string;
}

export interface PruneOrphanedWorktreesInput {
  /** Absolute, profile-owned root under which the app creates its worktrees. */
  readonly worktreeRoot: string;
  /** Canonicalized worktree/workspace paths that must never be pruned. */
  readonly referencedPaths: ReadonlySet<string>;
}

export interface PruneOrphanedWorktreesResult {
  readonly removed: readonly string[];
  readonly skipped: readonly string[];
}

export class GitWorktreeManager {
  constructor(private readonly options: GitWorktreeManagerOptions) {}

  private readonly setups = new Map<string, WorktreeSetupRecord>();
  private readonly setupJobs = new Map<string, { done: Promise<void>; abort: AbortController }>();

  /** Setup state of a worktree that is not fully ready yet; undefined once done. */
  setupFor(path: string): WorktreeSetupRecord | undefined {
    return this.setups.get(path);
  }

  /** Resolves when the worktree's background setup has finished (tests, shutdown). */
  async whenSetupSettled(path: string): Promise<void> {
    await this.setupJobs.get(path)?.done;
  }

  /**
   * Run the repo's setup in the background: copies, links, and the setup command if approved.
   * Failures stay visible on the worktree instead of failing creation.
   */
  private startSetup(repoRoot: string, worktreePath: string): void {
    this.setupJobs.get(worktreePath)?.abort.abort();
    const abort = new AbortController();
    const publish = (record: WorktreeSetupRecord | undefined) => {
      if (abort.signal.aborted) return;
      if (record) this.setups.set(worktreePath, record);
      else this.setups.delete(worktreePath);
      this.options.onSetupChange?.();
    };
    const done = (async () => {
      try {
        const result = await prepareWorktree({
          repoRoot,
          worktreePath,
          trustFilePath: this.options.setupTrustFilePath,
          signal: abort.signal,
          progress: publish,
        });
        if (result === "done") publish(undefined);
      } catch (error) {
        publish({ state: "failed", message: errorMessage(error) });
      }
    })();
    this.setupJobs.set(worktreePath, { done, abort });
  }

  /** The user approved this repo's setup command: remember it and run setup again. */
  async approveSetup(workspace: WorkspaceRef, worktreePath: string): Promise<void> {
    const trustFile = this.options.setupTrustFilePath;
    const path = await canonicalPath(worktreePath);
    if (!trustFile || this.setups.get(path)?.state !== "needs-approval") {
      throw new Error("This worktree is not waiting for setup approval.");
    }
    const repoRoot = await resolveRepositoryRoot(workspace.path);
    const { setup } = await readWorktreeSetupConfig(repoRoot);
    if (!setup) throw new Error("The repo no longer defines a setup command.");
    await trustSetupCommand(trustFile, repoRoot, setup);
    this.startSetup(repoRoot, path);
  }

  private cancelSetup(path: string): void {
    this.setupJobs.get(path)?.abort.abort();
    this.setupJobs.delete(path);
    this.setups.delete(path);
  }

  async listWorktrees(workspace: WorkspaceRef): Promise<WorktreeCatalogSnapshot> {
    return this.options.catalogStorage.worktrees.listWorktrees(workspace.workspaceId);
  }

  /**
   * Rebuild one folder's worktree rows. Refreshes run one at a time so two
   * folders never both claim the same app worktree. `claimPath` hands a
   * worktree the folder just created to that folder, whoever listed it first.
   */
  async refreshWorktrees(
    workspace: WorkspaceRef,
    options: { readonly claimPath?: string } = {},
  ): Promise<WorktreeCatalogSnapshot> {
    const [checkout] = await this.inspectCheckouts([workspace.path]);
    const rows = await this.refreshMany([{ workspace, checkout: checkout! }], {
      claimPath: options.claimPath,
    });
    return { worktrees: (rows.get(workspace.workspaceId) ?? []).map((entry) => ({ ...entry })) };
  }

  /**
   * Rebuild several folders' rows in order, as if each refreshed after the one
   * before, then save every change in one catalog write. `cleared` folders
   * (app worktrees opened as folders) lose their rows first. A folder whose
   * checkout failed keeps its rows.
   */
  async refreshMany(
    owners: readonly { readonly workspace: WorkspaceRef; readonly checkout: GitCheckout }[],
    options: { readonly claimPath?: string; readonly cleared?: readonly string[] } = {},
  ): Promise<ReadonlyMap<string, readonly WorktreeCatalogEntry[]>> {
    const run = this.refreshQueue.then(() => this.refreshManyNow(owners, options));
    this.refreshQueue = run.catch(() => undefined);
    return run;
  }

  private refreshQueue: Promise<unknown> = Promise.resolve();

  private async refreshManyNow(
    owners: readonly { readonly workspace: WorkspaceRef; readonly checkout: GitCheckout }[],
    options: { readonly claimPath?: string; readonly cleared?: readonly string[] },
  ): Promise<ReadonlyMap<string, readonly WorktreeCatalogEntry[]>> {
    const byWorkspace = new Map<string, WorktreeCatalogEntry[]>();
    for (const entry of (await this.options.catalogStorage.worktrees.listWorktrees()).worktrees) {
      byWorkspace.set(entry.workspaceId, [...(byWorkspace.get(entry.workspaceId) ?? []), entry]);
    }
    const changed = new Map<string, WorktreeCatalogEntry[]>();
    const set = (workspaceId: string, rows: WorktreeCatalogEntry[]) => {
      byWorkspace.set(workspaceId, rows);
      changed.set(workspaceId, rows);
    };
    for (const workspaceId of options.cleared ?? []) set(workspaceId, []);
    const claimPath = options.claimPath;
    if (claimPath) {
      const claimer = owners[0]?.workspace.workspaceId;
      for (const [workspaceId, rows] of byWorkspace) {
        if (workspaceId !== claimer && rows.some((entry) => entry.path === claimPath)) {
          set(
            workspaceId,
            rows.filter((entry) => entry.path !== claimPath),
          );
        }
      }
    }
    let failure: Error | undefined;
    for (const { workspace, checkout } of owners) {
      if (checkout.error !== undefined || checkout.commonDir === undefined) {
        failure ??= new Error(checkout.error ?? `not a git repository: ${workspace.path}`);
        continue;
      }
      const existing = byWorkspace.get(workspace.workspaceId) ?? [];
      set(
        workspace.workspaceId,
        await this.ownLinkedWorktrees(
          workspace,
          listGitWorktrees(checkout, workspace, existing),
          byWorkspace,
        ),
      );
    }
    await this.options.catalogStorage.worktrees.replaceWorktrees(changed);
    if (failure && owners.length === 1) throw failure;
    return changed;
  }

  /**
   * Keep the workspace's own row and the app worktrees no other folder has
   * claimed, so each app worktree nests under exactly one folder.
   */
  private async ownLinkedWorktrees(
    workspace: WorkspaceRef,
    discovered: readonly WorktreeCatalogEntry[],
    byWorkspace: ReadonlyMap<string, readonly WorktreeCatalogEntry[]>,
  ): Promise<WorktreeCatalogEntry[]> {
    const claimedElsewhere = new Set(
      [...byWorkspace]
        .filter(([workspaceId]) => workspaceId !== workspace.workspaceId)
        .flatMap(([, rows]) => rows)
        .filter((entry) => entry.kind === "linked")
        .map((entry) => entry.path),
    );
    const isAppWorktreePath = this.options.isAppWorktreePath;
    const keep = await Promise.all(
      discovered.map(
        async (entry) =>
          entry.kind === "primary" ||
          (!claimedElsewhere.has(entry.path) &&
            (!isAppWorktreePath || (await isAppWorktreePath(entry.path)))),
      ),
    );
    return discovered.filter((_, index) => keep[index]);
  }

  /** Each folder's checkout and its repository's worktrees, read by the host in one call. */
  async inspectCheckouts(paths: readonly string[]): Promise<readonly GitCheckout[]> {
    const host = await sharedHost(true);
    if (!host) throw new Error("The Pegasus host is not running, so worktrees cannot be listed.");
    return (await host.call("git.worktrees", { paths: [...paths] })).checkouts;
  }

  async createWorktree(
    workspace: WorkspaceRef,
    input: CreateWorktreeOptions,
  ): Promise<WorktreeCatalogEntry> {
    const repoRoot = await resolveRepositoryRoot(workspace.path);
    const normalizedPath = input.path.trim();
    if (!normalizedPath) {
      throw new Error("Worktree path cannot be empty.");
    }
    const worktreePath = resolve(normalizedPath);

    await mkdir(dirname(worktreePath), { recursive: true });

    const args = ["-C", repoRoot, "worktree", "add"];
    if (input.branchName) {
      args.push("-b", input.branchName);
    }
    args.push(worktreePath, input.startPoint?.trim() || "HEAD");
    await runGit(args);

    const canonicalWorktreePath = await canonicalPath(worktreePath);
    this.startSetup(repoRoot, canonicalWorktreePath);
    const snapshot = await this.refreshWorktrees(workspace, { claimPath: canonicalWorktreePath });
    const created = snapshot.worktrees.find((entry) => entry.worktreeId === canonicalWorktreePath);
    if (!created) {
      throw new Error(
        `Worktree ${canonicalWorktreePath} was created but is missing from the catalog.`,
      );
    }
    if (input.displayName?.trim()) {
      const next = { ...created, displayName: input.displayName.trim() };
      await this.options.catalogStorage.worktrees.upsertWorktree(next);
      return next;
    }
    return created;
  }

  async removeWorktree(
    workspace: WorkspaceRef,
    worktreeId: string,
    options: RemoveWorktreeOptions = {},
  ): Promise<void> {
    const repoRoot = await resolveRepositoryRoot(workspace.path);
    const resolvedId = await canonicalPath(worktreeId);
    const existing = await this.options.catalogStorage.worktrees.getWorktree(resolvedId);
    const targetPath = await canonicalPath(existing?.path ? existing.path : resolvedId);
    this.cancelSetup(targetPath);
    if (
      existing?.kind === "primary" ||
      (!existing && targetPath === (await canonicalPath(workspace.path)))
    ) {
      throw new Error("The primary workspace cannot be removed as a git worktree.");
    }
    if (this.options.isAppWorktreePath && !(await this.isRemovableAppWorktree(targetPath))) {
      throw new Error("Only worktrees created by Pegasus can be removed here.");
    }

    try {
      await runGit([
        "-C",
        repoRoot,
        "worktree",
        "remove",
        ...(options.force ? ["--force"] : []),
        targetPath,
      ]);
    } catch (error) {
      const refreshed = await this.refreshWorktrees(workspace);
      if (!refreshed.worktrees.some((entry) => entry.worktreeId === targetPath)) {
        await deleteAppWorktreeBranch(repoRoot, existing?.branchName);
        return;
      }
      throw error;
    }

    await this.refreshWorktrees(workspace);
    await deleteAppWorktreeBranch(repoRoot, existing?.branchName);
  }

  /**
   * Location alone does not prove pi-gui made a checkout, so removal also needs
   * the `pi/*` branch every app worktree is created on (as the startup prune does).
   */
  private async isRemovableAppWorktree(path: string): Promise<boolean> {
    if (!(await this.options.isAppWorktreePath?.(path))) {
      return false;
    }
    const info = await inspectLinkedWorktree(path).catch(() => undefined);
    return Boolean(info?.branchName?.startsWith("pi/"));
  }

  /**
   * Roll back a worktree that this app just created (fix: transactional thread
   * creation). Force-removes the worktree and deletes its branch — both are
   * brand-new artifacts owned by the failed call, so nothing pre-existing is
   * touched. Best-effort: never throws.
   */
  async destroyWorktree(
    workspace: WorkspaceRef,
    input: DestroyCreatedWorktreeInput,
  ): Promise<void> {
    let repoRoot: string;
    try {
      repoRoot = await resolveRepositoryRoot(workspace.path);
    } catch {
      return;
    }
    const targetPath = await canonicalPath(input.path);
    this.cancelSetup(targetPath);
    try {
      await runGit(["-C", repoRoot, "worktree", "remove", "--force", targetPath]);
    } catch {
      // The worktree may not have been fully materialized; fall through to prune + branch cleanup.
    }
    if (input.branchName) {
      try {
        await runGit(["-C", repoRoot, "branch", "-D", input.branchName]);
      } catch {
        // Branch may never have been created; ignore.
      }
    }
    await this.refreshWorktrees(workspace).catch(() => undefined);
  }

  /**
   * Startup reconcile pass: remove git worktrees under the app's worktree root
   * that no longer have a catalog/session reference. Only merged `pi/*` branches
   * are eligible. Never force-removes a dirty worktree (a non-`--force`
   * `git worktree remove` refuses when the tree is modified), so user work is
   * never destroyed — protected worktrees are skipped and reported instead.
   */
  async pruneOrphanedWorktrees(
    input: PruneOrphanedWorktreesInput,
  ): Promise<PruneOrphanedWorktreesResult> {
    const worktreeRoot = await canonicalPath(input.worktreeRoot);
    const removed: string[] = [];
    const skipped: string[] = [];

    const candidates = await listAppWorktreeCandidates(worktreeRoot);
    for (const candidatePath of candidates) {
      if (input.referencedPaths.has(candidatePath)) {
        continue;
      }
      let repoRoot: string;
      let branchName: string | undefined;
      try {
        const info = await inspectLinkedWorktree(candidatePath);
        if (!info) {
          skipped.push(candidatePath);
          continue;
        }
        repoRoot = info.repoRoot;
        branchName = info.branchName;
      } catch {
        skipped.push(candidatePath);
        continue;
      }

      if (!branchName?.startsWith("pi/") || !(await isBranchMergedIntoHead(repoRoot, branchName))) {
        skipped.push(candidatePath);
        continue;
      }

      try {
        // No `--force`: git refuses to remove a dirty worktree, protecting user work.
        await runGit(["-C", repoRoot, "worktree", "remove", candidatePath]);
        removed.push(candidatePath);
        await deleteAppWorktreeBranch(repoRoot, branchName);
      } catch (error) {
        skipped.push(candidatePath);
        console.warn(`pi-gui: kept orphaned worktree ${candidatePath}: ${errorMessage(error)}`);
      }
    }

    return { removed, skipped };
  }
}

/**
 * Delete an app-created worktree branch after its worktree was removed. Only
 * touches `pi/*` branches, and uses the safe `git branch -d` (refuses to delete
 * unmerged work) so a leaked branch is preferred over lost commits.
 */
async function deleteAppWorktreeBranch(
  repoRoot: string,
  branchName: string | undefined,
): Promise<void> {
  if (!branchName || !branchName.startsWith("pi/")) {
    return;
  }
  try {
    await runGit(["-C", repoRoot, "branch", "-d", branchName]);
  } catch (error) {
    console.warn(
      `pi-gui: kept branch ${branchName} after worktree removal: ${errorMessage(error)}`,
    );
  }
}

async function isBranchMergedIntoHead(repoRoot: string, branchName: string): Promise<boolean> {
  try {
    await runGit([
      "-C",
      repoRoot,
      "merge-base",
      "--is-ancestor",
      `refs/heads/${branchName}`,
      "HEAD",
    ]);
    return true;
  } catch {
    return false;
  }
}

async function listAppWorktreeCandidates(worktreeRoot: string): Promise<readonly string[]> {
  // Layout: <worktreeRoot>/<repoName>/<folder>
  let repoDirs: string[];
  try {
    repoDirs = (await readdir(worktreeRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const candidates: string[] = [];
  for (const repoDir of repoDirs) {
    let folders: string[];
    try {
      folders = (await readdir(join(worktreeRoot, repoDir), { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const folder of folders) {
      candidates.push(await canonicalPath(join(worktreeRoot, repoDir, folder)));
    }
  }
  return candidates;
}

async function inspectLinkedWorktree(
  worktreePath: string,
): Promise<{ readonly repoRoot: string; readonly branchName?: string } | undefined> {
  const output = await runGit(["-C", worktreePath, "worktree", "list", "--porcelain"]);
  const blocks = output.split(/\n\s*\n/).filter((block) => block.trim());
  let repoRoot: string | undefined;
  let branchName: string | undefined;
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((line) => line.trim());
    const worktreeLine = lines.find((line) => line.startsWith("worktree "));
    if (!worktreeLine) {
      continue;
    }
    const entryPath = await canonicalPath(worktreeLine.slice("worktree ".length).trim());
    if (repoRoot === undefined) {
      repoRoot = entryPath; // first entry is the main worktree
    }
    if (entryPath === worktreePath) {
      const branchLine = lines.find((line) => line.startsWith("branch "));
      if (branchLine) {
        branchName = normalizeBranchName(branchLine.slice("branch ".length).trim());
      }
    }
  }
  if (!repoRoot || repoRoot === worktreePath) {
    return undefined; // not a linked worktree
  }
  return { repoRoot, ...(branchName ? { branchName } : {}) };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function resolveRepositoryRoot(workspacePath: string): Promise<string> {
  const output = await runGit(["-C", workspacePath, "rev-parse", "--show-toplevel"], 5_000);
  return canonicalPath(output.trim());
}

function listGitWorktrees(
  checkout: GitCheckout,
  workspace: WorkspaceRef,
  existingEntries: readonly WorktreeCatalogEntry[],
): WorktreeCatalogEntry[] {
  const existing = new Map(existingEntries.map((entry) => [entry.worktreeId, entry]));
  const discovered = new Map<string, WorktreeCatalogEntry>();
  const workspacePath = checkout.canonicalPath;

  for (const worktree of checkout.worktrees) {
    const entry = toCatalogEntry(worktree, workspacePath, workspace, existing);
    discovered.set(entry.worktreeId, mergeWorktreeEntry(entry, existing.get(entry.worktreeId)));
  }

  if (!discovered.has(workspacePath)) {
    const primaryPath = workspacePath;
    discovered.set(
      primaryPath,
      mergeWorktreeEntry(
        {
          worktreeId: primaryPath,
          workspaceId: workspace.workspaceId,
          path: primaryPath,
          displayName: workspace.displayName?.trim() || basename(primaryPath) || primaryPath,
          kind: "primary",
          status: "ready",
          createdAt: nowIso(),
          updatedAt: nowIso(),
        },
        existing.get(primaryPath),
      ),
    );
  }

  return [...discovered.values()].sort(compareWorktreeEntries);
}

function toCatalogEntry(
  worktree: GitCheckout["worktrees"][number],
  workspacePath: string,
  workspace: WorkspaceRef,
  existing: ReadonlyMap<string, WorktreeCatalogEntry>,
): WorktreeCatalogEntry {
  const path = worktree.path;
  const kind: WorktreeCatalogEntry["kind"] = path === workspacePath ? "primary" : "linked";
  const displayName =
    existing.get(path)?.displayName?.trim() || defaultWorktreeDisplayName(workspace, path, kind);
  const branchName = worktree.branch ? normalizeBranchName(worktree.branch) : undefined;
  const entry: WorktreeCatalogEntry = {
    worktreeId: path,
    workspaceId: workspace.workspaceId,
    path,
    displayName,
    kind,
    status: worktree.prunable ? "missing" : "ready",
    ...(worktree.headSha ? { headSha: worktree.headSha } : {}),
    ...(branchName ? { branchName } : {}),
    createdAt: existing.get(path)?.createdAt ?? nowIso(),
    updatedAt: nowIso(),
    ...(existing.get(path)?.pinned !== undefined ? { pinned: existing.get(path)?.pinned } : {}),
  };

  return entry;
}

function mergeWorktreeEntry(
  nextEntry: WorktreeCatalogEntry,
  existingEntry: WorktreeCatalogEntry | undefined,
): WorktreeCatalogEntry {
  const updatedAt =
    existingEntry && hasSameWorktreeIdentity(existingEntry, nextEntry)
      ? existingEntry.updatedAt
      : nextEntry.updatedAt;
  return {
    ...nextEntry,
    displayName: existingEntry?.displayName?.trim() || nextEntry.displayName,
    createdAt: existingEntry?.createdAt ?? nextEntry.createdAt,
    updatedAt,
    pinned: existingEntry?.pinned ?? nextEntry.pinned,
  };
}

function hasSameWorktreeIdentity(left: WorktreeCatalogEntry, right: WorktreeCatalogEntry): boolean {
  return (
    left.workspaceId === right.workspaceId &&
    left.path === right.path &&
    left.kind === right.kind &&
    left.status === right.status &&
    left.branchName === right.branchName &&
    left.headSha === right.headSha
  );
}

function compareWorktreeEntries(left: WorktreeCatalogEntry, right: WorktreeCatalogEntry): number {
  if (left.kind !== right.kind) {
    return left.kind === "primary" ? -1 : 1;
  }
  if (left.pinned && !right.pinned) return -1;
  if (!left.pinned && right.pinned) return 1;
  if (left.updatedAt !== right.updatedAt) {
    return right.updatedAt.localeCompare(left.updatedAt);
  }
  return left.displayName.localeCompare(right.displayName);
}

function defaultWorktreeDisplayName(
  workspace: WorkspaceRef,
  path: string,
  kind: WorktreeCatalogEntry["kind"],
): string {
  if (kind === "primary") {
    return workspace.displayName?.trim() || basename(path) || path;
  }
  return basename(path) || path;
}

function normalizeBranchName(value: string): string | undefined {
  const branch = value.replace(/^refs\/heads\//, "").trim();
  return branch.length > 0 && branch !== "detached" ? branch : undefined;
}

async function runGit(args: readonly string[], timeout?: number): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    windowsHide: true,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
    timeout,
    killSignal: "SIGKILL",
  });
  return stdout;
}

function nowIso(): string {
  return new Date().toISOString();
}

async function canonicalPath(pathValue: string): Promise<string> {
  const resolved = resolve(pathValue);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}
