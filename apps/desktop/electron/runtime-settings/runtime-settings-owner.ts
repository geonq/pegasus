import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import type { PiSdkDriver } from "@pi-gui/pi-sdk-driver";
import type { WorkspaceRef } from "@pi-gui/session-driver";
import type {
  RuntimeLoginCallbacks,
  RuntimeResourcePlacementInput,
  RuntimeSettingsSnapshot,
  RuntimeSnapshot,
} from "@pi-gui/session-driver/runtime-types";
import { GLOBAL_RUNTIME_WORKSPACE_ID } from "@pi-gui/session-driver/runtime-types";
import type { DesktopAppState } from "../../contracts/desktop-state";
import type {
  CustomProviderConfig,
  McpServerScope,
  McpServersSnapshot,
  NewMcpServerInput,
} from "../../contracts/ipc";
import type { RefreshStateOptions } from "../application/refresh-state-options";
import { resolveAgentDir } from "../platform/agent-dir";
import { signOutClaudeSlot } from "../usage/claude-slots";

/** What the runtime settings need from the app store; the store owns all of it. */
export interface RuntimeSettingsHost {
  readonly driver: Pick<PiSdkDriver, "runtimeSupervisor">;
  readonly runtimeByWorkspace: Map<string, RuntimeSnapshot>;
  readonly disabledBuiltinExtensions: Set<string>;
  state(): Pick<DesktopAppState, "workspaces" | "selectedWorkspaceId" | "modelSettingsScopeMode">;
  initialize(): Promise<void>;
  emit(): DesktopAppState;
  refreshState(options?: RefreshStateOptions): Promise<DesktopAppState>;
  withError(error: unknown): Promise<DesktopAppState>;
  withErrorHandling(fn: () => Promise<DesktopAppState>): Promise<DesktopAppState>;
  persistUiState(): Promise<void>;
  workspaceRefFromState(workspaceId: string): WorkspaceRef | undefined;
  recordSettingsSelfWrite(): Promise<void>;
  reloadOpenSessions(workspaceIds: readonly string[]): Promise<boolean>;
  refreshSessionCommandsForWorkspace(workspaceId: string): Promise<void>;
  resolveModelSettingsWorkspaceId(workspaceId: string): string;
}

/** Runtime, provider, skill, extension and MCP settings: pi's settings files and what reloads after a change. */
export class RuntimeSettingsOwner {
  constructor(private readonly host: RuntimeSettingsHost) {}

  private get driver() {
    return this.host.driver;
  }
  private get state() {
    return this.host.state();
  }
  private get runtimeByWorkspace() {
    return this.host.runtimeByWorkspace;
  }
  private get disabledBuiltinExtensions() {
    return this.host.disabledBuiltinExtensions;
  }
  private initialize() {
    return this.host.initialize();
  }
  private emit() {
    return this.host.emit();
  }
  private refreshState(options?: RefreshStateOptions) {
    return this.host.refreshState(options);
  }
  private withError(error: unknown) {
    return this.host.withError(error);
  }
  private withErrorHandling(fn: () => Promise<DesktopAppState>) {
    return this.host.withErrorHandling(fn);
  }
  private persistUiState() {
    return this.host.persistUiState();
  }
  private workspaceRefFromState(workspaceId: string) {
    return this.host.workspaceRefFromState(workspaceId);
  }
  private recordSettingsSelfWrite() {
    return this.host.recordSettingsSelfWrite();
  }
  private reloadOpenSessions(workspaceIds: readonly string[]) {
    return this.host.reloadOpenSessions(workspaceIds);
  }
  private refreshSessionCommandsForWorkspace(workspaceId: string) {
    return this.host.refreshSessionCommandsForWorkspace(workspaceId);
  }
  private resolveModelSettingsWorkspaceId(workspaceId: string) {
    return this.host.resolveModelSettingsWorkspaceId(workspaceId);
  }

  /** Projects a skill or extension can be placed in: each root folder, not its worktrees. */
  private placementWorkspaces(): WorkspaceRef[] {
    return this.state.workspaces
      .filter((workspace) => workspace.kind === "primary")
      .map((workspace) => ({
        workspaceId: workspace.id,
        path: workspace.path,
        displayName: workspace.name,
      }));
  }

