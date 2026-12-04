import type { PhoneAccessState, PhonePairing } from "../contracts/phone-access";
import type {
  PhoneNotificationSettings,
  PhoneNotificationSettingsView,
  PhoneNotificationTestResult,
} from "../contracts/phone-notifications";
import type { DesktopStateUpdate } from "../contracts/state-patch";
import type {
  ExtensionViewOpenFile,
  DesktopExtensionViewInfo,
  OpenExtensionViewInput,
  ExtensionViewConnection,
  ExtensionViewMessage,
  ExtensionViewCatalogChange,
} from "../contracts/extension-views";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import { PRELOAD_DEV_RELOAD_MARKER } from "./dev-reload-preload-probe";
import {
  createDesktopCommandSubscription,
  desktopIpc,
  type PiDesktopApi,
  type CustomProviderConfig,
  type CustomProviderProbeInput,
  type CustomProviderProbeResult,
  type McpServerScope,
  type McpServersSnapshot,
  type NewMcpServerInput,
  type ChangedFilesResult,
  type DesktopNotificationPermissionStatus,
  type WorkspaceFilePreview,
  type HostConnectionStatus,
  type PiDesktopCommand,
  type QuickCommand,
  type QuickCommandInput,
  type TerminalDataEvent,
  type TerminalErrorEvent,
  type TerminalExitEvent,
  type TerminalPanelSnapshot,
  type TerminalSize,
} from "../contracts/ipc";
import type { ExtensionActionEffect, ExtensionActionRequest } from "../contracts/extension-actions";
import type { ClipboardImageRead } from "../contracts/composer-attachments";
import type { SessionPermission } from "../contracts/session-permission";
import type { UpdateStatus } from "../contracts/updates";
import type {
  AccountLimits,
  AccountStatus,
  ClaudeSlot,
  SignInStatus,
  UsageReport,
} from "../contracts/usage";
import type { SaveTaskWorkbenchTemplateInput, TaskWorkbenchTemplate } from "../contracts/workbench";
import type {
  DraftGitTextInput,
  DraftGitTextResult,
  GitActionInput,
  GitActionResult,
  GitActionStateResult,
  PullRequestFeedbackResult,
  SendReviewCommentsInput,
  SendReviewCommentsResult,
} from "../contracts/git-actions";
import type {
  TurnChangesInput,
  TurnChangesResult,
  GetReviewInput,
  ReviewResult,
  ReviewFileInput,
  ReviewFileResult,
  SetReviewFileReviewedInput,
  SetReviewFileReviewedResult,
  ChangeReviewFileStageInput,
  ChangeReviewFileStageResult,
} from "../contracts/review";
import type { SessionRef } from "@pi-gui/session-driver/types";
import { createRemoteDesktopClientApi } from "./remote/remote-desktop-client-preload";
import { remoteClientIpc, type RemoteDesktopEvent } from "./remote/remote-desktop-protocol";
import type {
  RemoteDesktopClientPreferences,
  RemoteDesktopClientPreferencesPatch,
} from "./remote/remote-desktop-client-preferences";
import type {
  NavigateSessionTreeOptions,
  NavigateSessionTreeResult,
  SessionTreeSnapshot,
} from "@pi-gui/session-driver/types";
import type { HostUiResponse } from "@pi-gui/session-driver";
import type { RuntimeSettingsSnapshot } from "@pi-gui/session-driver/runtime-types";
import type {
  WorkspaceFolderAdapters,
  WorkspaceFolderCreateResult,
  WorkspaceFolderDevice,
  WorkspaceFolderListing,
  WorkspaceFolderOpenResult,
  WorkspaceFolderRoot,
} from "../contracts/workspace-folders";
import type {
  AppView,
  ComposerAttachment,
  CreateSessionInput,
  CreateWorktreeInput,
  DesktopAppState,
  ForkThreadInput,
  NotificationPreferences,
  RemoveWorktreeInput,
  SendChildThreadFollowUpInput,
  SetChildSupervisionLoopInput,
  SelectedTranscriptRecord,
  SessionTranscriptDelta,
  StartThreadInput,
  ThemePresetId,
  ThreadGrouping,
  WorkspaceSessionTarget,
  CreateScheduledTaskInput,
  UpdateScheduledTaskInput,
} from "../contracts/desktop-state";

const devReloadMarkersEnabled = process.env.PI_APP_DEV_RELOAD_MARKERS === "1";

function resolveDevReloadMarkers() {
  if (!devReloadMarkersEnabled) {
    return undefined;
  }

  return {
    preload: PRELOAD_DEV_RELOAD_MARKER,
  };
}

const devReloadMarkers = resolveDevReloadMarkers();

if (devReloadMarkers) {
  contextBridge.exposeInMainWorld("__piDevReloadHost", devReloadMarkers);
}

function subscribeIpc<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

const pendingDraftFlushHandlers = new Set<() => Promise<void>>();
ipcRenderer.on(desktopIpc.flushPendingComposerDraft, (_event, requestId: number) => {
  // Always acknowledge, even with no handler, so main never waits out its bound needlessly.
  void Promise.allSettled([...pendingDraftFlushHandlers].map((handler) => handler()))
    .then(() => ipcRenderer.invoke(desktopIpc.pendingComposerDraftFlushed, requestId))
    .catch((error: unknown) => {
      console.error("[preload] pending draft flush acknowledgement failed", error);
    });
});

const appCommands = createDesktopCommandSubscription();
ipcRenderer.on(desktopIpc.appCommand, (_event, command: PiDesktopCommand) => {
  appCommands.deliver(command);
});

