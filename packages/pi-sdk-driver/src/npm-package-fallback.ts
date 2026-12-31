import {
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  type AgentSessionRuntime,
  type CreateAgentSessionOptions,
  type CreateAgentSessionServicesOptions,
  type CreateAgentSessionRuntimeResult,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";

export type PiResourceLoaderOptions = NonNullable<
  CreateAgentSessionServicesOptions["resourceLoaderOptions"]
>;

/** `ModelInfo` is not exported from the package, so derive it from the session options. */
export type PiModelInfo = NonNullable<CreateAgentSessionOptions["model"]>;

export interface PiCreateAgentSessionOptions extends CreateAgentSessionOptions {
  readonly resourceLoaderOptions?: PiResourceLoaderOptions;
  /** Extension flag values, applied by pi once the services load the extensions that registered them. */
  readonly extensionFlagValues?: CreateAgentSessionServicesOptions["extensionFlagValues"];
  /**
   * Pick the initial model against the cwd-bound runtime the services just built.
   *
   * `createAgentSessionServices` flushes the extension providers registered for
   * this cwd into this runtime, so a model that only exists because of a
   * workspace's extension can only be resolved here — after the services load and
   * before the session is constructed, which is exactly the seam `pi` exposes
   * `createAgentSessionFromServices` for. Ignored when `model` is set.
   */
  readonly resolveInitialModel?: (modelRuntime: ModelRuntime) => PiModelInfo | undefined;
}

export function isGlobalNpmLookupError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("npm root -g");
}

export function createSettingsManagerWithoutNpmPackages(
  current: SettingsManager,
): SettingsManager | null {
  const globalSettings = current.getGlobalSettings() as Record<string, unknown>;
  const projectSettings = current.getProjectSettings() as Record<string, unknown>;
  const nextGlobalPackages = filterOutNpmPackageSources(globalSettings.packages);
  const nextProjectPackages = filterOutNpmPackageSources(projectSettings.packages);

  const globalChanged = nextGlobalPackages !== globalSettings.packages;
  const projectChanged = nextProjectPackages !== projectSettings.packages;
  if (!globalChanged && !projectChanged) {
    return null;
  }

  const nextGlobalSettings = globalChanged
    ? { ...globalSettings, packages: nextGlobalPackages }
    : globalSettings;
  const nextProjectSettings = projectChanged
    ? { ...projectSettings, packages: nextProjectPackages }
    : projectSettings;
  return SettingsManager.fromStorage({
    withLock(scope, fn) {
      const currentJson =
        scope === "global"
          ? JSON.stringify(nextGlobalSettings)
          : JSON.stringify(nextProjectSettings);
      fn(currentJson);
    },
  });
}