  async loadGlobalRuntime(refresh = false): Promise<void> {
    this.runtimeByWorkspace.set(
      GLOBAL_RUNTIME_WORKSPACE_ID,
      await this.driver.runtimeSupervisor.getGlobalRuntimeSnapshot(
        this.placementWorkspaces(),
        refresh,
      ),
    );
  }

  /** A global change reaches every project: reload all runtimes and open threads. */
  private async applyGlobalResourceChange(
    change: () => Promise<unknown>,
  ): Promise<DesktopAppState> {
    await this.initialize();
    return this.withErrorHandling(async () => {
      await change();
      await this.recordSettingsSelfWrite();
      await this.refreshRuntimeForAllWorkspaces(GLOBAL_RUNTIME_WORKSPACE_ID);
      const reloaded = await this.reloadOpenSessions(
        this.state.workspaces.map((workspace) => workspace.id),
      );
      await this.refreshSessionCommandsForAllWorkspaces();
      const state = await this.refreshState({ clearLastError: true });
      return reloaded
        ? state
        : this.withError(
            "Some open threads could not reload; they pick up the change when reopened.",
          );
    });
  }

  /** Load a global skill or extension everywhere, or only in the chosen projects. */
  async setResourcePlacement(
    kind: "skill" | "extension",
    path: string,
    placement: RuntimeResourcePlacementInput,
  ): Promise<DesktopAppState> {
    const known = this.runtimeByWorkspace
      .get(GLOBAL_RUNTIME_WORKSPACE_ID)
      ?.placements?.some((entry) => entry.kind === kind && entry.path === path);
    if (!known) return this.withError(`Unknown global ${kind}: ${path}`);
    const workspaces = this.placementWorkspaces();
    const ids = new Set(workspaces.map((workspace) => workspace.workspaceId));
    if (placement.workspaceIds.some((id) => !ids.has(id))) {
      return this.withError("Choose projects from the list.");
    }
    return this.applyGlobalResourceChange(() =>
      this.driver.runtimeSupervisor.setResourcePlacement(kind, path, placement, workspaces),
    );
  }

  /** Turn a global skill or extension on or off for one project only. */
  async setProjectResourceEnabled(
    workspaceId: string,
    kind: "skill" | "extension",
    path: string,
    enabled: boolean,
  ): Promise<DesktopAppState> {
    const known = this.runtimeByWorkspace
      .get(GLOBAL_RUNTIME_WORKSPACE_ID)
      ?.placements?.some((entry) => entry.kind === kind && entry.path === path);
    if (!known) return this.withError(`Unknown global ${kind}: ${path}`);
    return this.withRuntimeUpdate(
      workspaceId,
      async (ws) => {
        const snapshot = await this.driver.runtimeSupervisor.setProjectResourceEnabled(
          ws,
          kind,
          path,
          enabled,
        );
        await this.loadGlobalRuntime();
        return snapshot;
      },
      { reloadSessions: true },
    );
  }

  async refreshRuntime(workspaceId?: string): Promise<DesktopAppState> {
    await this.initialize();
    if (workspaceId === GLOBAL_RUNTIME_WORKSPACE_ID) {
      return this.applyGlobalResourceChange(async () => undefined);
    }
    const resolvedWorkspaceId = workspaceId || this.state.selectedWorkspaceId;
    const ws = this.workspaceRefFromState(resolvedWorkspaceId);
    if (!ws) {
      return this.emit();
    }

    return this.withErrorHandling(async () => {
      const snapshot = await this.driver.runtimeSupervisor.refreshRuntime(ws);
      this.runtimeByWorkspace.set(ws.workspaceId, snapshot);
      const reloaded = await this.reloadOpenSessions([ws.workspaceId]);
      await this.refreshSessionCommandsForWorkspace(ws.workspaceId);
      const state = await this.refreshState({ clearLastError: true });
      return reloaded
        ? state
        : this.withError(
            "Some open threads could not reload; they pick up the change when reopened.",
          );
    });
  }

