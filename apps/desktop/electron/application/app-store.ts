import { resolveAgentDir } from "../platform/agent-dir";
import { JsonCatalogStore } from "@pi-gui/catalogs/node";
import { sessionKey } from "@pi-gui/session-driver";
import type { ExtensionFlagValues, SessionSchemaInfo } from "@pi-gui/session-driver";
import type { BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { signOutClaudeSlot } from "../usage/claude-slots";
import {
  applyHostUiRequestToExtensionUiState,
  type GenerateThreadTitleOptions,
  isExtensionUiDialogRequest,
  PiSdkDriver,
  type PiSdkDriverConfig,
  SessionLeasedError,
  startupTrace,
  startupTraceStage,
} from "@pi-gui/pi-sdk-driver";
import type { SessionCatalogEntry } from "@pi-gui/catalogs";
import type {
  NavigateSessionTreeOptions,
  NavigateSessionTreeResult,
  SessionTreeSnapshot,
} from "@pi-gui/session-driver/types";
import type {
  CreateSessionOptions,
  HostUiResponse,
  SessionConfig,
  SessionUsageSnapshot,
  SessionDriverEvent,
  SessionQueuedMessage,
  SessionRef,
  SessionSnapshot,
  WorkspaceRef,
} from "@pi-gui/session-driver";
import type {
  ModelSettingsSnapshot,
  RuntimeCommandRecord,
  RuntimeLoginCallbacks,
  RuntimeResourcePlacementInput,
  RuntimeSettingsSnapshot,
  RuntimeSnapshot,
} from "@pi-gui/session-driver/runtime-types";
import { GLOBAL_RUNTIME_WORKSPACE_ID } from "@pi-gui/session-driver/runtime-types";
import {
  type AppView,
  type ComposerAttachment,
  type ComposerDraftSyncSource,
  type ExtensionCommandCompatibilityRecord,
  type ModelSettingsScopeMode,
  createEmptyDesktopAppState,
  type CreateSessionInput,
  type CreateWorktreeInput,
  type DesktopAppState,
  type DesktopAppViewState,
  type ForkThreadInput,
  type NotificationPreferences,
  type QueuedComposerMessage,
  type RemoveWorktreeInput,
  type SendChildThreadFollowUpInput,
  type SetChildSupervisionLoopInput,
  type SelectedTranscriptRecord,
  type SessionExtensionNoticeRecord,
  type StartThreadInput,
  type StartupDiagnostic,
  type ThemeMode,
  type ThemePresetId,
  type ThreadGrouping,
  type TranscriptMessage,
  type WorkspaceRecord,
  type WorkspaceSessionTarget,
  isThemeMode,
  isThemePresetId,
  type CreateScheduledTaskInput,
  type ScheduledTaskRecord,
  type UpdateScheduledTaskInput,
} from "../../contracts/desktop-state";
import {
  applyTimelineEvent,
  appendAssistantDelta,
  appendThinkingDelta,
  clearActiveAssistantMessage,
  timelineFromDriverTranscript,
} from "../conversation/app-store-timeline";
import {
  applySessionEventState,
  updateSessionRecord,
} from "../conversation/app-store-session-state";
import { StreamingUiPublisher, TrailingThrottle } from "../conversation/streaming-ui-publisher";
import type { RefreshStateOptions } from "./refresh-state-options";
import {
  readPersistedUiState,
  type LegacyPersistedUiState,
  type PersistedUiState,
  writePersistedUiState,
} from "../persistence/app-store-persistence";
import { AttachmentStore } from "../persistence/attachment-store";
import {
  type PendingRuntimeCommandExecution,
  getLearnedCommandCompatibility,
  pruneCompatibilityForRuntimeSnapshot,
  recordLearnedCommandCompatibility,
  restoreCompatibilityByWorkspace,
  serializeCompatibilityByWorkspace,
} from "../conversation/extension-command-compatibility";
import {
  buildWorktreeRecords,
  buildWorkspaceRecords,
  cloneComposerAttachment,
  cloneComposerAttachments,
  latestSessionActivityAt,
  mergeQueuedComposerMessages,
  mapToRecord,
  previewFromTranscript,
  toSessionQueuedMessages,
  toSessionRef,
} from "./app-store-utils";
import type {
  CustomProviderConfig,
  McpServerScope,
  McpServersSnapshot,
  NewMcpServerInput,
} from "../../contracts/ipc";
import { resolveRepoWorkspaceId } from "../../contracts/workspace-roots";
import { decodeTaskWorkbenchTemplate, type TaskWorkbenchTemplate } from "../../contracts/workbench";
import { composerImageSavedSkipMessage } from "../../contracts/composer-attachments";
import { extensionToolLabels } from "../../contracts/tool-labels";
import { quarantinePersistedComposerAttachments } from "../ipc/composer-attachment-pixels";
import { SessionStateMap, type QueuedComposerEditState } from "../conversation/session-state-map";
import {
  createEmptyExtensionUiState,
  serializeExtensionUiState,
} from "../conversation/session-state-map";
import {
  EXTENSION_NOTICE_TIMEOUT_MS,
  appendExtensionNotice,
  extensionNoticeFromRequest,
  extensionNoticeTimerId,
  removeExtensionNotice,
} from "../extensions/extension-notices";
import { appWorktreeRootMatcher } from "../platform/worktrees/app-worktree-roots";
import { GitWorktreeManager } from "../platform/worktrees/worktree-manager";
import { createWorkspaceOwner, type WorkspaceOwner } from "../workspace/app-store-workspace";
import { resolveExtensionFlags, type ResolvedExtensionFlags } from "../workspace/extension-flags";
import {
  createConversationOwner,
  type ConversationOwner,
} from "../conversation/app-store-composer";
import * as orchestration from "../orchestration/app-store-orchestration";
import type { ChildThreadToolInput } from "../orchestration/orchestration-runtime";
import { SessionEventRecorder } from "../diagnostics/session-events";
import {
  createOrchestrationOwner,
  type OrchestrationOwner,
} from "../orchestration/app-store-orchestration";
import {
  createScheduledTaskOwner,
  isScheduledTaskInFlight,
  type ScheduledTaskOwner,
} from "../scheduled-tasks/app-store-scheduled-tasks";
import { earliestScheduledWakeAt } from "../scheduled-tasks/scheduled-task-schedule";
import { GenerativeUiQuestions } from "../generative-ui/generative-ui-runtime";
import {
  isClaudeLimitFailure,
  LIMIT_CONTINUE_INSTRUCTION,
  LIMIT_CONTINUE_TITLE_PREFIX,
  MAX_LIMIT_CONTINUES,
} from "../usage/limit-resume";
import {
  readScheduledTasksFile,
  writeScheduledTasksFile,
} from "../scheduled-tasks/scheduled-task-store";
import {
  isSessionActivelyViewed,
  isSessionVisibleInWindow,
} from "../conversation/session-visibility";

type StateListener = (state: DesktopAppState) => void;
type SelectedTranscriptListener = (payload: SelectedTranscriptRecord | null) => void;
type SessionEventListener = (
  event: SessionDriverEvent,
  state: DesktopAppState,
) => void | Promise<void>;
type ExtensionUiDialogRequest = Extract<
  SessionDriverEvent,
  { type: "hostUiRequest" }
>["request"] & {
  readonly requestId: string;
  readonly timeoutMs?: number;
};
export interface DesktopAppStoreOptions {
  readonly userDataDir: string;
  readonly initialWorkspacePaths: readonly string[];
  readonly getWindow?: () => BrowserWindow | null;
  readonly shouldKeepSessionDialogs?: (sessionRef: SessionRef) => boolean;
  readonly driverOptions?: Pick<
    PiSdkDriverConfig,
    | "builtinExtensions"
    | "desktopExtensions"
    | "onTurnCaptureBoundary"
    | "openUrl"
    | "turnCaptureTimeoutMs"
  >;
  /** When a turn stopped by the Claude usage limit should continue (epoch ms). Unset: never auto-continue. */
  readonly limitResumeAt?: () => Promise<number>;
  readonly generateThreadTitleOverride?: (
    workspace: WorkspaceRef,
    options: GenerateThreadTitleOptions,
  ) => Promise<string | null | undefined>;
}

function traceStartupDuration(stage: string, startedAt: number): void {
  startupTrace(`${stage}: ${Math.round(performance.now() - startedAt)}ms`);
}

const traceStartupPromise = startupTraceStage;

export class DesktopAppStore {
  /** ask_user questions waiting for the person; the generative UI extension asks through it. */
  readonly generativeUiQuestions = new GenerativeUiQuestions();
  private state = createEmptyDesktopAppState();
  private readonly listeners = new Set<StateListener>();
  /** Monotonic publish counter; emit() stamps every published state with it. */
  private publishRevision = 1;
  /** Serialize full-state refreshes so stale async builders cannot publish over newer state. */
  private refreshStateQueue: Promise<void> = Promise.resolve();
  private readonly selectedTranscriptListeners = new Set<SelectedTranscriptListener>();
  private readonly sessionEventListeners = new Set<SessionEventListener>();
  private readonly sessionEventQueues = new Map<string, Promise<void>>();
  /**
   * Trailing-edge coalescers for per-session command refreshes, keyed by session
   * key. A refresh request that arrives while one is already in flight marks it
   * dirty instead of starting another driver round-trip; the runner then does one
   * trailing refresh so the final state is never dropped.
   */
  private readonly sessionCommandRefreshers = new Map<string, { dirty: boolean }>();
  /**
   * Coalesce token-level assistantDelta / redundant sessionUpdated publishes so
   * the renderer does not apply a full DesktopAppState snapshot per token.
   */
  private readonly streamingUiPublisher = new StreamingUiPublisher((sessionRef) => {
    this.streamingStatePublisher.request();
    this.publishSelectedTranscriptFor(sessionRef);
  });
  /** App state for streaming ticks: the sidebar preview, at STREAMING_STATE_PUBLISH_INTERVAL_MS. */
  private readonly streamingStatePublisher = new TrailingThrottle(() => this.emit());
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
  /** Cached session schema info (version-skew flag) projected onto the transcript payload. */
  private readonly sessionSchemaInfoCache = new Map<string, SessionSchemaInfo>();
  private readonly sessionSchemaInfoInFlight = new Set<string>();
  private readonly driver: PiSdkDriver;
  private readonly catalogStore: JsonCatalogStore;
  private readonly worktreeManager: GitWorktreeManager;
  private readonly worktreeRoot: string;
  private readonly isAppWorktreePath: (path: string) => Promise<boolean>;
  private readonly uiStateFilePath: string;
  private readonly scheduledTasksFilePath: string;
  private scheduledTasksWritable = false;
  private readonly attachmentStore: AttachmentStore;
  private readonly sessionState = new SessionStateMap();
  private readonly taskWorkbenchTemplatesBySession = new Map<string, TaskWorkbenchTemplate>();
  private readonly runtimeByWorkspace = new Map<string, RuntimeSnapshot>();
  private readonly extensionCommandCompatibilityByWorkspace = new Map<
    string,
    Map<string, ExtensionCommandCompatibilityRecord>
  >();
  private readonly pendingRuntimeCommandsBySession = new Map<
    string,
    PendingRuntimeCommandExecution
  >();
  private readonly reportedCompatibilityIssuesBySession = new Map<string, Set<string>>();
  private readonly initialWorkspacePaths: readonly string[];
  private readonly getWindow: () => BrowserWindow | null;
  private readonly shouldKeepSessionDialogs: (sessionRef: SessionRef) => boolean;
  private composerDraftSyncTarget: SessionRef | undefined;
  private composerDraftProjectionNonce = 0;
  private persistUiStateTimer: NodeJS.Timeout | undefined;
  private persistenceReadiness: "pending" | "ready" | "blocked" = "pending";
  private orchestrationSupervisionTimer: NodeJS.Timeout | undefined;
  private scheduledOrchestrationSupervisionRunAt: string | undefined;
  private scheduledTaskTimer: NodeJS.Timeout | undefined;
  private scheduledTaskWakeAt: string | undefined;
  private readonly extensionDialogTimeoutTimers = new Map<string, NodeJS.Timeout>();
  private readonly restoredSelectedSessionKeysAwaitingSelection = new Set<string>();
  private initPromise: Promise<void> | undefined;
  private selectionEpoch = 0;
  private refreshStateDepth = 0;
  private readonly conversationOwner: ConversationOwner;
  private readonly workspaceOwner: WorkspaceOwner;
  private readonly orchestrationOwner: OrchestrationOwner;
  private readonly scheduledTaskOwner: ScheduledTaskOwner;
  private readonly limitResumeAt: (() => Promise<number>) | undefined;
  /** Auto-continues per thread since its last finished turn, so a thread cannot loop forever. */
  private readonly limitContinues = new Map<string, number>();
  /** App-wide: built-in pi-gui extensions the user switched off in Settings. */
  private readonly disabledBuiltinExtensions = new Set<string>();
  /** Flag values last chosen in New thread, by root workspace: the next thread's defaults. */
  private readonly extensionFlagsByWorkspace = new Map<string, ExtensionFlagValues>();

  constructor(options: DesktopAppStoreOptions) {
    const catalogFilePath = join(options.userDataDir, "catalogs.json");
    this.catalogStore = new JsonCatalogStore({ catalogFilePath });
    // Pegasus's synced skills folder sits next to pi's agent folder (`.state/skills`).
    const sharedSkillDir = join(dirname(resolveAgentDir()), "skills");
    const driverOptions: PiSdkDriverConfig = {
      catalogStorage: this.catalogStore,
      ...(existsSync(sharedSkillDir) ? { sharedSkillDirs: [sharedSkillDir] } : {}),
      ...(options.driverOptions ?? {}),
      isBuiltinExtensionEnabled: (name) => !this.disabledBuiltinExtensions.has(name),
      extensionFlagValuesForSession: (sessionRef) =>
        this.sessionState.extensionFlagsBySession.get(sessionKey(sessionRef)),
      ...(options.generateThreadTitleOverride
        ? { generateThreadTitleOverride: options.generateThreadTitleOverride }
        : {}),
    };

    this.driver = new PiSdkDriver(driverOptions);
    this.worktreeRoot = join(options.userDataDir, "worktrees");
    this.isAppWorktreePath = appWorktreeRootMatcher(this.worktreeRoot);
    this.worktreeManager = new GitWorktreeManager({
      catalogStorage: this.catalogStore,
      isAppWorktreePath: this.isAppWorktreePath,
      setupTrustFilePath: join(options.userDataDir, "worktree-setup-trust.json"),
      onSetupChange: () => {
        void this.refreshState({ refreshWorktrees: false }).catch((error: unknown) => {
          console.warn("pi-gui: worktree setup state refresh failed", error);
        });
      },
    });
    this.uiStateFilePath = join(options.userDataDir, "ui-state.json");
    this.scheduledTasksFilePath = join(options.userDataDir, "scheduled-tasks.json");
    this.attachmentStore = new AttachmentStore(options.userDataDir);
    this.initialWorkspacePaths = options.initialWorkspacePaths;
    this.getWindow = options.getWindow ?? (() => null);
    this.shouldKeepSessionDialogs = options.shouldKeepSessionDialogs ?? (() => false);
    this.limitResumeAt = options.limitResumeAt;

    this.conversationOwner = createConversationOwner({
      driver: this.driver,
      conversationState: {
        activeAssistantMessageBySession: this.sessionState.activeAssistantMessageBySession,
        composerAttachmentsBySession: this.sessionState.composerAttachmentsBySession,
        composerDraftsBySession: this.sessionState.composerDraftsBySession,
        loadedTranscriptKeys: this.sessionState.loadedTranscriptKeys,
        sessionCommandsBySession: this.sessionState.sessionCommandsBySession,
        sessionConfigBySession: this.sessionState.sessionConfigBySession,
        sessionErrorsBySession: this.sessionState.sessionErrorsBySession,
        transcriptCache: this.sessionState.transcriptCache,
      },
      runtimeForWorkspace: (workspaceId) => this.runtimeByWorkspace.get(workspaceId),
      initialize: () => this.initialize(),
      refreshState: (refreshOptions) => this.refreshState(refreshOptions),
      emit: () => this.emit(),
      withError: (error) => this.withError(error),
      withSessionError: (sessionRef, error) => this.withSessionError(sessionRef, error),
      withErrorHandling: (fn) => this.withErrorHandling(fn),
      sessionFromState: (sessionRef) => this.sessionFromState(sessionRef),
      describeSession: (sessionRef) => {
        const workspaceEntry = this.state.workspaces.find(
          (entry) => entry.id === sessionRef.workspaceId,
        );
        const session = workspaceEntry?.sessions.find((entry) => entry.id === sessionRef.sessionId);
        return workspaceEntry && session
          ? { workspaceName: workspaceEntry.name, title: session.title, status: session.status }
          : undefined;
      },
      isSelectedSession: (sessionRef) =>
        this.state.selectedWorkspaceId === sessionRef.workspaceId &&
        this.state.selectedSessionId === sessionRef.sessionId,
      clearConversationError: () => {
        const selected = this.selectedSessionRef();
        if (selected) {
          this.sessionState.sessionErrorsBySession.delete(sessionKey(selected));
        }
        this.state = { ...this.state, lastError: undefined, revision: this.state.revision + 1 };
      },
      publishComposerAttachments: (sessionRef, attachments) => {
        this.state = {
          ...this.state,
          composerAttachments:
            this.state.selectedWorkspaceId === sessionRef.workspaceId &&
            this.state.selectedSessionId === sessionRef.sessionId
              ? cloneComposerAttachments(attachments)
              : this.state.composerAttachments,
          revision: this.state.revision + 1,
        };
      },
      applyLocalSessionUpdate: (sessionRef, update) => {
        this.state = {
          ...this.state,
          workspaces: this.state.workspaces.map((workspaceEntry) =>
            workspaceEntry.id === sessionRef.workspaceId
              ? {
                  ...workspaceEntry,
                  sessions: workspaceEntry.sessions.map((session) =>
                    session.id === sessionRef.sessionId
                      ? {
                          ...session,
                          title: update.title ?? session.title,
                          preview: update.preview ?? session.preview,
                          config: update.config,
                        }
                      : session,
                  ),
                }
              : workspaceEntry,
          ),
          lastError: undefined,
          revision: this.state.revision + 1,
        };
      },
      setComposerDraftForSession: (sessionRef, draft, source) =>
        this.setComposerDraftForSession(sessionRef, draft, source),
      ensureSessionReady: (sessionRef) => this.ensureSessionReady(sessionRef),
      refreshSessionCommandsFor: (sessionRef) => this.refreshSessionCommandsFor(sessionRef),
      getLearnedRuntimeCommandCompatibility: (workspaceId, command) =>
        this.getLearnedRuntimeCommandCompatibility(workspaceId, command),
      beginRuntimeCommandExecution: (sessionRef, command) =>
        this.beginRuntimeCommandExecution(sessionRef, command),
      finishRuntimeCommandExecution: (sessionRef, timestamp) =>
        this.finishRuntimeCommandExecution(sessionRef, timestamp),
      clearExtensionUiForSession: (sessionRef) => this.clearExtensionUiForSession(sessionRef),
      persistComposerAttachments: (key, attachments) =>
        this.persistComposerAttachments(key, attachments),
      schedulePersistUiState: () => this.schedulePersistUiState(),
      recordUserMessageRecency: (sessionRef) => this.recordUserMessageRecency(sessionRef),
      getQueuedComposerMessages: (sessionRef) => this.getQueuedComposerMessages(sessionRef),
      setQueuedComposerEditState: (sessionRef, editState) =>
        this.setQueuedComposerEditState(sessionRef, editState),
      getQueuedComposerEditState: (sessionRef) => this.getQueuedComposerEditState(sessionRef),
      reloadTranscriptFromDriver: (sessionRef) => this.reloadTranscriptFromDriver(sessionRef),
      publishSelectedTranscriptFor: (sessionRef) => this.publishSelectedTranscriptFor(sessionRef),
      clearPendingAutoTitle: (sessionRef) => this.clearPendingAutoTitle(sessionRef),
    });

    this.workspaceOwner = createWorkspaceOwner({
      driver: this.driver,
      catalogStore: this.catalogStore,
      worktreeManager: this.worktreeManager,
      worktreeRoot: this.worktreeRoot,
      isAppWorktreePath: this.isAppWorktreePath,
      setRuntimeSnapshot: (workspaceId, snapshot) => {
        this.runtimeByWorkspace.set(workspaceId, snapshot);
      },
      refreshRuntime: (workspaceRef) => this.driver.runtimeSupervisor.refreshRuntime(workspaceRef),
      initialize: () => this.initialize(),
      workspaceState: () => ({
        selectedWorkspaceId: this.state.selectedWorkspaceId,
        selectedSessionId: this.state.selectedSessionId,
        workspaces: structuredClone(this.state.workspaces),
      }),
      setActiveSession: (sessionRef) => {
        this.state = {
          ...this.state,
          selectedWorkspaceId: sessionRef.workspaceId,
          selectedSessionId: sessionRef.sessionId,
        };
      },
      seedSession: (snapshot) => {
        const key = sessionKey(snapshot.ref);
        this.sessionState.transcriptCache.set(key, []);
        this.sessionState.loadedTranscriptKeys.add(key);
        this.updateSessionConfig(snapshot.ref, snapshot.config);
        this.updateSessionUsage(snapshot.ref, snapshot.usage);
      },
      unpinSession: (sessionRef) => {
        const key = sessionKey(sessionRef);
        this.sessionState.pinnedAtBySession.delete(key);
        this.sessionState.pinnedSessionOrder = this.sessionState.pinnedSessionOrder.filter(
          (entry) => entry !== key,
        );
      },
      refreshState: (refreshOptions) => this.refreshState(refreshOptions),
      emit: () => this.emit(),
      withError: (error) => this.withError(error),
      withErrorHandling: (fn) => this.withErrorHandling(fn),
      selectSessionFast: (target) => this.selectSessionFast(target),
      workspaceRefFromState: (workspaceId) => this.workspaceRefFromState(workspaceId),
      selectedSessionRef: () => this.selectedSessionRef(),
      sessionFromState: (sessionRef) => this.sessionFromState(sessionRef),
      ensureSessionReady: (sessionRef) => this.ensureSessionReady(sessionRef),
      cancelPendingDialogsForSession: (sessionRef) =>
        this.cancelPendingDialogsForSession(sessionRef),
      clearPendingAutoTitle: (sessionRef) => this.clearPendingAutoTitle(sessionRef),
      updateSessionConfig: (sessionRef, config) => this.updateSessionConfig(sessionRef, config),
      buildCreateSessionOptions: (workspaceId) => this.buildCreateSessionOptions(workspaceId),
      resolveExtensionFlags: (workspaceId, requested) =>
        this.resolveExtensionFlags(workspaceId, requested),
      extensionFlagsForSession: (sessionRef) =>
        this.sessionState.extensionFlagsBySession.get(sessionKey(sessionRef)),
      recordExtensionFlags: (sessionRef, applied, workspaceDefaults) =>
        this.recordExtensionFlags(sessionRef, applied, workspaceDefaults),
      reloadTranscriptFromDriver: (sessionRef) => this.reloadTranscriptFromDriver(sessionRef),
      setPendingAutoTitle: (sessionRef, pending) => this.setPendingAutoTitle(sessionRef, pending),
      getPendingAutoTitle: (sessionRef) => this.getPendingAutoTitle(sessionRef),
      sendMessageToSession: (sessionRef, text, attachments, sendOptions) =>
        this.conversationOwner.sendMessageToSession(sessionRef, text, attachments, sendOptions),
    });

    this.orchestrationOwner = createOrchestrationOwner({
      driver: this.driver,
      initialize: () => this.initialize(),
      // No structuredClone, for the reason given in the state snapshot below: state is written
      // immutably, and this ran several times per session event, holding input for up to 0.7 s.
      orchestrationState: () => ({
        selectedWorkspaceId: this.state.selectedWorkspaceId,
        selectedSessionId: this.state.selectedSessionId,
        workspaces: this.state.workspaces,
        orchestrationChildren: this.state.orchestrationChildren,
      }),
      replaceOrchestrationChildren: (children) => {
        this.state = { ...this.state, orchestrationChildren: [...children] };
      },
      refreshState: (refreshOptions) => this.refreshState(refreshOptions),
      emit: () => this.emit(),
      withError: (error) => this.withError(error),
      persistUiState: () => this.persistUiState(),
      workspaceRefFromState: (workspaceId) => this.workspaceRefFromState(workspaceId),
      sessionFromState: (sessionRef) => this.sessionFromState(sessionRef),
      ensureSessionReady: (sessionRef) => this.ensureSessionReady(sessionRef),
      ensureSessionSubscription: (sessionRef) => this.ensureSessionSubscription(sessionRef),
      subscribeToSessionEvents: (listener) => this.subscribeToSessionEvents(listener),
      updateSessionConfig: (sessionRef, config) => this.updateSessionConfig(sessionRef, config),
      buildCreateSessionOptions: (workspaceId) => this.buildCreateSessionOptions(workspaceId),
      getQueuedComposerMessages: (sessionRef) => this.getQueuedComposerMessages(sessionRef),
      seedSession: (snapshot) => {
        const key = sessionKey(snapshot.ref);
        this.sessionState.transcriptCache.set(key, []);
        this.sessionState.loadedTranscriptKeys.add(key);
        this.updateSessionConfig(snapshot.ref, snapshot.config);
        this.updateSessionUsage(snapshot.ref, snapshot.usage);
      },
      transcriptFor: (sessionRef) =>
        this.sessionState.transcriptCache.get(sessionKey(sessionRef)) ?? [],
      transcriptForKey: (key) => this.sessionState.transcriptCache.get(key) ?? [],
      replaceTranscript: (sessionRef, transcript) => {
        this.sessionState.transcriptCache.set(sessionKey(sessionRef), [...transcript]);
      },
      isTranscriptLoaded: (sessionRef) =>
        this.sessionState.loadedTranscriptKeys.has(sessionKey(sessionRef)),
      getSessionError: (sessionRef) =>
        this.sessionState.sessionErrorsBySession.get(sessionKey(sessionRef)),
      setSessionError: (sessionRef, message) => {
        this.sessionState.sessionErrorsBySession.set(sessionKey(sessionRef), message);
      },
      submitComposerToSession: (sessionRef, text, attachments, submitOptions) =>
        this.conversationOwner.submitComposerToSession(
          sessionRef,
          text,
          attachments,
          submitOptions,
        ),
    });

    this.scheduledTaskOwner = createScheduledTaskOwner({
      driver: this.driver,
      initialize: () => this.initialize(),
      scheduledTasks: () => this.state.scheduledTasks,
      replaceScheduledTasks: (tasks) => {
        this.state = { ...this.state, scheduledTasks: [...tasks] };
      },
      persistScheduledTasks: () => this.persistScheduledTasks(),
      rescheduleScheduledTasks: () => this.scheduleScheduledTasks(),
      canWriteScheduledTasks: () => this.scheduledTasksWritable,
      emit: () => this.emit(),
      refreshState: (refreshOptions) => this.refreshState(refreshOptions),
      withError: (error) => this.withError(error),
      selectedWorkspaceId: () => this.state.selectedWorkspaceId,
      selectedSessionId: () => this.state.selectedSessionId,
      workspaces: () => this.state.workspaces,
      workspaceRefFromState: (workspaceId) => this.workspaceRefFromState(workspaceId),
      sessionFromState: (sessionRef) => this.sessionFromState(sessionRef),
      createForegroundSession: (input) => this.workspaceOwner.createSession(input),
      seedSession: (snapshot) => {
        const key = sessionKey(snapshot.ref);
        this.sessionState.transcriptCache.set(key, []);
        this.sessionState.loadedTranscriptKeys.add(key);
        this.updateSessionConfig(snapshot.ref, snapshot.config);
      },
      ensureSessionSubscription: (sessionRef) => this.ensureSessionSubscription(sessionRef),
      ensureSessionReady: (sessionRef) => this.ensureSessionReady(sessionRef),
      buildCreateSessionOptions: (workspaceId) => this.buildCreateSessionOptions(workspaceId),
      updateComposerDraft: (sessionRef, draft) =>
        this.conversationOwner.updateComposerDraft(sessionRef, draft),
      deliverBackgroundInstruction: (sessionRef, text) =>
        this.conversationOwner.deliverBackgroundInstruction(sessionRef, text),
      transcriptFor: (sessionRef) =>
        this.sessionState.transcriptCache.get(sessionKey(sessionRef)) ?? [],
    });
  }

  /* ── Lifecycle ──────────────────────────────────────────── */

  async initialize(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.initializeInternal();
    }
    return this.initPromise;
  }

  async getState(): Promise<DesktopAppState> {
    await this.initialize();
    return structuredClone(this.state);
  }

  async getTaskWorkbenchTemplate(target: SessionRef): Promise<TaskWorkbenchTemplate | null> {
    await this.initialize();
    this.requireWorkbenchTask(target);
    return structuredClone(this.taskWorkbenchTemplatesBySession.get(sessionKey(target)) ?? null);
  }

  async saveTaskWorkbenchTemplate(
    target: SessionRef,
    template: TaskWorkbenchTemplate,
  ): Promise<void> {
    await this.initialize();
    this.requireWorkbenchTask(target);
    const key = sessionKey(target);
    const validated = decodeTaskWorkbenchTemplate(template);
    const previous = this.taskWorkbenchTemplatesBySession.get(key);
    this.taskWorkbenchTemplatesBySession.set(key, validated);
    try {
      // No emit: a save must not rearrange another window showing this task.
      await this.persistUiState();
    } catch (error) {
      if (this.taskWorkbenchTemplatesBySession.get(key) === validated) {
        if (previous) this.taskWorkbenchTemplatesBySession.set(key, previous);
        else this.taskWorkbenchTemplatesBySession.delete(key);
      }
      throw error;
    }
  }

  private requireWorkbenchTask(target: SessionRef): void {
    if (this.persistenceReadiness !== "ready")
      throw new Error("Saved UI state is unavailable; repair or restore it before saving layouts.");
    if (!this.sessionFromState(target))
      throw new Error("Workbench task does not exist in this workspace.");
  }

  snapshot(): DesktopAppState {
    return structuredClone(this.state);
  }

  readState(): Readonly<DesktopAppState> {
    return this.state;
  }

  applyView(view: DesktopAppViewState): DesktopAppState {
    this.state = this.projectStateForView(view);
    return structuredClone(this.state);
  }

  findSessionRefByCwdAndSessionId(cwd: string, sessionId: string): SessionRef | undefined {
    const workspace = this.state.workspaces.find((entry) => resolve(entry.path) === resolve(cwd));
    return workspace?.sessions.some((session) => session.id === sessionId)
      ? { workspaceId: workspace.id, sessionId }
      : undefined;
  }

  async getStateForView(view: DesktopAppViewState): Promise<DesktopAppState> {
    await this.initialize();
    return this.projectStateForView(view);
  }

  async getSelectedTranscript(): Promise<SelectedTranscriptRecord | null> {
    await this.initialize();
    const sessionRef = this.selectedSessionRef();
    if (!sessionRef) {
      return null;
    }
    await this.ensureTranscriptLoaded(sessionRef);
    return this.buildSelectedTranscriptRecord(sessionRef);
  }

  /**
   * One chat's transcript without selecting it anywhere: a remote device draws a chat it opens from
   * this while its own view's selection (which sendText and the queue follow) catches up.
   */
  async getTranscriptFor(sessionRef: SessionRef): Promise<SelectedTranscriptRecord | null> {
    await this.initialize();
    if (!this.sessionFromState(sessionRef)) return null;
    await this.ensureTranscriptLoaded(sessionRef);
    return this.buildSelectedTranscriptRecord(sessionRef);
  }

  async getSelectedTranscriptForView(
    view: DesktopAppViewState,
  ): Promise<SelectedTranscriptRecord | null> {
    await this.initialize();
    const sessionRef = this.selectedSessionRefForView(view);
    if (!sessionRef) {
      return null;
    }
    await this.ensureTranscriptLoaded(sessionRef);
    return this.buildSelectedTranscriptRecord(sessionRef);
  }

  projectStateForView(
    view: DesktopAppViewState,
    state: DesktopAppState = this.state,
    previousView?: DesktopAppViewState,
  ): DesktopAppState {
    const selectedWorkspaceId = this.resolveViewWorkspaceId(view.selectedWorkspaceId, state);
    const selectedSessionId = this.resolveViewSessionId(
      selectedWorkspaceId,
      view.selectedSessionId,
      state,
    );
    const previousWorkspaceId = previousView
      ? this.resolveViewWorkspaceId(previousView.selectedWorkspaceId, state)
      : selectedWorkspaceId;
    const previousSessionId = previousView
      ? this.resolveViewSessionId(previousWorkspaceId, previousView.selectedSessionId, state)
      : selectedSessionId;
    const selectionChanged =
      selectedWorkspaceId !== previousWorkspaceId || selectedSessionId !== previousSessionId;
    const matchesStateSelection =
      selectedWorkspaceId === state.selectedWorkspaceId &&
      selectedSessionId === state.selectedSessionId;
    const syncTargetsProjectedSession =
      (state.composerDraftSyncSource === "extension-editor-text" ||
        state.composerDraftSyncSource === "persist" ||
        state.composerDraftSyncSource === "command" ||
        state.composerDraftSyncSource === "queued-message-edit") &&
      this.composerDraftSyncTarget?.workspaceId === selectedWorkspaceId &&
      this.composerDraftSyncTarget?.sessionId === selectedSessionId;
    const activeView = view.activeView ?? state.activeView;
    const sidebarCollapsed = view.sidebarCollapsed ?? state.sidebarCollapsed;

    // No structuredClone: state is written immutably everywhere (every mutation
    // path rebuilds the objects it touches), so a shallow spread is already a
    // stable snapshot, and every consumer either only reads it or ships it over
    // IPC, which structured-clones the payload itself. Deep-cloning here ran
    // twice per publish and dominated main-process CPU while a thread streamed.
    return {
      ...state,
      selectedWorkspaceId,
      selectedSessionId,
      activeView,
      sidebarCollapsed,
      composerDraft: this.resolveComposerDraft(selectedWorkspaceId, selectedSessionId),
      composerDraftSyncSource: selectionChanged
        ? "selection"
        : syncTargetsProjectedSession ||
            (matchesStateSelection &&
              state.composerDraftSyncSource !== "extension-editor-text" &&
              state.composerDraftSyncSource !== "persist" &&
              state.composerDraftSyncSource !== "command" &&
              state.composerDraftSyncSource !== "queued-message-edit")
          ? state.composerDraftSyncSource
          : "state",
      // A switch already carries its own selection sync. Reuse its nonce so the
      // push during the switch and the switch's IPC reply agree; a second nonce
      // made the reply re-apply the empty draft over text typed in between.
      // Reuse is safe: the renderer re-hydrates the draft whenever the thread changes.
      composerDraftSyncNonce:
        selectionChanged &&
        !(matchesStateSelection && state.composerDraftSyncSource === "selection")
          ? this.allocateComposerDraftSyncNonce(state.composerDraftSyncNonce)
          : state.composerDraftSyncNonce,
      composerAttachments: this.resolveComposerAttachments(selectedWorkspaceId, selectedSessionId),
      queuedComposerMessages: this.resolveQueuedComposerMessages(
        selectedWorkspaceId,
        selectedSessionId,
      ),
      editingQueuedMessageId: this.resolveEditingQueuedMessageId(
        selectedWorkspaceId,
        selectedSessionId,
      ),
      lastError:
        this.resolveSelectedSessionError(selectedWorkspaceId, selectedSessionId, false) ??
        (selectedSessionId ? undefined : state.lastError),
    };
  }

  async flushPersistence(): Promise<void> {
    this.streamingUiPublisher.clear();
    this.streamingStatePublisher.cancel();
    await this.initialize();
    if (this.persistUiStateTimer) {
      clearTimeout(this.persistUiStateTimer);
      this.persistUiStateTimer = undefined;
    }

    await this.persistUiState();
    await this.persistScheduledTasks();
  }

  private scheduleOrchestrationSupervision(): void {
    const nextRunAt = orchestration.nextSupervisionRunAt(this.state.orchestrationChildren);
    if (
      nextRunAt &&
      nextRunAt === this.scheduledOrchestrationSupervisionRunAt &&
      this.orchestrationSupervisionTimer
    ) {
      return;
    }
    if (this.orchestrationSupervisionTimer) {
      clearTimeout(this.orchestrationSupervisionTimer);
      this.orchestrationSupervisionTimer = undefined;
    }
    this.scheduledOrchestrationSupervisionRunAt = nextRunAt;
    if (!nextRunAt) {
      return;
    }
    const delayMs = Math.max(0, Date.parse(nextRunAt) - Date.now());
    this.orchestrationSupervisionTimer = setTimeout(() => {
      this.orchestrationSupervisionTimer = undefined;
      this.scheduledOrchestrationSupervisionRunAt = undefined;
      void this.runOrchestrationSupervisionTick().catch((error: unknown) => {
        console.error("[app-store] runOrchestrationSupervisionTick failed", error);
      });
    }, delayMs);
    this.orchestrationSupervisionTimer.unref?.();
  }

  private scheduleScheduledTasks(): void {
    if (!this.scheduledTasksWritable) {
      if (this.scheduledTaskTimer) {
        clearTimeout(this.scheduledTaskTimer);
        this.scheduledTaskTimer = undefined;
      }
      this.scheduledTaskWakeAt = undefined;
      return;
    }
    // A task whose run is still in flight re-arms the timer when that run settles.
    const nextRunAt = earliestScheduledWakeAt(
      this.state.scheduledTasks.filter((task) => !isScheduledTaskInFlight(task.id)),
    );
    if (nextRunAt && nextRunAt === this.scheduledTaskWakeAt && this.scheduledTaskTimer) {
      return;
    }
    if (this.scheduledTaskTimer) {
      clearTimeout(this.scheduledTaskTimer);
      this.scheduledTaskTimer = undefined;
    }
    this.scheduledTaskWakeAt = nextRunAt;
    if (!nextRunAt) {
      return;
    }
    const delayMs = Math.min(Math.max(0, Date.parse(nextRunAt) - Date.now()), 2_147_483_647);
    this.scheduledTaskTimer = setTimeout(() => {
      this.scheduledTaskTimer = undefined;
      this.scheduledTaskWakeAt = undefined;
      void this.fireDueScheduledTasks().catch((error: unknown) => {
        console.error("[app-store] fireDueScheduledTasks failed", error);
        this.scheduleScheduledTasks();
      });
    }, delayMs);
    this.scheduledTaskTimer.unref?.();
  }

  private async persistScheduledTasks(): Promise<void> {
    if (!this.scheduledTasksWritable) {
      return;
    }
    await writeScheduledTasksFile(this.scheduledTasksFilePath, this.state.scheduledTasks);
  }

  private async runOrchestrationSupervisionTick(): Promise<void> {
    await this.initialize();
    const result = this.orchestrationOwner.reconcileDueSupervisionLoops();
    if (result.changed) {
      await this.persistUiState();
      this.emit();
    }
    this.scheduleOrchestrationSupervision();
  }

  /** Run, tool and error lines for logs/events.ndjson (electron/diagnostics). */
  private readonly sessionEventRecorder = new SessionEventRecorder();

  async emitTestSessionEvent(event: SessionDriverEvent): Promise<void> {
    this.sessionEventRecorder.record(event);
    await this.initialize();
    await this.handleSessionEvent(event);
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    void this.getState()
      .then(listener)
      .catch(() => undefined);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeToSelectedTranscript(listener: SelectedTranscriptListener): () => void {
    this.selectedTranscriptListeners.add(listener);
    void this.getSelectedTranscript()
      .then(listener)
      .catch(() => undefined);
    return () => {
      this.selectedTranscriptListeners.delete(listener);
    };
  }

  subscribeToSessionEvents(listener: SessionEventListener): () => void {
    this.sessionEventListeners.add(listener);
    return () => {
      this.sessionEventListeners.delete(listener);
    };
  }

  /* ── Workspace methods (delegated) ─────────────────────── */

  async addWorkspace(path: string): Promise<DesktopAppState> {
    return this.workspaceOwner.addWorkspace(path);
  }

  getWorkspacePath(workspaceId: string): string | undefined {
    return this.state.workspaces.find((w) => w.id === workspaceId)?.path;
  }

  /** The current folders and their threads, for checks that must not wait on a state copy. */
  getWorkspaceRecords(): readonly WorkspaceRecord[] {
    return this.state.workspaces;
  }

  getSkillFilePath(workspaceId: string, filePath: string): string | undefined {
    return this.runtimeByWorkspace.get(workspaceId)?.skills.find((s) => s.filePath === filePath)
      ?.filePath;
  }

  getExtensionFilePath(workspaceId: string, filePath: string): string | undefined {
    return this.runtimeByWorkspace
      .get(workspaceId)
      ?.extensions.find((entry) => entry.path === filePath)?.path;
  }

  async renameWorkspace(workspaceId: string, displayName: string): Promise<DesktopAppState> {
    return this.workspaceOwner.renameWorkspace(workspaceId, displayName);
  }

  async removeWorkspace(workspaceId: string): Promise<DesktopAppState> {
    return this.workspaceOwner.removeWorkspace(workspaceId);
  }

  async reorderWorkspaces(order: readonly string[]): Promise<DesktopAppState> {
    await this.initialize();
    const primaryIds = new Set(
      this.state.workspaces.filter((w) => w.kind === "primary").map((w) => w.id),
    );
    const sanitized = [...new Set(order)].filter((id) => primaryIds.has(id));
    this.state = {
      ...this.state,
      workspaceOrder: sanitized,
      lastError: undefined,
      revision: this.state.revision + 1,
    };
    await this.persistUiState();
    return this.emit();
  }

  async reorderPinnedSessions(order: readonly string[]): Promise<DesktopAppState> {
    await this.initialize();
    const pinnedSessionOrder = reconcilePinnedSessionOrder(
      this.sessionState.pinnedAtBySession,
      order,
    );
    this.sessionState.pinnedSessionOrder = [...pinnedSessionOrder];
    this.state = {
      ...this.state,
      pinnedSessionOrder,
      lastError: undefined,
      revision: this.state.revision + 1,
    };
    await this.persistUiState();
    return this.emit();
  }

  async selectWorkspace(workspaceId: string): Promise<DesktopAppState> {
    return this.workspaceOwner.selectWorkspace(workspaceId);
  }

  async selectSession(target: WorkspaceSessionTarget): Promise<DesktopAppState> {
    return this.workspaceOwner.selectSession(target);
  }

  async selectSessionFast(target: WorkspaceSessionTarget): Promise<DesktopAppState> {
    await this.initialize();
    const sessionRef = toSessionRef(target);
    if (!this.sessionFromState(sessionRef)) {
      return this.withErrorHandling(async () =>
        this.refreshState({
          selectedWorkspaceId: target.workspaceId,
          selectedSessionId: target.sessionId,
          clearLastError: true,
          activeView: "threads",
        }),
      );
    }

    return this.withErrorHandling(async () => {
      const selectionEpoch = ++this.selectionEpoch;
      this.applyFastSessionSelection(sessionRef);
      try {
        await this.hydrateSelectedSessionAfterSelection(sessionRef, selectionEpoch, {
          markViewed: true,
        });
      } catch (error) {
        await this.handleSelectedSessionHydrationError(sessionRef, selectionEpoch, error);
      }
      return structuredClone(this.state);
    });
  }

  async renameSession(target: WorkspaceSessionTarget, title: string): Promise<DesktopAppState> {
    return this.workspaceOwner.renameSession(target, title);
  }

  async archiveSession(target: WorkspaceSessionTarget): Promise<DesktopAppState> {
    return this.workspaceOwner.archiveSession(target);
  }

  async unarchiveSession(target: WorkspaceSessionTarget): Promise<DesktopAppState> {
    return this.workspaceOwner.unarchiveSession(target);
  }

  async markSessionRead(target: WorkspaceSessionTarget): Promise<DesktopAppState> {
    await this.initialize();
    const sessionRef = toSessionRef(target);
    if (!this.sessionFromState(sessionRef)) {
      return this.withError(`Unknown session: ${target.workspaceId}:${target.sessionId}`);
    }
    if (!this.markSessionViewed(sessionRef)) {
      return structuredClone(this.state);
    }
    this.state = {
      ...this.state,
      lastError: undefined,
      revision: this.state.revision + 1,
    };
    await this.persistUiState();
    return this.emit();
  }

  /**
   * Snooze a chat until `until` (ISO time), or wake it now with null. A snoozed chat leaves the
   * sidebar; when its time comes it returns unread, so it shows under Needs you.
   */
  async setSessionSnoozed(
    target: WorkspaceSessionTarget,
    until: string | null,
  ): Promise<DesktopAppState> {
    await this.initialize();
    const sessionRef = toSessionRef(target);
    if (!this.sessionFromState(sessionRef)) {
      return this.withError(`Unknown session: ${target.workspaceId}:${target.sessionId}`);
    }
    const key = sessionKey(sessionRef);
    if (until !== null) {
      const at = Date.parse(until);
      if (!Number.isFinite(at) || at <= Date.now()) {
        return this.withError("Snooze until a time in the future.");
      }
      this.sessionState.snoozedUntilBySession.set(key, new Date(at).toISOString());
    } else {
      this.sessionState.snoozedUntilBySession.delete(key);
    }
    this.applySnoozeState();
    this.scheduleSnoozeWake();
    await this.persistUiState();
    return this.emit();
  }

  private snoozeWakeTimer: ReturnType<typeof setTimeout> | undefined;

  /** Wakes the snoozes that are due (unread again) and arms a timer for the next one. */
  private scheduleSnoozeWake(): void {
    if (this.snoozeWakeTimer) clearTimeout(this.snoozeWakeTimer);
    this.snoozeWakeTimer = undefined;
    const now = Date.now();
    let next = Number.POSITIVE_INFINITY;
    const woke = new Set<string>();
    let anyDue = false;
    const openKey = this.state.selectedSessionId
      ? sessionKey({
          workspaceId: this.state.selectedWorkspaceId,
          sessionId: this.state.selectedSessionId,
        })
      : undefined;
    for (const [key, until] of [...this.sessionState.snoozedUntilBySession]) {
      const at = Date.parse(until);
      if (at <= now) {
        anyDue = true;
        this.sessionState.snoozedUntilBySession.delete(key);
        // The open chat is being looked at; any other comes back unread (older than any activity).
        if (key !== openKey) {
          this.sessionState.lastViewedAtBySession.set(key, new Date(0).toISOString());
          woke.add(key);
        }
      } else {
        next = Math.min(next, at);
      }
    }
    if (anyDue) {
      this.applySnoozeState(woke);
      this.persistUiState()
        .then(() => this.emit())
        .catch((error: unknown) => console.warn("[snooze] waking a chat failed", error));
    }
    if (Number.isFinite(next)) {
      // setTimeout caps at ~24.8 days; a longer snooze re-arms when this fires.
      const delay = Math.min(next - now, 2_000_000_000);
      this.snoozeWakeTimer = setTimeout(() => this.scheduleSnoozeWake(), delay);
      this.snoozeWakeTimer.unref?.();
    }
  }

  /** Mirrors the snooze map onto the projected sessions and state. */
  private applySnoozeState(unread: ReadonlySet<string> = new Set()): void {
    const snoozed = this.sessionState.snoozedUntilBySession;
    this.state = {
      ...this.state,
      workspaces: this.state.workspaces.map((workspaceEntry) => ({
        ...workspaceEntry,
        sessions: workspaceEntry.sessions.map((entry) => {
          const key = sessionKey({ workspaceId: workspaceEntry.id, sessionId: entry.id });
          const until = snoozed.get(key);
          const wakeUnread = unread.has(key) && entry.status !== "running";
          if (until === entry.snoozedUntil && !wakeUnread) return entry;
          const { snoozedUntil: _previous, ...rest } = entry;
          return {
            ...rest,
            ...(until ? { snoozedUntil: until } : {}),
            ...(wakeUnread
              ? { hasUnseenUpdate: true, lastViewedAt: new Date(0).toISOString() }
              : {}),
          };
        }),
      })),
      snoozedUntilBySession: mapToRecord(snoozed),
      lastError: undefined,
      revision: this.state.revision + 1,
    };
  }

  async setSessionPinned(
    target: WorkspaceSessionTarget,
    pinned: boolean,
  ): Promise<DesktopAppState> {
    await this.initialize();
    const sessionRef = toSessionRef(target);
    const session = this.sessionFromState(sessionRef);
    if (!session) {
      return this.withError(`Unknown session: ${target.workspaceId}:${target.sessionId}`);
    }
    if (pinned && session.archivedAt) {
      return this.withError(
        `Cannot pin archived session: ${target.workspaceId}:${target.sessionId}`,
      );
    }

    const key = sessionKey(sessionRef);
    const currentPinnedAt = this.sessionState.pinnedAtBySession.get(key);
    const nextPinnedAt = pinned ? (currentPinnedAt ?? new Date().toISOString()) : undefined;
    if (currentPinnedAt === nextPinnedAt && session.pinnedAt === nextPinnedAt) {
      return structuredClone(this.state);
    }

    if (nextPinnedAt) {
      this.sessionState.pinnedAtBySession.set(key, nextPinnedAt);
      this.sessionState.pinnedSessionOrder = [
        key,
        ...this.sessionState.pinnedSessionOrder.filter((entry) => entry !== key),
      ];
    } else {
      this.sessionState.pinnedAtBySession.delete(key);
      this.sessionState.pinnedSessionOrder = this.sessionState.pinnedSessionOrder.filter(
        (entry) => entry !== key,
      );
    }

    const pinnedSessionOrder = reconcilePinnedSessionOrder(
      this.sessionState.pinnedAtBySession,
      this.sessionState.pinnedSessionOrder,
    );
    this.sessionState.pinnedSessionOrder = [...pinnedSessionOrder];
    this.state = {
      ...this.state,
      workspaces: this.state.workspaces.map((workspaceEntry) =>
        workspaceEntry.id === target.workspaceId
          ? {
              ...workspaceEntry,
              sessions: workspaceEntry.sessions.map((entry) =>
                entry.id === target.sessionId
                  ? {
                      ...entry,
                      pinnedAt: nextPinnedAt,
                    }
                  : entry,
              ),
            }
          : workspaceEntry,
      ),
      pinnedAtBySession: mapToRecord(this.sessionState.pinnedAtBySession),
      pinnedSessionOrder,
      lastError: undefined,
      revision: this.state.revision + 1,
    };
    await this.persistUiState();
    return this.emit();
  }

  async syncCurrentWorkspace(): Promise<DesktopAppState> {
    return this.workspaceOwner.syncCurrentWorkspace();
  }

  /* ── Worktree methods (delegated) ──────────────────────── */

  async createWorktree(input: CreateWorktreeInput): Promise<DesktopAppState> {
    return this.workspaceOwner.createWorktree(input);
  }

  async forkThread(input: ForkThreadInput): Promise<DesktopAppState> {
    return this.workspaceOwner.forkThread(input);
  }

  async removeWorktree(input: RemoveWorktreeInput): Promise<DesktopAppState> {
    return this.workspaceOwner.removeWorktree(input);
  }

  async approveWorktreeSetup(input: RemoveWorktreeInput): Promise<DesktopAppState> {
    return this.workspaceOwner.approveWorktreeSetup(input);
  }

  /* ── Composer methods (delegated) ──────────────────────── */

  async updateComposerDraft(
    sessionRef: SessionRef | undefined,
    composerDraft: string,
  ): Promise<DesktopAppState> {
    return this.conversationOwner.updateComposerDraft(sessionRef, composerDraft);
  }

  async addComposerAttachments(
    sessionRef: SessionRef | undefined,
    attachments: readonly ComposerAttachment[],
  ): Promise<DesktopAppState> {
    return this.conversationOwner.addComposerAttachments(sessionRef, attachments);
  }

  async removeComposerAttachment(
    sessionRef: SessionRef | undefined,
    attachmentId: string,
  ): Promise<DesktopAppState> {
    return this.conversationOwner.removeComposerAttachment(sessionRef, attachmentId);
  }

  async submitComposer(
    sessionRef: SessionRef | undefined,
    textInput: string,
    options?: { readonly deliverAs?: "steer" | "followUp" },
  ): Promise<DesktopAppState> {
    return this.conversationOwner.submitComposer(sessionRef, textInput, options);
  }

  /**
   * Sends remote text without reading or consuming this host window's composer draft/attachments.
   * Resolves once the message is queued or its run has started, not when the run ends: a run
   * outlasts the remote request's timeout, and a timed-out send made the Mac hand the sent text
   * back as a draft. A failure after the run started shows in the thread itself.
   */
  async deliverRemoteInstruction(
    sessionRef: SessionRef,
    text: string,
    deliverAs?: "steer",
    attachments: readonly ComposerAttachment[] = [],
  ): Promise<void> {
    await this.initialize();
    const wasRunning = this.sessionFromState(sessionRef)?.status === "running";
    const sending = this.conversationOwner.deliverBackgroundInstruction(
      sessionRef,
      text,
      deliverAs,
      attachments,
    );
    if (wasRunning) {
      await sending;
      return;
    }
    let started = false;
    void sending.catch((error: unknown) => {
      if (started) console.warn("[app-store] a remote message failed after its run started", error);
    });
    let unsubscribe = () => {};
    const runStarted = new Promise<void>((resolve) => {
      unsubscribe = this.subscribe(() => {
        if (this.sessionFromState(sessionRef)?.status === "running") resolve();
      });
    });
    try {
      await Promise.race([sending, runStarted]);
      started = true;
    } finally {
      unsubscribe();
    }
  }

  composerSubmitNeedsSenderView(sessionRef: SessionRef | undefined, textInput: string): boolean {
    return this.conversationOwner.composerSubmitNeedsSenderView(sessionRef, textInput);
  }

  async runExtensionCommand(sessionRef: SessionRef, command: string): Promise<DesktopAppState> {
    return this.conversationOwner.runExtensionCommand(sessionRef, command);
  }

  /** Shows why a card button did nothing, as the same toast an extension's notify uses. */
  reportExtensionActionFailure(sessionRef: SessionRef, error: unknown): DesktopAppState {
    const message = error instanceof Error ? error.message : String(error);
    this.addExtensionNotice(sessionRef, {
      id: `action-failure:${randomUUID()}`,
      level: "error",
      message: `Couldn't run that button: ${message}`,
      createdAt: new Date().toISOString(),
    });
    this.state = this.syncDerivedSessionState(
      { ...this.state, revision: this.state.revision + 1 },
      sessionRef,
    );
    return this.emit();
  }

  async editQueuedComposerMessage(
    sessionRef: SessionRef | undefined,
    messageId: string,
    currentDraft?: string,
  ): Promise<DesktopAppState> {
    return this.conversationOwner.editQueuedComposerMessage(sessionRef, messageId, currentDraft);
  }

  async cancelQueuedComposerEdit(sessionRef: SessionRef | undefined): Promise<DesktopAppState> {
    return this.conversationOwner.cancelQueuedComposerEdit(sessionRef);
  }

  async removeQueuedComposerMessage(
    sessionRef: SessionRef | undefined,
    messageId: string,
  ): Promise<DesktopAppState> {
    return this.conversationOwner.removeQueuedComposerMessage(sessionRef, messageId);
  }

  async steerQueuedComposerMessage(
    sessionRef: SessionRef | undefined,
    messageId: string,
  ): Promise<DesktopAppState> {
    return this.conversationOwner.steerQueuedComposerMessage(sessionRef, messageId);
  }

  async cancelCurrentRun(sessionRef: SessionRef | undefined): Promise<DesktopAppState> {
    await this.initialize();
    if (!sessionRef || !this.sessionFromState(sessionRef)) {
      return this.emit();
    }
    await this.orchestrationOwner.cancelChildRunsForParent(sessionRef);
    return this.conversationOwner.cancelCurrentRun(sessionRef);
  }

  /**
   * Stops every running chat except `keep` (the one that scheduled the update), so the update restart
   * interrupts nothing mid-write. Returns what was stopped; the restarted app tells each to continue.
   * A stopped child does not report to its parent: it is paused, not finished.
   */
  async pauseRunsForUpdate(keep: string | undefined): Promise<readonly SessionRef[]> {
    await this.initialize();
    const running = this.readState().workspaces.flatMap((workspace) =>
      workspace.sessions
        .filter((session) => session.status === "running" && session.id !== keep)
        .map((session) => ({ workspaceId: workspace.id, sessionId: session.id })),
    );
    for (const ref of running) orchestration.skipNextChildReport(ref.sessionId);
    await Promise.all(
      running.map((ref) =>
        this.driver.cancelCurrentRun(ref).catch((error: unknown) => {
          console.error("[self-update] pause failed", ref.sessionId, error);
        }),
      ),
    );
    return running;
  }

  async getSessionTree(target: WorkspaceSessionTarget): Promise<SessionTreeSnapshot> {
    await this.initialize();
    const sessionRef = toSessionRef(target);
    await this.ensureSessionReady(sessionRef);
    return this.driver.getSessionTree(sessionRef);
  }

  async navigateSessionTree(
    target: WorkspaceSessionTarget,
    targetId: string,
    options?: NavigateSessionTreeOptions,
  ): Promise<{ readonly state: DesktopAppState; readonly result: NavigateSessionTreeResult }> {
    await this.initialize();
    const sessionRef = toSessionRef(target);
    await this.ensureSessionReady(sessionRef);

    const result = await this.driver.navigateSessionTree(sessionRef, targetId, options);
    if (!result.cancelled && !result.aborted) {
      await this.reloadTranscriptFromDriver(sessionRef);
      await this.refreshSessionCommandsFor(sessionRef);
      const state = await this.refreshState({
        selectedWorkspaceId: target.workspaceId,
        selectedSessionId: target.sessionId,
        clearLastError: true,
        markSelectedSessionViewed: false,
      });
      return { state, result };
    }

    return {
      state: structuredClone(this.state),
      result,
    };
  }

  /* ── Session / thread methods (delegated) ───────────────── */

  async startThread(input: StartThreadInput): Promise<DesktopAppState> {
    return this.workspaceOwner.startThread(input);
  }

  async createSession(input: CreateSessionInput): Promise<DesktopAppState> {
    return this.workspaceOwner.createSession(input);
  }

  async sendChildThreadFollowUp(input: SendChildThreadFollowUpInput): Promise<DesktopAppState> {
    const state = await this.orchestrationOwner.sendChildThreadFollowUp(input);
    this.scheduleOrchestrationSupervision();
    return state;
  }

  async createChildThreadToolResult(parentRef: SessionRef, input: ChildThreadToolInput) {
    await this.initialize();
    return this.orchestrationOwner.createChildThreadToolResult(parentRef, input);
  }

  listThreadsToolResult(parentRef: SessionRef) {
    return this.orchestrationOwner.listThreadsToolResult(parentRef);
  }

  async readThreadToolResult(parentRef: SessionRef, threadId: string) {
    await this.initialize();
    return this.orchestrationOwner.readThreadToolResult(parentRef, threadId);
  }

  async sendMessageToThreadToolResult(
    parentRef: SessionRef,
    input: { readonly threadId: string; readonly message: string },
  ) {
    await this.initialize();
    return this.orchestrationOwner.sendMessageToThreadToolResult(parentRef, input);
  }

  async setChildSupervisionLoop(input: SetChildSupervisionLoopInput): Promise<DesktopAppState> {
    const state = await this.orchestrationOwner.setChildSupervisionLoopGate(input);
    this.scheduleOrchestrationSupervision();
    return state;
  }

  /**
   * A turn every Claude account refused for its usage limit continues by itself once an account
   * resets: a one-time scheduled task on the same thread, visible (and cancellable) under Scheduled.
   */
  private async continueAfterLimit(sessionRef: SessionRef, message: string): Promise<void> {
    if (!this.limitResumeAt || !isClaudeLimitFailure(message)) return;
    const key = sessionKey(sessionRef);
    const count = this.limitContinues.get(key) ?? 0;
    if (count >= MAX_LIMIT_CONTINUES) return;
    const session = this.sessionFromState(sessionRef);
    if (!session || session.archivedAt) return;
    const bound = this.state.scheduledTasks.some(
      (task) =>
        task.status === "active" &&
        task.target.kind === "existing-thread" &&
        task.target.workspaceId === sessionRef.workspaceId &&
        task.target.sessionId === sessionRef.sessionId,
    );
    if (bound) return;
    const at = await this.limitResumeAt();
    this.limitContinues.set(key, count + 1);
    await this.createScheduledTask({
      title: `${LIMIT_CONTINUE_TITLE_PREFIX}: ${session.title}`.slice(0, 120),
      instruction: LIMIT_CONTINUE_INSTRUCTION,
      schedule: { kind: "once", at: new Date(at).toISOString() },
      target: { kind: "existing-thread", ...sessionRef },
      originSessionId: sessionRef.sessionId,
    });
  }

  async createScheduledTask(input: CreateScheduledTaskInput): Promise<DesktopAppState> {
    const state = await this.scheduledTaskOwner.createScheduledTask(input);
    this.scheduleScheduledTasks();
    return state;
  }

  async updateScheduledTask(id: string, patch: UpdateScheduledTaskInput): Promise<DesktopAppState> {
    const state = await this.scheduledTaskOwner.updateScheduledTask(id, patch);
    this.scheduleScheduledTasks();
    return state;
  }

  async deleteScheduledTask(id: string): Promise<DesktopAppState> {
    const state = await this.scheduledTaskOwner.deleteScheduledTask(id);
    this.scheduleScheduledTasks();
    return state;
  }

  async beginScheduledTaskInterview(): Promise<DesktopAppState> {
    return this.scheduledTaskOwner.beginScheduledTaskInterview();
  }

  async fireDueScheduledTasks(now?: Date): Promise<DesktopAppState> {
    const state = await this.scheduledTaskOwner.fireDueScheduledTasks(now);
    this.scheduleScheduledTasks();
    return state;
  }

  async createScheduledTaskToolResult(parentRef: SessionRef, input: CreateScheduledTaskInput) {
    const result = await this.scheduledTaskOwner.createScheduledTaskToolResult(parentRef, input);
    this.scheduleScheduledTasks();
    return result;
  }

  async listScheduledTasksToolResult() {
    await this.initialize();
    return this.scheduledTaskOwner.listScheduledTasksToolResult();
  }

  async updateScheduledTaskToolResult(input: {
    readonly taskId: string;
    readonly patch: UpdateScheduledTaskInput;
  }) {
    const result = await this.scheduledTaskOwner.updateScheduledTaskToolResult(input);
    this.scheduleScheduledTasks();
    return result;
  }

  /* ── View / UI state ───────────────────────────────────── */

  async setActiveView(activeView: AppView): Promise<DesktopAppState> {
    await this.initialize();
    if (this.state.activeView === "threads" && activeView !== "threads") {
      const sessionRef = this.selectedSessionRef();
      if (sessionRef) {
        await this.cancelPendingDialogsForSession(sessionRef);
      }
    }
    this.state = {
      ...this.state,
      activeView,
      lastError: undefined,
      revision: this.state.revision + 1,
    };
    if (activeView === "threads") {
      this.markSelectedSessionViewedIfVisible();
    }
    await this.persistUiState();
    return this.emit();
  }

  async setSidebarCollapsed(sidebarCollapsed: boolean): Promise<DesktopAppState> {
    await this.initialize();
    if (this.state.sidebarCollapsed === sidebarCollapsed) {
      return structuredClone(this.state);
    }
    this.state = {
      ...this.state,
      sidebarCollapsed,
      lastError: undefined,
      revision: this.state.revision + 1,
    };
    await this.persistUiState();
    return this.emit();
  }

  /** An empty description removes it. */
  async setWorkspaceDescription(
    workspaceId: string,
    description: string,
  ): Promise<DesktopAppState> {
    await this.initialize();
    const { [workspaceId]: _previous, ...others } = this.state.workspaceDescriptions;
    const text = description.trim();
    this.state = {
      ...this.state,
      workspaceDescriptions: text ? { ...others, [workspaceId]: text } : others,
      lastError: undefined,
      revision: this.state.revision + 1,
    };
    await this.persistUiState();
    return this.emit();
  }

  async setThreadGrouping(threadGrouping: ThreadGrouping): Promise<DesktopAppState> {
    await this.initialize();
    if (this.state.threadGrouping === threadGrouping) {
      return structuredClone(this.state);
    }
    this.state = {
      ...this.state,
      threadGrouping,
      lastError: undefined,
      revision: this.state.revision + 1,
    };
    await this.persistUiState();
    return this.emit();
  }

  async setWorkspaceCollapsed(workspaceId: string, collapsed: boolean): Promise<DesktopAppState> {
    await this.initialize();
    const collapsedWorkspaceIds = new Set(this.state.collapsedWorkspaceIds);
    if (collapsedWorkspaceIds.has(workspaceId) === collapsed) {
      return structuredClone(this.state);
    }
    if (collapsed) collapsedWorkspaceIds.add(workspaceId);
    else collapsedWorkspaceIds.delete(workspaceId);
    this.state = {
      ...this.state,
      collapsedWorkspaceIds: [...collapsedWorkspaceIds],
      lastError: undefined,
      revision: this.state.revision + 1,
    };
    await this.persistUiState();
    return this.emit();
  }

  async setNotificationPreferences(
    preferences: Partial<NotificationPreferences>,
  ): Promise<DesktopAppState> {
    await this.initialize();
    this.state = {
      ...this.state,
      notificationPreferences: {
        ...this.state.notificationPreferences,
        ...preferences,
      },
      lastError: undefined,
      revision: this.state.revision + 1,
    };
    await this.persistUiState();
    return this.emit();
  }

  async setIntegratedTerminalShell(integratedTerminalShell: string): Promise<DesktopAppState> {
    await this.initialize();
    const normalizedShell = integratedTerminalShell.trim();
    if (this.state.integratedTerminalShell === normalizedShell) {
      return structuredClone(this.state);
    }
    this.state = {
      ...this.state,
      integratedTerminalShell: normalizedShell,
      lastError: undefined,
      revision: this.state.revision + 1,
    };
    await this.persistUiState();
    return this.emit();
  }

  async setEnableTransparency(enabled: boolean): Promise<DesktopAppState> {
    await this.initialize();
    if (this.state.enableTransparency === enabled) {
      return structuredClone(this.state);
    }
    this.state = {
      ...this.state,
      enableTransparency: enabled,
      lastError: undefined,
      revision: this.state.revision + 1,
    };
    await this.persistUiState();
    return this.emit();
  }

  async setThemeMode(themeMode: ThemeMode): Promise<DesktopAppState> {
    await this.initialize();
    if (!isThemeMode(themeMode)) {
      throw new Error(`Unsupported theme mode: ${String(themeMode)}`);
    }
    if (this.state.themeMode === themeMode) {
      return structuredClone(this.state);
    }
    this.state = {
      ...this.state,
      themeMode,
      lastError: undefined,
      revision: this.state.revision + 1,
    };
    await this.persistUiState();
    return this.emit();
  }

  async setThemePresetId(themePresetId: ThemePresetId): Promise<DesktopAppState> {
    await this.initialize();
    if (!isThemePresetId(themePresetId)) {
      throw new Error(`Unsupported theme preset: ${String(themePresetId)}`);
    }
    if (this.state.themePresetId === themePresetId) {
      return structuredClone(this.state);
    }
    this.state = {
      ...this.state,
      themePresetId,
      lastError: undefined,
      revision: this.state.revision + 1,
    };
    await this.persistUiState();
    return this.emit();
  }

  async setModelSettingsScopeMode(
    modelSettingsScopeMode: ModelSettingsScopeMode,
  ): Promise<DesktopAppState> {
    await this.initialize();
    if (this.state.modelSettingsScopeMode === modelSettingsScopeMode) {
      return this.emit();
    }
    if (modelSettingsScopeMode === "app-global") {
      await this.restoreGlobalModelSettings(this.state.globalModelSettings);
    }
    this.state = {
      ...this.state,
      modelSettingsScopeMode,
      lastError: undefined,
      revision: this.state.revision + 1,
    };
    await this.persistUiState();
    return this.refreshState({ clearLastError: true });
  }

  /* ── Runtime / model / provider settings ───────────────── */

  async loadWorkspaceRuntime(
    workspaceId: string,
    options: { readonly refresh?: boolean } = {},
  ): Promise<DesktopAppState> {
    await this.initialize();
    const workspace =
      workspaceId === GLOBAL_RUNTIME_WORKSPACE_ID
        ? this.driver.runtimeSupervisor.globalWorkspace()
        : this.workspaceRefFromState(workspaceId);
    if (!workspace) {
      throw new Error("Workspace not found.");
    }

    if (workspaceId === GLOBAL_RUNTIME_WORKSPACE_ID) {
      await this.loadGlobalRuntime(options.refresh);
    } else if (options.refresh) {
      this.runtimeByWorkspace.set(
        workspaceId,
        await this.driver.runtimeSupervisor.refreshRuntime(workspace),
      );
    } else {
      await this.ensureRuntimeLoaded(workspaceId);
    }

    const runtimeByWorkspace = await this.serializeRuntimeStateForCurrentWorkspaces();
    this.state = {
      ...this.state,
      runtimeByWorkspace,
      lastError: undefined,
    };
    return this.emit();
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

  private async loadGlobalRuntime(refresh = false): Promise<void> {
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

  async setSessionModel(
    target: WorkspaceSessionTarget,
    provider: string,
    modelId: string,
  ): Promise<DesktopAppState> {
    return this.conversationOwner.setSessionModel(target, provider, modelId);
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

  async setSessionThinkingLevel(
    sessionRef: SessionRef,
    thinkingLevel: NonNullable<RuntimeSettingsSnapshot["defaultThinkingLevel"]>,
  ): Promise<DesktopAppState> {
    return this.conversationOwner.setSessionThinkingLevel(sessionRef, thinkingLevel);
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

  /**
   * Reloads open threads so they re-read their config; one failing does not stop the others. A
   * thread in the middle of a turn or compaction reloads when that ends, so its tools and MCP
   * connections are not torn down under it.
   */
  private async reloadOpenSessions(workspaceIds: readonly string[]): Promise<boolean> {
    const reloads = await Promise.allSettled(
      workspaceIds
        .flatMap((workspaceId) => this.sessionRefsForWorkspace(workspaceId))
        // The driver resets the thread's extension UI as it reloads (a "reset" host UI
        // request, before the extensions start again), whether now or after the turn.
        .map((sessionRef) => this.driver.reloadSessionWhenIdle(sessionRef)),
    );
    const failed = reloads.filter((result) => result.status === "rejected");
    for (const result of failed) {
      console.error("[app-store] reloading open threads failed", result.reason);
    }
    return failed.length === 0;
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

  /* ── Internal application infrastructure ──────────────── */

  private async initializeInternal(): Promise<void> {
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
      setTimeout(() => {
        void this.refreshState({
          refreshWorktrees: true,
          hydrateSelectedSession: false,
          markSelectedSessionViewed: false,
        })
          .then(() => this.workspaceOwner.reconcileWorktrees())
          .catch((error: unknown) => {
            void this.withError(error).catch((reportError: unknown) => {
              console.error(
                "[app-store] failed to publish startup worktree refresh error",
                reportError,
              );
            });
          });
      }, 0);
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

  private restorePersistedUiState(persisted: LegacyPersistedUiState): void {
    this.disabledBuiltinExtensions.clear();
    for (const name of persisted.disabledBuiltinExtensions ?? []) {
      this.disabledBuiltinExtensions.add(name);
    }
    this.taskWorkbenchTemplatesBySession.clear();
    for (const [key, template] of Object.entries(persisted.taskWorkbenchTemplatesBySession ?? {})) {
      this.taskWorkbenchTemplatesBySession.set(key, template);
    }
    this.state = {
      ...this.state,
      selectedWorkspaceId: persisted.selectedWorkspaceId ?? this.state.selectedWorkspaceId,
      selectedSessionId: persisted.selectedSessionId ?? this.state.selectedSessionId,
      activeView: persisted.activeView ?? this.state.activeView,
      composerDraft: persisted.composerDraft ?? this.state.composerDraft,
      modelSettingsScopeMode: persisted.modelSettingsScopeMode ?? this.state.modelSettingsScopeMode,
      globalModelSettings: persisted.appGlobalModelSettings ?? this.state.globalModelSettings,
      notificationPreferences: {
        ...this.state.notificationPreferences,
        ...persisted.notificationPreferences,
      },
      integratedTerminalShell:
        persisted.integratedTerminalShell ?? this.state.integratedTerminalShell,
      lastViewedAtBySession: persisted.lastViewedAtBySession ?? {},
      lastInteractedAtBySession: persisted.lastInteractedAtBySession ?? {},
      pinnedAtBySession: persisted.pinnedAtBySession ?? {},
      snoozedUntilBySession: persisted.snoozedUntilBySession ?? {},
      pinnedSessionOrder: persisted.pinnedSessionOrder ?? [],
      workspaceOrder: persisted.workspaceOrder ?? [],
      themeMode: persisted.themeMode ?? this.state.themeMode,
      themePresetId: persisted.themePresetId ?? this.state.themePresetId,
      sidebarCollapsed: persisted.sidebarCollapsed ?? this.state.sidebarCollapsed,
      threadGrouping: persisted.threadGrouping ?? "workspace",
      workspaceDescriptions: persisted.workspaceDescriptions ?? {},
      collapsedWorkspaceIds: persisted.collapsedWorkspaceIds ?? [],
      enableTransparency: persisted.enableTransparency ?? this.state.enableTransparency,
      orchestrationChildren: persisted.orchestrationChildren ?? [],
    };

    this.sessionState.lastViewedAtBySession.clear();
    for (const [key, viewedAt] of Object.entries(persisted.lastViewedAtBySession ?? {})) {
      if (viewedAt) {
        this.sessionState.lastViewedAtBySession.set(key, viewedAt);
      }
    }
    this.sessionState.lastInteractedAtBySession.clear();
    for (const [key, interactedAt] of Object.entries(persisted.lastInteractedAtBySession ?? {})) {
      if (interactedAt) {
        this.sessionState.lastInteractedAtBySession.set(key, interactedAt);
      }
    }
    this.sessionState.pinnedAtBySession.clear();
    for (const [key, pinnedAt] of Object.entries(persisted.pinnedAtBySession ?? {})) {
      if (pinnedAt) {
        this.sessionState.pinnedAtBySession.set(key, pinnedAt);
      }
    }
    this.sessionState.pinnedSessionOrder = reconcilePinnedSessionOrder(
      this.sessionState.pinnedAtBySession,
      persisted.pinnedSessionOrder ?? [],
    ).slice();
    this.sessionState.snoozedUntilBySession.clear();
    for (const [key, until] of Object.entries(persisted.snoozedUntilBySession ?? {})) {
      if (until && Number.isFinite(Date.parse(until))) {
        this.sessionState.snoozedUntilBySession.set(key, until);
      }
    }
    this.scheduleSnoozeWake();
    this.sessionState.composerDraftsBySession.clear();
    for (const [key, draft] of Object.entries(persisted.composerDraftsBySession ?? {})) {
      if (draft) {
        this.sessionState.composerDraftsBySession.set(key, draft);
      }
    }
    this.sessionState.extensionFlagsBySession.clear();
    for (const [key, flags] of Object.entries(persisted.extensionFlagsBySession ?? {})) {
      this.sessionState.extensionFlagsBySession.set(key, flags);
    }
    this.extensionFlagsByWorkspace.clear();
    for (const [workspaceId, flags] of Object.entries(persisted.extensionFlagsByWorkspace ?? {})) {
      this.extensionFlagsByWorkspace.set(workspaceId, flags);
    }
    this.extensionCommandCompatibilityByWorkspace.clear();
    for (const [workspaceId, records] of restoreCompatibilityByWorkspace(
      persisted.extensionCommandCompatibilityByWorkspace,
    )) {
      this.extensionCommandCompatibilityByWorkspace.set(workspaceId, records);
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

  private async migrateLegacyPersistence(persisted: LegacyPersistedUiState): Promise<number> {
    const attachmentEntries = Object.entries(persisted.composerAttachmentsBySession ?? {});
    const skippedCounts = await Promise.all(
      attachmentEntries.map(async ([key, attachments]) => {
        const cloned = cloneComposerAttachments(attachments as readonly ComposerAttachment[]);
        const quarantined = quarantinePersistedComposerAttachments(cloned);
        if (quarantined.kept.length > 0) {
          this.sessionState.composerAttachmentsBySession.set(key, quarantined.kept);
          await this.attachmentStore.write(key, quarantined.kept);
        }
        return quarantined.skipped;
      }),
    );
    return skippedCounts.reduce((total, count) => total + count, 0);
  }

  private async validatePersistedAttachments(): Promise<number> {
    const keys = await this.attachmentStore.listKeys();
    const skippedCounts = await Promise.all(
      keys.map(async (key) => {
        const attachments = await this.attachmentStore.read(key);
        if (!attachments) {
          return 0;
        }
        return quarantinePersistedComposerAttachments(attachments).skipped;
      }),
    );
    return skippedCounts.reduce((total, count) => total + count, 0);
  }

  async refreshState(options: RefreshStateOptions = {}): Promise<DesktopAppState> {
    const previousRefresh = this.refreshStateQueue;
    const refresh = previousRefresh
      .catch(() => undefined)
      .then(() => this.refreshStateNow(options));
    this.refreshStateQueue = refresh.then(
      () => undefined,
      () => undefined,
    );
    return refresh;
  }

  private async refreshStateNow(options: RefreshStateOptions): Promise<DesktopAppState> {
    this.refreshStateDepth += 1;
    try {
      const previousSelectedKey = this.currentSelectedSessionKey();
      const selectionAtStart = {
        workspaceId: this.state.selectedWorkspaceId,
        sessionId: this.state.selectedSessionId,
      };
      const [workspacesSnapshot, sessionsSnapshot] = await traceStartupPromise(
        "refresh catalog snapshots",
        () => Promise.all([this.driver.listWorkspaces(), this.driver.listSessions()]),
      );
      const worktreeEntries = options.refreshWorktrees
        ? await traceStartupPromise("refresh workspace worktrees", () =>
            this.workspaceOwner.syncAndListWorktrees(workspacesSnapshot.workspaces),
          )
        : (
            await traceStartupPromise("read catalog worktrees", () =>
              this.catalogStore.worktrees.listWorktrees(),
            )
          ).worktrees;

      await traceStartupPromise("prune stale session state", () =>
        this.pruneStaleSessionSubscriptions(sessionsSnapshot.sessions),
      );
      await traceStartupPromise("ensure running session subscriptions", () =>
        this.ensureSubscriptionsForSessions(sessionsSnapshot.sessions),
      );

      const selectedWorkspaceId = resolveSelectedWorkspaceIdFromCatalog(
        options.selectedWorkspaceId ?? this.state.selectedWorkspaceId,
        workspacesSnapshot.workspaces,
      );
      const selectedSessionId = resolveSelectedSessionIdFromCatalog(
        selectedWorkspaceId,
        options.selectedSessionId ?? this.state.selectedSessionId,
        sessionsSnapshot.sessions,
      );

      if (selectedWorkspaceId && selectedSessionId && options.hydrateSelectedSession !== false) {
        const sessionRef = {
          workspaceId: selectedWorkspaceId,
          sessionId: selectedSessionId,
        };
        await this.ensureSessionReady(sessionRef);
        await this.ensureComposerAttachmentsLoaded(sessionRef);
      }

      const workspaces = buildWorkspaceRecords(
        workspacesSnapshot.workspaces,
        worktreeEntries,
        sessionsSnapshot.sessions,
        this.sessionState.transcriptCache,
        this.sessionState.runningSinceBySession,
        this.sessionState.sessionConfigBySession,
        this.sessionState.lastViewedAtBySession,
        this.sessionState.lastInteractedAtBySession,
        this.sessionState.pinnedAtBySession,
        this.sessionState.snoozedUntilBySession,
      );
      const worktreesByWorkspace = buildWorktreeRecords(
        workspacesSnapshot.workspaces,
        worktreeEntries,
        (path) => this.worktreeManager.setupFor(path),
      );
      const liveWorkspaceIds = new Set(workspaces.map((w) => w.id));
      for (const wsId of this.runtimeByWorkspace.keys()) {
        if (!liveWorkspaceIds.has(wsId) && wsId !== GLOBAL_RUNTIME_WORKSPACE_ID) {
          this.runtimeByWorkspace.delete(wsId);
        }
      }
      for (const workspaceId of this.extensionCommandCompatibilityByWorkspace.keys()) {
        if (!liveWorkspaceIds.has(workspaceId)) {
          this.extensionCommandCompatibilityByWorkspace.delete(workspaceId);
        }
      }
      for (const workspaceId of this.extensionFlagsByWorkspace.keys()) {
        if (!liveWorkspaceIds.has(workspaceId)) this.extensionFlagsByWorkspace.delete(workspaceId);
      }

      if (selectedWorkspaceId && !this.runtimeByWorkspace.has(selectedWorkspaceId)) {
        await this.ensureRuntimeLoaded(selectedWorkspaceId, workspacesSnapshot.workspaces);
      }
      // Inactive project runtimes load when selected; extension discovery must not block startup.
      for (const runtime of this.runtimeByWorkspace.values()) {
        pruneCompatibilityForRuntimeSnapshot(
          this.extensionCommandCompatibilityByWorkspace,
          runtime,
        );
      }
      const liveGlobalModelSettings = await traceStartupPromise("live global model settings", () =>
        this.loadLiveGlobalModelSettings(
          workspacesSnapshot.workspaces,
          selectedWorkspaceId || workspacesSnapshot.workspaces[0]?.workspaceId,
        ),
      );
      const globalModelSettings =
        this.state.modelSettingsScopeMode === "per-repo" &&
        hasStoredModelSettings(this.state.globalModelSettings)
          ? this.state.globalModelSettings
          : liveGlobalModelSettings;
      if (
        this.state.modelSettingsScopeMode === "per-repo" &&
        hasStoredModelSettings(globalModelSettings) &&
        !modelSettingsEqual(globalModelSettings, liveGlobalModelSettings)
      ) {
        await this.restoreGlobalModelSettings(
          globalModelSettings,
          workspacesSnapshot.workspaces,
          selectedWorkspaceId,
        );
      }
      const scopedModelSettingsByWorkspace =
        this.state.modelSettingsScopeMode === "per-repo"
          ? await this.loadScopedModelSettingsByWorkspace(
              workspaces,
              workspacesSnapshot.workspaces,
              globalModelSettings,
            )
          : undefined;
      const runtimeByWorkspace = this.serializeEffectiveRuntimeState(
        workspaces,
        scopedModelSettingsByWorkspace,
      );
      const pinnedSessionOrder = reconcilePinnedSessionOrder(
        this.sessionState.pinnedAtBySession,
        this.sessionState.pinnedSessionOrder,
      );
      this.sessionState.pinnedSessionOrder = [...pinnedSessionOrder];

      // Refreshes run outside the window action queue (a send refreshes when its
      // turn ends), so a thread switch can land while this one awaits. That
      // switch is newer than the selection resolved above: keep it, its view
      // and its draft. The switch hydrates its own thread.
      const selectionMoved =
        this.state.selectedWorkspaceId !== selectionAtStart.workspaceId ||
        this.state.selectedSessionId !== selectionAtStart.sessionId;
      const selection = selectionMoved
        ? { workspaceId: this.state.selectedWorkspaceId, sessionId: this.state.selectedSessionId }
        : { workspaceId: selectedWorkspaceId, sessionId: selectedSessionId };
      const draftOptions: RefreshStateOptions = selectionMoved
        ? { ...options, composerDraft: undefined, composerDraftSyncSource: undefined }
        : options;
      const activeView = selectionMoved
        ? this.state.activeView
        : (options.activeView ?? this.state.activeView);
      const composerDraftSync = this.resolveComposerDraftSync(
        selection.workspaceId,
        selection.sessionId,
        draftOptions,
      );
      this.state = {
        ...this.state,
        workspaces,
        worktreesByWorkspace,
        selectedWorkspaceId: selection.workspaceId,
        selectedSessionId: selection.sessionId,
        activeView,
        runtimeByWorkspace,
        sessionCommandsBySession: mapToRecord(this.sessionState.sessionCommandsBySession),
        sessionUsageBySession: mapToRecord(this.sessionState.sessionUsageBySession),
        sessionExtensionUiBySession: this.serializeSessionExtensionUiState(),
        extensionCommandCompatibilityByWorkspace: serializeCompatibilityByWorkspace(
          this.extensionCommandCompatibilityByWorkspace,
        ),
        extensionFlagsByWorkspace: mapToRecord(this.extensionFlagsByWorkspace),
        extensionFlagsBySession: mapToRecord(this.sessionState.extensionFlagsBySession),
        orchestrationChildren: this.state.orchestrationChildren,
        lastViewedAtBySession: mapToRecord(this.sessionState.lastViewedAtBySession),
        lastInteractedAtBySession: mapToRecord(this.sessionState.lastInteractedAtBySession),
        pinnedAtBySession: mapToRecord(this.sessionState.pinnedAtBySession),
        snoozedUntilBySession: mapToRecord(this.sessionState.snoozedUntilBySession),
        pinnedSessionOrder,
        workspaceOrder: this.state.workspaceOrder,
        collapsedWorkspaceIds: this.state.collapsedWorkspaceIds.filter((id) =>
          liveWorkspaceIds.has(id),
        ),
        modelSettingsScopeMode: this.state.modelSettingsScopeMode,
        globalModelSettings,
        composerDraft:
          (!selection.workspaceId || !selection.sessionId) &&
          selection.workspaceId === this.state.selectedWorkspaceId &&
          selection.sessionId === this.state.selectedSessionId
            ? (draftOptions.composerDraft ?? this.state.composerDraft)
            : this.resolveComposerDraft(
                selection.workspaceId,
                selection.sessionId,
                draftOptions.composerDraft,
              ),
        composerDraftSyncSource: composerDraftSync.source,
        composerDraftSyncNonce: composerDraftSync.nonce,
        composerAttachments: this.resolveComposerAttachments(
          selection.workspaceId,
          selection.sessionId,
        ),
        queuedComposerMessages: this.resolveQueuedComposerMessages(
          selection.workspaceId,
          selection.sessionId,
        ),
        editingQueuedMessageId: this.resolveEditingQueuedMessageId(
          selection.workspaceId,
          selection.sessionId,
        ),
        lastError: this.resolveSelectedSessionError(
          selection.workspaceId,
          selection.sessionId,
          options.clearLastError,
        ),
        revision: this.state.revision + 1,
      };
      // Subagent sessions of the selected chat load in the background: opening 17 of them held the
      // first window back for 14 s. Their rows show from saved state until each one is ready.
      this.state = {
        ...this.state,
        orchestrationChildren: this.orchestrationOwner.projectOrchestrationChildren(),
      };
      this.scheduleOrchestrationChildHydration();
      this.scheduleOrchestrationSupervision();

      if (options.markSelectedSessionViewed ?? true) {
        this.markSelectedSessionViewedIfVisible();
      }

      if (options.persistState ?? true) {
        await traceStartupPromise("persist ui state", () => this.persistUiState());
      }
      const snapshot = options.emitState === false ? structuredClone(this.state) : this.emit();
      if (
        (options.publishSelectedTranscript ?? true) &&
        this.currentSelectedSessionKey() !== previousSelectedKey
      ) {
        this.publishSelectedTranscript();
      }
      return snapshot;
    } finally {
      this.refreshStateDepth = Math.max(0, this.refreshStateDepth - 1);
    }
  }

  private async pruneStaleSessionSubscriptions(
    sessions: readonly SessionCatalogEntry[],
  ): Promise<void> {
    const activeKeys = new Set(sessions.map((session) => sessionKey(session.sessionRef)));
    const persistedUiChanged = this.sessionState.prune(activeKeys);
    for (const key of this.sessionSchemaInfoCache.keys()) {
      if (!activeKeys.has(key)) {
        this.sessionSchemaInfoCache.delete(key);
      }
    }
    this.pruneOrphanedUiState(activeKeys, persistedUiChanged);
    await this.pruneOrphanedAttachmentFiles(activeKeys);
  }

  /** Drop ui-state entries for sessions that no longer exist in the catalog. */
  private pruneOrphanedUiState(activeKeys: Set<string>, alreadyChanged = false): void {
    let changed = this.sessionState.prunePersistedUiState(activeKeys) || alreadyChanged;
    for (const key of this.taskWorkbenchTemplatesBySession.keys()) {
      if (!activeKeys.has(key)) {
        this.taskWorkbenchTemplatesBySession.delete(key);
        changed = true;
      }
    }
    if (changed) {
      this.schedulePersistUiState();
    }
  }

  private async pruneOrphanedAttachmentFiles(activeKeys: Set<string>): Promise<void> {
    const keys = await this.attachmentStore.listKeys();
    await Promise.all(
      keys.filter((key) => !activeKeys.has(key)).map((key) => this.attachmentStore.remove(key)),
    );
  }

  private async ensureSubscriptionsForSessions(
    sessions: readonly SessionCatalogEntry[],
  ): Promise<void> {
    for (const session of sessions) {
      if (session.status !== "running") {
        continue;
      }
      await this.ensureSessionSubscription(session.sessionRef);
    }
  }

  async ensureSessionReady(sessionRef: SessionRef): Promise<SessionSnapshot | undefined> {
    await this.ensureTranscriptLoaded(sessionRef);
    let snapshot: SessionSnapshot | undefined;
    if (!this.sessionState.sessionSubscriptions.has(sessionKey(sessionRef))) {
      snapshot = await this.driver.openSession(sessionRef);
      this.updateSessionConfig(sessionRef, snapshot.config);
    }
    await this.ensureSessionSubscribed(sessionRef);
    await this.refreshSessionCommands(sessionRef);
    return snapshot;
  }

  async ensureSessionSubscription(sessionRef: SessionRef): Promise<void> {
    if (!this.sessionState.sessionSubscriptions.has(sessionKey(sessionRef))) {
      const snapshot = await this.driver.openSession(sessionRef);
      this.updateSessionConfig(sessionRef, snapshot.config);
      this.updateQueuedComposerMessages(sessionRef, snapshot.queuedMessages);
    }
    await this.ensureSessionSubscribed(sessionRef);
  }

  private async ensureTranscriptLoaded(sessionRef: SessionRef): Promise<void> {
    const key = sessionKey(sessionRef);
    if (this.sessionState.loadedTranscriptKeys.has(key)) {
      return;
    }

    const transcript = timelineFromDriverTranscript(
      await this.driver.getTranscript(sessionRef),
      extensionToolLabels(this.runtimeByWorkspace.get(sessionRef.workspaceId)),
    );
    this.sessionState.loadedTranscriptKeys.add(key);
    this.sessionState.transcriptCache.set(key, transcript);
    await this.recordSelectedTranscriptFileStat(sessionRef);
  }

  async reloadTranscriptFromDriver(sessionRef: SessionRef): Promise<void> {
    const key = sessionKey(sessionRef);
    const transcript = timelineFromDriverTranscript(
      await this.driver.getTranscript(sessionRef),
      extensionToolLabels(this.runtimeByWorkspace.get(sessionRef.workspaceId)),
    );
    this.sessionState.loadedTranscriptKeys.add(key);
    this.sessionState.transcriptCache.set(key, transcript);
    await this.recordSelectedTranscriptFileStat(sessionRef);
    this.publishSelectedTranscriptFor(sessionRef);
  }

  /* ── CLI ↔ GUI reconcile (startup / workspace switch / window focus) ─────── */

  /**
   * Reconcile the active workspace against pi's on-disk state when the window
   * gains focus (the Codex-style sync model — no live filesystem watcher). Runs
   * through a per-workspace serial queue so focus bursts never overlap or race.
   * A rejection is logged and swallowed so it can't wedge the queue.
   */
  private reconcileWorkspaceOnFocus(workspaceId: string): void {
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

  private async recordSelectedTranscriptFileStat(sessionRef: SessionRef): Promise<void> {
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
  private async recordSettingsSelfWrite(): Promise<void> {
    for (const file of this.settingsFileMtimes.keys()) {
      const mtimeMs = await statMtimeMs(file);
      if (mtimeMs !== undefined) {
        this.settingsFileMtimes.set(file, mtimeMs);
      }
    }
  }

  private invalidateSessionSchemaInfoForWorkspace(workspaceId: string): void {
    const prefix = `${workspaceId}:`;
    for (const key of this.sessionSchemaInfoCache.keys()) {
      if (key.startsWith(prefix)) {
        this.sessionSchemaInfoCache.delete(key);
      }
    }
  }

  private async ensureComposerAttachmentsLoaded(sessionRef: SessionRef): Promise<void> {
    const key = sessionKey(sessionRef);
    if (this.sessionState.composerAttachmentsBySession.has(key)) {
      return;
    }

    const attachments = await this.attachmentStore.read(key);
    if (attachments === undefined) {
      return;
    }
    const quarantined = quarantinePersistedComposerAttachments(
      cloneComposerAttachments(attachments),
    );
    this.sessionState.composerAttachmentsBySession.set(key, quarantined.kept);
  }

  private async ensureRuntimeLoaded(
    workspaceId: string,
    workspaces?: readonly { workspaceId: string; path: string; displayName: string }[],
  ): Promise<void> {
    if (this.runtimeByWorkspace.has(workspaceId)) {
      return;
    }

    const ws =
      this.workspaceRefFromState(workspaceId) ??
      workspaces?.find((entry) => entry.workspaceId === workspaceId);
    if (!ws) {
      return;
    }

    const snapshot = await traceStartupPromise("workspace runtime", () =>
      this.driver.runtimeSupervisor.getRuntimeSnapshot({
        workspaceId: ws.workspaceId,
        path: ws.path,
        displayName: ws.displayName,
      }),
    );
    this.runtimeByWorkspace.set(workspaceId, snapshot);
    // Seed the settings-file baseline so an external edit made before the first
    // focus is still detected as changed rather than swallowed by that first check.
    await this.seedSettingsMtimeBaseline(ws.path);
  }

  private async seedSettingsMtimeBaseline(workspacePath: string): Promise<void> {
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

  async ensureSessionSubscribed(sessionRef: SessionRef): Promise<void> {
    const key = sessionKey(sessionRef);
    if (this.sessionState.sessionSubscriptions.has(key)) {
      return;
    }

    const unsubscribe = this.driver.subscribe(sessionRef, (event) => {
      this.enqueueSessionEvent(event, key);
    });
    this.sessionState.sessionSubscriptions.set(key, unsubscribe);
  }

  /**
   * Serialize event handling per subscription key. The driver delivers events
   * synchronously but `handleSessionEvent` is async (it awaits refreshes,
   * persistence, listeners); firing each one with `void` let them interleave and
   * race the shared session state. A per-key FIFO queue runs them one at a time.
   * The chained promise is error-recovering — mirroring the driver's
   * `chainRecoveringEventQueue` shape — so a rejection is logged and swallowed
   * rather than leaving the tail rejected and freezing the queue for that session.
   */
  private enqueueSessionEvent(event: SessionDriverEvent, subscriptionKey: string): void {
    this.sessionEventRecorder.record(event);
    const previous = this.sessionEventQueues.get(subscriptionKey) ?? Promise.resolve();
    const next = previous
      .then(() => this.handleSessionEvent(event, subscriptionKey))
      .catch((error) => {
        console.error(`[app-store] session event queue error for ${subscriptionKey}`, error);
      });
    this.sessionEventQueues.set(subscriptionKey, next);
    void next
      .finally(() => {
        if (this.sessionEventQueues.get(subscriptionKey) === next) {
          this.sessionEventQueues.delete(subscriptionKey);
        }
      })
      .catch((error: unknown) => {
        console.error("[app-store] session event queue cleanup failed", error);
      });
  }

  private migrateSessionSubscriptionKey(sourceKey: string, targetKey: string): void {
    if (sourceKey === targetKey) {
      return;
    }

    const unsubscribe = this.sessionState.sessionSubscriptions.get(sourceKey);
    if (!unsubscribe) {
      return;
    }

    // An extension's newSession/fork switches the same pi runtime, and with it the
    // flags it loaded with, to a new session. A session that already has flags
    // (switchSession to an existing thread) keeps its own for its next reopen.
    const flags = this.sessionState.extensionFlagsBySession.get(sourceKey);
    if (flags && !this.sessionState.extensionFlagsBySession.has(targetKey)) {
      this.sessionState.extensionFlagsBySession.set(targetKey, flags);
      this.state = {
        ...this.state,
        extensionFlagsBySession: mapToRecord(this.sessionState.extensionFlagsBySession),
      };
      this.schedulePersistUiState();
    }

    if (this.sessionState.sessionSubscriptions.has(targetKey)) {
      unsubscribe();
      this.sessionState.sessionSubscriptions.delete(sourceKey);
      return;
    }

    this.sessionState.sessionSubscriptions.delete(sourceKey);
    this.sessionState.sessionSubscriptions.set(targetKey, unsubscribe);
  }

  async cancelPendingDialogsForSession(
    sessionRef: SessionRef,
    options: { readonly force?: boolean } = {},
  ): Promise<void> {
    if (!options.force && this.shouldKeepSessionDialogs(sessionRef)) {
      return;
    }
    const key = sessionKey(sessionRef);
    const uiState = this.sessionState.extensionUiBySession.get(key);
    if (!uiState || uiState.pendingDialogs.length === 0) {
      return;
    }

    const pendingDialogs = [...uiState.pendingDialogs];
    uiState.pendingDialogs = [];
    for (const dialog of pendingDialogs) {
      this.clearExtensionDialogTimeout(sessionRef, dialog.requestId);
    }
    this.state = this.syncDerivedSessionState(
      {
        ...this.state,
        revision: this.state.revision + 1,
      },
      sessionRef,
    );
    this.emit();
    await Promise.all(
      pendingDialogs.map((dialog) =>
        this.driver.respondToHostUiRequest(sessionRef, {
          requestId: dialog.requestId,
          cancelled: true,
        } satisfies HostUiResponse),
      ),
    );
  }

  async cancelPendingDialogsWithoutVisibleWindow(
    isSessionVisible: (sessionRef: SessionRef) => boolean,
  ): Promise<void> {
    await this.initialize();
    const pendingSessionRefs: SessionRef[] = [];
    for (const workspace of this.state.workspaces) {
      for (const session of workspace.sessions) {
        const sessionRef = { workspaceId: workspace.id, sessionId: session.id };
        const uiState = this.sessionState.extensionUiBySession.get(sessionKey(sessionRef));
        if (uiState && uiState.pendingDialogs.length > 0 && !isSessionVisible(sessionRef)) {
          pendingSessionRefs.push(sessionRef);
        }
      }
    }

    await Promise.all(
      pendingSessionRefs.map((sessionRef) =>
        this.cancelPendingDialogsForSession(sessionRef, { force: true }),
      ),
    );
  }

  async respondToHostUiRequest(
    sessionRef: SessionRef,
    response: HostUiResponse,
  ): Promise<DesktopAppState> {
    this.removePendingExtensionDialog(sessionRef, response.requestId);
    this.clearExtensionDialogTimeout(sessionRef, response.requestId);

    return this.withErrorHandling(async () => {
      await this.driver.respondToHostUiRequest(sessionRef, response);
      return this.refreshState({ clearLastError: true });
    });
  }

  async answerGenerativeUi(
    sessionRef: SessionRef,
    callId: string,
    answer: unknown,
  ): Promise<DesktopAppState> {
    return this.withErrorHandling(async () => {
      this.generativeUiQuestions.answer(sessionRef, callId, answer);
      return this.refreshState({ clearLastError: true });
    });
  }

  private async refreshSessionCommands(sessionRef: SessionRef): Promise<void> {
    const key = sessionKey(sessionRef);
    const commands = await this.driver.getSessionCommands(sessionRef);
    this.sessionState.sessionCommandsBySession.set(key, [...commands]);
  }

  async refreshSessionCommandsFor(sessionRef: SessionRef): Promise<void> {
    await this.refreshSessionCommands(sessionRef);
  }

  /**
   * Coalesce command refreshes for a single session. Status-change bursts
   * (`sessionUpdated`) used to await one `getSessionCommands` round-trip per
   * event on the serialized event queue, amplifying drain latency. Instead we run
   * at most one refresh at a time per session: requests arriving mid-flight mark
   * it dirty so exactly one trailing refresh runs afterward, keeping commands
   * correct for the final event without a redundant call per event. Runs detached
   * from the event queue and publishes the fresh commands itself once settled.
   */
  private refreshSessionCommandsCoalesced(sessionRef: SessionRef): void {
    const key = sessionKey(sessionRef);
    const existing = this.sessionCommandRefreshers.get(key);
    if (existing) {
      existing.dirty = true;
      return;
    }

    const entry = { dirty: false };
    this.sessionCommandRefreshers.set(key, entry);
    void (async () => {
      let refreshed = false;
      try {
        do {
          entry.dirty = false;
          if (!this.sessionState.sessionSubscriptions.has(key)) {
            break;
          }
          try {
            await this.refreshSessionCommands(sessionRef);
            refreshed = true;
          } catch (error) {
            // A transient refresh failure must not drop the trailing refresh a
            // later status-change event already requested: keep the dirty bit so
            // the loop re-runs for it instead of aborting the burst.
            console.error(`[app-store] coalesced session command refresh failed for ${key}`, error);
          }
        } while (entry.dirty);
      } finally {
        this.sessionCommandRefreshers.delete(key);
        // The session can close (deleting its commands + unsubscribing) while a
        // refresh is in flight; the resolved refresh would then resurrect a stale
        // commands entry for a gone session, so drop it instead of publishing.
        if (!this.sessionState.sessionSubscriptions.has(key)) {
          this.sessionState.sessionCommandsBySession.delete(key);
        } else if (refreshed) {
          this.state = this.syncDerivedSessionState(this.state, sessionRef);
          this.emit();
        }
      }
    })().catch((error: unknown) => {
      console.error("[app-store] session command refresh publication failed", error);
    });
  }

  getLearnedRuntimeCommandCompatibility(
    workspaceId: string,
    command: RuntimeCommandRecord,
  ): ExtensionCommandCompatibilityRecord | undefined {
    return getLearnedCommandCompatibility(
      this.extensionCommandCompatibilityByWorkspace,
      workspaceId,
      command,
    );
  }

  beginRuntimeCommandExecution(sessionRef: SessionRef, command: RuntimeCommandRecord): void {
    this.pendingRuntimeCommandsBySession.set(sessionKey(sessionRef), { command });
  }

  finishRuntimeCommandExecution(
    sessionRef: SessionRef,
    timestamp = new Date().toISOString(),
  ): PendingRuntimeCommandExecution | undefined {
    const key = sessionKey(sessionRef);
    const pending = this.pendingRuntimeCommandsBySession.get(key);
    if (!pending) {
      return undefined;
    }

    this.pendingRuntimeCommandsBySession.delete(key);
    if (!pending.blockedMessage) {
      recordLearnedCommandCompatibility(
        this.extensionCommandCompatibilityByWorkspace,
        sessionRef.workspaceId,
        {
          commandName: pending.command.name,
          extensionPath: pending.command.sourceInfo.path,
          status: "supported",
          message: "Observed working in pi-gui.",
          capability: "gui-safe",
          updatedAt: timestamp,
        },
      );
    }

    return pending;
  }

  clearExtensionUiForSession(sessionRef: SessionRef): void {
    const key = sessionKey(sessionRef);
    if (!this.sessionState.extensionUiBySession.has(key)) {
      return;
    }

    this.clearExtensionDialogTimeoutsForSession(sessionRef);
    this.sessionState.extensionUiBySession.delete(key);
    this.state = this.syncDerivedSessionState(this.state, sessionRef);
  }

  private async refreshSessionCommandsForWorkspace(workspaceId: string): Promise<void> {
    const sessionRefs = this.sessionRefsForWorkspace(workspaceId);
    await Promise.all(sessionRefs.map((sessionRef) => this.refreshSessionCommands(sessionRef)));
  }

  private reportExtensionCompatibilityIssue(
    sessionRef: SessionRef,
    issue: Extract<SessionDriverEvent, { type: "extensionCompatibilityIssue" }>["issue"],
    timestamp: string,
  ): void {
    const key = sessionKey(sessionRef);
    const pending = this.pendingRuntimeCommandsBySession.get(key);
    if (pending) {
      const message = `/${pending.command.name} requires terminal-only ${formatCapabilityLabel(issue.capability)} and is not supported in pi-gui yet. Use pi in the terminal for this command.`;
      pending.blockedMessage = message;
      recordLearnedCommandCompatibility(
        this.extensionCommandCompatibilityByWorkspace,
        sessionRef.workspaceId,
        {
          commandName: pending.command.name,
          extensionPath: pending.command.sourceInfo.path,
          status: "terminal-only",
          message,
          capability: issue.capability,
          updatedAt: timestamp,
        },
      );
      this.sessionState.sessionErrorsBySession.set(key, message);
      return;
    }

    const fingerprint = `${issue.extensionPath ?? "<unknown>"}:${issue.eventName ?? "<unknown>"}:${issue.capability}`;
    const seen = this.reportedCompatibilityIssuesBySession.get(key) ?? new Set<string>();
    if (seen.has(fingerprint)) {
      return;
    }

    seen.add(fingerprint);
    this.reportedCompatibilityIssuesBySession.set(key, seen);
    this.sessionState.sessionErrorsBySession.set(key, issue.message);
  }

  private sessionRefsForWorkspace(workspaceId: string): SessionRef[] {
    const workspace = this.state.workspaces.find((entry) => entry.id === workspaceId);
    if (!workspace) {
      return [];
    }

    return workspace.sessions
      .map((session) => ({
        workspaceId,
        sessionId: session.id,
      }))
      .filter((sessionRef) => {
        const key = sessionKey(sessionRef);
        return (
          (this.state.selectedWorkspaceId === workspaceId &&
            this.state.selectedSessionId === sessionRef.sessionId) ||
          this.sessionState.sessionCommandsBySession.has(key) ||
          this.sessionState.sessionSubscriptions.has(key)
        );
      });
  }

  private getOrCreateExtensionUiState(sessionRef: SessionRef) {
    const key = sessionKey(sessionRef);
    const existing = this.sessionState.extensionUiBySession.get(key);
    if (existing) {
      return existing;
    }

    const created = createEmptyExtensionUiState();
    this.sessionState.extensionUiBySession.set(key, created);
    return created;
  }

  private applyHostUiRequest(event: Extract<SessionDriverEvent, { type: "hostUiRequest" }>): void {
    const key = sessionKey(event.sessionRef);
    if (event.request.kind === "reset") {
      this.clearExtensionDialogTimeoutsForSession(event.sessionRef);
      this.sessionState.extensionUiBySession.delete(key);
      return;
    }
    if (event.request.kind === "dismiss") {
      this.clearExtensionDialogTimeout(event.sessionRef, event.request.requestId);
      this.removePendingExtensionDialog(event.sessionRef, event.request.requestId);
      return;
    }

    const uiState = this.getOrCreateExtensionUiState(event.sessionRef);
    applyHostUiRequestToExtensionUiState(uiState, event.request);

    switch (event.request.kind) {
      case "editorText":
        this.setComposerDraftForSession(
          event.sessionRef,
          event.request.text,
          "extension-editor-text",
        );
        break;
      case "notify":
        this.addExtensionNotice(
          event.sessionRef,
          extensionNoticeFromRequest(event.request, event.timestamp),
        );
        break;
      default:
        if (isExtensionUiDialogRequest(event.request)) {
          const dialog = event.request;
          this.clearExtensionDialogTimeout(event.sessionRef, dialog.requestId);
          uiState.pendingDialogs = [
            ...uiState.pendingDialogs.filter((entry) => entry.requestId !== dialog.requestId),
            dialog,
          ];
          this.scheduleExtensionDialogTimeout(event.sessionRef, dialog);
        }
        break;
    }
  }

  private extensionDialogTimeoutKey(sessionRef: SessionRef, requestId: string): string {
    return `${sessionKey(sessionRef)}:${requestId}`;
  }

  private clearExtensionDialogTimeout(sessionRef: SessionRef, requestId: string): void {
    const key = this.extensionDialogTimeoutKey(sessionRef, requestId);
    const timer = this.extensionDialogTimeoutTimers.get(key);
    if (!timer) {
      return;
    }
    clearTimeout(timer);
    this.extensionDialogTimeoutTimers.delete(key);
  }

  private clearExtensionDialogTimeoutsForSession(sessionRef: SessionRef): void {
    const prefix = `${sessionKey(sessionRef)}:`;
    for (const [key, timer] of this.extensionDialogTimeoutTimers) {
      if (!key.startsWith(prefix)) {
        continue;
      }
      clearTimeout(timer);
      this.extensionDialogTimeoutTimers.delete(key);
    }
  }

  private removePendingExtensionDialog(sessionRef: SessionRef, requestId: string): boolean {
    const key = sessionKey(sessionRef);
    const uiState = this.sessionState.extensionUiBySession.get(key);
    if (!uiState) {
      return false;
    }

    const nextDialogs = uiState.pendingDialogs.filter((entry) => entry.requestId !== requestId);
    if (nextDialogs.length === uiState.pendingDialogs.length) {
      return false;
    }

    uiState.pendingDialogs = nextDialogs;
    this.state = this.syncDerivedSessionState(
      {
        ...this.state,
        revision: this.state.revision + 1,
      },
      sessionRef,
    );
    this.emit();
    return true;
  }

  /** Notices share the dialog timer map, so session reset and close clear both. */
  private addExtensionNotice(sessionRef: SessionRef, notice: SessionExtensionNoticeRecord): void {
    const dropped = appendExtensionNotice(this.getOrCreateExtensionUiState(sessionRef), notice);
    for (const entry of dropped) {
      this.clearExtensionDialogTimeout(sessionRef, extensionNoticeTimerId(entry.id));
    }
    this.scheduleExtensionNoticeExpiry(sessionRef, notice.id);
  }

  private scheduleExtensionNoticeExpiry(sessionRef: SessionRef, noticeId: string): void {
    const timerId = extensionNoticeTimerId(noticeId);
    this.clearExtensionDialogTimeout(sessionRef, timerId);
    const timerKey = this.extensionDialogTimeoutKey(sessionRef, timerId);
    const timer = setTimeout(() => {
      this.extensionDialogTimeoutTimers.delete(timerKey);
      const uiState = this.sessionState.extensionUiBySession.get(sessionKey(sessionRef));
      if (!uiState || !removeExtensionNotice(uiState, noticeId)) {
        return;
      }
      this.state = this.syncDerivedSessionState(
        { ...this.state, revision: this.state.revision + 1 },
        sessionRef,
      );
      this.emit();
    }, EXTENSION_NOTICE_TIMEOUT_MS);
    this.extensionDialogTimeoutTimers.set(timerKey, timer);
  }

  private scheduleExtensionDialogTimeout(
    sessionRef: SessionRef,
    dialog: ExtensionUiDialogRequest,
  ): void {
    if (dialog.timeoutMs === undefined) {
      return;
    }

    const timerKey = this.extensionDialogTimeoutKey(sessionRef, dialog.requestId);
    const timer = setTimeout(() => {
      this.extensionDialogTimeoutTimers.delete(timerKey);
      this.removePendingExtensionDialog(sessionRef, dialog.requestId);
    }, dialog.timeoutMs);
    this.extensionDialogTimeoutTimers.set(timerKey, timer);
  }

  private async handleSessionEvent(
    event: SessionDriverEvent,
    subscriptionKey = sessionKey(event.sessionRef),
  ): Promise<void> {
    const key = sessionKey(event.sessionRef);
    if (subscriptionKey !== key) {
      this.migrateSessionSubscriptionKey(subscriptionKey, key);
    }
    // Apply-then-publish is wrapped so the finally always either emits or
    // schedules a coalesced emit. Token-level assistantDelta / redundant
    // sessionUpdated ticks must not publish a full app snapshot per token.
    // First running tick for a new runningRunId still emits immediately.
    try {
      const knownSession = this.sessionFromState(event.sessionRef);
      const shouldFollowSessionMutation =
        subscriptionKey !== key && this.currentSelectedSessionKey() === subscriptionKey;
      let refreshedFollowedSession = false;
      if (
        !knownSession &&
        (event.type === "sessionOpened" ||
          event.type === "sessionUpdated" ||
          event.type === "runCompleted" ||
          event.type === "hostUiRequest")
      ) {
        if (this.refreshStateDepth === 0) {
          await this.refreshState({
            selectedWorkspaceId:
              this.state.selectedWorkspaceId === event.sessionRef.workspaceId
                ? event.sessionRef.workspaceId
                : this.state.selectedWorkspaceId,
            selectedSessionId: shouldFollowSessionMutation
              ? event.sessionRef.sessionId
              : this.state.selectedSessionId,
            clearLastError: true,
          });
          refreshedFollowedSession = shouldFollowSessionMutation;
        } else {
          // The compensating reload that would pull this unknown session into
          // state is skipped while a refresh is already unwinding, and
          // applySessionEventState then silently no-ops for the missing session —
          // so the event (e.g. a rename) is dropped. Make that drop visible.
          console.warn(
            `[app-store] ${event.type} for unknown session ${key} skipped reload ` +
              `(refreshStateDepth=${this.refreshStateDepth}); event state not applied`,
          );
        }
      }

      switch (event.type) {
        case "assistantDelta":
          appendAssistantDelta(
            this.sessionState.transcriptCache,
            this.sessionState.activeAssistantMessageBySession,
            event.sessionRef,
            event.text,
          );
          break;
        case "assistantThinkingDelta":
          appendThinkingDelta(this.sessionState.transcriptCache, event.sessionRef, event.text);
          break;
        case "sessionOpened":
        case "runCompleted":
          this.updateSessionConfig(event.sessionRef, event.snapshot.config);
          this.updateSessionUsage(event.sessionRef, event.snapshot.usage);
          this.updateQueuedComposerMessages(event.sessionRef, event.snapshot.queuedMessages);
          await this.refreshSessionCommands(event.sessionRef);
          break;
        case "sessionUpdated":
          this.updateSessionConfig(event.sessionRef, event.snapshot.config);
          this.updateSessionUsage(event.sessionRef, event.snapshot.usage);
          this.updateQueuedComposerMessages(event.sessionRef, event.snapshot.queuedMessages);
          if (event.snapshot.status !== "running") {
            this.refreshSessionCommandsCoalesced(event.sessionRef);
          }
          break;
        case "runFailed":
          this.state = {
            ...this.state,
            lastError: event.error.message,
          };
          await this.refreshSessionCommands(event.sessionRef);
          break;
        case "extensionCompatibilityIssue":
          this.reportExtensionCompatibilityIssue(event.sessionRef, event.issue, event.timestamp);
          break;
        case "sessionClosed":
          this.clearExtensionDialogTimeoutsForSession(event.sessionRef);
          this.sessionState.extensionUiBySession.delete(key);
          this.sessionState.sessionCommandsBySession.delete(key);
          this.sessionState.sessionUsageBySession.delete(key);
          this.sessionState.queuedComposerMessagesBySession.delete(key);
          this.sessionState.queuedComposerEditsBySession.delete(key);
          this.clearPendingAutoTitle(event.sessionRef);
          this.pendingRuntimeCommandsBySession.delete(key);
          this.reportedCompatibilityIssuesBySession.delete(key);
          break;
        case "toolStarted":
        case "toolUpdated":
        case "toolFinished":
          break;
        case "hostUiRequest":
          this.applyHostUiRequest(event);
          break;
        default:
          break;
      }

      if (event.type === "sessionClosed") {
        this.sessionState.sessionSubscriptions.get(key)?.();
        this.sessionState.sessionSubscriptions.delete(key);
      }

      if (event.type === "runFailed") {
        this.sessionState.sessionErrorsBySession.set(key, event.error.message);
        void this.continueAfterLimit(event.sessionRef, event.error.message).catch((error) =>
          console.error(
            `[app-store] could not schedule a continue after the limit for ${key}`,
            error,
          ),
        );
      } else if (event.type === "runCompleted" || event.type === "sessionClosed") {
        this.sessionState.sessionErrorsBySession.delete(key);
        if (event.type === "runCompleted") this.limitContinues.delete(key);
      }

      applyTimelineEvent(this.sessionState.transcriptCache, event, {
        runMetricsBySession: this.sessionState.runMetricsBySession,
        runningSinceBySession: this.sessionState.runningSinceBySession,
        activeAssistantMessageBySession: this.sessionState.activeAssistantMessageBySession,
        pendingAssistantMessageBySession: this.sessionState.pendingAssistantMessageBySession,
        activeWorkingActivityBySession: this.sessionState.activeWorkingActivityBySession,
        extensionToolLabels: (ref) =>
          extensionToolLabels(this.runtimeByWorkspace.get(ref.workspaceId)),
      });
      this.state = applySessionEventState(
        this.state,
        event,
        this.sessionState.transcriptCache,
        this.sessionState.runningSinceBySession,
        this.sessionState.lastViewedAtBySession,
      );
      if (event.type === "toolFinished") {
        await this.orchestrationOwner.handleOrchestrationThreadToolResult(event);
      }
      this.markSessionViewedIfActivelyViewed(event.sessionRef);
      this.state = this.syncDerivedSessionState(this.state, event.sessionRef);
      if (
        this.orchestrationOwner.hasOrchestrationChildSession(event.sessionRef) ||
        this.orchestrationOwner.hasOrchestrationParentSession(event.sessionRef)
      ) {
        this.state = {
          ...this.state,
          orchestrationChildren: this.orchestrationOwner.projectOrchestrationChildrenForSession(
            event.sessionRef,
          ),
        };
        this.scheduleOrchestrationSupervision();
        if (
          (event.type === "runCompleted" || event.type === "runFailed") &&
          this.orchestrationOwner.hasOrchestrationChildSession(event.sessionRef)
        ) {
          // Not awaited: the report submits to the parent session, which must not wait on this event.
          void this.orchestrationOwner
            .reportFinishedChild(event.sessionRef)
            .catch((error: unknown) => {
              console.error("[app-store] child report to parent failed", error);
            });
        }
      }
      if (shouldFollowSessionMutation && event.type !== "sessionClosed") {
        this.applyFastSessionSelection(event.sessionRef);
        if (!refreshedFollowedSession) {
          this.startSelectedSessionHydration(event.sessionRef);
        }
      }
      if (
        event.type === "runCompleted" ||
        event.type === "runFailed" ||
        event.type === "sessionClosed"
      ) {
        await this.persistUiState();
      } else if (event.type !== "hostUiRequest") {
        this.schedulePersistUiState();
      }
    } catch (error) {
      console.error(`[app-store] failed to apply session event ${event.type} for ${key}`, error);
    } finally {
      if (this.streamingUiPublisher.shouldDefer(event)) {
        this.streamingUiPublisher.schedule(event.sessionRef);
        await this.emitSessionEvent(event, this.state);
      } else {
        this.streamingUiPublisher.cancel(event.sessionRef);
        const snapshot = this.emit();
        this.publishSelectedTranscriptFor(event.sessionRef);
        await this.emitSessionEvent(event, snapshot);
      }
      this.streamingUiPublisher.observe(event);
    }
  }

  workspaceRefFromState(workspaceId: string): WorkspaceRef | undefined {
    const ws = this.state.workspaces.find((entry) => entry.id === workspaceId);
    if (!ws) {
      return undefined;
    }

    return {
      workspaceId: ws.id,
      path: ws.path,
      displayName: ws.name,
    };
  }

  private resolveModelSettingsWorkspaceId(workspaceId: string): string {
    if (this.state.modelSettingsScopeMode !== "per-repo") {
      return workspaceId;
    }
    return resolveRepoWorkspaceId(this.state.workspaces, workspaceId) ?? workspaceId;
  }

  private async loadLiveGlobalModelSettings(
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
    if (this.state.modelSettingsScopeMode !== "per-repo") {
      return undefined;
    }
    const effectiveSettings = await this.loadEffectiveModelSettingsForWorkspace(workspaceId);
    if (!effectiveSettings) {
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

  private async resolveExtensionFlags(
    workspaceId: string,
    requested: ExtensionFlagValues | undefined,
  ): Promise<ResolvedExtensionFlags> {
    if (requested && Object.keys(requested).length > 0) {
      await this.ensureRuntimeLoaded(workspaceId);
    }
    return resolveExtensionFlags(requested, this.runtimeByWorkspace.get(workspaceId));
  }

  private recordExtensionFlags(
    sessionRef: SessionRef,
    applied: ExtensionFlagValues,
    workspaceDefaults?: { readonly workspaceId: string; readonly chosen: ExtensionFlagValues },
  ): void {
    const key = sessionKey(sessionRef);
    if (Object.keys(applied).length > 0)
      this.sessionState.extensionFlagsBySession.set(key, applied);
    else this.sessionState.extensionFlagsBySession.delete(key);
    if (workspaceDefaults) {
      const { workspaceId, chosen } = workspaceDefaults;
      if (Object.keys(chosen).length > 0) this.extensionFlagsByWorkspace.set(workspaceId, chosen);
      else this.extensionFlagsByWorkspace.delete(workspaceId);
    }
    this.schedulePersistUiState();
  }

  private serializeRuntimeState(): Record<string, RuntimeSnapshot> {
    return mapToRecord(this.runtimeByWorkspace);
  }

  private async serializeRuntimeStateForCurrentWorkspaces(): Promise<
    Record<string, RuntimeSnapshot>
  > {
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

  private async loadScopedModelSettingsByWorkspace(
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

  private serializeEffectiveRuntimeState(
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

  private serializeSessionExtensionUiState() {
    return Object.fromEntries(
      [...this.sessionState.extensionUiBySession.entries()].map(
        ([key, value]) => [key, serializeExtensionUiState(value)] as const,
      ),
    );
  }

  private syncDerivedSessionState(state: DesktopAppState, sessionRef: SessionRef): DesktopAppState {
    const key = sessionKey(sessionRef);
    const serializedExtensionUi = this.sessionState.extensionUiBySession.get(key);

    return {
      ...state,
      sessionCommandsBySession: updateRecordValue(
        state.sessionCommandsBySession,
        key,
        this.sessionState.sessionCommandsBySession.get(key),
      ),
      sessionUsageBySession: updateRecordValue(
        state.sessionUsageBySession,
        key,
        this.sessionState.sessionUsageBySession.get(key),
      ),
      sessionExtensionUiBySession: updateRecordValue(
        state.sessionExtensionUiBySession,
        key,
        serializedExtensionUi ? serializeExtensionUiState(serializedExtensionUi) : undefined,
      ),
      extensionCommandCompatibilityByWorkspace: serializeCompatibilityByWorkspace(
        this.extensionCommandCompatibilityByWorkspace,
      ),
      lastViewedAtBySession: updateRecordValue(
        state.lastViewedAtBySession,
        key,
        this.sessionState.lastViewedAtBySession.get(key),
      ),
      lastInteractedAtBySession: updateRecordValue(
        state.lastInteractedAtBySession,
        key,
        this.sessionState.lastInteractedAtBySession.get(key),
      ),
      queuedComposerMessages: this.resolveQueuedComposerMessages(
        state.selectedWorkspaceId,
        state.selectedSessionId,
      ),
      editingQueuedMessageId: this.resolveEditingQueuedMessageId(
        state.selectedWorkspaceId,
        state.selectedSessionId,
      ),
      lastError: this.resolveSelectedSessionError(
        state.selectedWorkspaceId,
        state.selectedSessionId,
        false,
      ),
    };
  }

  selectedSessionRef(): SessionRef | undefined {
    if (!this.state.selectedWorkspaceId || !this.state.selectedSessionId) {
      return undefined;
    }

    return toSessionRef({
      workspaceId: this.state.selectedWorkspaceId,
      sessionId: this.state.selectedSessionId,
    });
  }

  private selectedSessionRefForView(view: DesktopAppViewState): SessionRef | undefined {
    const selectedWorkspaceId = this.resolveViewWorkspaceId(view.selectedWorkspaceId, this.state);
    const selectedSessionId = this.resolveViewSessionId(
      selectedWorkspaceId,
      view.selectedSessionId,
      this.state,
    );
    if (!selectedWorkspaceId || !selectedSessionId) {
      return undefined;
    }

    return toSessionRef({
      workspaceId: selectedWorkspaceId,
      sessionId: selectedSessionId,
    });
  }

  private resolveViewWorkspaceId(
    preferredWorkspaceId: string | undefined,
    state: DesktopAppState,
  ): string {
    if (
      preferredWorkspaceId &&
      state.workspaces.some((workspace) => workspace.id === preferredWorkspaceId)
    ) {
      return preferredWorkspaceId;
    }
    if (
      state.selectedWorkspaceId &&
      state.workspaces.some((workspace) => workspace.id === state.selectedWorkspaceId)
    ) {
      return state.selectedWorkspaceId;
    }
    return state.workspaces[0]?.id ?? "";
  }

  private resolveViewSessionId(
    selectedWorkspaceId: string,
    preferredSessionId: string | undefined,
    state: DesktopAppState,
  ): string {
    const workspace = state.workspaces.find((entry) => entry.id === selectedWorkspaceId);
    if (!workspace) {
      return "";
    }
    if (
      preferredSessionId &&
      workspace.sessions.some((session) => session.id === preferredSessionId)
    ) {
      return preferredSessionId;
    }
    if (
      state.selectedWorkspaceId === selectedWorkspaceId &&
      workspace.sessions.some((session) => session.id === state.selectedSessionId)
    ) {
      return state.selectedSessionId;
    }
    return workspace.sessions[0]?.id ?? "";
  }

  /** One tool-less model call in the chat's workspace with the chat's current model. */
  async generateSessionText(
    target: SessionRef,
    system: string,
    prompt: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    const workspace = this.workspaceRefFromState(target.workspaceId);
    const config = this.sessionFromState(target)?.config;
    if (!workspace) return null;
    return this.driver.generateOneShotText(workspace, {
      system,
      prompt,
      signal,
      ...(config?.provider && config.modelId
        ? { model: { provider: config.provider, modelId: config.modelId } }
        : {}),
    });
  }

  sessionFromState(sessionRef: SessionRef) {
    return this.state.workspaces
      .find((w) => w.id === sessionRef.workspaceId)
      ?.sessions.find((s) => s.id === sessionRef.sessionId);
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

  private async restoreGlobalModelSettings(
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

  private async readUiState(): Promise<LegacyPersistedUiState> {
    return readPersistedUiState(this.uiStateFilePath);
  }

  async persistUiState(): Promise<void> {
    if (this.persistUiStateTimer) {
      clearTimeout(this.persistUiStateTimer);
      this.persistUiStateTimer = undefined;
    }
    if (this.persistenceReadiness !== "ready") {
      return;
    }
    const payload: PersistedUiState = {
      taskWorkbenchTemplatesBySession: Object.fromEntries(this.taskWorkbenchTemplatesBySession),
      selectedWorkspaceId: this.state.selectedWorkspaceId || undefined,
      selectedSessionId: this.state.selectedSessionId || undefined,
      activeView: this.state.activeView,
      composerDraft: this.state.composerDraft || undefined,
      composerDraftsBySession: mapToRecord(this.sessionState.composerDraftsBySession),
      extensionCommandCompatibilityByWorkspace: serializeCompatibilityByWorkspace(
        this.extensionCommandCompatibilityByWorkspace,
      ),
      extensionFlagsByWorkspace: mapToRecord(this.extensionFlagsByWorkspace),
      extensionFlagsBySession: mapToRecord(this.sessionState.extensionFlagsBySession),
      notificationPreferences: this.state.notificationPreferences,
      disabledBuiltinExtensions:
        this.disabledBuiltinExtensions.size > 0
          ? [...this.disabledBuiltinExtensions].sort()
          : undefined,
      integratedTerminalShell: this.state.integratedTerminalShell || undefined,
      lastViewedAtBySession: mapToRecord(this.sessionState.lastViewedAtBySession),
      lastInteractedAtBySession: mapToRecord(this.sessionState.lastInteractedAtBySession),
      pinnedAtBySession: mapToRecord(this.sessionState.pinnedAtBySession),
      snoozedUntilBySession:
        this.sessionState.snoozedUntilBySession.size > 0
          ? mapToRecord(this.sessionState.snoozedUntilBySession)
          : undefined,
      pinnedSessionOrder:
        this.sessionState.pinnedSessionOrder.length > 0
          ? this.sessionState.pinnedSessionOrder
          : undefined,
      workspaceOrder: this.state.workspaceOrder.length > 0 ? this.state.workspaceOrder : undefined,
      modelSettingsScopeMode: this.state.modelSettingsScopeMode,
      appGlobalModelSettings: hasStoredModelSettings(this.state.globalModelSettings)
        ? this.state.globalModelSettings
        : undefined,
      themeMode: this.state.themeMode,
      themePresetId: this.state.themePresetId,
      sidebarCollapsed: this.state.sidebarCollapsed || undefined,
      threadGrouping: this.state.threadGrouping,
      workspaceDescriptions:
        Object.keys(this.state.workspaceDescriptions).length > 0
          ? this.state.workspaceDescriptions
          : undefined,
      collapsedWorkspaceIds:
        this.state.collapsedWorkspaceIds.length > 0 ? this.state.collapsedWorkspaceIds : undefined,
      enableTransparency: this.state.enableTransparency,
      orchestrationChildren: orchestration.toPersistedOrchestrationChildren(
        this.state.orchestrationChildren,
      ),
    };

    await writePersistedUiState(this.uiStateFilePath, payload);
  }

  async persistComposerAttachments(
    key: string,
    attachments: readonly ComposerAttachment[],
  ): Promise<void> {
    await this.attachmentStore.write(key, cloneComposerAttachments(attachments));
    await this.persistUiState();
  }

  schedulePersistUiState(): void {
    if (this.persistenceReadiness !== "ready") {
      return;
    }
    if (this.persistUiStateTimer) {
      clearTimeout(this.persistUiStateTimer);
    }

    this.persistUiStateTimer = setTimeout(() => {
      this.persistUiStateTimer = undefined;
      void this.persistUiState().catch((error: unknown) => {
        console.error("[app-store] persistUiState failed", error);
      });
    }, 250);
  }

  private blockPersistence(): void {
    this.persistenceReadiness = "blocked";
    if (this.persistUiStateTimer) {
      clearTimeout(this.persistUiStateTimer);
      this.persistUiStateTimer = undefined;
    }
  }

  private currentSelectedSessionKey(): string {
    return this.state.selectedWorkspaceId && this.state.selectedSessionId
      ? sessionKey({
          workspaceId: this.state.selectedWorkspaceId,
          sessionId: this.state.selectedSessionId,
        })
      : "";
  }

  private isSelectedSession(sessionRef: SessionRef): boolean {
    const selected = this.selectedSessionRef();
    return Boolean(
      selected &&
      selected.workspaceId === sessionRef.workspaceId &&
      selected.sessionId === sessionRef.sessionId,
    );
  }

  private buildSelectedTranscriptRecord(sessionRef: SessionRef): SelectedTranscriptRecord {
    this.ensureSessionSchemaInfo(sessionRef);
    const schemaInfo = this.sessionSchemaInfoCache.get(sessionKey(sessionRef));
    // No defensive clone here: every consumer ships this record over IPC, which
    // structured-clones the payload anyway. Cloning 400+ messages per publish
    // just doubled main-process allocations during streaming.
    return {
      workspaceId: sessionRef.workspaceId,
      sessionId: sessionRef.sessionId,
      transcript: this.sessionState.transcriptCache.get(sessionKey(sessionRef)) ?? [],
      ...(schemaInfo ? { schemaInfo } : {}),
    };
  }

  /**
   * Lazily read a session's schema info (the "written by a newer pi" version-skew
   * flag) and cache it so it is not an extra header read on every transcript
   * publish. On first miss the async read runs fire-and-forget; if the file was
   * written by a newer runtime we re-publish so the banner appears once the read
   * resolves. The cache is invalidated on external reconcile so an out-of-band
   * file replacement refreshes the flag.
   */
  private ensureSessionSchemaInfo(sessionRef: SessionRef): void {
    const key = sessionKey(sessionRef);
    if (this.sessionSchemaInfoCache.has(key) || this.sessionSchemaInfoInFlight.has(key)) {
      return;
    }
    this.sessionSchemaInfoInFlight.add(key);
    void this.driver
      .getSessionSchemaInfo(sessionRef)
      .then((info) => {
        this.sessionSchemaInfoCache.set(key, info);
        if (info.writtenByNewerRuntime) {
          this.publishSelectedTranscriptFor(sessionRef);
        }
      })
      .catch((error) => {
        console.error(`[app-store] failed to read session schema info for ${key}`, error);
      })
      .finally(() => {
        this.sessionSchemaInfoInFlight.delete(key);
      });
  }

  emit(): DesktopAppState {
    // Revision must be monotonic across publishes: mutation sites bump it from
    // whatever state they captured, and long async builders (refreshState and
    // friends) can capture before concurrent session events bump it further —
    // assigning a LOWER revision than one already pushed. The renderer drops
    // lower-revision snapshots, so a regression here freezes the UI until main
    // happens to climb back past the renderer's high-water mark. Stamp the
    // revision at the publish point instead of trusting the mutation sites.
    this.publishRevision = Math.max(this.publishRevision, this.state.revision) + 1;
    this.state = { ...this.state, revision: this.publishRevision };
    this.streamingStatePublisher.published();
    // Same reasoning as projectStateForView: listeners only read the snapshot or
    // send it over IPC, so it does not need a defensive deep copy.
    const snapshot = this.state;
    for (const listener of this.listeners) {
      listener(snapshot);
    }
    return snapshot;
  }

  publishSelectedTranscript(): void {
    const sessionRef = this.selectedSessionRef();
    const payload = sessionRef ? this.buildSelectedTranscriptRecord(sessionRef) : null;
    for (const listener of this.selectedTranscriptListeners) {
      listener(payload);
    }
  }

  publishSelectedTranscriptFor(sessionRef: SessionRef): void {
    if (!this.isSelectedSession(sessionRef)) {
      return;
    }
    this.publishSelectedTranscript();
  }

  handleWindowActivation(): void {
    // Reconcile the active workspace on focus so returning to the window always
    // reflects external CLI changes (new sessions, appended turns, edited
    // settings) — the Codex-style sync model, with no live filesystem watcher.
    const activeWorkspaceId = this.state.selectedWorkspaceId;
    if (activeWorkspaceId) {
      this.reconcileWorkspaceOnFocus(activeWorkspaceId);
    }

    if (!this.markSelectedSessionViewedIfVisible()) {
      return;
    }

    this.schedulePersistUiState();
    this.emit();
  }

  private async emitSessionEvent(
    event: SessionDriverEvent,
    snapshot: DesktopAppState,
  ): Promise<void> {
    for (const listener of this.sessionEventListeners) {
      try {
        await listener(event, snapshot);
      } catch (error) {
        // Isolate listeners: one rejection must not skip the remaining ones.
        console.error("[app-store] session event listener failed", error);
      }
    }
  }

  async withError(error: unknown): Promise<DesktopAppState> {
    const message = describeStoreError(error);
    const sessionRef = this.selectedSessionRef();
    if (sessionRef) {
      this.sessionState.sessionErrorsBySession.set(sessionKey(sessionRef), message);
    }
    this.state = {
      ...this.state,
      lastError: message,
      revision: this.state.revision + 1,
    };
    await this.persistUiState();
    return this.emit();
  }

  async withSessionError(sessionRef: SessionRef, error: unknown): Promise<DesktopAppState> {
    const message = describeStoreError(error);
    this.sessionState.sessionErrorsBySession.set(sessionKey(sessionRef), message);
    this.state = {
      ...this.state,
      lastError: this.isSelectedSession(sessionRef) ? message : this.state.lastError,
      revision: this.state.revision + 1,
    };
    await this.persistUiState();
    return this.emit();
  }

  async withErrorHandling(fn: () => Promise<DesktopAppState>): Promise<DesktopAppState> {
    try {
      return await fn();
    } catch (error) {
      return this.withError(error);
    }
  }

  private applyFastSessionSelection(sessionRef: SessionRef): DesktopAppState {
    this.restoredSelectedSessionKeysAwaitingSelection.delete(sessionKey(sessionRef));
    this.state = {
      ...this.state,
      selectedWorkspaceId: sessionRef.workspaceId,
      selectedSessionId: sessionRef.sessionId,
      activeView: "threads",
      composerDraft: this.resolveComposerDraft(sessionRef.workspaceId, sessionRef.sessionId),
      composerDraftSyncSource: "selection",
      composerDraftSyncNonce: this.allocateComposerDraftSyncNonce(),
      composerAttachments: this.resolveComposerAttachments(
        sessionRef.workspaceId,
        sessionRef.sessionId,
      ),
      lastError: undefined,
      revision: this.state.revision + 1,
    };
    this.markSessionViewed(sessionRef);
    this.schedulePersistUiState();
    const snapshot = this.emit();
    if (this.sessionState.loadedTranscriptKeys.has(sessionKey(sessionRef))) {
      this.publishSelectedTranscript();
    }
    return snapshot;
  }

  private async hydrateSelectedSessionAfterSelection(
    sessionRef: SessionRef,
    selectionEpoch: number,
    options: { readonly markViewed?: boolean } = {},
  ): Promise<void> {
    const runtimeMissing = !this.runtimeByWorkspace.has(sessionRef.workspaceId);
    const [snapshot] = await Promise.all([
      this.ensureSessionReady(sessionRef),
      this.ensureComposerAttachmentsLoaded(sessionRef),
      runtimeMissing ? this.ensureRuntimeLoaded(sessionRef.workspaceId) : Promise.resolve(),
    ]);

    if (!this.isCurrentSelectionEpoch(sessionRef, selectionEpoch)) {
      return;
    }

    const runtimeByWorkspace = runtimeMissing
      ? await this.serializeRuntimeStateForCurrentWorkspaces()
      : undefined;
    if (!this.isCurrentSelectionEpoch(sessionRef, selectionEpoch)) {
      return;
    }

    this.clearSessionError(sessionRef);
    this.state = this.syncSelectedSessionHydrationState(
      this.state,
      sessionRef,
      snapshot,
      runtimeByWorkspace,
    );
    if (options.markViewed ?? true) {
      this.markSessionViewed(sessionRef);
    }
    this.schedulePersistUiState();
    this.emit();
    this.publishSelectedTranscriptFor(sessionRef);
  }

  private orchestrationHydration: Promise<void> | undefined;
  private orchestrationHydrationAgain = false;

  /** Loads the selected chat's subagent sessions off the refresh path, then republishes their rows. */
  private scheduleOrchestrationChildHydration(): void {
    if (this.orchestrationHydration) {
      this.orchestrationHydrationAgain = true;
      return;
    }
    this.orchestrationHydration = traceStartupPromise("hydrate orchestration children", () =>
      this.orchestrationOwner.hydrateOrchestrationChildren(),
    )
      .then(() => {
        this.state = {
          ...this.state,
          orchestrationChildren: this.orchestrationOwner.projectOrchestrationChildren(),
        };
        this.emit();
      })
      .catch((error: unknown) => {
        console.error("[app-store] subagent session hydration failed", error);
      })
      .finally(() => {
        this.orchestrationHydration = undefined;
        if (this.orchestrationHydrationAgain) {
          this.orchestrationHydrationAgain = false;
          this.scheduleOrchestrationChildHydration();
        }
      });
  }

  private startSelectedSessionHydration(
    sessionRef: SessionRef | undefined,
    options: { readonly markViewed?: boolean } = {},
  ): void {
    if (!sessionRef) {
      return;
    }

    const selectionEpoch = ++this.selectionEpoch;
    void this.hydrateSelectedSessionAfterSelection(sessionRef, selectionEpoch, options).catch(
      (error: unknown) => {
        void this.handleSelectedSessionHydrationError(sessionRef, selectionEpoch, error).catch(
          (error: unknown) => {
            console.error("[app-store] handleSelectedSessionHydrationError failed", error);
          },
        );
      },
    );
  }

  private async handleSelectedSessionHydrationError(
    sessionRef: SessionRef,
    selectionEpoch: number,
    error: unknown,
  ): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    this.sessionState.sessionErrorsBySession.set(sessionKey(sessionRef), message);
    if (this.isCurrentSelectionEpoch(sessionRef, selectionEpoch)) {
      await this.withError(error);
      return;
    }

    this.schedulePersistUiState();
  }

  private isCurrentSelectionEpoch(sessionRef: SessionRef, selectionEpoch: number): boolean {
    return (
      selectionEpoch === this.selectionEpoch &&
      this.state.selectedWorkspaceId === sessionRef.workspaceId &&
      this.state.selectedSessionId === sessionRef.sessionId
    );
  }

  private markSelectedSessionViewedIfVisible(): boolean {
    if (
      this.state.activeView !== "threads" ||
      !this.state.selectedWorkspaceId ||
      !this.state.selectedSessionId
    ) {
      return false;
    }

    const sessionRef = {
      workspaceId: this.state.selectedWorkspaceId,
      sessionId: this.state.selectedSessionId,
    } satisfies SessionRef;
    if (!isSessionVisibleInWindow(this.state, sessionRef, this.getWindow())) {
      return false;
    }
    if (this.restoredSelectedSessionKeysAwaitingSelection.has(sessionKey(sessionRef))) {
      return false;
    }

    return this.markSessionViewed(sessionRef);
  }

  private markSessionViewedIfActivelyViewed(sessionRef: SessionRef): boolean {
    const active = isSessionActivelyViewed(this.state, sessionRef, this.getWindow());
    if (!active) {
      return false;
    }

    return this.markSessionViewed(sessionRef);
  }

  private markSessionViewed(
    sessionRef: SessionRef,
    fallbackViewedAt = new Date().toISOString(),
  ): boolean {
    const key = sessionKey(sessionRef);
    const viewedAt = this.resolveViewedAt(sessionRef, fallbackViewedAt);
    const current = this.sessionState.lastViewedAtBySession.get(key);
    if (current && current >= viewedAt) {
      return false;
    }

    this.sessionState.lastViewedAtBySession.set(key, viewedAt);
    this.state = {
      ...this.state,
      workspaces: this.state.workspaces.map((w) =>
        w.id === sessionRef.workspaceId
          ? {
              ...w,
              sessions: w.sessions.map((s) =>
                s.id === sessionRef.sessionId
                  ? {
                      ...s,
                      lastViewedAt: viewedAt,
                      hasUnseenUpdate: false,
                    }
                  : s,
              ),
            }
          : w,
      ),
      lastViewedAtBySession: mapToRecord(this.sessionState.lastViewedAtBySession),
    };
    return true;
  }

  /** User-message inject only. Click, open, viewed, create, and focus must not call this. */
  recordUserMessageRecency(sessionRef: SessionRef, at = new Date().toISOString()): boolean {
    const key = sessionKey(sessionRef);
    const current = this.sessionState.lastInteractedAtBySession.get(key);
    if (current && current >= at) {
      return false;
    }

    this.sessionState.lastInteractedAtBySession.set(key, at);
    this.state = {
      ...this.state,
      workspaces: this.state.workspaces.map((workspace) =>
        workspace.id === sessionRef.workspaceId
          ? {
              ...workspace,
              sessions: workspace.sessions.map((session) =>
                session.id === sessionRef.sessionId
                  ? { ...session, lastInteractedAt: at }
                  : session,
              ),
            }
          : workspace,
      ),
      lastInteractedAtBySession: mapToRecord(this.sessionState.lastInteractedAtBySession),
    };
    this.schedulePersistUiState();
    return true;
  }

  private resolveViewedAt(sessionRef: SessionRef, fallbackViewedAt: string): string {
    const session = this.findSessionRecord(sessionRef);
    if (!session) {
      return fallbackViewedAt;
    }

    const activityAt = latestSessionActivityAt(
      session.updatedAt,
      this.sessionState.transcriptCache.get(sessionKey(sessionRef)) ?? [],
    );
    return activityAt > fallbackViewedAt ? activityAt : fallbackViewedAt;
  }

  private findSessionRecord(sessionRef: SessionRef) {
    return this.state.workspaces
      .find((workspace) => workspace.id === sessionRef.workspaceId)
      ?.sessions.find((session) => session.id === sessionRef.sessionId);
  }

  private clearSessionError(sessionRef: SessionRef): void {
    this.sessionState.sessionErrorsBySession.delete(sessionKey(sessionRef));
  }

  private resolveComposerDraft(
    selectedWorkspaceId: string,
    selectedSessionId: string,
    explicitDraft?: string,
  ): string {
    if (explicitDraft !== undefined) {
      if (selectedWorkspaceId && selectedSessionId) {
        const key = sessionKey({ workspaceId: selectedWorkspaceId, sessionId: selectedSessionId });
        if (explicitDraft) {
          this.sessionState.composerDraftsBySession.set(key, explicitDraft);
        } else {
          this.sessionState.composerDraftsBySession.delete(key);
        }
      }
      return explicitDraft;
    }

    if (!selectedWorkspaceId || !selectedSessionId) {
      return "";
    }

    return (
      this.sessionState.composerDraftsBySession.get(
        sessionKey({ workspaceId: selectedWorkspaceId, sessionId: selectedSessionId }),
      ) ?? ""
    );
  }

  private resolveComposerDraftSync(
    selectedWorkspaceId: string,
    selectedSessionId: string,
    options: RefreshStateOptions,
  ): {
    readonly source: ComposerDraftSyncSource;
    readonly nonce: number;
  } {
    if (options.composerDraftSyncSource) {
      return {
        source: options.composerDraftSyncSource,
        nonce: this.allocateComposerDraftSyncNonce(),
      };
    }

    if (
      selectedWorkspaceId !== this.state.selectedWorkspaceId ||
      selectedSessionId !== this.state.selectedSessionId
    ) {
      return {
        source: "selection",
        nonce: this.allocateComposerDraftSyncNonce(),
      };
    }

    return {
      source: this.state.composerDraftSyncSource,
      nonce: this.state.composerDraftSyncNonce,
    };
  }

  setComposerDraftForSession(
    sessionRef: SessionRef,
    draft: string,
    source: "persist" | "command" | "extension-editor-text" | "queued-message-edit",
  ): void {
    const key = sessionKey(sessionRef);
    if (draft) {
      this.sessionState.composerDraftsBySession.set(key, draft);
    } else {
      this.sessionState.composerDraftsBySession.delete(key);
    }
    this.composerDraftSyncTarget = sessionRef;
    this.state = {
      ...this.state,
      composerDraft: this.isSelectedSession(sessionRef) ? draft : this.state.composerDraft,
      composerDraftSyncSource: source,
      composerDraftSyncNonce: this.allocateComposerDraftSyncNonce(),
    };
  }

  allocateComposerDraftSyncNonce(baseNonce = this.state.composerDraftSyncNonce): number {
    this.composerDraftProjectionNonce = Math.max(this.composerDraftProjectionNonce, baseNonce) + 1;
    return this.composerDraftProjectionNonce;
  }

  private resolveComposerAttachments(
    selectedWorkspaceId: string,
    selectedSessionId: string,
  ): readonly ComposerAttachment[] {
    if (!selectedWorkspaceId || !selectedSessionId) {
      return [];
    }

    return (
      this.sessionState.composerAttachmentsBySession
        .get(sessionKey({ workspaceId: selectedWorkspaceId, sessionId: selectedSessionId }))
        ?.map(cloneComposerAttachment) ?? []
    );
  }

  private resolveQueuedComposerMessages(
    selectedWorkspaceId: string,
    selectedSessionId: string,
  ): readonly QueuedComposerMessage[] {
    if (!selectedWorkspaceId || !selectedSessionId) {
      return [];
    }

    return (
      this.sessionState.queuedComposerMessagesBySession
        .get(sessionKey({ workspaceId: selectedWorkspaceId, sessionId: selectedSessionId }))
        ?.filter((message) => message.mode === "followUp")
        .map((message) => ({
          ...message,
          attachments: cloneComposerAttachments(message.attachments),
        })) ?? []
    );
  }

  private resolveEditingQueuedMessageId(
    selectedWorkspaceId: string,
    selectedSessionId: string,
  ): string | undefined {
    if (!selectedWorkspaceId || !selectedSessionId) {
      return undefined;
    }

    return this.sessionState.queuedComposerEditsBySession.get(
      sessionKey({ workspaceId: selectedWorkspaceId, sessionId: selectedSessionId }),
    )?.messageId;
  }

  private resolveSelectedSessionError(
    selectedWorkspaceId: string,
    selectedSessionId: string,
    clearLastError?: boolean,
  ): string | undefined {
    if (!selectedWorkspaceId || !selectedSessionId) {
      return undefined;
    }

    const key = sessionKey({ workspaceId: selectedWorkspaceId, sessionId: selectedSessionId });
    if (clearLastError) {
      this.sessionState.sessionErrorsBySession.delete(key);
      return undefined;
    }

    return this.sessionState.sessionErrorsBySession.get(key);
  }

  updateSessionConfig(sessionRef: SessionRef, config: SessionConfig | undefined): void {
    const key = sessionKey(sessionRef);
    if (config && Object.keys(config).length > 0) {
      this.sessionState.sessionConfigBySession.set(key, config);
    } else {
      this.sessionState.sessionConfigBySession.delete(key);
    }
  }

  private updateSessionUsage(
    sessionRef: SessionRef,
    usage: SessionUsageSnapshot | undefined,
  ): void {
    const key = sessionKey(sessionRef);
    if (usage) {
      this.sessionState.sessionUsageBySession.set(key, usage);
    } else {
      this.sessionState.sessionUsageBySession.delete(key);
    }
  }

  updateQueuedComposerMessages(
    sessionRef: SessionRef,
    queuedMessages: readonly SessionQueuedMessage[] | undefined,
  ): void {
    const key = sessionKey(sessionRef);
    const next = mergeQueuedComposerMessages(
      this.sessionState.queuedComposerMessagesBySession.get(key),
      queuedMessages,
    );
    if (next.length > 0) {
      this.sessionState.queuedComposerMessagesBySession.set(key, next);
    } else {
      this.sessionState.queuedComposerMessagesBySession.delete(key);
    }

    const editState = this.sessionState.queuedComposerEditsBySession.get(key);
    if (editState && !next.some((message) => message.id === editState.messageId)) {
      this.sessionState.queuedComposerEditsBySession.delete(key);
    }
  }

  getQueuedComposerMessages(sessionRef: SessionRef): readonly QueuedComposerMessage[] {
    return this.sessionState.queuedComposerMessagesBySession.get(sessionKey(sessionRef)) ?? [];
  }

  setQueuedComposerEditState(
    sessionRef: SessionRef,
    editState: QueuedComposerEditState | undefined,
  ): void {
    const key = sessionKey(sessionRef);
    if (editState) {
      this.sessionState.queuedComposerEditsBySession.set(key, editState);
    } else {
      this.sessionState.queuedComposerEditsBySession.delete(key);
    }
  }

  getQueuedComposerEditState(sessionRef: SessionRef): QueuedComposerEditState | undefined {
    return this.sessionState.queuedComposerEditsBySession.get(sessionKey(sessionRef));
  }

  private syncSelectedSessionHydrationState(
    state: DesktopAppState,
    sessionRef: SessionRef,
    snapshot?: SessionSnapshot,
    runtimeByWorkspace?: Record<string, RuntimeSnapshot>,
  ): DesktopAppState {
    const key = sessionKey(sessionRef);
    // No clone: the cache follows immutable-write discipline (every mutation
    // replaces the array), so this reference is a stable snapshot. Cloning the
    // whole transcript here cost O(thread) allocations per session state sync.
    const transcript = this.sessionState.transcriptCache.get(key) ?? [];
    const preview = previewFromTranscript(transcript);
    const lastViewedAt = this.sessionState.lastViewedAtBySession.get(key);
    const nextState = {
      ...state,
      ...(runtimeByWorkspace ? { runtimeByWorkspace } : {}),
      workspaces: state.workspaces.map((workspace) =>
        workspace.id === sessionRef.workspaceId
          ? {
              ...workspace,
              sessions: workspace.sessions.map((session) => {
                if (session.id !== sessionRef.sessionId) {
                  return session;
                }

                return updateSessionRecord(session, {
                  snapshot:
                    snapshot || this.sessionState.sessionConfigBySession.has(key)
                      ? {
                          ...snapshot,
                          config:
                            this.sessionState.sessionConfigBySession.get(key) ?? snapshot?.config,
                        }
                      : undefined,
                  transcript,
                  preview,
                  runningSince: this.sessionState.runningSinceBySession.get(key),
                  lastViewedAt,
                });
              }),
            }
          : workspace,
      ),
      composerAttachments: this.resolveComposerAttachments(
        state.selectedWorkspaceId,
        state.selectedSessionId,
      ),
      lastError: undefined,
      revision: state.revision + 1,
    };

    return this.syncDerivedSessionState(nextState, sessionRef);
  }
  setPendingAutoTitle(
    sessionRef: SessionRef,
    pending: import("../conversation/session-state-map").PendingAutoTitle,
  ): void {
    this.clearPendingAutoTitle(sessionRef);
    this.sessionState.pendingAutoTitleBySession.set(sessionKey(sessionRef), pending);
  }

  getPendingAutoTitle(
    sessionRef: SessionRef,
  ): import("../conversation/session-state-map").PendingAutoTitle | undefined {
    return this.sessionState.pendingAutoTitleBySession.get(sessionKey(sessionRef));
  }

  clearPendingAutoTitle(sessionRef: SessionRef): void {
    const key = sessionKey(sessionRef);
    const pendingAutoTitle = this.sessionState.pendingAutoTitleBySession.get(key);
    if (!pendingAutoTitle) {
      return;
    }
    this.sessionState.pendingAutoTitleBySession.delete(key);
    pendingAutoTitle.cancel();
  }
}

/* ── Module-private free functions ───────────────────────── */

function updateRecordValue<T>(
  record: Readonly<Record<string, T>>,
  key: string,
  value: T | undefined,
): Readonly<Record<string, T>> {
  if (value === undefined) {
    if (!(key in record)) {
      return record;
    }

    const { [key]: _removed, ...rest } = record;
    return rest;
  }

  if (record[key] === value) {
    return record;
  }

  return {
    ...record,
    [key]: value,
  };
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

/**
 * Convert an error into the message shown in `lastError`. A SessionLeasedError
 * means another live pi surface holds the session file, so binding a runtime is
 * refused to avoid forking the conversation — turn its raw internal string into
 * a user-readable explanation of who holds it and what to do.
 */
function describeStoreError(error: unknown): string {
  if (isSessionLeasedError(error)) {
    const { holder } = error;
    const where = holder.surface === "pi-cli" ? "the pi CLI" : "another pi instance";
    // A holder on this machine keeps its lease while it runs; one elsewhere
    // may have crashed, and its lease then expires after a few minutes.
    const next =
      holder.hostname === hostname() ? "Close it there" : "Close it there or wait a few minutes";
    return `This session is currently open in ${where} (pid ${holder.pid} on host ${holder.hostname}). ${next} to continue here.`;
  }
  return error instanceof Error ? error.message : String(error);
}

function isSessionLeasedError(error: unknown): error is SessionLeasedError {
  return (
    error instanceof SessionLeasedError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "SESSION_LEASED")
  );
}

/**
 * Path to pi's global settings file, mirroring the runtime's own resolution
 * (`getAgentDir()/settings.json`). We resolve it locally rather than importing
 * the runtime's helper because `@earendil-works/pi-coding-agent` is ESM-only and
 * cannot be `require`d from the CJS Electron main bundle; the app store passes no
 * custom `agentDir`, so the default resolution here matches the driver's.
 */
/** `mtimeMs` of a file, or undefined if it does not exist / cannot be stat'd. */
async function statMtimeMs(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return undefined;
  }
}

/** Shows a path under the home directory as `~/…`, the way pi's docs and terminal name it. */
function withHomeAsTilde(path: string): string {
  const home = homedir();
  return path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

export { resolveAgentDir } from "../platform/agent-dir";

function resolveGlobalSettingsPath(): string {
  return join(resolveAgentDir(), "settings.json");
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

function hasStoredModelSettings(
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

function modelSettingsEqual(left: ModelSettingsSnapshot, right: ModelSettingsSnapshot): boolean {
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

function reconcilePinnedSessionOrder(
  pinnedAtBySession: ReadonlyMap<string, string>,
  preferredOrder: readonly string[],
): readonly string[] {
  const pinnedKeys = new Set(pinnedAtBySession.keys());
  const ordered = [...new Set(preferredOrder)].filter((key) => pinnedKeys.has(key));
  const seen = new Set(ordered);
  const missing = [...pinnedAtBySession.keys()]
    .filter((key) => !seen.has(key))
    .sort((left, right) => {
      const leftPinnedAt = pinnedAtBySession.get(left) ?? "";
      const rightPinnedAt = pinnedAtBySession.get(right) ?? "";
      return rightPinnedAt.localeCompare(leftPinnedAt);
    });
  return [...ordered, ...missing];
}

function formatCapabilityLabel(capability: string): string {
  switch (capability) {
    case "custom":
      return "custom UI";
    case "onTerminalInput":
      return "terminal input";
    case "setEditorComponent":
      return "custom editor UI";
    case "setFooter":
      return "footer UI";
    case "setHeader":
      return "header UI";
    default:
      return capability.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  }
}

function resolveSelectedWorkspaceIdFromCatalog(
  preferredWorkspaceId: string,
  workspaces: readonly { workspaceId: string }[],
): string {
  if (preferredWorkspaceId && workspaces.some((w) => w.workspaceId === preferredWorkspaceId)) {
    return preferredWorkspaceId;
  }
  return workspaces[0]?.workspaceId ?? "";
}

function resolveSelectedSessionIdFromCatalog(
  workspaceId: string,
  preferredSessionId: string,
  sessions: readonly SessionCatalogEntry[],
): string {
  const workspaceSessions = sessions.filter((session) => session.workspaceId === workspaceId);
  if (!workspaceSessions.length) {
    return "";
  }
  if (
    preferredSessionId &&
    workspaceSessions.some((session) => session.sessionRef.sessionId === preferredSessionId)
  ) {
    return preferredSessionId;
  }
  return workspaceSessions[0]?.sessionRef.sessionId ?? "";
}
