import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PiSdkDriver } from "@pi-gui/pi-sdk-driver";
import type { CreateSessionOptions, WorkspaceRef } from "@pi-gui/session-driver";
import type {
  ModelSettingsSnapshot,
  RuntimeSettingsSnapshot,
  RuntimeSnapshot,
} from "@pi-gui/session-driver/runtime-types";
import type { DesktopAppState } from "../../contracts/desktop-state";
import { resolveRepoWorkspaceId } from "../../contracts/workspace-roots";
import { mapToRecord } from "../application/app-store-utils";

/** What the model-settings scope reads from the app store. */
export interface ModelSettingsHost {
  readonly driver: Pick<PiSdkDriver, "runtimeSupervisor">;
  readonly runtimeByWorkspace: Map<string, RuntimeSnapshot>;
  state(): Pick<DesktopAppState, "workspaces" | "modelSettingsScopeMode" | "globalModelSettings">;
  workspaceRefFromState(workspaceId: string): WorkspaceRef | undefined;
}

/** App-global versus per-repo model settings: which workspace owns them and what each runtime shows. */
export class ModelSettingsScope {
  constructor(private readonly host: ModelSettingsHost) {}

  private get driver() {
    return this.host.driver;
  }
  private get state() {
    return this.host.state();
  }
  private get runtimeByWorkspace() {
    return this.host.runtimeByWorkspace;
  }
  private workspaceRefFromState(workspaceId: string) {
    return this.host.workspaceRefFromState(workspaceId);
  }

  resolveModelSettingsWorkspaceId(workspaceId: string): string {
    if (this.state.modelSettingsScopeMode !== "per-repo") {
      return workspaceId;
    }
    return resolveRepoWorkspaceId(this.state.workspaces, workspaceId) ?? workspaceId;
  }

  async loadLiveGlobalModelSettings(
    workspaces: readonly { workspaceId: string; path: string; displayName: string }[],
    preferredWorkspaceId?: string,
  ): Promise<ModelSettingsSnapshot> {
    const fallbackWorkspace =
      (preferredWorkspaceId
        ? workspaces.find((entry) => entry.workspaceId === preferredWorkspaceId)
        : undefined) ?? workspaces[0];
    if (!fallbackWorkspace) {
      return this.state.globalModelSettings;
    }
    return this.driver.runtimeSupervisor.getGlobalModelSettings({
      workspaceId: fallbackWorkspace.workspaceId,
      path: fallbackWorkspace.path,
      displayName: fallbackWorkspace.displayName,
    });
  }

  async buildCreateSessionOptions(workspaceId: string): Promise<CreateSessionOptions | undefined> {
    const effectiveSettings =
      this.state.modelSettingsScopeMode === "per-repo"
        ? await this.loadEffectiveModelSettingsForWorkspace(workspaceId)
        : this.state.globalModelSettings;
    if (
      !effectiveSettings ||
      (this.state.modelSettingsScopeMode !== "per-repo" &&
        !effectiveSettings.defaultProvider &&
        !effectiveSettings.defaultModelId &&
        !effectiveSettings.defaultThinkingLevel)
    ) {
      return undefined;
    }
    return {
      ...(effectiveSettings.defaultProvider && effectiveSettings.defaultModelId
        ? {
            initialModel: {
              provider: effectiveSettings.defaultProvider,
              modelId: effectiveSettings.defaultModelId,
            },
          }
        : {}),
      ...(effectiveSettings.defaultThinkingLevel
        ? { initialThinkingLevel: effectiveSettings.defaultThinkingLevel }
        : {}),
    };
  }

  private serializeRuntimeState(): Record<string, RuntimeSnapshot> {
    return mapToRecord(this.runtimeByWorkspace);
  }

  async serializeRuntimeStateForCurrentWorkspaces(): Promise<Record<string, RuntimeSnapshot>> {
    const runtimeByWorkspace = this.serializeRuntimeState();
    if (this.state.modelSettingsScopeMode !== "per-repo") {
      return runtimeByWorkspace;
    }

    const workspaceRefs = this.state.workspaces.map((workspace) => ({
      workspaceId: workspace.id,
      path: workspace.path,
      displayName: workspace.name,
    }));
    const scopedModelSettingsByWorkspace = await this.loadScopedModelSettingsByWorkspace(
      this.state.workspaces,
      workspaceRefs,
      this.state.globalModelSettings,
    );
    return this.serializeEffectiveRuntimeState(
      this.state.workspaces,
      scopedModelSettingsByWorkspace,
    );
  }