  async setDefaultModel(
    workspaceId: string,
    provider: string,
    modelId: string,
  ): Promise<DesktopAppState> {
    const targetWorkspaceId = this.resolveModelSettingsWorkspaceId(workspaceId);
    if (this.state.modelSettingsScopeMode !== "per-repo") {
      return this.withRuntimeUpdate(targetWorkspaceId, (ws) =>
        this.driver.runtimeSupervisor.setDefaultModel(ws, { provider, modelId }),
      );
    }
    await this.initialize();
    const ws = this.workspaceRefFromState(targetWorkspaceId);
    if (!ws) {
      return this.withError(`Unknown workspace: ${targetWorkspaceId}`);
    }
    return this.withErrorHandling(async () => {
      const snapshot = await this.driver.runtimeSupervisor.setProjectDefaultModel(ws, {
        provider,
        modelId,
      });
      await this.recordSettingsSelfWrite();
      this.runtimeByWorkspace.set(ws.workspaceId, snapshot);
      return this.refreshState({ clearLastError: true });
    });
  }

  async setDefaultThinkingLevel(
    workspaceId: string,
    thinkingLevel: RuntimeSettingsSnapshot["defaultThinkingLevel"],
  ): Promise<DesktopAppState> {
    const targetWorkspaceId = this.resolveModelSettingsWorkspaceId(workspaceId);
    if (this.state.modelSettingsScopeMode !== "per-repo") {
      return this.withRuntimeUpdate(targetWorkspaceId, (ws) =>
        this.driver.runtimeSupervisor.setDefaultThinkingLevel(ws, thinkingLevel),
      );
    }
    await this.initialize();
    const ws = this.workspaceRefFromState(targetWorkspaceId);
    if (!ws) {
      return this.withError(`Unknown workspace: ${targetWorkspaceId}`);
    }
    return this.withErrorHandling(async () => {
      const snapshot = await this.driver.runtimeSupervisor.setProjectDefaultThinkingLevel(
        ws,
        thinkingLevel,
      );
      await this.recordSettingsSelfWrite();
      this.runtimeByWorkspace.set(ws.workspaceId, snapshot);
      return this.refreshState({ clearLastError: true });
    });
  }

  async loginProvider(
    workspaceId: string,
    providerId: string,
    callbacks: RuntimeLoginCallbacks,
  ): Promise<DesktopAppState> {
    await this.initialize();
    const targetWorkspaceId = this.resolveModelSettingsWorkspaceId(workspaceId);
    const ws = this.workspaceRefFromState(workspaceId);
    if (!ws) {
      return this.withError(`Unknown workspace: ${workspaceId}`);
    }

    return this.withErrorHandling(async () => {
      const snapshot = await this.driver.runtimeSupervisor.login(ws, providerId, callbacks);
      this.runtimeByWorkspace.set(workspaceId, snapshot);
      await this.autoEnableModelsForConnectedProvider(targetWorkspaceId, providerId, snapshot);
      await this.refreshSessionCommandsForWorkspace(workspaceId);
      return this.refreshState({ clearLastError: true });
    });
  }

  async logoutProvider(workspaceId: string, providerId: string): Promise<DesktopAppState> {
    // A Claude account is usable through its CLI slot, so signing out must clear that slot too.
    await signOutClaudeSlot(join(dirname(resolveAgentDir()), "claude"), providerId);
    return this.withRuntimeUpdate(workspaceId, (ws) =>
      this.driver.runtimeSupervisor.logout(ws, providerId),
    );
  }

  async setProviderApiKey(
    workspaceId: string,
    providerId: string,
    apiKey: string,
  ): Promise<DesktopAppState> {
    return this.withRuntimeUpdate(workspaceId, (ws) =>
      this.driver.runtimeSupervisor.setProviderApiKey(ws, providerId, apiKey),
    );
  }

