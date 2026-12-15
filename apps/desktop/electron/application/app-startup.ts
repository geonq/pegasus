import { stat } from "node:fs/promises";
import { sessionKey } from "@pi-gui/session-driver";
import type { SessionRef } from "@pi-gui/session-driver";
import type { RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import { type PiSdkDriver, startupTrace } from "@pi-gui/pi-sdk-driver";
import { composerImageSavedSkipMessage } from "../../contracts/composer-attachments";
import type { DesktopAppState, StartupDiagnostic } from "../../contracts/desktop-state";
import type { LegacyPersistedUiState } from "../persistence/app-store-persistence";
import type { UiStatePersistence } from "../persistence/ui-state-persistence";
import { readScheduledTasksFile } from "../scheduled-tasks/scheduled-task-store";
import type { WorkspaceOwner } from "../workspace/app-store-workspace";
import type { BackgroundTimers } from "./background-timers";
import type { RefreshStateOptions } from "./refresh-state-options";

/** What startup needs from the app store; the store owns all of it. */
export interface AppStartupHost {
  readonly driver: Pick<PiSdkDriver, "listWorkspaces" | "runtimeSupervisor" | "syncWorkspaces">;
  readonly runtimeByWorkspace: Map<string, RuntimeSnapshot>;
  readonly restoredSelectedSessionKeysAwaitingSelection: Set<string>;
  readonly workspaceOwner: Pick<WorkspaceOwner, "reconcileWorktrees">;
  readonly persistence: Pick<
    UiStatePersistence,
    | "blockPersistence"
    | "migrateLegacyPersistence"
    | "persistenceReadiness"
    | "readUiState"
    | "restorePersistedUiState"
    | "schedulePersistUiState"
    | "trackStartupRefresh"
    | "validatePersistedAttachments"
  >;
  readonly timers: Pick<
    BackgroundTimers,
    | "scheduleOrchestrationSupervision"
    | "scheduleScheduledTasks"
    | "scheduledTasksFilePath"
    | "scheduledTasksWritable"
  >;
  state(): DesktopAppState;
  setState(next: DesktopAppState): void;
  emit(): DesktopAppState;
  refreshState(options: RefreshStateOptions): Promise<DesktopAppState>;
  withError(error: unknown): Promise<DesktopAppState>;
  selectedSessionRef(): SessionRef | undefined;
  startSelectedSessionHydration(
    sessionRef: SessionRef | undefined,
    options?: { readonly markViewed?: boolean },
  ): void;
}

function traceStartupDuration(stage: string, startedAt: number): void {
  startupTrace(`${stage}: ${Math.round(performance.now() - startedAt)}ms`);
}

/** App startup: restores what was saved, syncs the workspaces, publishes the first state, starts the timers. */
export class AppStartup {
  private readonly initialWorkspacePaths: readonly string[];

  constructor(
    private readonly host: AppStartupHost,
    options: { readonly initialWorkspacePaths: readonly string[] },
  ) {
    this.initialWorkspacePaths = options.initialWorkspacePaths;
  }

  private get driver() {
    return this.host.driver;
  }
  private get runtimeByWorkspace() {
    return this.host.runtimeByWorkspace;
  }
  private get restoredSelectedSessionKeysAwaitingSelection() {
    return this.host.restoredSelectedSessionKeysAwaitingSelection;
  }
  private get workspaceOwner() {
    return this.host.workspaceOwner;
  }
  private get state() {
    return this.host.state();
  }
  private set state(next: DesktopAppState) {
    this.host.setState(next);
  }
  private set persistenceReadiness(next: UiStatePersistence["persistenceReadiness"]) {
    this.host.persistence.persistenceReadiness = next;
  }
  private get scheduledTasksFilePath() {
    return this.host.timers.scheduledTasksFilePath;
  }
  private set scheduledTasksWritable(next: boolean) {
    this.host.timers.scheduledTasksWritable = next;
  }
  private emit() {
    return this.host.emit();
  }
  private refreshState(options: RefreshStateOptions) {
    return this.host.refreshState(options);
  }
  private withError(error: unknown) {
    return this.host.withError(error);
  }
  private selectedSessionRef() {
    return this.host.selectedSessionRef();
  }
  private startSelectedSessionHydration(
    sessionRef: SessionRef | undefined,
    options?: { readonly markViewed?: boolean },
  ) {
    this.host.startSelectedSessionHydration(sessionRef, options);
  }
  private readUiState() {
    return this.host.persistence.readUiState();
  }
  private blockPersistence() {
    this.host.persistence.blockPersistence();
  }
  private restorePersistedUiState(persisted: LegacyPersistedUiState) {
    this.host.persistence.restorePersistedUiState(persisted);
  }
  private validatePersistedAttachments() {
    return this.host.persistence.validatePersistedAttachments();
  }
  private migrateLegacyPersistence(persisted: LegacyPersistedUiState) {
    return this.host.persistence.migrateLegacyPersistence(persisted);
  }
  private trackStartupRefresh(refresh: Promise<void>) {
    this.host.persistence.trackStartupRefresh(refresh);
  }
  private schedulePersistUiState() {
    this.host.persistence.schedulePersistUiState();
  }
  private scheduleOrchestrationSupervision() {
    this.host.timers.scheduleOrchestrationSupervision();
  }
  private scheduleScheduledTasks() {
    this.host.timers.scheduleScheduledTasks();
  }

  async initializeInternal(): Promise<void> {
    const startupDiagnostics: StartupDiagnostic[] = [];
    let persisted: LegacyPersistedUiState;
    const persistedReadStarted = performance.now();
    try {
      persisted = await this.readUiState();
      traceStartupDuration("persisted UI read", persistedReadStarted);
    } catch (error) {
      traceStartupDuration("persisted UI read", persistedReadStarted);
      const message = error instanceof Error ? error.message : String(error);
      console.error("[app-store] persisted UI state is invalid; startup stopped", error);
      this.blockPersistence();
      startupDiagnostics.push({
        scope: "application",
        message,
      });
      this.state = {
        ...this.state,
        startupDiagnostics,
        lastError: message,
        revision: this.state.revision + 1,
      };
      this.emit();
      return;
    }
    try {
      this.restorePersistedUiState(persisted);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[app-store] persisted UI state restoration failed; startup stopped", error);
      this.blockPersistence();
      startupDiagnostics.push({
        scope: "application",
        message: `Persisted UI state could not be fully restored: ${message}`,
      });
      this.state = {
        ...this.state,
        startupDiagnostics,
        lastError: message,
        revision: this.state.revision + 1,
      };
      this.emit();
      return;
    }
    const attachmentValidationStarted = performance.now();
    try {
      const skippedSavedAttachments = await this.validatePersistedAttachments();
      traceStartupDuration("persisted attachment validation", attachmentValidationStarted);
      if (skippedSavedAttachments > 0) {
        startupDiagnostics.push({
          scope: "application",
          message: composerImageSavedSkipMessage(skippedSavedAttachments),
        });
      }
    } catch (error) {
      traceStartupDuration("persisted attachment validation", attachmentValidationStarted);
      const message = error instanceof Error ? error.message : String(error);
      console.error("[app-store] saved attachment validation failed; startup stopped", error);
      this.blockPersistence();
      startupDiagnostics.push({
        scope: "application",
        message: `Saved attachments could not be validated: ${message}`,
      });
      this.state = {
        ...this.state,
        startupDiagnostics,
        lastError: message,
        revision: this.state.revision + 1,
      };
      this.emit();
      return;
    }
    const persistedMigrationStarted = performance.now();
    try {
      const skippedLegacyAttachments = await this.migrateLegacyPersistence(persisted);
      traceStartupDuration("persisted UI migration", persistedMigrationStarted);
      if (skippedLegacyAttachments > 0) {
        startupDiagnostics.push({
          scope: "application",
          message: composerImageSavedSkipMessage(skippedLegacyAttachments),
        });
      }
    } catch (error) {
      traceStartupDuration("persisted UI migration", persistedMigrationStarted);
      const message = error instanceof Error ? error.message : String(error);
      console.error("[app-store] legacy UI state migration failed; startup stopped", error);
      this.blockPersistence();
      startupDiagnostics.push({
        scope: "application",
        message: `Legacy UI state could not be fully migrated: ${message}`,
      });
      this.state = {
        ...this.state,
        startupDiagnostics,
        lastError: message,
        revision: this.state.revision + 1,
      };
      this.emit();
      return;
    }
    this.persistenceReadiness = "ready";
    // Rewrite state once after startup so an upgraded install's oversized ui-state.json is replaced
    // by the bounded, compact form without waiting for the first user action.
    this.schedulePersistUiState();

    try {
      const loadedTasks = await readScheduledTasksFile(this.scheduledTasksFilePath);
      this.state = {
        ...this.state,
        scheduledTasks: [...loadedTasks.tasks],
      };
      this.scheduledTasksWritable = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[app-store] scheduled-tasks.json is invalid; runner disabled", error);
      this.scheduledTasksWritable = false;
      this.state = { ...this.state, scheduledTasks: [] };
      startupDiagnostics.push({
        scope: "application",
        message: `Scheduled tasks could not be loaded: ${message}`,
      });
    }

    try {
      const initialWorkspacePaths = this.initialWorkspacePaths
        .map((path) => path.trim())
        .filter(Boolean);
      const knownWorkspaces = await this.driver.listWorkspaces();
      const workspacesToSync = new Map<string, string | undefined>();

      for (const workspacePath of initialWorkspacePaths) {
        workspacesToSync.set(workspacePath, undefined);
      }

      for (const ws of knownWorkspaces.workspaces) {
        workspacesToSync.set(ws.path, ws.displayName);
      }

      const workspaceSyncStarted = performance.now();
      const syncDiagnostics = await this.syncStartupWorkspaces(
        [...workspacesToSync.entries()].map(([path, displayName]) => ({ path, displayName })),
      );
      traceStartupDuration(
        `workspace sync (${workspacesToSync.size} workspaces)`,
        workspaceSyncStarted,
      );
      startupDiagnostics.push(
        ...syncDiagnostics.filter((diagnostic): diagnostic is StartupDiagnostic =>
          Boolean(diagnostic),
        ),
      );

      const initialRefreshStateStarted = performance.now();
      await this.refreshState({
        selectedWorkspaceId: persisted.selectedWorkspaceId,
        selectedSessionId: persisted.selectedSessionId,
        composerDraft: persisted.composerDraft,
        clearLastError: true,
        refreshWorktrees: false,
        hydrateSelectedSession: false,
        markSelectedSessionViewed: false,
      });
      traceStartupDuration("initial refreshState", initialRefreshStateStarted);
      const restoredSessionRef = this.selectedSessionRef();
      if (restoredSessionRef && persisted.selectedWorkspaceId && persisted.selectedSessionId) {
        this.restoredSelectedSessionKeysAwaitingSelection.add(sessionKey(restoredSessionRef));
      }
      this.startSelectedSessionHydration(restoredSessionRef, { markViewed: false });
      this.scheduleOrchestrationSupervision();
      this.scheduleScheduledTasks();
      this.publishStartupDiagnostics(startupDiagnostics);
      // CLI providers can finish their metadata probe after the first usable snapshot.
      const initialRuntime = this.runtimeByWorkspace.get(this.state.selectedWorkspaceId ?? "");
      if (
        initialRuntime?.providers.some(
          ({ id }) => id === "antigravity" || id.startsWith("claude-code-account-"),
        )
      ) {
        for (const delay of [5_000, 15_000]) {
          const timer = setTimeout(() => {
            const workspace = this.state.workspaces.find(
              ({ id }) => id === this.state.selectedWorkspaceId,
            );
            if (!workspace) return;
            const previous = this.runtimeByWorkspace.get(workspace.id);
            if (!previous) return;
            void this.driver.runtimeSupervisor
              .getRuntimeSnapshot({
                workspaceId: workspace.id,
                path: workspace.path,
                displayName: workspace.name,
              })
              .then(async (runtime) => {
                if (this.runtimeByWorkspace.get(workspace.id) !== previous) return;
                this.runtimeByWorkspace.set(workspace.id, runtime);
                await this.refreshState({
                  persistState: false,
                  hydrateSelectedSession: false,
                  markSelectedSessionViewed: false,
                });
              })
              .catch((error: unknown) =>
                console.warn("[app-store] CLI provider metadata refresh failed", error),
              );
          }, delay);
          timer.unref();
        }
      }
      this.trackStartupRefresh(
        new Promise<void>((resolve) => {
          setTimeout(() => {
            void this.refreshState({
              refreshWorktrees: true,
              hydrateSelectedSession: false,
              markSelectedSessionViewed: false,
            })
              .then(() => this.workspaceOwner.reconcileWorktrees())
              .catch((error: unknown) =>
                this.withError(error).catch((reportError: unknown) => {
                  console.error(
                    "[app-store] failed to publish startup worktree refresh error",
                    reportError,
                  );
                }),
              )
              .finally(resolve);
          }, 0);
        }),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[app-store] startup recovery failed", error);
      startupDiagnostics.push({
        scope: "application",
        message,
      });
      this.state = {
        ...this.state,
        startupDiagnostics,
        lastError: message,
        revision: this.state.revision + 1,
      };
      this.emit();
    }
  }

  private async syncStartupWorkspaces(
    workspaces: readonly { readonly path: string; readonly displayName?: string }[],
  ): Promise<StartupDiagnostic[]> {
    const checks = await Promise.all(
      workspaces.map(async (workspace) => {
        try {
          const workspaceStat = await stat(workspace.path);
          if (!workspaceStat.isDirectory()) throw new Error("Path is not a directory.");
          return { workspace };
        } catch (error) {
          return {
            workspace,
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
    const available = checks.flatMap((check) => (check.message ? [] : [check.workspace]));
    const failures = new Map<string, string>();
    try {
      const result = await this.driver.syncWorkspaces(available);
      for (const failure of result.failures) failures.set(failure.path, failure.message);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      for (const workspace of available) failures.set(workspace.path, message);
    }

    return checks.flatMap(({ workspace, message: statError }) => {
      const message = statError ?? failures.get(workspace.path);
      if (!message) return [];
      console.warn(
        `[app-store] workspace unavailable during startup: ${workspace.path}: ${message}`,
      );
      return [{ scope: "workspace" as const, workspacePath: workspace.path, message }];
    });
  }

  private publishStartupDiagnostics(diagnostics: readonly StartupDiagnostic[]): void {
    if (diagnostics.length === 0) {
      return;
    }
    this.state = {
      ...this.state,
      startupDiagnostics: [...diagnostics],
      revision: this.state.revision + 1,
    };
    this.emit();
  }
}