  async loadScopedModelSettingsByWorkspace(
    workspaces: DesktopAppState["workspaces"],
    workspaceRefs: readonly { workspaceId: string; path: string; displayName: string }[],
    globalModelSettings: ModelSettingsSnapshot,
  ): Promise<Record<string, ModelSettingsSnapshot>> {
    const uniqueOwnerIds = [
      ...new Set(
        workspaces.map(
          (workspace) => resolveRepoWorkspaceId(workspaces, workspace.id) ?? workspace.id,
        ),
      ),
    ];
    const refsByWorkspaceId = new Map(
      workspaceRefs.map((workspace) => [workspace.workspaceId, workspace] as const),
    );
    const ownerSettings = await Promise.all(
      uniqueOwnerIds.map(async (workspaceId) => {
        const workspace = refsByWorkspaceId.get(workspaceId);
        if (!workspace) {
          return undefined;
        }
        return [
          workspaceId,
          mergeModelSettingsSnapshot(
            globalModelSettings,
            await readProjectModelSettingsFile(workspace.path),
          ),
        ] as const;
      }),
    );

    return Object.fromEntries(
      ownerSettings.filter((entry): entry is readonly [string, ModelSettingsSnapshot] =>
        Boolean(entry),
      ),
    );
  }

  serializeEffectiveRuntimeState(
    workspaces: DesktopAppState["workspaces"],
    scopedModelSettingsByWorkspace?: Record<string, ModelSettingsSnapshot>,
  ): Record<string, RuntimeSnapshot> {
    const runtimeByWorkspace = this.serializeRuntimeState();
    if (this.state.modelSettingsScopeMode !== "per-repo") {
      return runtimeByWorkspace;
    }

    for (const workspace of workspaces) {
      const ownerWorkspaceId = resolveRepoWorkspaceId(workspaces, workspace.id);
      const workspaceRuntime = runtimeByWorkspace[workspace.id];
      const modelSettings = ownerWorkspaceId
        ? scopedModelSettingsByWorkspace?.[ownerWorkspaceId]
        : undefined;
      if (!workspaceRuntime || !modelSettings) {
        continue;
      }
      runtimeByWorkspace[workspace.id] = applyModelSettingsSnapshot(
        workspaceRuntime,
        modelSettings,
      );
    }

    return runtimeByWorkspace;
  }

  private async loadEffectiveModelSettingsForWorkspace(
    workspaceId: string,
  ): Promise<ModelSettingsSnapshot | undefined> {
    const ownerWorkspaceId = this.resolveModelSettingsWorkspaceId(workspaceId);
    const ownerWorkspace = this.workspaceRefFromState(ownerWorkspaceId);
    if (!ownerWorkspace) {
      return undefined;
    }
    const globalModelSettings =
      this.state.modelSettingsScopeMode === "per-repo" &&
      hasStoredModelSettings(this.state.globalModelSettings)
        ? this.state.globalModelSettings
        : await this.loadLiveGlobalModelSettings(
            this.state.workspaces.map((workspace) => ({
              workspaceId: workspace.id,
              path: workspace.path,
              displayName: workspace.name,
            })),
            ownerWorkspaceId,
          );
    return mergeModelSettingsSnapshot(
      globalModelSettings,
      await readProjectModelSettingsFile(ownerWorkspace.path),
    );
  }