  async listCustomProviders(): Promise<readonly CustomProviderConfig[]> {
    await this.initialize();
    const entries = await this.driver.runtimeSupervisor.listCustomProviders();
    return entries.map((entry) => ({
      providerId: entry.providerId,
      baseUrl: entry.baseUrl,
      ...(entry.apiKey !== undefined ? { apiKey: entry.apiKey } : {}),
      models: entry.models.map((model) => ({
        id: model.id,
        ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
      })),
    }));
  }

  async setCustomProvider(
    workspaceId: string,
    config: CustomProviderConfig,
  ): Promise<DesktopAppState> {
    return this.withRuntimeUpdate(
      workspaceId,
      (ws) =>
        this.driver.runtimeSupervisor.setCustomProvider(ws, {
          providerId: config.providerId,
          baseUrl: config.baseUrl,
          ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
          models: config.models.map((model) => ({
            id: model.id,
            ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
          })),
        }),
      { refreshAllWorkspaces: true },
    );
  }

  async deleteCustomProvider(workspaceId: string, providerId: string): Promise<DesktopAppState> {
    return this.withRuntimeUpdate(
      workspaceId,
      (ws) => this.driver.runtimeSupervisor.deleteCustomProvider(ws, providerId),
      { refreshAllWorkspaces: true },
    );
  }

  async setEnableSkillCommands(workspaceId: string, enabled: boolean): Promise<DesktopAppState> {
    return this.withRuntimeUpdate(
      workspaceId,
      (ws) => this.driver.runtimeSupervisor.setEnableSkillCommands(ws, enabled),
      { reloadSessions: true },
    );
  }

  async setScopedModelPatterns(
    workspaceId: string,
    patterns: readonly string[],
  ): Promise<DesktopAppState> {
    const targetWorkspaceId = this.resolveModelSettingsWorkspaceId(workspaceId);
    if (this.state.modelSettingsScopeMode !== "per-repo") {
      return this.withRuntimeUpdate(targetWorkspaceId, (ws) =>
        this.driver.runtimeSupervisor.setScopedModelPatterns(ws, patterns),
      );
    }
    await this.initialize();
    const ws = this.workspaceRefFromState(targetWorkspaceId);
    if (!ws) {
      return this.withError(`Unknown workspace: ${targetWorkspaceId}`);
    }
    return this.withErrorHandling(async () => {
      const snapshot = await this.driver.runtimeSupervisor.setProjectScopedModelPatterns(
        ws,
        patterns,
      );
      await this.recordSettingsSelfWrite();
      this.runtimeByWorkspace.set(ws.workspaceId, snapshot);
      return this.refreshState({ clearLastError: true });
    });
  }

  private async autoEnableModelsForConnectedProvider(
    workspaceId: string,
    providerId: string,
    snapshot: RuntimeSnapshot,
  ): Promise<void> {
    const providerModelPatterns = [
      ...new Set(
        snapshot.models
          .filter((model) => model.available && model.providerId === providerId)
          .map((model) => `${model.providerId}/${model.modelId}`),
      ),
    ];
    if (providerModelPatterns.length === 0) {
      return;
    }

    const currentPatterns = snapshot.settings.enabledModelPatterns;
    if (currentPatterns.length === 0) {
      return;
    }

    const nextPatterns = mergeEnabledModelPatterns(currentPatterns, providerModelPatterns);
    if (nextPatterns.length === currentPatterns.length) {
      return;
    }

    if (this.state.modelSettingsScopeMode !== "per-repo") {
      const ownerWorkspace = this.workspaceRefFromState(workspaceId);
      if (!ownerWorkspace) {
        return;
      }
      const updatedSnapshot = await this.driver.runtimeSupervisor.setScopedModelPatterns(
        ownerWorkspace,
        nextPatterns,
      );
      this.runtimeByWorkspace.set(workspaceId, updatedSnapshot);
      return;
    }

    const ownerWorkspace = this.workspaceRefFromState(workspaceId);
    if (!ownerWorkspace) {
      return;
    }
    const updatedSnapshot = await this.driver.runtimeSupervisor.setProjectScopedModelPatterns(
      ownerWorkspace,
      nextPatterns,
    );
    this.runtimeByWorkspace.set(workspaceId, updatedSnapshot);
  }

