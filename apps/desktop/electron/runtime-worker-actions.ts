import { stat } from "node:fs/promises";
import { sessionKey, type SessionRef } from "@pi-gui/session-driver";
import { isThemeMode, isThemePresetId, type DesktopAppState } from "../contracts/desktop-state";
import { isSessionPermission } from "../contracts/session-permission";
import type { DesktopAppStore } from "./application/app-store.js";

type JsonObject = Record<string, unknown>;

export type RuntimeWorkerActionMethod =
  | "renameSession"
  | "archiveSession"
  | "unarchiveSession"
  | "setSessionPinned"
  | "reorderPinnedSessions"
  | "setSessionSnoozed"
  | "markSessionRead"
  | "selectSession"
  | "addWorkspace"
  | "renameWorkspace"
  | "removeWorkspace"
  | "reorderWorkspaces"
  | "setSessionModel"
  | "setSessionThinkingLevel"
  | "setSessionPermission"
  | "setThemeMode"
  | "setThemePresetId"
  | "setEnableTransparency"
  | "setModelSettingsScopeMode"
  | "setEnableSkillCommands"
  | "setIntegratedTerminalShell"
  | "updateComposerDraft";

const methods: ReadonlySet<string> = new Set([
  "renameSession",
  "archiveSession",
  "unarchiveSession",
  "setSessionPinned",
  "reorderPinnedSessions",
  "setSessionSnoozed",
  "markSessionRead",
  "selectSession",
  "addWorkspace",
  "renameWorkspace",
  "removeWorkspace",
  "reorderWorkspaces",
  "setSessionModel",
  "setSessionThinkingLevel",
  "setSessionPermission",
  "setThemeMode",
  "setThemePresetId",
  "setEnableTransparency",
  "setModelSettingsScopeMode",
  "setEnableSkillCommands",
  "setIntegratedTerminalShell",
  "updateComposerDraft",
]);

export function isRuntimeWorkerActionMethod(method: string): method is RuntimeWorkerActionMethod {
  return methods.has(method);
}

export function createRuntimeWorkerActions(store: DesktopAppStore) {
  let queue = Promise.resolve();
  return {
    dispatch(method: RuntimeWorkerActionMethod, value: unknown): Promise<DesktopAppState> {
      const operation = queue.then(() => runAction(store, method, value));
      queue = operation.then(
        () => undefined,
        () => undefined,
      );
      return operation;
    },
    idle(): Promise<void> {
      return queue;
    },
  };
}