const localPiDesktopApi = {
  platform: process.platform,
  versions: process.versions,
  ...(process.platform === "win32"
    ? {
        workspaceFolders: {
          windows: createIpcWorkspaceFolderAdapter("windows"),
          mac: createIpcWorkspaceFolderAdapter("mac"),
        } satisfies WorkspaceFolderAdapters,
      }
    : {}),
  ping: () => ipcRenderer.invoke(desktopIpc.ping) as Promise<string>,
  getState: () => ipcRenderer.invoke(desktopIpc.stateRequest) as Promise<DesktopAppState>,
  getTaskWorkbenchTemplate: (target: SessionRef) =>
    ipcRenderer.invoke(
      desktopIpc.getTaskWorkbenchTemplate,
      target,
    ) as Promise<TaskWorkbenchTemplate | null>,
  saveTaskWorkbenchTemplate: (input: SaveTaskWorkbenchTemplateInput) =>
    ipcRenderer.invoke(desktopIpc.saveTaskWorkbenchTemplate, input) as Promise<void>,
  listExtensionViews: (target: SessionRef) =>
    ipcRenderer.invoke(desktopIpc.listExtensionViews, target) as Promise<
      readonly DesktopExtensionViewInfo[]
    >,
  openExtensionView: (input: OpenExtensionViewInput) =>
    ipcRenderer.invoke(desktopIpc.openExtensionView, input) as Promise<ExtensionViewConnection>,
  sendExtensionViewMessage: (input: ExtensionViewMessage) =>
    ipcRenderer.invoke(desktopIpc.sendExtensionViewMessage, input) as Promise<void>,
  closeExtensionView: (connectionId: string) =>
    ipcRenderer.invoke(desktopIpc.closeExtensionView, connectionId) as Promise<void>,
  onExtensionViewMessage: (listener: (event: ExtensionViewMessage) => void) =>
    subscribeIpc(desktopIpc.extensionViewMessage, listener),
  onExtensionViewCatalogChanged: (listener: (event: ExtensionViewCatalogChange) => void) =>
    subscribeIpc(desktopIpc.extensionViewCatalogChanged, listener),
  onExtensionViewOpenFile: (listener: (event: ExtensionViewOpenFile) => void) =>
    subscribeIpc(desktopIpc.extensionViewOpenFile, listener),
  runExtensionAction: (request: ExtensionActionRequest) =>
    ipcRenderer.invoke(
      desktopIpc.runExtensionAction,
      request,
    ) as Promise<ExtensionActionEffect | null>,
  getTurnChanges: (input: TurnChangesInput) =>
    ipcRenderer.invoke(desktopIpc.getTurnChanges, input) as Promise<TurnChangesResult>,
  getReview: (input: GetReviewInput) =>
    ipcRenderer.invoke(desktopIpc.getReview, input) as Promise<ReviewResult>,
  getReviewFile: (input: ReviewFileInput) =>
    ipcRenderer.invoke(desktopIpc.getReviewFile, input) as Promise<ReviewFileResult>,
  setReviewFileReviewed: (input: SetReviewFileReviewedInput) =>
    ipcRenderer.invoke(
      desktopIpc.setReviewFileReviewed,
      input,
    ) as Promise<SetReviewFileReviewedResult>,
  changeReviewFileStage: (input: ChangeReviewFileStageInput) =>
    ipcRenderer.invoke(
      desktopIpc.changeReviewFileStage,
      input,
    ) as Promise<ChangeReviewFileStageResult>,
  getGitActions: (input: { readonly reviewId: string }) =>
    ipcRenderer.invoke(desktopIpc.getGitActions, input) as Promise<GitActionStateResult>,
  getPullRequestFeedback: (input: { readonly reviewId: string }) =>
    ipcRenderer.invoke(
      desktopIpc.getPullRequestFeedback,
      input,
    ) as Promise<PullRequestFeedbackResult>,
  draftGitText: (input: DraftGitTextInput) =>
    ipcRenderer.invoke(desktopIpc.draftGitText, input) as Promise<DraftGitTextResult>,
  runGitAction: (input: GitActionInput) =>
    ipcRenderer.invoke(desktopIpc.runGitAction, input) as Promise<GitActionResult>,
  sendReviewComments: (input: SendReviewCommentsInput) =>
    ipcRenderer.invoke(desktopIpc.sendReviewComments, input) as Promise<SendReviewCommentsResult>,
  onStateChanged: (listener: (update: DesktopStateUpdate) => void) => {
    const handle = (_event: Electron.IpcRendererEvent, update: DesktopStateUpdate) => {
      listener(update);
    };
    ipcRenderer.on(desktopIpc.stateChanged, handle);
    return () => {
      ipcRenderer.removeListener(desktopIpc.stateChanged, handle);
    };
  },
  getSelectedTranscript: () =>
    ipcRenderer.invoke(
      desktopIpc.selectedTranscriptRequest,
    ) as Promise<SelectedTranscriptRecord | null>,
  onSessionTranscriptDelta: (listener: (delta: SessionTranscriptDelta) => void) => {
    const handle = (_event: Electron.IpcRendererEvent, delta: SessionTranscriptDelta) =>
      listener(delta);
    ipcRenderer.on(desktopIpc.sessionTranscriptDelta, handle);
    return () => ipcRenderer.removeListener(desktopIpc.sessionTranscriptDelta, handle);
  },
  onSelectedTranscriptChanged: (listener: (payload: SelectedTranscriptRecord | null) => void) => {
    const handle = (
      _event: Electron.IpcRendererEvent,
      payload: SelectedTranscriptRecord | null,
    ) => {
      listener(payload);
    };
    ipcRenderer.on(desktopIpc.selectedTranscriptChanged, handle);
    return () => {
      ipcRenderer.removeListener(desktopIpc.selectedTranscriptChanged, handle);
    };
  },
  onCommand: (listener: (command: PiDesktopCommand) => void) => appCommands.subscribe(listener),
  onWorkspacePicked: (listener: (workspaceId: string) => void) => {
    const handle = (_event: Electron.IpcRendererEvent, workspaceId: string) => {
      listener(workspaceId);
    };
    ipcRenderer.on(desktopIpc.workspacePicked, handle);
    return () => {
      ipcRenderer.removeListener(desktopIpc.workspacePicked, handle);
    };
  },
  onClipboardImagePasted: (listener: (result: ClipboardImageRead) => void) => {
    const handle = (_event: Electron.IpcRendererEvent, result: ClipboardImageRead) => {
      listener(result);
    };
    ipcRenderer.on(desktopIpc.clipboardImagePasted, handle);
    return () => {
      ipcRenderer.removeListener(desktopIpc.clipboardImagePasted, handle);
    };
  },
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  addWorkspacePath: (workspacePath: string) =>
    ipcRenderer.invoke(desktopIpc.addWorkspacePath, workspacePath) as Promise<DesktopAppState>,
  pickWorkspace: (createNew) =>
    ipcRenderer.invoke(desktopIpc.pickWorkspace, createNew) as Promise<DesktopAppState>,
  selectWorkspace: (workspaceId: string) =>
    ipcRenderer.invoke(desktopIpc.selectWorkspace, workspaceId) as Promise<DesktopAppState>,
  renameWorkspace: (workspaceId: string, displayName: string) =>
    ipcRenderer.invoke(
      desktopIpc.renameWorkspace,
      workspaceId,
      displayName,
    ) as Promise<DesktopAppState>,
  removeWorkspace: (workspaceId: string) =>
    ipcRenderer.invoke(desktopIpc.removeWorkspace, workspaceId) as Promise<DesktopAppState>,
  reorderWorkspaces: (workspaceOrder: readonly string[]) =>
    ipcRenderer.invoke(desktopIpc.reorderWorkspaces, workspaceOrder) as Promise<DesktopAppState>,
  reorderPinnedSessions: (pinnedSessionOrder: readonly string[]) =>
    ipcRenderer.invoke(
      desktopIpc.reorderPinnedSessions,
      pinnedSessionOrder,
    ) as Promise<DesktopAppState>,
  openWorkspaceInFinder: (workspaceId: string) =>
    ipcRenderer.invoke(desktopIpc.openWorkspaceInFinder, workspaceId) as Promise<void>,
  mapWorkspace: (workspaceId: string) =>
    ipcRenderer.invoke(desktopIpc.mapWorkspace, workspaceId) as Promise<string>,
  onAtlasRebuilt: (listener: (workspaceId: string) => void) => {
    const handle = (_event: Electron.IpcRendererEvent, workspaceId: string) =>
      listener(workspaceId);
    ipcRenderer.on(desktopIpc.atlasRebuilt, handle);
    return () => {
      ipcRenderer.removeListener(desktopIpc.atlasRebuilt, handle);
    };
  },
  createWorktree: (input: CreateWorktreeInput) =>
    ipcRenderer.invoke(desktopIpc.createWorktree, input) as Promise<DesktopAppState>,
  removeWorktree: (input: RemoveWorktreeInput) =>
    ipcRenderer.invoke(desktopIpc.removeWorktree, input) as Promise<DesktopAppState>,
  approveWorktreeSetup: (input: RemoveWorktreeInput) =>
    ipcRenderer.invoke(desktopIpc.approveWorktreeSetup, input) as Promise<DesktopAppState>,
  openSkillInFinder: (workspaceId: string, filePath: string) =>
    ipcRenderer.invoke(desktopIpc.openSkillInFinder, workspaceId, filePath) as Promise<void>,
  openExtensionInFinder: (workspaceId: string, filePath: string) =>
    ipcRenderer.invoke(desktopIpc.openExtensionInFinder, workspaceId, filePath) as Promise<void>,
  syncCurrentWorkspace: () =>
    ipcRenderer.invoke(desktopIpc.syncCurrentWorkspace) as Promise<DesktopAppState>,
  selectSession: (target: WorkspaceSessionTarget) =>
    ipcRenderer.invoke(desktopIpc.selectSession, target) as Promise<DesktopAppState>,
  renameSession: (target: WorkspaceSessionTarget, title: string) =>
    ipcRenderer.invoke(desktopIpc.renameSession, target, title) as Promise<DesktopAppState>,
  archiveSession: (target: WorkspaceSessionTarget) =>
    ipcRenderer.invoke(desktopIpc.archiveSession, target) as Promise<DesktopAppState>,
  unarchiveSession: (target: WorkspaceSessionTarget) =>
    ipcRenderer.invoke(desktopIpc.unarchiveSession, target) as Promise<DesktopAppState>,
  markSessionRead: (target: WorkspaceSessionTarget) =>
    ipcRenderer.invoke(desktopIpc.markSessionRead, target) as Promise<DesktopAppState>,
  setSessionPinned: (target: WorkspaceSessionTarget, pinned: boolean) =>
    ipcRenderer.invoke(desktopIpc.setSessionPinned, target, pinned) as Promise<DesktopAppState>,
  setSessionSnoozed: (target: WorkspaceSessionTarget, until: string | null) =>
    ipcRenderer.invoke(desktopIpc.setSessionSnoozed, target, until) as Promise<DesktopAppState>,
  createSession: (input: CreateSessionInput) =>
    ipcRenderer.invoke(desktopIpc.createSession, input) as Promise<DesktopAppState>,
  startThread: (input: StartThreadInput) =>
    ipcRenderer.invoke(desktopIpc.startThread, input) as Promise<DesktopAppState>,
  forkThread: (input: ForkThreadInput) =>
    ipcRenderer.invoke(desktopIpc.forkThread, input) as Promise<DesktopAppState>,
  sendChildThreadFollowUp: (input: SendChildThreadFollowUpInput) =>
    ipcRenderer.invoke(desktopIpc.sendChildThreadFollowUp, input) as Promise<DesktopAppState>,
  setChildSupervisionLoop: (input: SetChildSupervisionLoopInput) =>
    ipcRenderer.invoke(desktopIpc.setChildSupervisionLoop, input) as Promise<DesktopAppState>,
  createScheduledTask: (input: CreateScheduledTaskInput) =>
    ipcRenderer.invoke(desktopIpc.createScheduledTask, input) as Promise<DesktopAppState>,
  updateScheduledTask: (id: string, patch: UpdateScheduledTaskInput) =>
    ipcRenderer.invoke(desktopIpc.updateScheduledTask, id, patch) as Promise<DesktopAppState>,
  deleteScheduledTask: (id: string) =>
    ipcRenderer.invoke(desktopIpc.deleteScheduledTask, id) as Promise<DesktopAppState>,
  beginScheduledTaskInterview: () =>
    ipcRenderer.invoke(desktopIpc.beginScheduledTaskInterview) as Promise<DesktopAppState>,
  cancelCurrentRun: (target?: WorkspaceSessionTarget) =>
    (target === undefined
      ? ipcRenderer.invoke(desktopIpc.cancelCurrentRun)
      : ipcRenderer.invoke(desktopIpc.cancelCurrentRun, target)) as Promise<DesktopAppState>,
  setActiveView: (view: AppView) =>
    ipcRenderer.invoke(desktopIpc.setActiveView, view) as Promise<DesktopAppState>,
  setSidebarCollapsed: (collapsed: boolean) =>
    ipcRenderer.invoke(desktopIpc.setSidebarCollapsed, collapsed) as Promise<DesktopAppState>,
  setWorkspaceDescription: (workspaceId: string, description: string) =>
    ipcRenderer.invoke(
      desktopIpc.setWorkspaceDescription,
      workspaceId,
      description,
    ) as Promise<DesktopAppState>,
  setThreadGrouping: (grouping: ThreadGrouping) =>
    ipcRenderer.invoke(desktopIpc.setThreadGrouping, grouping) as Promise<DesktopAppState>,
  setWorkspaceCollapsed: (workspaceId: string, collapsed: boolean) =>
    ipcRenderer.invoke(
      desktopIpc.setWorkspaceCollapsed,
      workspaceId,
      collapsed,
    ) as Promise<DesktopAppState>,
  refreshRuntime: (workspaceId?: string) =>
    ipcRenderer.invoke(desktopIpc.refreshRuntime, workspaceId) as Promise<DesktopAppState>,
  loadWorkspaceRuntime: (workspaceId: string, options?: { readonly refresh?: boolean }) =>
    ipcRenderer.invoke(
      desktopIpc.loadWorkspaceRuntime,
      workspaceId,
      options,
    ) as Promise<DesktopAppState>,
  setModelSettingsScopeMode: (mode: "app-global" | "per-repo") =>
    ipcRenderer.invoke(desktopIpc.setModelSettingsScopeMode, mode) as Promise<DesktopAppState>,
  setDefaultModel: (workspaceId: string, provider: string, modelId: string) =>
    ipcRenderer.invoke(
      desktopIpc.setDefaultModel,
      workspaceId,
      provider,
      modelId,
    ) as Promise<DesktopAppState>,
  setDefaultThinkingLevel: (
    workspaceId: string,
    thinkingLevel: RuntimeSettingsSnapshot["defaultThinkingLevel"],
  ) =>
    ipcRenderer.invoke(
      desktopIpc.setDefaultThinkingLevel,
      workspaceId,
      thinkingLevel,
    ) as Promise<DesktopAppState>,
  setSessionModel: (workspaceId: string, sessionId: string, provider: string, modelId: string) =>
    ipcRenderer.invoke(
      desktopIpc.setSessionModel,
      workspaceId,
      sessionId,
      provider,
      modelId,
    ) as Promise<DesktopAppState>,
  setSessionThinkingLevel: (
    workspaceId: string,
    sessionId: string,
    thinkingLevel: RuntimeSettingsSnapshot["defaultThinkingLevel"],
  ) =>
    ipcRenderer.invoke(
      desktopIpc.setSessionThinkingLevel,
      workspaceId,
      sessionId,
      thinkingLevel,
    ) as Promise<DesktopAppState>,
  setSessionPermission: (workspaceId: string, sessionId: string, permission: SessionPermission) =>
    ipcRenderer.invoke(
      desktopIpc.setSessionPermission,
      workspaceId,
      sessionId,
      permission,
    ) as Promise<DesktopAppState>,
  loginProvider: (workspaceId: string, providerId: string) =>
    ipcRenderer.invoke(
      desktopIpc.loginProvider,
      workspaceId,
      providerId,
    ) as Promise<DesktopAppState>,
  logoutProvider: (workspaceId: string, providerId: string) =>
    ipcRenderer.invoke(
      desktopIpc.logoutProvider,
      workspaceId,
      providerId,
    ) as Promise<DesktopAppState>,
  setProviderApiKey: (workspaceId: string, providerId: string, apiKey: string) =>
    ipcRenderer.invoke(
      desktopIpc.setProviderApiKey,
      workspaceId,
      providerId,
      apiKey,
    ) as Promise<DesktopAppState>,
  listCustomProviders: () =>
    ipcRenderer.invoke(desktopIpc.listCustomProviders) as Promise<readonly CustomProviderConfig[]>,
  setCustomProvider: (workspaceId: string, config: CustomProviderConfig) =>
    ipcRenderer.invoke(
      desktopIpc.setCustomProvider,
      workspaceId,
      config,
    ) as Promise<DesktopAppState>,
  deleteCustomProvider: (workspaceId: string, providerId: string) =>
    ipcRenderer.invoke(
      desktopIpc.deleteCustomProvider,
      workspaceId,
      providerId,
    ) as Promise<DesktopAppState>,
  probeCustomProviderModels: (input: CustomProviderProbeInput) =>
    ipcRenderer.invoke(
      desktopIpc.probeCustomProviderModels,
      input,
    ) as Promise<CustomProviderProbeResult>,
  setEnableSkillCommands: (workspaceId: string, enabled: boolean) =>
    ipcRenderer.invoke(
      desktopIpc.setEnableSkillCommands,
      workspaceId,
      enabled,
    ) as Promise<DesktopAppState>,
  setScopedModelPatterns: (workspaceId: string, patterns: readonly string[]) =>
    ipcRenderer.invoke(
      desktopIpc.setScopedModelPatterns,
      workspaceId,
      patterns,
    ) as Promise<DesktopAppState>,
  setSkillEnabled: (workspaceId: string, filePath: string, enabled: boolean) =>
    ipcRenderer.invoke(
      desktopIpc.setSkillEnabled,
      workspaceId,
      filePath,
      enabled,
    ) as Promise<DesktopAppState>,
  setExtensionEnabled: (workspaceId: string, filePath: string, enabled: boolean) =>
    ipcRenderer.invoke(
      desktopIpc.setExtensionEnabled,
      workspaceId,
      filePath,
      enabled,
    ) as Promise<DesktopAppState>,
  setResourcePlacement: (
    kind: "skill" | "extension",
    path: string,
    placement: { readonly global: boolean; readonly workspaceIds: readonly string[] },
  ) =>
    ipcRenderer.invoke(
      desktopIpc.setResourcePlacement,
      kind,
      path,
      placement,
    ) as Promise<DesktopAppState>,
  setProjectResourceEnabled: (
    workspaceId: string,
    kind: "skill" | "extension",
    path: string,
    enabled: boolean,
  ) =>
    ipcRenderer.invoke(
      desktopIpc.setProjectResourceEnabled,
      workspaceId,
      kind,
      path,
      enabled,
    ) as Promise<DesktopAppState>,
  listMcpServers: (workspaceId: string) =>
    ipcRenderer.invoke(desktopIpc.listMcpServers, workspaceId) as Promise<McpServersSnapshot>,
  addMcpServer: (workspaceId: string, server: NewMcpServerInput) =>
    ipcRenderer.invoke(desktopIpc.addMcpServer, workspaceId, server) as Promise<DesktopAppState>,
  removeMcpServer: (workspaceId: string, name: string) =>
    ipcRenderer.invoke(desktopIpc.removeMcpServer, workspaceId, name) as Promise<DesktopAppState>,
  setMcpServerEnabled: (
    workspaceId: string,
    scope: McpServerScope,
    name: string,
    enabled: boolean,
  ) =>
    ipcRenderer.invoke(
      desktopIpc.setMcpServerEnabled,
      workspaceId,
      scope,
      name,
      enabled,
    ) as Promise<DesktopAppState>,
  setCodemodeAlwaysOn: (workspaceId: string, alwaysOn: boolean) =>
    ipcRenderer.invoke(
      desktopIpc.setCodemodeAlwaysOn,
      workspaceId,
      alwaysOn,
    ) as Promise<DesktopAppState>,
  respondToHostUiRequest: (workspaceId: string, sessionId: string, response: HostUiResponse) =>
    ipcRenderer.invoke(
      desktopIpc.respondToHostUiRequest,
      workspaceId,
      sessionId,
      response,
    ) as Promise<DesktopAppState>,
  answerGenerativeUi: (
    workspaceId: string,
    sessionId: string,
    callId: string,
    answer: Readonly<Record<string, string | readonly string[] | boolean>>,
  ) =>
    ipcRenderer.invoke(
      desktopIpc.answerGenerativeUi,
      workspaceId,
      sessionId,
      callId,
      answer,
    ) as Promise<DesktopAppState>,
  setNotificationPreferences: (preferences: Partial<NotificationPreferences>) =>
    ipcRenderer.invoke(
      desktopIpc.setNotificationPreferences,
      preferences,
    ) as Promise<DesktopAppState>,
  setIntegratedTerminalShell: (shellPath: string) =>
    ipcRenderer.invoke(
      desktopIpc.setIntegratedTerminalShell,
      shellPath,
    ) as Promise<DesktopAppState>,
  setEnableTransparency: (enabled: boolean) =>
    ipcRenderer.invoke(desktopIpc.setEnableTransparency, enabled) as Promise<DesktopAppState>,
  setThemePresetId: (presetId: ThemePresetId) =>
    ipcRenderer.invoke(desktopIpc.setThemePresetId, presetId) as Promise<DesktopAppState>,
  ensureTerminalPanel: (
    workspaceId: string,
    terminalScopeId: string,
    size?: Partial<TerminalSize>,
  ) =>
    ipcRenderer.invoke(
      desktopIpc.terminalEnsurePanel,
      workspaceId,
      terminalScopeId,
      size,
    ) as Promise<TerminalPanelSnapshot>,
  createTerminalSession: (
    workspaceId: string,
    terminalScopeId: string,
    size?: Partial<TerminalSize>,
  ) =>
    ipcRenderer.invoke(
      desktopIpc.terminalCreateSession,
      workspaceId,
      terminalScopeId,
      size,
    ) as Promise<TerminalPanelSnapshot>,
  setActiveTerminalSession: (workspaceId: string, terminalScopeId: string, terminalId: string) =>
    ipcRenderer.invoke(
      desktopIpc.terminalSetActiveSession,
      workspaceId,
      terminalScopeId,
      terminalId,
    ) as Promise<TerminalPanelSnapshot>,
  writeTerminal: (terminalId: string, data: string) =>
    ipcRenderer.invoke(desktopIpc.terminalWrite, terminalId, data) as Promise<void>,
  resizeTerminal: (terminalId: string, size: TerminalSize) =>
    ipcRenderer.invoke(desktopIpc.terminalResize, terminalId, size) as Promise<void>,
  restartTerminalSession: (terminalId: string, size?: Partial<TerminalSize>) =>
    ipcRenderer.invoke(
      desktopIpc.terminalRestartSession,
      terminalId,
      size,
    ) as Promise<TerminalPanelSnapshot>,
  closeTerminalSession: (terminalId: string) =>
    ipcRenderer.invoke(
      desktopIpc.terminalCloseSession,
      terminalId,
    ) as Promise<TerminalPanelSnapshot | null>,
  setTerminalTitle: (terminalId: string, title: string) =>
    ipcRenderer.invoke(desktopIpc.terminalSetTitle, terminalId, title) as Promise<void>,
  listQuickCommands: (workspaceId: string) =>
    ipcRenderer.invoke(desktopIpc.listQuickCommands, workspaceId) as Promise<
      readonly QuickCommand[]
    >,
  saveQuickCommand: (workspaceId: string, input: QuickCommandInput) =>
    ipcRenderer.invoke(desktopIpc.saveQuickCommand, workspaceId, input) as Promise<
      readonly QuickCommand[]
    >,
  deleteQuickCommand: (workspaceId: string, id: string) =>
    ipcRenderer.invoke(desktopIpc.deleteQuickCommand, workspaceId, id) as Promise<
      readonly QuickCommand[]
    >,
  runQuickCommand: (workspaceId: string, terminalId: string, id: string) =>
    ipcRenderer.invoke(desktopIpc.runQuickCommand, workspaceId, terminalId, id) as Promise<void>,
  setTerminalFocused: (focused: boolean) => {
    ipcRenderer.send(desktopIpc.terminalSetFocused, focused);
    return Promise.resolve();
  },
  setSidePanelFocused: (focused: boolean) => {
    ipcRenderer.send(desktopIpc.sidePanelSetFocused, focused);
    return Promise.resolve();
  },
  onTerminalData: (listener: (event: TerminalDataEvent) => void) =>
    subscribeIpc(desktopIpc.terminalData, listener),
  onTerminalExit: (listener: (event: TerminalExitEvent) => void) =>
    subscribeIpc(desktopIpc.terminalExit, listener),
  onTerminalError: (listener: (event: TerminalErrorEvent) => void) =>
    subscribeIpc(desktopIpc.terminalError, listener),
  getNotificationPermissionStatus: () =>
    ipcRenderer.invoke(
      desktopIpc.getNotificationPermissionStatus,
    ) as Promise<DesktopNotificationPermissionStatus>,
  requestNotificationPermission: () =>
    ipcRenderer.invoke(
      desktopIpc.requestNotificationPermission,
    ) as Promise<DesktopNotificationPermissionStatus>,
  openSystemNotificationSettings: () =>
    ipcRenderer.invoke(desktopIpc.openSystemNotificationSettings) as Promise<void>,
  onNotificationPermissionStatusChanged: (
    callback: (status: DesktopNotificationPermissionStatus) => void,
  ) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      status: DesktopNotificationPermissionStatus,
    ) => callback(status);
    ipcRenderer.on(desktopIpc.notificationPermissionStatusChanged, handler);
    return () => {
      ipcRenderer.removeListener(desktopIpc.notificationPermissionStatusChanged, handler);
    };
  },
  pickComposerAttachments: () =>
    ipcRenderer.invoke(desktopIpc.pickComposerAttachments) as Promise<DesktopAppState>,
  readClipboardImage: () =>
    ipcRenderer.sendSync(desktopIpc.readClipboardImage) as ClipboardImageRead,
  addComposerAttachments: (attachments: readonly ComposerAttachment[]) =>
    ipcRenderer.invoke(desktopIpc.addComposerAttachments, attachments) as Promise<DesktopAppState>,
  attachComposerFolders: (folderPaths: readonly string[]) =>
    ipcRenderer.invoke(desktopIpc.attachComposerFolders, folderPaths) as Promise<DesktopAppState>,
  removeComposerAttachment: (attachmentId: string) =>
    ipcRenderer.invoke(
      desktopIpc.removeComposerAttachment,
      attachmentId,
    ) as Promise<DesktopAppState>,
  editQueuedComposerMessage: (messageId: string, currentDraft?: string) =>
    ipcRenderer.invoke(
      desktopIpc.editQueuedComposerMessage,
      messageId,
      currentDraft,
    ) as Promise<DesktopAppState>,
  cancelQueuedComposerEdit: () =>
    ipcRenderer.invoke(desktopIpc.cancelQueuedComposerEdit) as Promise<DesktopAppState>,
  removeQueuedComposerMessage: (messageId: string) =>
    ipcRenderer.invoke(
      desktopIpc.removeQueuedComposerMessage,
      messageId,
    ) as Promise<DesktopAppState>,
  steerQueuedComposerMessage: (messageId: string) =>
    ipcRenderer.invoke(
      desktopIpc.steerQueuedComposerMessage,
      messageId,
    ) as Promise<DesktopAppState>,
  persistComposerDraft: (input: { readonly target: SessionRef; readonly draft: string }) =>
    ipcRenderer.invoke(desktopIpc.persistComposerDraft, input) as Promise<void>,
  updateComposerDraft: (composerDraft: string, target: SessionRef) =>
    ipcRenderer.invoke(
      desktopIpc.updateComposerDraft,
      composerDraft,
      target,
    ) as Promise<DesktopAppState>,
  onPendingComposerDraftFlush: (handler: () => Promise<void>) => {
    pendingDraftFlushHandlers.add(handler);
    return () => {
      pendingDraftFlushHandlers.delete(handler);
    };
  },
  submitComposer: (text: string, options?: { readonly deliverAs?: "steer" | "followUp" }) =>
    ipcRenderer.invoke(desktopIpc.submitComposer, text, options) as Promise<DesktopAppState>,
  getSessionTree: (target: WorkspaceSessionTarget) =>
    ipcRenderer.invoke(desktopIpc.getSessionTree, target) as Promise<SessionTreeSnapshot>,
  navigateSessionTree: (
    target: WorkspaceSessionTarget,
    targetId: string,
    options?: NavigateSessionTreeOptions,
  ) =>
    ipcRenderer.invoke(desktopIpc.navigateSessionTree, target, targetId, options) as Promise<{
      readonly state: DesktopAppState;
      readonly result: NavigateSessionTreeResult;
    }>,
  listWorkspaceFiles: (workspaceId: string, options?: { readonly force?: boolean }) =>
    ipcRenderer.invoke(desktopIpc.listWorkspaceFiles, workspaceId, options) as Promise<string[]>,
  getUsageReport: () => ipcRenderer.invoke(desktopIpc.getUsageReport) as Promise<UsageReport>,
  getAccountStates: () =>
    ipcRenderer.invoke(desktopIpc.getAccountStates) as Promise<readonly AccountStatus[]>,
  getAccountLimits: (options?: { readonly cachedOnly?: boolean }) =>
    ipcRenderer.invoke(desktopIpc.getAccountLimits, options) as Promise<readonly AccountLimits[]>,
  getClaudeSlots: () =>
    ipcRenderer.invoke(desktopIpc.getClaudeSlots) as Promise<readonly ClaudeSlot[]>,
  getHostStatus: () =>
    ipcRenderer.invoke(desktopIpc.getHostStatus) as Promise<HostConnectionStatus>,
  getPhoneAccess: () => ipcRenderer.invoke(desktopIpc.getPhoneAccess) as Promise<PhoneAccessState>,
  pairPhone: (label: string) =>
    ipcRenderer.invoke(desktopIpc.pairPhone, label) as Promise<PhonePairing>,
  revokePhone: (phoneId: string) =>
    ipcRenderer.invoke(desktopIpc.revokePhone, phoneId) as Promise<void>,
  getPhoneNotifications: () =>
    ipcRenderer.invoke(desktopIpc.getPhoneNotifications) as Promise<PhoneNotificationSettingsView>,
  setPhoneNotifications: (
    patch: Partial<PhoneNotificationSettings> & { readonly newTopic?: boolean },
  ) =>
    ipcRenderer.invoke(
      desktopIpc.setPhoneNotifications,
      patch,
    ) as Promise<PhoneNotificationSettingsView>,
  sendPhoneTestNotification: () =>
    ipcRenderer.invoke(
      desktopIpc.sendPhoneTestNotification,
    ) as Promise<PhoneNotificationTestResult>,
  restartApp: () => ipcRenderer.invoke(desktopIpc.restartApp) as Promise<void>,
  getSignIns: () => ipcRenderer.invoke(desktopIpc.getSignIns) as Promise<readonly SignInStatus[]>,
  readWorkspaceFile: (workspaceId: string, filePath: string) =>
    ipcRenderer.invoke(
      desktopIpc.readWorkspaceFile,
      workspaceId,
      filePath,
    ) as Promise<WorkspaceFilePreview>,
  revealWorkspaceFile: (workspaceId: string, filePath: string) =>
    ipcRenderer.invoke(desktopIpc.revealWorkspaceFile, workspaceId, filePath) as Promise<void>,
  getChangedFiles: (workspaceId: string) =>
    ipcRenderer.invoke(desktopIpc.getChangedFiles, workspaceId) as Promise<ChangedFilesResult>,
  getFileDiff: (workspaceId: string, filePath: string) =>
    ipcRenderer.invoke(desktopIpc.getFileDiff, workspaceId, filePath) as Promise<string>,
  stageFile: (workspaceId: string, filePath: string, stagingSourcePath?: string) =>
    ipcRenderer.invoke(
      desktopIpc.stageFile,
      workspaceId,
      filePath,
      stagingSourcePath,
    ) as Promise<void>,
  toggleWindowMaximize: () => ipcRenderer.invoke(desktopIpc.toggleWindowMaximize) as Promise<void>,
  minimizeWindow: () => ipcRenderer.invoke(desktopIpc.minimizeWindow) as Promise<void>,
  closeWindow: () => ipcRenderer.invoke(desktopIpc.closeWindow) as Promise<void>,
  isWindowMaximized: () => ipcRenderer.invoke(desktopIpc.isWindowMaximized) as Promise<boolean>,
  onWindowMaximizedChanged: (listener: (maximized: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, maximized: boolean) => listener(maximized);
    ipcRenderer.on(desktopIpc.windowMaximizedChanged, handler);
    return () => {
      ipcRenderer.removeListener(desktopIpc.windowMaximizedChanged, handler);
    };
  },
  openExternal: (url: string) => ipcRenderer.invoke(desktopIpc.openExternal, url) as Promise<void>,
  getThemeMode: () =>
    ipcRenderer.invoke(desktopIpc.getThemeMode) as Promise<"system" | "light" | "dark">,
  getResolvedTheme: () =>
    ipcRenderer.invoke(desktopIpc.getResolvedTheme) as Promise<"light" | "dark">,
  setThemeMode: (mode: "system" | "light" | "dark") =>
    ipcRenderer.invoke(desktopIpc.setThemeMode, mode) as Promise<DesktopAppState>,
  onWindowFocused: (listener: () => void) => subscribeIpc(desktopIpc.windowFocused, listener),
  onThemeChanged: (callback: (theme: "light" | "dark") => void) => {
    const handler = (_event: Electron.IpcRendererEvent, theme: "light" | "dark") => callback(theme);
    ipcRenderer.on(desktopIpc.themeChanged, handler);
    return () => {
      ipcRenderer.removeListener(desktopIpc.themeChanged, handler);
    };
  },
  relaunchApplication: () => ipcRenderer.invoke(desktopIpc.relaunchApplication) as Promise<void>,
  getAppVersion: () => ipcRenderer.invoke(desktopIpc.getAppVersion) as Promise<string>,
  getUpdateStatus: () => ipcRenderer.invoke(desktopIpc.getUpdateStatus) as Promise<UpdateStatus>,
  checkForAppUpdate: () =>
    ipcRenderer.invoke(desktopIpc.checkForAppUpdate) as Promise<UpdateStatus>,
  installAppUpdate: () => ipcRenderer.invoke(desktopIpc.installAppUpdate) as Promise<UpdateStatus>,
  onUpdateStatus: (listener: (status: UpdateStatus) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: UpdateStatus) => listener(status);
    ipcRenderer.on(desktopIpc.updateStatusChanged, handler);
    return () => {
      ipcRenderer.removeListener(desktopIpc.updateStatusChanged, handler);
    };
  },
} satisfies PiDesktopApi;