  async setSkillEnabled(
    workspaceId: string,
    filePath: string,
    enabled: boolean,
  ): Promise<DesktopAppState> {
    if (workspaceId === GLOBAL_RUNTIME_WORKSPACE_ID) {
      const ws = this.driver.runtimeSupervisor.globalWorkspace();
      return this.applyGlobalResourceChange(() =>
        this.driver.runtimeSupervisor.setSkillEnabled(ws, filePath, enabled),
      );
    }
    return this.withRuntimeUpdate(
      workspaceId,
      (ws) => this.driver.runtimeSupervisor.setSkillEnabled(ws, filePath, enabled),
      { reloadSessions: true },
    );
  }

  async setExtensionEnabled(
    workspaceId: string,
    filePath: string,
    enabled: boolean,
  ): Promise<DesktopAppState> {
    const builtinName = this.driver.runtimeSupervisor.builtinExtensionName(filePath);
    if (builtinName) {
      return this.setBuiltinExtensionEnabled(workspaceId, builtinName, enabled);
    }
    if (workspaceId === GLOBAL_RUNTIME_WORKSPACE_ID) {
      const ws = this.driver.runtimeSupervisor.globalWorkspace();
      return this.applyGlobalResourceChange(() =>
        this.driver.runtimeSupervisor.setExtensionEnabled(ws, filePath, enabled),
      );
    }
    // pi's own add-ons (`builtin:mcp` …) are switched in pi's global settings, so every
    // workspace's runtime and threads pick the change up.
    const global = filePath.startsWith("builtin:");
    return this.withRuntimeUpdate(
      workspaceId,
      (ws) => this.driver.runtimeSupervisor.setExtensionEnabled(ws, filePath, enabled),
      { reloadSessions: true, refreshAllWorkspaces: global },
    );
  }

  /** pi-gui owns built-in extensions, so their switch is app-wide rather than in pi's settings. */
  private async setBuiltinExtensionEnabled(
    workspaceId: string,
    name: string,
    enabled: boolean,
  ): Promise<DesktopAppState> {
    await this.initialize();
    const ws =
      workspaceId === GLOBAL_RUNTIME_WORKSPACE_ID
        ? this.driver.runtimeSupervisor.globalWorkspace()
        : this.workspaceRefFromState(workspaceId);
    if (!ws) {
      return this.withError(`Unknown workspace: ${workspaceId}`);
    }
    const wasDisabled = this.disabledBuiltinExtensions.has(name);
    const setDisabled = (disabled: boolean) =>
      disabled
        ? this.disabledBuiltinExtensions.add(name)
        : this.disabledBuiltinExtensions.delete(name);
    setDisabled(!enabled);
    try {
      await this.persistUiState();
    } catch (error) {
      // New sessions read the set directly, so an unsaved change must not stay in effect.
      setDisabled(wasDisabled);
      return this.withError(error);
    }

    return this.withErrorHandling(async () => {
      const snapshot = await this.driver.runtimeSupervisor.refreshRuntime(ws);
      await this.refreshRuntimeForAllWorkspaces(workspaceId, snapshot);
      const reloaded = await this.reloadOpenSessions(
        this.state.workspaces.map((workspace) => workspace.id),
      );
      await this.refreshSessionCommandsForAllWorkspaces();
      const state = await this.refreshState({ clearLastError: true });
      return reloaded
        ? state
        : this.withError(
            "Some open threads could not reload; they pick up the pi-gui tools change when reopened.",
          );
    });
  }

  /* ── MCP servers (pi's mcp.json) and code mode ─────────── */

  async listMcpServers(workspaceId: string): Promise<McpServersSnapshot> {
    await this.initialize();
    const ws = this.workspaceRefFromState(workspaceId);
    if (!ws) {
      throw new Error(`Unknown workspace: ${workspaceId}`);
    }
    const listing = this.driver.runtimeSupervisor.listMcpServers(ws);
    return {
      globalConfigPath: withHomeAsTilde(listing.globalConfigPath),
      servers: listing.servers.map((server) => ({ ...server })),
      errors: [...listing.errors],
      codemodeAlwaysOn: await this.driver.runtimeSupervisor.getCodemodeAlwaysOn(ws),
    };
  }