async function runAction(
  store: DesktopAppStore,
  method: RuntimeWorkerActionMethod,
  value: unknown,
): Promise<DesktopAppState> {
  switch (method) {
    case "renameSession": {
      const params = readParams(value, ["sessionRef", "title"]);
      const target = readSessionRef(params.sessionRef);
      requireSession(await store.getState(), target);
      return applyStoreAction(store, () =>
        store.renameSession(target, readString(params.title, "title")),
      );
    }
    case "archiveSession": {
      const params = readParams(value, ["sessionRef"]);
      const target = readSessionRef(params.sessionRef);
      requireSession(await store.getState(), target);
      return applyStoreAction(store, () => store.archiveSession(target));
    }
    case "unarchiveSession": {
      const params = readParams(value, ["sessionRef"]);
      const target = readSessionRef(params.sessionRef);
      requireSession(await store.getState(), target);
      return applyStoreAction(store, () => store.unarchiveSession(target));
    }
    case "setSessionPinned": {
      const params = readParams(value, ["sessionRef", "pinned"]);
      const target = readSessionRef(params.sessionRef);
      requireSession(await store.getState(), target);
      const pinned = params.pinned;
      if (typeof pinned !== "boolean") throw new Error("params.pinned must be a boolean");
      return applyStoreAction(store, () => store.setSessionPinned(target, pinned));
    }
    case "reorderPinnedSessions": {
      const params = readParams(value, ["sessionRefs"]);
      const sessionRefs = readSessionRefs(params.sessionRefs);
      const state = await store.getState();
      const order = sessionRefs.map((sessionRef) => {
        requireSession(state, sessionRef);
        if (!state.pinnedAtBySession[sessionKey(sessionRef)]) {
          throw new Error(
            `Session is not pinned: ${sessionRef.workspaceId}:${sessionRef.sessionId}`,
          );
        }
        return sessionKey(sessionRef);
      });
      return applyStoreAction(store, () => store.reorderPinnedSessions(order));
    }
    case "setSessionSnoozed": {
      const params = readParams(value, ["sessionRef", "until"]);
      const target = readSessionRef(params.sessionRef);
      requireSession(await store.getState(), target);
      const until = params.until === null ? null : readNonEmptyString(params.until, "until");
      return applyStoreAction(store, () => store.setSessionSnoozed(target, until));
    }
    case "markSessionRead": {
      const params = readParams(value, ["sessionRef"]);
      const target = readSessionRef(params.sessionRef);
      requireSession(await store.getState(), target);
      return applyStoreAction(store, () => store.markSessionRead(target));
    }
    case "selectSession": {
      const params = readParams(value, ["sessionRef"]);
      const target = readSessionRef(params.sessionRef);
      requireSession(await store.getState(), target);
      return applyStoreAction(store, () => store.selectSession(target));
    }
    case "addWorkspace": {
      const params = readParams(value, ["workspaceId"]);
      const workspaceId = readNonEmptyString(params.workspaceId, "workspaceId");
      await requireExistingFolder(workspaceId);
      return applyStoreAction(store, () => store.addWorkspace(workspaceId));
    }
    case "renameWorkspace": {
      const params = readParams(value, ["workspaceId", "displayName"]);
      const workspaceId = readNonEmptyString(params.workspaceId, "workspaceId");
      requireWorkspace(await store.getState(), workspaceId);
      return applyStoreAction(store, () =>
        store.renameWorkspace(workspaceId, readString(params.displayName, "displayName")),
      );
    }
    case "removeWorkspace": {
      const params = readParams(value, ["workspaceId"]);
      const workspaceId = readNonEmptyString(params.workspaceId, "workspaceId");
      requireWorkspace(await store.getState(), workspaceId);
      return applyStoreAction(store, () => store.removeWorkspace(workspaceId));
    }
    case "reorderWorkspaces": {
      const params = readParams(value, ["workspaceIds"]);
      const workspaceIds = readNonEmptyStringArray(params.workspaceIds, "workspaceIds");
      const state = await store.getState();
      const workspaces = new Map(
        state.workspaces.map((workspace) => [workspace.id, workspace] as const),
      );
      for (const workspaceId of workspaceIds) {
        const workspace = workspaces.get(workspaceId);
        if (!workspace) throw new Error(`Unknown workspace: ${workspaceId}`);
        if (workspace.kind !== "primary") {
          throw new Error(`Workspace cannot be reordered: ${workspaceId}`);
        }
      }
      return applyStoreAction(store, () => store.reorderWorkspaces(workspaceIds));
    }
    case "setSessionModel": {
      const params = readParams(value, ["sessionRef", "provider", "modelId"]);
      const target = readSessionRef(params.sessionRef);
      requireSession(await store.getState(), target);
      return applyStoreAction(store, () =>
        store.setSessionModel(
          target,
          readNonEmptyString(params.provider, "provider"),
          readNonEmptyString(params.modelId, "modelId"),
        ),
      );
    }
    case "setSessionThinkingLevel": {
      const params = readParams(value, ["sessionRef", "thinkingLevel"]);
      const target = readSessionRef(params.sessionRef);
      requireSession(await store.getState(), target);
      return applyStoreAction(store, () =>
        store.setSessionThinkingLevel(
          target,
          readThinkingLevel(params.thinkingLevel, "thinkingLevel"),
        ),
      );
    }
    case "setSessionPermission": {
      const params = readParams(value, ["sessionRef", "permission"]);
      const target = readSessionRef(params.sessionRef);
      requireSession(await store.getState(), target);
      const permission = params.permission;
      if (!isSessionPermission(permission)) {
        throw new Error("params.permission must be plan, ask, edits or full");
      }
      return store.runExtensionCommand(target, `/permissions ${permission}`);
    }
    case "setThemeMode": {
      const params = readParams(value, ["mode"]);
      const mode = params.mode;
      if (!isThemeMode(mode)) {
        throw new Error("params.mode must be system, light, or dark");
      }
      return applyStoreAction(store, () => store.setThemeMode(mode));
    }
    case "setThemePresetId": {
      const params = readParams(value, ["presetId"]);
      const presetId = params.presetId;
      if (!isThemePresetId(presetId)) {
        throw new Error("params.presetId must be a supported theme preset");
      }
      return applyStoreAction(store, () => store.setThemePresetId(presetId));
    }
    case "setEnableTransparency": {
      const params = readParams(value, ["enabled"]);
      const enabled = params.enabled;
      if (typeof enabled !== "boolean") {
        throw new Error("params.enabled must be a boolean");
      }
      return applyStoreAction(store, () => store.setEnableTransparency(enabled));
    }
    case "setModelSettingsScopeMode": {
      const params = readParams(value, ["mode"]);
      const mode = params.mode;
      if (mode !== "app-global" && mode !== "per-repo") {
        throw new Error("params.mode must be app-global or per-repo");
      }
      return applyStoreAction(store, () => store.setModelSettingsScopeMode(mode));
    }
    case "setEnableSkillCommands": {
      const params = readParams(value, ["workspaceId", "enabled"]);
      const workspaceId = readNonEmptyString(params.workspaceId, "workspaceId");
      requireWorkspace(await store.getState(), workspaceId);
      const enabled = params.enabled;
      if (typeof enabled !== "boolean") {
        throw new Error("params.enabled must be a boolean");
      }
      return applyStoreAction(store, () => store.setEnableSkillCommands(workspaceId, enabled));
    }
    case "setIntegratedTerminalShell": {
      const params = readParams(value, ["shellPath"]);
      return applyStoreAction(store, () =>
        store.setIntegratedTerminalShell(readString(params.shellPath, "shellPath")),
      );
    }
    case "updateComposerDraft": {
      const params = readParams(value, ["sessionRef", "draft"]);
      const target = readSessionRef(params.sessionRef);
      requireSession(await store.getState(), target);
      return applyStoreAction(store, () =>
        store.updateComposerDraft(target, readString(params.draft, "draft")),
      );
    }
  }
}

