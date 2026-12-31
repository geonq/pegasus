import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { JsonCatalogStore } from "@pi-gui/catalogs/node";
import { createJiti } from "jiti";
import type { WorkspaceRef } from "@pi-gui/session-driver";
import type { ModelSettingsSnapshot, RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import type { PiSdkDriver } from "@pi-gui/pi-sdk-driver";
import { writePersistedUiState } from "../../electron/persistence/app-store-persistence";
import type { PersistedUiState } from "../../electron/persistence/app-store-persistence";
import type { GitWorktreeManager } from "../../electron/platform/worktrees/worktree-manager";

// Characterisation tests: they pin what the store's runtime-settings and model-settings code does
// today, so moving that code into its own modules can be checked as behaviour-preserving.
const jiti = createJiti(__filename);
let DesktopAppStore: typeof import("../../electron/application/app-store").DesktopAppStore;
test.beforeAll(async () => {
  ({ DesktopAppStore } = await jiti.import<typeof import("../../electron/application/app-store")>(
    "../../electron/application/app-store.ts",
  ));
});

type Supervisor = Record<string, (...args: never[]) => unknown>;

function runtime(workspace: WorkspaceRef, patch: Partial<RuntimeSnapshot> = {}): RuntimeSnapshot {
  return {
    workspace,
    providers: [],
    models: [],
    skills: [],
    extensions: [],
    settings: { enableSkillCommands: false, enabledModelPatterns: [] },
    ...patch,
  };
}

async function createStore(persisted: PersistedUiState = {}) {
  const root = await mkdtemp(join(tmpdir(), "app-store-runtime-settings-"));
  const userDataDir = join(root, "user-data");
  const workspaces: WorkspaceRef[] = [
    { workspaceId: "alpha", path: join(root, "alpha"), displayName: "Alpha" },
    { workspaceId: "beta", path: join(root, "beta"), displayName: "Beta" },
  ];
  const catalog = new JsonCatalogStore({ catalogFilePath: join(userDataDir, "catalogs.json") });
  await mkdir(userDataDir, { recursive: true });
  for (const [sortOrder, workspace] of workspaces.entries()) {
    await mkdir(workspace.path, { recursive: true });
    await catalog.workspaces.upsertWorkspace({
      ...workspace,
      lastOpenedAt: "2026-12-08T00:00:00Z",
      sortOrder,
    });
  }
  await writePersistedUiState(join(userDataDir, "ui-state.json"), {
    selectedWorkspaceId: "alpha",
    ...persisted,
  });

  const store = new DesktopAppStore({ userDataDir, initialWorkspacePaths: [] });
  const internals = store as unknown as {
    driver: PiSdkDriver;
    worktreeManager: GitWorktreeManager;
    workspaceOwner: { reconcileWorktrees(): Promise<void> };
    reloadOpenSessions(workspaceIds?: readonly string[]): Promise<boolean>;
  };
  const supervisor = internals.driver.runtimeSupervisor as unknown as Supervisor;
  const calls: { method: string; args: unknown[] }[] = [];
  const record =
    (method: string, result: (...args: never[]) => unknown) =>
    (...args: never[]) => {
      calls.push({ method, args });
      return result(...args);
    };
  supervisor.getRuntimeSnapshot = async (workspace: WorkspaceRef) => runtime(workspace);
  supervisor.getGlobalModelSettings = async () => ({ enabledModelPatterns: [] });
  supervisor.refreshRuntime = record("refreshRuntime", async (workspace: WorkspaceRef) =>
    runtime(workspace),
  );
  internals.driver.syncWorkspaces = async () => ({ failures: [] });
  internals.worktreeManager.inspectCheckouts = async (paths) =>
    paths.map((path) => ({
      path,
      canonicalPath: path,
      commonDir: join(path, ".git"),
      worktrees: [],
    }));
  internals.worktreeManager.refreshMany = async () => new Map();
  internals.workspaceOwner.reconcileWorktrees = async () => {};
  const reloads: (readonly string[] | undefined)[] = [];
  internals.reloadOpenSessions = async (workspaceIds) => {
    reloads.push(workspaceIds);
    return true;
  };

  return {
    store,
    supervisor,
    calls,
    record,
    reloads,
    workspaces,
    userDataDir,
    async dispose() {
      await store.flushPersistence();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("an app-global default model change goes through the supervisor and lands in state", async () => {
  const ctx = await createStore();
  try {
    await ctx.store.initialize();
    ctx.supervisor.setDefaultModel = ctx.record(
      "setDefaultModel",
      async (workspace: WorkspaceRef, selection: { provider: string; modelId: string }) =>
        runtime(workspace, {
          settings: {
            enableSkillCommands: false,
            enabledModelPatterns: [],
            defaultProvider: selection.provider,
            defaultModelId: selection.modelId,
          },
        }),
    );

    const state = await ctx.store.setDefaultModel("alpha", "acme", "rocket-1");

    expect(ctx.calls.map((call) => call.method)).toEqual(["setDefaultModel"]);
    expect(ctx.calls[0]?.args).toEqual([
      ctx.workspaces[0],
      { provider: "acme", modelId: "rocket-1" },
    ]);
    expect(state.runtimeByWorkspace.alpha?.settings.defaultModelId).toBe("rocket-1");
    expect(state.lastError).toBeUndefined();
    expect(ctx.reloads).toEqual([]);
  } finally {
    await ctx.dispose();
  }
});

test("signing in adds the provider's available models to a non-empty enabled list", async () => {
  const ctx = await createStore();
  try {
    await ctx.store.initialize();
    const model = (providerId: string, modelId: string, available: boolean) => ({
      providerId,
      providerName: providerId,
      modelId,
      label: modelId,
      available,
      authType: "oauth" as const,
      reasoning: false,
      thinkingLevels: ["off"],
      supportsImages: false,
    });
    ctx.supervisor.login = ctx.record("login", async (workspace: WorkspaceRef) =>
      runtime(workspace, {
        models: [
          model("acme", "rocket-1", true),
          model("acme", "rocket-1", true),
          model("acme", "rocket-2", false),
          model("other", "x", true),
        ],
        settings: {
          enableSkillCommands: false,
          enabledModelPatterns: ["other/x", "acme/rocket-1"],
        },
      }),
    );
    ctx.supervisor.setScopedModelPatterns = ctx.record(
      "setScopedModelPatterns",
      async (workspace: WorkspaceRef) => runtime(workspace),
    );
    await ctx.store.loginProvider("alpha", "acme", {
      onAuth: () => {},
      onPrompt: async () => "",
    });
    // Already enabled: nothing to add, so no write.
    expect(ctx.calls.map((call) => call.method)).toEqual(["login"]);

    ctx.calls.length = 0;
    ctx.supervisor.login = ctx.record("login", async (workspace: WorkspaceRef) =>
      runtime(workspace, {
        models: [model("acme", "rocket-1", true), model("acme", "rocket-3", true)],
        settings: {
          enableSkillCommands: false,
          enabledModelPatterns: ["other/x", "acme/rocket-1"],
        },
      }),
    );
    await ctx.store.loginProvider("alpha", "acme", {
      onAuth: () => {},
      onPrompt: async () => "",
    });
    expect(ctx.calls.map((call) => call.method)).toEqual(["login", "setScopedModelPatterns"]);
    expect(ctx.calls[1]?.args[1]).toEqual(["other/x", "acme/rocket-1", "acme/rocket-3"]);
  } finally {
    await ctx.dispose();
  }
});

test("switching a pi-gui built-in extension off is saved and reloads every open workspace", async () => {
  const ctx = await createStore();
  try {
    await ctx.store.initialize();
    ctx.supervisor.builtinExtensionName = (path: string) =>
      path === "pi-gui:generative-ui" ? "generative-ui" : undefined;

    const state = await ctx.store.setExtensionEnabled("alpha", "pi-gui:generative-ui", false);

    expect(state.lastError).toBeUndefined();
    expect(ctx.reloads).toEqual([["alpha", "beta"]]);
    const refreshed = ctx.calls
      .filter((call) => call.method === "refreshRuntime")
      .map((call) => (call.args[0] as WorkspaceRef).workspaceId);
    expect(refreshed).toEqual(["alpha", "beta"]);
    const saved = JSON.parse(
      await readFile(join(ctx.userDataDir, "ui-state.json"), "utf8"),
    ) as PersistedUiState;
    expect(saved.disabledBuiltinExtensions).toEqual(["generative-ui"]);
  } finally {
    await ctx.dispose();
  }
});

test("a custom provider change refreshes the other workspaces' runtimes", async () => {
  const ctx = await createStore();
  try {
    await ctx.store.initialize();
    ctx.supervisor.setCustomProvider = ctx.record(
      "setCustomProvider",
      async (workspace: WorkspaceRef) => runtime(workspace),
    );
    await ctx.store.setCustomProvider("alpha", {
      providerId: "local",
      baseUrl: "http://127.0.0.1:1234/v1",
      models: [{ id: "m", contextWindow: 8000 }, { id: "n" }],
    });
    expect(ctx.calls.map((call) => call.method)).toEqual(["setCustomProvider", "refreshRuntime"]);
    expect(ctx.calls[0]?.args[1]).toEqual({
      providerId: "local",
      baseUrl: "http://127.0.0.1:1234/v1",
      models: [{ id: "m", contextWindow: 8000 }, { id: "n" }],
    });
    expect((ctx.calls[1]?.args[0] as WorkspaceRef).workspaceId).toBe("beta");
  } finally {
    await ctx.dispose();
  }
});

test("MCP listing shows the global config path under the home folder as ~", async () => {
  const ctx = await createStore();
  try {
    await ctx.store.initialize();
    ctx.supervisor.listMcpServers = () => ({
      globalConfigPath: join(homedir(), ".pi", "agent", "mcp.json"),
      servers: [{ name: "files" }],
      errors: ["bad file"],
    });
    ctx.supervisor.getCodemodeAlwaysOn = async () => true;
    const listing = await ctx.store.listMcpServers("alpha");
    expect(listing).toEqual({
      globalConfigPath: join("~", ".pi", "agent", "mcp.json"),
      servers: [{ name: "files" }],
      errors: ["bad file"],
      codemodeAlwaysOn: true,
    });
    await expect(ctx.store.listMcpServers("nope")).rejects.toThrow("Unknown workspace: nope");
  } finally {
    await ctx.dispose();
  }
});

test("per-repo mode merges the project's .pi/settings.json over the global model settings", async () => {
  const globalModelSettings: ModelSettingsSnapshot = {
    enabledModelPatterns: ["acme/rocket-1"],
    defaultProvider: "acme",
    defaultModelId: "rocket-1",
  };
  const ctx = await createStore({
    modelSettingsScopeMode: "per-repo",
    appGlobalModelSettings: globalModelSettings,
  });
  try {
    ctx.supervisor.getGlobalModelSettings = async () => globalModelSettings;
    await mkdir(join(ctx.workspaces[1]!.path, ".pi"), { recursive: true });
    await writeFile(
      join(ctx.workspaces[1]!.path, ".pi", "settings.json"),
      JSON.stringify({
        defaultModel: "rocket-9",
        defaultThinkingLevel: "high",
        enabledModels: ["acme/rocket-9", 7],
      }),
    );
    await ctx.store.initialize();

    expect(await ctx.store.buildCreateSessionOptions("alpha")).toEqual({
      initialModel: { provider: "acme", modelId: "rocket-1" },
    });
    expect(await ctx.store.buildCreateSessionOptions("beta")).toEqual({
      initialModel: { provider: "acme", modelId: "rocket-9" },
      initialThinkingLevel: "high",
    });

    const state = await ctx.store.loadWorkspaceRuntime("beta");
    expect(state.runtimeByWorkspace.beta?.settings).toEqual({
      enableSkillCommands: false,
      enabledModelPatterns: ["acme/rocket-9"],
      defaultProvider: "acme",
      defaultModelId: "rocket-9",
      defaultThinkingLevel: "high",
    });
    expect(state.runtimeByWorkspace.alpha?.settings).toEqual({
      enableSkillCommands: false,
      enabledModelPatterns: ["acme/rocket-1"],
      defaultProvider: "acme",
      defaultModelId: "rocket-1",
      defaultThinkingLevel: undefined,
    });
  } finally {
    await ctx.dispose();
  }
});

test("app-global mode builds no per-thread model options when no default is saved", async () => {
  const ctx = await createStore();
  try {
    await ctx.store.initialize();
    expect(await ctx.store.buildCreateSessionOptions("alpha")).toBeUndefined();
  } finally {
    await ctx.dispose();
  }
});

test("app-global mode passes the saved default model into session creation", async () => {
  const globalModelSettings: ModelSettingsSnapshot = {
    enabledModelPatterns: [],
    defaultProvider: "faux",
    defaultModelId: "faux-1",
  };
  const ctx = await createStore({ appGlobalModelSettings: globalModelSettings });
  try {
    ctx.supervisor.getGlobalModelSettings = async () => globalModelSettings;
    await ctx.store.initialize();
    expect(await ctx.store.buildCreateSessionOptions("alpha")).toEqual({
      initialModel: { provider: "faux", modelId: "faux-1" },
    });
  } finally {
    await ctx.dispose();
  }
});

test("leaving per-repo mode writes the saved app-global model settings back to pi", async () => {
  const globalModelSettings: ModelSettingsSnapshot = {
    enabledModelPatterns: ["acme/rocket-1"],
    defaultProvider: "acme",
    defaultModelId: "rocket-1",
    defaultThinkingLevel: "low",
  };
  const ctx = await createStore({
    modelSettingsScopeMode: "per-repo",
    appGlobalModelSettings: globalModelSettings,
  });
  try {
    ctx.supervisor.getGlobalModelSettings = async () => globalModelSettings;
    await ctx.store.initialize();
    for (const method of ["setScopedModelPatterns", "setDefaultThinkingLevel", "setDefaultModel"]) {
      ctx.supervisor[method] = ctx.record(method, async (workspace: WorkspaceRef) =>
        runtime(workspace),
      );
    }

    const state = await ctx.store.setModelSettingsScopeMode("app-global");

    expect(state.modelSettingsScopeMode).toBe("app-global");
    expect(ctx.calls.map((call) => [call.method, ...call.args.slice(1)])).toEqual([
      ["setScopedModelPatterns", ["acme/rocket-1"]],
      ["setDefaultThinkingLevel", "low"],
      ["setDefaultModel", { provider: "acme", modelId: "rocket-1" }],
      ["refreshRuntime"],
    ]);
    expect((ctx.calls[0]?.args[0] as WorkspaceRef).workspaceId).toBe("alpha");
  } finally {
    await ctx.dispose();
  }
});