  async addMcpServer(workspaceId: string, server: NewMcpServerInput): Promise<DesktopAppState> {
    // The global file reaches every folder, so a clash with any folder's project file counts.
    return this.withMcpConfigChange(workspaceId, "global", (ws) =>
      this.driver.runtimeSupervisor.addMcpServer(
        ws,
        server,
        this.state.workspaces.flatMap((workspace) => {
          const ref = this.workspaceRefFromState(workspace.id);
          return ref && ref.workspaceId !== ws.workspaceId ? [ref] : [];
        }),
      ),
    );
  }

  async removeMcpServer(workspaceId: string, name: string): Promise<DesktopAppState> {
    return this.withMcpConfigChange(workspaceId, "global", () =>
      this.driver.runtimeSupervisor.removeMcpServer(name),
    );
  }

  async setMcpServerEnabled(
    workspaceId: string,
    scope: McpServerScope,
    name: string,
    enabled: boolean,
  ): Promise<DesktopAppState> {
    return this.withMcpConfigChange(workspaceId, scope, (ws) =>
      this.driver.runtimeSupervisor.setMcpServerEnabled(ws, scope, name, enabled),
    );
  }

  /**
   * Writes `+codemode` in pi's `defaultTools`. Switching it on also reloads open threads in every
   * workspace, since pi's reload turns on newly added default tools; switching it off reaches new
   * threads only.
   */
  async setCodemodeAlwaysOn(workspaceId: string, alwaysOn: boolean): Promise<DesktopAppState> {
    await this.initialize();
    const ws = this.workspaceRefFromState(workspaceId);
    if (!ws) {
      return this.withError(`Unknown workspace: ${workspaceId}`);
    }
    return this.withErrorHandling(async () => {
      await this.driver.runtimeSupervisor.setCodemodeAlwaysOn(ws, alwaysOn);
      await this.recordSettingsSelfWrite();
      // pi's reload turns on tools newly added to defaultTools but leaves removed ones on, so
      // only switching on reaches open threads (a thread mid-turn picks it up when it ends).
      const reloaded = alwaysOn
        ? await this.reloadOpenSessions(this.state.workspaces.map((workspace) => workspace.id))
        : true;
      const state = await this.refreshState({ clearLastError: true });
      return reloaded
        ? state
        : this.withError("Some open threads could not reload; they get code mode when reopened.");
    });
  }

  /**
   * pi reads mcp.json when a thread starts, so open threads reload to pick up a change
   * (restarting their MCP servers): every workspace's for the global file, else only the
   * workspace whose `.pi/mcp.json` changed. Threads mid-turn reload when the turn ends.
   */
  private async withMcpConfigChange(
    workspaceId: string,
    scope: McpServerScope,
    change: (ws: WorkspaceRef) => void | Promise<void>,
  ): Promise<DesktopAppState> {
    await this.initialize();
    const ws = this.workspaceRefFromState(workspaceId);
    if (!ws) {
      return this.withError(`Unknown workspace: ${workspaceId}`);
    }
    return this.withErrorHandling(async () => {
      await change(ws);
      const workspaceIds =
        scope === "global" ? this.state.workspaces.map((workspace) => workspace.id) : [workspaceId];
      const reloaded = await this.reloadOpenSessions(workspaceIds);
      await Promise.all(workspaceIds.map((id) => this.refreshSessionCommandsForWorkspace(id)));
      const state = await this.refreshState({ clearLastError: true });
      return reloaded
        ? state
        : this.withError(
            "Some open threads could not reload; they pick up the MCP change when reopened.",
          );
    });
  }