async function applyStoreAction(
  store: DesktopAppStore,
  action: () => Promise<DesktopAppState>,
): Promise<DesktopAppState> {
  const previous = await store.getState();
  const next = await action();
  if (
    next.lastError !== undefined &&
    (next.lastError !== previous.lastError || next.revision !== previous.revision)
  ) {
    throw new Error(next.lastError);
  }
  return next;
}

function readParams(value: unknown, required: readonly string[]): JsonObject {
  if (!isObject(value)) throw new Error("params must be an object");
  const allowed = new Set(required);
  for (const key of required) {
    if (!(key in value)) throw new Error(`params.${key} is required`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`unknown parameter: ${key}`);
  }
  return value;
}

function readSessionRef(value: unknown): SessionRef {
  if (!isObject(value)) throw new Error("params.sessionRef must be an object");
  if (Object.keys(value).some((key) => key !== "workspaceId" && key !== "sessionId")) {
    throw new Error("params.sessionRef contains an unknown field");
  }
  return {
    workspaceId: readNonEmptyString(value.workspaceId, "sessionRef.workspaceId"),
    sessionId: readNonEmptyString(value.sessionId, "sessionRef.sessionId"),
  };
}

function readSessionRefs(value: unknown): SessionRef[] {
  if (!Array.isArray(value)) throw new Error("params.sessionRefs must be an array");
  return value.map(readSessionRef);
}

function requireSession(state: DesktopAppState, sessionRef: SessionRef): void {
  const workspace = state.workspaces.find((entry) => entry.id === sessionRef.workspaceId);
  if (!workspace) throw new Error(`Unknown workspace: ${sessionRef.workspaceId}`);
  if (!workspace.sessions.some((session) => session.id === sessionRef.sessionId)) {
    throw new Error(`Unknown session: ${sessionRef.workspaceId}:${sessionRef.sessionId}`);
  }
}

async function requireExistingFolder(workspaceId: string): Promise<void> {
  let isDirectory: boolean;
  try {
    isDirectory = (await stat(workspaceId)).isDirectory();
  } catch (error) {
    throw new Error(`Unknown workspace folder: ${workspaceId}`, { cause: error });
  }
  if (!isDirectory) throw new Error(`Unknown workspace folder: ${workspaceId}`);
}

function requireWorkspace(state: DesktopAppState, workspaceId: string): void {
  if (!state.workspaces.some((workspace) => workspace.id === workspaceId)) {
    throw new Error(`Unknown workspace: ${workspaceId}`);
  }
}

function readString(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`params.${name} must be a string`);
  return value;
}

function readNonEmptyString(value: unknown, name: string): string {
  const parsed = readString(value, name).trim();
  if (!parsed) throw new Error(`params.${name} must be a non-empty string`);
  return parsed;
}

function readNonEmptyStringArray(value: unknown, name: string): string[] {
  if (!Array.isArray(value)) throw new Error(`params.${name} must be an array of strings`);
  return value.map((entry, index) => readNonEmptyString(entry, `${name}[${index}]`));
}

function readThinkingLevel(
  value: unknown,
  name: string,
): "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" {
  if (
    value !== "off" &&
    value !== "minimal" &&
    value !== "low" &&
    value !== "medium" &&
    value !== "high" &&
    value !== "xhigh" &&
    value !== "max"
  ) {
    throw new Error(`params.${name} must be a supported thinking level`);
  }
  return value;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