const piDesktopApi =
  process.env.PI_REMOTE_DESKTOP_CLIENT === "1"
    ? createRemoteDesktopClientApi(
        localPiDesktopApi,
        (method, args) => ipcRenderer.invoke(remoteClientIpc.invoke, { method, args }),
        (listener) => {
          const stateChanged = (_event: Electron.IpcRendererEvent, state: DesktopAppState) =>
            listener({ type: "stateChanged", state });
          const transcriptChanged = (
            _event: Electron.IpcRendererEvent,
            transcript: SelectedTranscriptRecord | null,
          ) => listener({ type: "selectedTranscriptChanged", transcript });
          const terminalEvent = (_event: Electron.IpcRendererEvent, event: RemoteDesktopEvent) =>
            listener(event);
          ipcRenderer.on(remoteClientIpc.stateChanged, stateChanged);
          ipcRenderer.on(remoteClientIpc.selectedTranscriptChanged, transcriptChanged);
          ipcRenderer.on(remoteClientIpc.terminalEvent, terminalEvent);
          return () => {
            ipcRenderer.removeListener(remoteClientIpc.terminalEvent, terminalEvent);
            ipcRenderer.removeListener(remoteClientIpc.stateChanged, stateChanged);
            ipcRenderer.removeListener(
              remoteClientIpc.selectedTranscriptChanged,
              transcriptChanged,
            );
          };
        },
        () =>
          ipcRenderer.invoke(
            remoteClientIpc.getLocalPreferences,
          ) as Promise<RemoteDesktopClientPreferences>,
        (patch) =>
          ipcRenderer.invoke(
            remoteClientIpc.setLocalPreferences,
            patch,
          ) as Promise<RemoteDesktopClientPreferences>,
      )
    : localPiDesktopApi;