  private async withRuntimeUpdate(
    workspaceId: string,
    action: (ws: WorkspaceRef) => Promise<RuntimeSnapshot>,
    options?: {
      readonly reloadSessions?: boolean;
      readonly refreshAllWorkspaces?: boolean;
    },
  ): Promise<DesktopAppState> {
    await this.initialize();
    const ws = this.workspaceRefFromState(workspaceId);
    if (!ws) {
      return this.withError(`Unknown workspace: ${workspaceId}`);
    }

    return this.withErrorHandling(async () => {
      const snapshot = await action(ws);
      // The action just flushed settings files that focus reconcile watches by mtime; record the
      // new mtimes so this self-write is not mistaken for an external edit on the next focus.
      await this.recordSettingsSelfWrite();
      if (options?.refreshAllWorkspaces) {
        await this.refreshRuntimeForAllWorkspaces(workspaceId, snapshot);
      } else {
        this.runtimeByWorkspace.set(workspaceId, snapshot);
      }
      const reloaded = options?.reloadSessions
        ? await this.reloadOpenSessions(
            options.refreshAllWorkspaces
              ? this.state.workspaces.map((workspace) => workspace.id)
              : [workspaceId],
          )
        : true;
      if (options?.refreshAllWorkspaces) {
        await this.refreshSessionCommandsForAllWorkspaces();
      } else {
        await this.refreshSessionCommandsForWorkspace(workspaceId);
      }
      const state = await this.refreshState({ clearLastError: true });
      return reloaded
        ? state
        : this.withError(
            "Some open threads could not reload; they pick up the change when reopened.",
          );
    });
  }

  private async refreshRuntimeForAllWorkspaces(
    updatedWorkspaceId: string,
    updatedSnapshot?: RuntimeSnapshot,
  ): Promise<void> {
    if (updatedSnapshot && updatedWorkspaceId !== GLOBAL_RUNTIME_WORKSPACE_ID) {
      this.runtimeByWorkspace.set(updatedWorkspaceId, updatedSnapshot);
    }
    const workspacesToRefresh = this.state.workspaces.filter(
      (workspace) => workspace.id !== updatedWorkspaceId,
    );
    const snapshots = await Promise.allSettled(
      workspacesToRefresh.map(async (workspace) => {
        const runtime = await this.driver.runtimeSupervisor.refreshRuntime({
          workspaceId: workspace.id,
          path: workspace.path,
          displayName: workspace.name,
        });
        return [workspace, runtime] as const;
      }),
    );
    snapshots.forEach((result, index) => {
      const workspace = workspacesToRefresh[index];
      if (result.status === "fulfilled") {
        this.runtimeByWorkspace.set(result.value[0].id, result.value[1]);
        return;
      }
      console.warn(
        `[pi-gui] Failed to refresh runtime for ${workspace?.path ?? "unknown workspace"} after custom provider update: ${
          result.reason instanceof Error ? result.reason.message : String(result.reason)
        }`,
      );
    });
    // The Global page shows where things load, so it rereads after any global change.
    if (
      updatedWorkspaceId === GLOBAL_RUNTIME_WORKSPACE_ID ||
      this.runtimeByWorkspace.has(GLOBAL_RUNTIME_WORKSPACE_ID)
    ) {
      await this.loadGlobalRuntime(true);
    }
  }

  private async refreshSessionCommandsForAllWorkspaces(): Promise<void> {
    const results = await Promise.allSettled(
      this.state.workspaces.map((workspace) =>
        this.refreshSessionCommandsForWorkspace(workspace.id),
      ),
    );
    results.forEach((result, index) => {
      if (result.status === "fulfilled") {
        return;
      }
      const workspace = this.state.workspaces[index];
      console.warn(
        `[pi-gui] Failed to refresh session commands for ${workspace?.path ?? "unknown workspace"} after custom provider update: ${
          result.reason instanceof Error ? result.reason.message : String(result.reason)
        }`,
      );
    });
  }
}

/** Shows a path under the home directory as `~/…`, the way pi's docs and terminal name it. */
function withHomeAsTilde(path: string): string {
  const home = homedir();
  return path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

function mergeEnabledModelPatterns(
  existingPatterns: readonly string[],
  providerPatterns: readonly string[],
): readonly string[] {
  const merged = [...existingPatterns];
  const seen = new Set(existingPatterns);
  for (const pattern of providerPatterns) {
    if (seen.has(pattern)) {
      continue;
    }
    seen.add(pattern);
    merged.push(pattern);
  }
  return merged;
}
