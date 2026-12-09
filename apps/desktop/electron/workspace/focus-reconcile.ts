import { stat } from "node:fs/promises";
import { join } from "node:path";
import { sessionKey } from "@pi-gui/session-driver";
import type { SessionRef, WorkspaceRef } from "@pi-gui/session-driver";
import type { PiSdkDriver } from "@pi-gui/pi-sdk-driver";
import type { RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import type { DesktopAppState } from "../../contracts/desktop-state";
import type { RefreshStateOptions } from "../application/refresh-state-options";
import type { SessionStateMap } from "../conversation/session-state-map";
import { resolveAgentDir } from "../platform/agent-dir";

/** What focus reconcile needs from the app store; the store owns all of it. */
export interface FocusReconcileHost {
  readonly driver: Pick<
    PiSdkDriver,
    "reconcileWorkspace" | "getSessionFilePath" | "runtimeSupervisor"
  >;
  readonly runtimeByWorkspace: Map<string, RuntimeSnapshot>;
  readonly sessionState: Pick<SessionStateMap, "runningSinceBySession">;
  state(): Pick<DesktopAppState, "workspaces">;
  refreshState(options?: RefreshStateOptions): Promise<DesktopAppState>;
  selectedSessionRef(): SessionRef | undefined;
  reloadTranscriptFromDriver(sessionRef: SessionRef): Promise<void>;
  workspaceRefFromState(workspaceId: string): WorkspaceRef | undefined;
  invalidateSessionSchemaInfoForWorkspace(workspaceId: string): void;
}

/** On window focus, pick up what the pi CLI changed on disk: sessions, settings, the open transcript. */
export class FocusReconcile {
  constructor(private readonly host: FocusReconcileHost) {}

  private get driver() {
    return this.host.driver;
  }
  private get runtimeByWorkspace() {
    return this.host.runtimeByWorkspace;
  }
  private get sessionState() {
    return this.host.sessionState;
  }
  private get state() {
    return this.host.state();
  }
  private refreshState(options?: RefreshStateOptions) {
    return this.host.refreshState(options);
  }
  private selectedSessionRef() {
    return this.host.selectedSessionRef();
  }
  private reloadTranscriptFromDriver(sessionRef: SessionRef) {
    return this.host.reloadTranscriptFromDriver(sessionRef);
  }
  private workspaceRefFromState(workspaceId: string) {
    return this.host.workspaceRefFromState(workspaceId);
  }
  private invalidateSessionSchemaInfoForWorkspace(workspaceId: string) {
    this.host.invalidateSessionSchemaInfoForWorkspace(workspaceId);
  }

  /** Per-workspace serial queue so focus reconciles never overlap or race. */
  private readonly externalChangeQueues = new Map<string, Promise<void>>();
  /**
   * Last-seen `mtimeMs` per watched settings file (global + per-workspace). Focus
   * reconcile reloads runtime only when a file's mtime moved since the last check,
   * and the app records its own settings writes here so a self-write is never
   * mistaken for an external edit (which would clobber the just-applied selection).
   */
  private readonly settingsFileMtimes = new Map<string, number>();
  /**
   * Last-seen `{ mtimeMs, size }` of the selected session's JSONL, keyed by session
   * key. Focus reconcile republishes the viewed transcript only when the on-disk
   * file actually changed, so an unchanged session never re-triggers scroll restore.
   */
  private readonly selectedTranscriptFileStats = new Map<
    string,
    { readonly mtimeMs: number; readonly size: number }
  >();

  /* ── CLI ↔ GUI reconcile (startup / workspace switch / window focus) ─────── */

  /**
   * Reconcile the active workspace against pi's on-disk state when the window
   * gains focus (the Codex-style sync model — no live filesystem watcher). Runs
   * through a per-workspace serial queue so focus bursts never overlap or race.
   * A rejection is logged and swallowed so it can't wedge the queue.
   */
  reconcileWorkspaceOnFocus(workspaceId: string): void {
    this.enqueueWorkspaceReconcile(workspaceId, () => this.reconcileWorkspaceFromDisk(workspaceId));
  }

  private enqueueWorkspaceReconcile(workspaceId: string, work: () => Promise<void>): void {
    const previous = this.externalChangeQueues.get(workspaceId) ?? Promise.resolve();
    const next = previous.then(work).catch((error) => {
      console.error(`[app-store] workspace reconcile failed for ${workspaceId}`, error);
    });
    this.externalChangeQueues.set(workspaceId, next);
    void next
      .finally(() => {
        if (this.externalChangeQueues.get(workspaceId) === next) {
          this.externalChangeQueues.delete(workspaceId);
        }
      })
      .catch((error: unknown) => {
        console.error("[app-store] workspace reconcile cleanup failed", error);
      });
  }

  private async reconcileWorkspaceFromDisk(workspaceId: string): Promise<void> {
    // Re-scan the pi session dir into the catalog so a CLI-created session appears.
    // We deliberately do NOT call reloadOpenSessions here: reloadSession
    // resets a session's live extension UI (dropping pending dialogs, including
    // ones shared across windows). The catalog resync updates the session list,
    // and the selected session's transcript is refreshed non-destructively below.
    await this.driver.reconcileWorkspace(workspaceId);
    // An out-of-band file replacement can change the schema version, so drop
    // cached schema info for this workspace; it is re-read on the next publish.
    this.invalidateSessionSchemaInfoForWorkspace(workspaceId);

    // Pick up external settings edits without a restart, before the refreshState
    // below so a single emit carries the reloaded runtime.
    await this.reloadSettingsIfChangedOnFocus(workspaceId);

    await this.refreshState({ persistState: false });

    await this.reloadSelectedTranscriptIfChangedOnFocus(workspaceId);
  }

  /**
   * Stat the global and per-workspace settings files and reload the runtime only
   * when one changed since the last check. Cheap (a couple of stats per focus)
   * and reload-storm-free: the first check just seeds the baseline, and the app's
   * own settings writes update the baseline (see {@link recordSettingsSelfWrite})
   * so a self-write never triggers a refresh that would clobber the selection.
   */
  private async reloadSettingsIfChangedOnFocus(workspaceId: string): Promise<void> {
    const workspacePath = this.state.workspaces.find((entry) => entry.id === workspaceId)?.path;
    if (!workspacePath) {
      return;
    }
    const files = [resolveGlobalSettingsPath(), join(workspacePath, ".pi", "settings.json")];
    let changed = false;
    for (const file of files) {
      const mtimeMs = await statMtimeMs(file);
      if (mtimeMs === undefined) {
        continue;
      }
      const previous = this.settingsFileMtimes.get(file);
      if (previous !== undefined && previous !== mtimeMs) {
        changed = true;
      }
      this.settingsFileMtimes.set(file, mtimeMs);
    }
    if (!changed) {
      return;
    }
    const ws = this.workspaceRefFromState(workspaceId);
    if (ws) {
      this.runtimeByWorkspace.set(
        workspaceId,
        await this.driver.runtimeSupervisor.refreshRuntime(ws),
      );
    }
  }

  /**
   * Republish the viewed transcript only when its on-disk JSONL actually changed
   * (an external CLI append). Comparing mtime/size against the baseline recorded
   * when the transcript was last loaded means an unchanged session never
   * re-triggers scroll restore. A streaming session is skipped: its live events
   * already drive the transcript and the file churns continuously.
   */
  private async reloadSelectedTranscriptIfChangedOnFocus(workspaceId: string): Promise<void> {
    const selected = this.selectedSessionRef();
    if (
      !selected ||
      selected.workspaceId !== workspaceId ||
      this.sessionState.runningSinceBySession.has(sessionKey(selected))
    ) {
      return;
    }
    const previous = this.selectedTranscriptFileStats.get(sessionKey(selected));
    const current = await this.statSelectedTranscriptFile(selected);
    if (!current) {
      return;
    }
    if (previous && previous.mtimeMs === current.mtimeMs && previous.size === current.size) {
      return;
    }
    // reloadTranscriptFromDriver re-records the baseline, so a later unchanged
    // focus is a no-op.
    await this.reloadTranscriptFromDriver(selected);
  }

  private async statSelectedTranscriptFile(
    sessionRef: SessionRef,
  ): Promise<{ readonly mtimeMs: number; readonly size: number } | undefined> {
    let path: string | undefined;
    try {
      path = await this.driver.getSessionFilePath(sessionRef);
    } catch {
      path = undefined;
    }
    if (!path) {
      return undefined;
    }
    try {
      const stats = await stat(path);
      return { mtimeMs: stats.mtimeMs, size: stats.size };
    } catch {
      return undefined;
    }
  }

  async recordSelectedTranscriptFileStat(sessionRef: SessionRef): Promise<void> {
    const stats = await this.statSelectedTranscriptFile(sessionRef);
    const key = sessionKey(sessionRef);
    if (stats) {
      this.selectedTranscriptFileStats.set(key, stats);
    } else {
      this.selectedTranscriptFileStats.delete(key);
    }
  }

  /**
   * Record the current mtime of every tracked settings file after the app writes
   * settings itself, so the write is not mistaken for an external edit on the
   * next focus (which would refresh the runtime and resurrect models the user
   * just narrowed away).
   */
  async recordSettingsSelfWrite(): Promise<void> {
    for (const file of this.settingsFileMtimes.keys()) {
      const mtimeMs = await statMtimeMs(file);
      if (mtimeMs !== undefined) {
        this.settingsFileMtimes.set(file, mtimeMs);
      }
    }
  }

  async seedSettingsMtimeBaseline(workspacePath: string): Promise<void> {
    for (const file of [resolveGlobalSettingsPath(), join(workspacePath, ".pi", "settings.json")]) {
      if (this.settingsFileMtimes.has(file)) {
        continue;
      }
      const mtimeMs = await statMtimeMs(file);
      if (mtimeMs !== undefined) {
        this.settingsFileMtimes.set(file, mtimeMs);
      }
    }
  }
}

/** `mtimeMs` of a file, or undefined if it does not exist / cannot be stat'd. */
async function statMtimeMs(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * Path to pi's global settings file, mirroring the runtime's own resolution
 * (`getAgentDir()/settings.json`). We resolve it locally rather than importing
 * the runtime's helper because `@earendil-works/pi-coding-agent` is ESM-only and
 * cannot be `require`d from the CJS Electron main bundle; the app store passes no
 * custom `agentDir`, so the default resolution here matches the driver's.
 */
function resolveGlobalSettingsPath(): string {
  return join(resolveAgentDir(), "settings.json");
}