contextBridge.exposeInMainWorld("piApp", piDesktopApi);
watchRendererStalls();

/**
 * Every window frame held up by work (a task of 100 ms or more), with the scripts that ran in it, goes to main's
 * renderer-stalls.log: a frozen window then shows which code froze it.
 */
function watchRendererStalls(): void {
  // The preload compiles without DOM types; only these page globals are used.
  const page = globalThis as unknown as {
    readonly PerformanceObserver: {
      readonly supportedEntryTypes?: readonly string[];
      new (callback: (list: { getEntries(): readonly LongFrame[] }) => void): {
        observe(options: { readonly type: string; readonly buffered: boolean }): void;
      };
    };
    readonly document: {
      querySelector(selector: string): { getAttribute(name: string): string | null } | null;
    };
  };
  if (!page.PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame")) return;
  interface LongFrameScript {
    readonly duration: number;
    readonly forcedStyleAndLayoutDuration: number;
    readonly invoker: string;
    readonly sourceFunctionName: string;
    readonly sourceURL: string;
    readonly sourceCharPosition: number;
  }
  interface LongFrame {
    readonly startTime: number;
    readonly duration: number;
    readonly blockingDuration: number;
    readonly renderStart: number;
    readonly styleAndLayoutStart: number;
    readonly scripts: readonly LongFrameScript[];
  }
  const ms = (value: number) => `${Math.round(value)} ms`;
  new page.PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      // Blocking time, not frame length: a hidden or minimized window paints once a second, and
      // those long but idle frames delayed nothing.
      if (entry.blockingDuration < 50) continue;
      const end = entry.startTime + entry.duration;
      const view =
        page.document.querySelector("[data-testid$='-view']")?.getAttribute("data-testid") ?? "?";
      const lines = [
        `frame ${ms(entry.duration)} (blocking ${ms(entry.blockingDuration)}) in ${view}`,
        `    render ${ms(entry.renderStart ? end - entry.renderStart : 0)}, style+layout ${ms(entry.styleAndLayoutStart ? end - entry.styleAndLayoutStart : 0)}`,
        ...[...entry.scripts]
          .sort((a, b) => b.duration - a.duration)
          .slice(0, 6)
          .map(
            (script) =>
              `    ${ms(script.duration)} in ${script.sourceFunctionName || "(anon)"} ${script.sourceURL.split(/[\\/]/).at(-1) ?? ""}:${script.sourceCharPosition} via ${script.invoker}` +
              (script.forcedStyleAndLayoutDuration
                ? ` (forced layout ${ms(script.forcedStyleAndLayoutDuration)})`
                : ""),
          ),
      ];
      ipcRenderer.send(desktopIpc.reportRendererStall, lines.join("\n"));
    }
  }).observe({ type: "long-animation-frame", buffered: true });
}

function createIpcWorkspaceFolderAdapter(
  device: WorkspaceFolderDevice,
): WorkspaceFolderAdapters["windows"] {
  return {
    listRoots: () =>
      ipcRenderer.invoke(desktopIpc.listWorkspaceFolderRoots, device) as Promise<
        readonly WorkspaceFolderRoot[]
      >,
    list: (rootId, relativePath) =>
      ipcRenderer.invoke(
        desktopIpc.listWorkspaceFolders,
        device,
        rootId,
        relativePath,
      ) as Promise<WorkspaceFolderListing>,
    open: (rootId, relativePath) =>
      ipcRenderer.invoke(
        desktopIpc.openWorkspaceFolder,
        device,
        rootId,
        relativePath,
      ) as Promise<WorkspaceFolderOpenResult>,
    create: (rootId, parentRelativePath, name) =>
      ipcRenderer.invoke(
        desktopIpc.createWorkspaceFolder,
        device,
        rootId,
        parentRelativePath,
        name,
      ) as Promise<WorkspaceFolderCreateResult>,
  };
}