  async restoreGlobalModelSettings(
    settings: ModelSettingsSnapshot,
    workspaces?: readonly { workspaceId: string; path: string; displayName: string }[],
    preferredWorkspaceId?: string,
  ): Promise<void> {
    if (!hasStoredModelSettings(settings)) {
      return;
    }
    const workspaceRefs =
      workspaces ??
      this.state.workspaces.map((workspace) => ({
        workspaceId: workspace.id,
        path: workspace.path,
        displayName: workspace.name,
      }));
    const fallbackWorkspace =
      (preferredWorkspaceId
        ? workspaceRefs.find((entry) => entry.workspaceId === preferredWorkspaceId)
        : undefined) ?? workspaceRefs[0];
    if (!fallbackWorkspace) {
      return;
    }
    const workspaceRef = {
      workspaceId: fallbackWorkspace.workspaceId,
      path: fallbackWorkspace.path,
      displayName: fallbackWorkspace.displayName,
    };
    await this.driver.runtimeSupervisor.setScopedModelPatterns(
      workspaceRef,
      settings.enabledModelPatterns,
    );
    if (settings.defaultThinkingLevel) {
      await this.driver.runtimeSupervisor.setDefaultThinkingLevel(
        workspaceRef,
        settings.defaultThinkingLevel,
      );
    }
    if (settings.defaultProvider && settings.defaultModelId) {
      await this.driver.runtimeSupervisor.setDefaultModel(workspaceRef, {
        provider: settings.defaultProvider,
        modelId: settings.defaultModelId,
      });
    }
    if (this.runtimeByWorkspace.has(workspaceRef.workspaceId)) {
      this.runtimeByWorkspace.set(
        workspaceRef.workspaceId,
        await this.driver.runtimeSupervisor.refreshRuntime(workspaceRef),
      );
    }
  }
}

function applyModelSettingsSnapshot(
  runtime: RuntimeSnapshot,
  settings: ModelSettingsSnapshot,
): RuntimeSnapshot {
  return {
    ...runtime,
    settings: {
      ...runtime.settings,
      ...(settings.defaultProvider
        ? { defaultProvider: settings.defaultProvider }
        : { defaultProvider: undefined }),
      ...(settings.defaultModelId
        ? { defaultModelId: settings.defaultModelId }
        : { defaultModelId: undefined }),
      ...(settings.defaultThinkingLevel
        ? { defaultThinkingLevel: settings.defaultThinkingLevel }
        : { defaultThinkingLevel: undefined }),
      enabledModelPatterns: [...settings.enabledModelPatterns],
    },
  };
}

async function readProjectModelSettingsFile(
  workspacePath: string,
): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(join(workspacePath, ".pi", "settings.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function mergeModelSettingsSnapshot(
  globalSettings: ModelSettingsSnapshot,
  projectSettings: Record<string, unknown>,
): ModelSettingsSnapshot {
  const defaultProvider =
    typeof projectSettings.defaultProvider === "string"
      ? projectSettings.defaultProvider
      : globalSettings.defaultProvider;
  const defaultModelId =
    typeof projectSettings.defaultModel === "string"
      ? projectSettings.defaultModel
      : globalSettings.defaultModelId;
  const defaultThinkingLevel =
    typeof projectSettings.defaultThinkingLevel === "string"
      ? (projectSettings.defaultThinkingLevel as RuntimeSettingsSnapshot["defaultThinkingLevel"])
      : globalSettings.defaultThinkingLevel;

  return {
    enabledModelPatterns: Array.isArray(projectSettings.enabledModels)
      ? projectSettings.enabledModels.filter((value): value is string => typeof value === "string")
      : [...globalSettings.enabledModelPatterns],
    ...(defaultProvider ? { defaultProvider } : {}),
    ...(defaultModelId ? { defaultModelId } : {}),
    ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
  };
}

export function hasStoredModelSettings(
  settings: ModelSettingsSnapshot | undefined,
): settings is ModelSettingsSnapshot {
  return Boolean(
    settings &&
    (settings.enabledModelPatterns.length > 0 ||
      settings.defaultProvider ||
      settings.defaultModelId ||
      settings.defaultThinkingLevel),
  );
}

export function modelSettingsEqual(
  left: ModelSettingsSnapshot,
  right: ModelSettingsSnapshot,
): boolean {
  return (
    left.defaultProvider === right.defaultProvider &&
    left.defaultModelId === right.defaultModelId &&
    left.defaultThinkingLevel === right.defaultThinkingLevel &&
    left.enabledModelPatterns.length === right.enabledModelPatterns.length &&
    left.enabledModelPatterns.every(
      (pattern, index) => pattern === right.enabledModelPatterns[index],
    )
  );
}