async function createAgentSessionServicesWithNpmFallback(
  cwd: string,
  agentDir: string,
  options?: Pick<
    PiCreateAgentSessionOptions,
    "settingsManager" | "modelRuntime" | "resourceLoaderOptions" | "extensionFlagValues"
  >,
) {
  try {
    return await createAgentSessionServices({
      cwd,
      agentDir,
      ...(options?.settingsManager ? { settingsManager: options.settingsManager } : {}),
      ...(options?.modelRuntime ? { modelRuntime: options.modelRuntime } : {}),
      ...(options?.resourceLoaderOptions
        ? { resourceLoaderOptions: options.resourceLoaderOptions }
        : {}),
      ...(options?.extensionFlagValues ? { extensionFlagValues: options.extensionFlagValues } : {}),
    });
  } catch (error) {
    if (!isGlobalNpmLookupError(error)) {
      throw error;
    }

    const currentSettingsManager =
      options?.settingsManager ?? SettingsManager.create(cwd, agentDir);
    const fallbackSettingsManager = createSettingsManagerWithoutNpmPackages(currentSettingsManager);
    if (!fallbackSettingsManager) {
      throw error;
    }

    console.warn(
      `[pi-gui] Falling back to session resource loading without npm package sources for ${cwd}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );

    return createAgentSessionServices({
      cwd,
      agentDir,
      settingsManager: fallbackSettingsManager,
      ...(options?.modelRuntime ? { modelRuntime: options.modelRuntime } : {}),
      ...(options?.resourceLoaderOptions
        ? { resourceLoaderOptions: options.resourceLoaderOptions }
        : {}),
      ...(options?.extensionFlagValues ? { extensionFlagValues: options.extensionFlagValues } : {}),
    });
  }
}

const MODEL_REFRESH_WAIT_MS = 5_000;

export async function createTrackedModelRuntime(agentDir: string) {
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
  });
  const refreshes: Promise<unknown>[] = [];
  const refresh = modelRuntime.refresh.bind(modelRuntime);
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: Promise<void> | undefined;
  const startDeadline = () =>
    (deadline ??= new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        console.warn(
          `[pi-gui] Model refresh still running after ${MODEL_REFRESH_WAIT_MS} ms; continuing without it`,
        );
        resolve();
      }, MODEL_REFRESH_WAIT_MS);
    }));
  modelRuntime.refresh = (options) => {
    const refreshing = refresh(options);
    refreshes.push(refreshing.catch(() => undefined));
    const bounded = Promise.race([
      refreshing,
      startDeadline().then(() => ({ aborted: true, errors: new Map<string, Error>() })),
    ]);
    bounded.catch(() => undefined);
    return bounded;
  };
  const restore = () => {
    clearTimeout(timer);
    modelRuntime.refresh = refresh;
  };
  const settled = async () => {
    try {
      while (!expired && refreshes.length > 0) {
        await Promise.race([Promise.all(refreshes.splice(0)), startDeadline()]);
      }
    } finally {
      restore();
    }
  };
  return { modelRuntime, settled, restore };
}

// why: Pi restores a saved choice only for sessions with messages; an empty one would get the defaults.
function savedEmptySessionSelection(
  sessionManager: SessionManager,
  modelRuntime: ModelRuntime,
): Pick<CreateAgentSessionOptions, "model" | "thinkingLevel"> {
  const context = sessionManager.buildSessionContext();
  if (context.messages.length > 0) return {};
  const model = context.model
    ? modelRuntime.getModel(context.model.provider, context.model.modelId)
    : undefined;
  const hasThinkingLevel = sessionManager
    .getBranch()
    .some((entry) => entry.type === "thinking_level_change");
  return {
    ...(model && modelRuntime.hasConfiguredAuth(model.provider) ? { model } : {}),
    ...(hasThinkingLevel
      ? {
          thinkingLevel: context.thinkingLevel as NonNullable<
            CreateAgentSessionOptions["thinkingLevel"]
          >,
        }
      : {}),
  };
}

async function createAgentSessionResultWithNpmFallback(
  cwd: string,
  agentDir: string,
  sessionManager: SessionManager,
  options?: PiCreateAgentSessionOptions,
): Promise<CreateAgentSessionRuntimeResult> {
  const tracked = options?.modelRuntime ? undefined : await createTrackedModelRuntime(agentDir);
  const services = await createAgentSessionServicesWithNpmFallback(cwd, agentDir, {
    ...options,
    ...(tracked ? { modelRuntime: tracked.modelRuntime } : {}),
  }).catch((error: unknown) => {
    tracked?.restore();
    throw error;
  });
  await tracked?.settled();
  const saved = savedEmptySessionSelection(sessionManager, services.modelRuntime);
  const model =
    options?.model ?? options?.resolveInitialModel?.(services.modelRuntime) ?? saved.model;
  const thinkingLevel = options?.thinkingLevel ?? saved.thinkingLevel;
  return {
    ...(await createAgentSessionFromServices({
      services,
      sessionManager,
      ...(options?.sessionStartEvent ? { sessionStartEvent: options.sessionStartEvent } : {}),
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(options?.scopedModels ? { scopedModels: options.scopedModels } : {}),
      ...(options?.tools ? { tools: options.tools } : {}),
      ...(options?.customTools ? { customTools: options.customTools } : {}),
    })),
    services,
    diagnostics: services.diagnostics,
  };
}

export async function createAgentSessionRuntimeWithNpmFallback(
  options?: PiCreateAgentSessionOptions,
): Promise<AgentSessionRuntime> {
  const cwd = options?.cwd ?? process.cwd();
  const agentDir = options?.agentDir ?? getAgentDir();
  const initialSessionManager = options?.sessionManager ?? SessionManager.create(cwd);
  const {
    cwd: _optionCwd,
    agentDir: _optionAgentDir,
    sessionManager: _optionSessionManager,
    sessionStartEvent: _optionSessionStartEvent,
    resourceLoaderOptions: stableResourceLoaderOptions,
    model: initialModel,
    resolveInitialModel: initialModelResolver,
    thinkingLevel: initialThinkingLevel,
    ...stableOptions
  } = options ?? {};
  let useInitialSessionOptions = true;
  return createAgentSessionRuntime(
    ({ cwd: runtimeCwd, agentDir: runtimeAgentDir, sessionManager, sessionStartEvent }) => {
      const includeInitialSessionOptions = useInitialSessionOptions;
      useInitialSessionOptions = false;
      return createAgentSessionResultWithNpmFallback(runtimeCwd, runtimeAgentDir, sessionManager, {
        ...stableOptions,
        ...(stableResourceLoaderOptions
          ? { resourceLoaderOptions: stableResourceLoaderOptions }
          : {}),
        cwd: runtimeCwd,
        agentDir: runtimeAgentDir,
        sessionManager,
        ...(sessionStartEvent ? { sessionStartEvent: sessionStartEvent } : {}),
        ...(includeInitialSessionOptions && initialModel ? { model: initialModel } : {}),
        ...(includeInitialSessionOptions && initialModelResolver
          ? { resolveInitialModel: initialModelResolver }
          : {}),
        ...(includeInitialSessionOptions && initialThinkingLevel
          ? { thinkingLevel: initialThinkingLevel }
          : {}),
      });
    },
    {
      cwd,
      agentDir,
      sessionManager: initialSessionManager,
      ...(options?.sessionStartEvent ? { sessionStartEvent: options.sessionStartEvent } : {}),
    },
  );
}

function filterOutNpmPackageSources(value: unknown): unknown {
  if (!Array.isArray(value)) {
    return value;
  }

  const filtered = value.filter((entry) => !isNpmPackageSource(entry));
  return filtered.length === value.length ? value : filtered;
}

function isNpmPackageSource(value: unknown): boolean {
  if (typeof value === "string") {
    return value.trim().startsWith("npm:");
  }

  if (typeof value !== "object" || value === null || !("source" in value)) {
    return false;
  }

  return typeof value.source === "string" && value.source.trim().startsWith("npm:");
}
