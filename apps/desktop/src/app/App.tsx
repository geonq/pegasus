import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";

import {
  getSelectedSession,
  getSelectedWorkspace,
  type AppView,
  type CreateScheduledTaskInput,
} from "../../contracts/desktop-state";

import {
  nonCompletedBindingForSession,
  scheduledOriginsByMessageId,
} from "../../contracts/scheduled-tasks";

import {
  switchActiveView,
  switchSession,
  updateSnapshot,
  useDesktopAppState,
} from "./desktop-app-state";
import { DesktopStartupSurface, toStartupSurfaceState } from "./desktop-recovery";
import { buildFileWorkbenchContexts } from "./file-workbench-contexts";
import { canTogglePrimarySidebar } from "./app-shell-utils";
import { useDesktopCommands } from "./use-desktop-commands";

import { RunningLabel } from "../features/conversation/hooks/use-running-label";
import { chatPromptHistory } from "../features/conversation/prompt-history";
import { countRender } from "../lib/render-count";
import { useTypeToFocusComposer } from "../features/conversation/hooks/use-type-to-focus-composer";
import { useTimelineViewport } from "../features/conversation/hooks/use-timeline-viewport";

import { buildDisplayTimelineItems, subagentTitles } from "../features/conversation/timeline-turns";

import { useTurnChanges } from "../features/conversation/hooks/use-turn-changes";

import { formatRelativeTime } from "../lib/string-utils";

import { restoreTopmostDialogFocus } from "../ui/dialog-focus";

import { MoreIcon, SidePanelIcon } from "../ui/icons";

import { ComposerPanel } from "../features/conversation/composer-panel";
import {
  sessionPermissionFromUi,
  sessionPermissionSetter,
} from "../features/conversation/permission-selector";

import { AtlasPanel } from "../features/workbench/atlas-panel";
import { DiffPanel } from "../features/workbench/diff-panel";

import type { DiffPanelFileRequest } from "../features/workbench/diff-panel-types";

import { FileWorkbench } from "../features/workbench/file-workbench";
import { WorkbenchResizeHandle } from "../features/workbench/workbench-resize-handle";

import {
  EMPTY_FILE_TABS,
  type FileWorkbenchTabs,
} from "../features/workbench/file-workbench-state";

import { useWorkbench } from "../features/workbench/use-workbench";

import {
  ExtensionViewPanel,
  type ExtensionViewTheme,
} from "../features/extensions/extension-view-panel";

import { useExtensionViews } from "../features/extensions/use-extension-views";

import { useExtensionCardActions } from "../features/extensions/use-extension-card-actions";

import { useExtensionHostActions } from "../features/extensions/use-extension-host-actions";

import { useExtensionToolLabels } from "../features/extensions/extension-tool-labels";

import { useSidePanelTabHintsVisible } from "../features/workbench/side-panel-tab-hints";

import { Workbench } from "../features/workbench/workbench";

import { renderBuiltinToolPanel } from "../features/workbench/builtin-tools";

import { AgentsPanel } from "../features/workbench/agents-panel";

import { UsageView } from "../features/usage/usage-view";
import { StatusBar } from "../features/status-bar/status-bar";

import { useWorkbenchWidth } from "../features/workbench/use-workbench-width";
import { usePanelMotion } from "./use-panel-motion";

import type { WorkspaceFileLine } from "../features/conversation/workspace-file-line";

import { buildModelOptions } from "../features/conversation/composer-commands";

import { getDesktopShortcutLabel } from "../../contracts/ipc";

import { CommandPaletteSurface } from "../features/command-palette/command-palette-surface";
import { sessionsNeedingOwner } from "../../contracts/session-attention";

import { deriveModelOnboardingState } from "../features/settings/model-onboarding";

import type { SettingsSection } from "../features/settings/settings-view";

import { SecondarySurfaces } from "./secondary-surfaces";

import { NewThreadView } from "../features/threads/new-thread-view";

import { ProjectOverview } from "../features/threads/project-overview";

import { WorkspaceFolderPicker } from "../features/threads/workspace-folder-picker";

import {
  buildThreadSidebarModel,
  sessionThreadKey,
  type ThreadListEntry,
} from "../features/threads/thread-groups";

import { Sidebar } from "../features/threads/sidebar";

import { ThreadSwitcher } from "../features/threads/thread-switcher";

import {
  loadThreadSwitcherOrder,
  orderThreadSwitcherEntries,
  saveThreadSwitcherOrder,
  touchThreadSwitcherOrder,
} from "../features/threads/thread-switcher-order";

import { useThreadSwitcher } from "../features/threads/hooks/use-thread-switcher";

import { SidebarToggleButton } from "../features/threads/sidebar-toggle-button";

import { Topbar } from "./topbar";
import { WindowControls } from "../features/window-controls/window-controls";

import { ActivityIndicator, StateOrb } from "./activity-indicator";

import { activityForTranscript } from "../../contracts/agent-activity";

import { TerminalPanel } from "../features/workbench/terminal-panel";

import { ConversationTimeline } from "../features/conversation/conversation-timeline";
import {
  GenerativeUiContext,
  type GenerativeUiHost,
} from "../features/generative-ui/generative-ui-view";
import { DiagramView } from "../features/generative-ui/diagram-view";
import type { UiNode } from "../../contracts/generative-ui";

type PinnedDiagram = Extract<UiNode, { type: "diagram" }>;
// A child thread's status as a checklist or agent map entry shows it.
const CHILD_STATUS = {
  queued: "pending",
  running: "running",
  waiting: "running",
  complete: "done",
  failed: "failed",
} as const;

import { ScheduledTasksView } from "../features/scheduled-tasks/scheduled-tasks-view";

import {
  ScheduledTaskEditor,
  type ScheduledEditorState,
} from "../features/scheduled-tasks/scheduled-task-editor";

import { ScheduledTaskChip } from "../features/scheduled-tasks/scheduled-task-chip";

import { useSlashMenu } from "../features/conversation/hooks/use-slash-menu";

import { useMentionMenu } from "../features/conversation/hooks/use-mention-menu";

import { useThreadSearch } from "../features/conversation/hooks/use-thread-search";

import { useWorkspaceMenu } from "../features/threads/hooks/use-workspace-menu";

import { useThreadActions } from "../features/threads/hooks/use-thread-actions";

import { ThreadActionsMenu } from "../features/threads/thread-actions";

import { useNewThreadController } from "../features/threads/hooks/use-new-thread-controller";

import {
  buildExtensionDockModel,
  ExtensionDialog,
  hasExtensionDockContent,
  useDismissibleExtensionDock,
} from "../features/extensions/extension-session-ui";

import { PinnedCards, usePinnedCards } from "../features/extensions/pinned-cards";

import { TreeModal } from "../features/conversation/tree-modal";

import { ForkModal } from "../features/conversation/fork-modal";

import { getEffectiveModelRuntime } from "../features/settings/model-settings";

import { applyTheme, getActiveTheme, useActiveTheme } from "../ui/active-theme";

import { deriveWorkspaceContext } from "./workspace-context";

import { usePrimaryView } from "./use-primary-view";

import { useTreeForkModals } from "../features/conversation/hooks/use-tree-fork-modals";

import { useComposerDraftSync } from "../features/conversation/hooks/use-composer-draft-sync";

import { useSessionComposer } from "../features/conversation/hooks/use-session-composer";

import { useTranscriptAnnotations } from "../features/conversation/annotations/use-transcript-annotations";

export default function App() {
  countRender("app");
  const desktop = useDesktopAppState();

  const workbenchWidth = useWorkbenchWidth();

  const snapshot = desktop.snapshot;

  const setSnapshot = desktop.setSnapshot;

  const selectedTranscript = desktop.selectedTranscript;

  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");

  const [settingsWorkspaceId, setSettingsWorkspaceId] = useState("");

  const [skillsWorkspaceId, setSkillsWorkspaceId] = useState("");

  const [extensionsWorkspaceId, setExtensionsWorkspaceId] = useState("");

  // Unknown until main answers; until then the theme from the last launch stays.

  const [resolvedTheme, setResolvedTheme] = useState<"light" | "dark" | null>(null);

  const [dockExpandedBySession, setDockExpandedBySession] = useState<Record<string, string>>({});

  const composerRef = useRef<HTMLTextAreaElement | null>(null);

  const timelinePaneRef = useRef<HTMLDivElement | null>(null);

  const [dismissedSchemaSkewSessionKeys, setDismissedSchemaSkewSessionKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());

  const [diffFileRequest, setDiffFileRequest] = useState<{
    readonly sessionKey: string;

    readonly request: DiffPanelFileRequest;
  } | null>(null);

  const [scheduledEditor, setScheduledEditor] = useState<ScheduledEditorState | null>(null);

  const api = window.piApp;

  useEffect(() => {
    const piApi = window.piApp;

    if (!piApi) return;

    void piApi

      .getResolvedTheme()

      .then((theme) => {
        setResolvedTheme(theme);
      })

      .catch((error: unknown) => {
        console.error("[renderer] getResolvedTheme failed", error);

        // Keep the variant painted at startup so preset changes still apply.

        setResolvedTheme((current) => current ?? getActiveTheme().variant);
      });

    const unsub = piApi.onThemeChanged((theme) => {
      setResolvedTheme(theme);
    });

    return unsub;
  }, []);

  useEffect(() => {
    const themePresetId = snapshot?.themePresetId;

    if (!resolvedTheme || !themePresetId) return;

    applyTheme(themePresetId, resolvedTheme);
  }, [resolvedTheme, snapshot?.themePresetId]);

  useEffect(() => {
    document.documentElement.classList.toggle(
      "enable-transparency",

      snapshot?.enableTransparency ?? false,
    );
  }, [snapshot?.enableTransparency]);

  const activeTheme = useActiveTheme();

  const extensionViewTheme = useMemo<ExtensionViewTheme>(
    () => ({
      mode: activeTheme.variant,

      background: activeTheme.tokens["--main"] ?? "",

      foreground: activeTheme.tokens["--text"] ?? "",

      accent: activeTheme.tokens["--accent"] ?? "",
    }),

    [activeTheme],
  );

  const {
    activeWorktrees,

    linkedWorktreeByWorkspaceId,

    rootWorkspace,

    rootWorkspaceOptions,

    selectedWorkspace,

    visibleWorkspaces,
  } = useMemo(() => deriveWorkspaceContext(snapshot), [snapshot]);

  const selectedSession = snapshot
    ? (getSelectedSession(snapshot) ?? selectedWorkspace?.sessions[0])
    : undefined;

  const selectedRuntime = selectedWorkspace
    ? snapshot?.runtimeByWorkspace[selectedWorkspace.id]
    : undefined;

  const extensionToolLabels = useExtensionToolLabels(selectedRuntime);

  const selectedModelRuntime = snapshot
    ? getEffectiveModelRuntime(snapshot, selectedWorkspace)
    : undefined;

  const selectedWorktree = selectedWorkspace
    ? linkedWorktreeByWorkspaceId.get(selectedWorkspace.id)
    : undefined;

  const selectedModelOptions = buildModelOptions(selectedModelRuntime);

  const selectedDefaultEnabled = selectedModelOptions.some(
    (m) =>
      m.providerId === selectedModelRuntime?.settings.defaultProvider &&
      m.modelId === selectedModelRuntime?.settings.defaultModelId,
  );

  const resolvedSessionProvider =
    selectedSession?.config?.provider ??
    (selectedDefaultEnabled ? selectedModelRuntime?.settings.defaultProvider : undefined);

  const resolvedSessionModelId =
    selectedSession?.config?.modelId ??
    (selectedDefaultEnabled ? selectedModelRuntime?.settings.defaultModelId : undefined);

  const resolvedSessionThinkingLevel =
    selectedSession?.config?.thinkingLevel ?? selectedModelRuntime?.settings.defaultThinkingLevel;

  const selectedSessionModelOnboarding = deriveModelOnboardingState(selectedModelRuntime, {
    provider: resolvedSessionProvider,

    modelId: resolvedSessionModelId,
  });

  const queuedComposerMessages = snapshot?.queuedComposerMessages ?? [];

  const editingQueuedMessageId = snapshot?.editingQueuedMessageId;

  const selectedSessionKey =
    selectedWorkspace && selectedSession ? `${selectedWorkspace.id}:${selectedSession.id}` : "";

  const workbenchTarget = useMemo(
    () =>
      selectedWorkspace && selectedSession
        ? { workspaceId: selectedWorkspace.id, sessionId: selectedSession.id }
        : null,

    [selectedWorkspace?.id, selectedSession?.id],
  );

  const {
    composerDraft,

    setComposerDraft,

    composerDraftRef,

    flushComposerDraft,

    flushComposerDraftAsync,
  } = useComposerDraftSync({ api, snapshot, selectedSession: workbenchTarget });

  const extensionViews = useExtensionViews({ api, target: workbenchTarget });

  const workbench = useWorkbench({ api, target: workbenchTarget });

  // Tracked while the panel is closed too, so a chord that opens it shows the hints.

  const sidePanelTabHintsVisible = useSidePanelTabHintsVisible(api?.platform ?? "linux");

  const workbenchTargetRef = useRef(workbenchTarget);

  workbenchTargetRef.current = workbenchTarget;

  const extensionHostActions = useExtensionHostActions({
    api,

    target: workbenchTarget,

    workbench,

    flushComposerDraftAsync,
  });

  const activeTool = workbench.activeTool;

  const activeExtensionView =
    activeTool?.kind === "extension"
      ? extensionViews.views.find(
          (view) => view.extensionId === activeTool.extensionId && view.id === activeTool.viewId,
        )
      : undefined;

  const workbenchRef = useRef(workbench);

  workbenchRef.current = workbench;

  const selectedToolId =
    workbench.view.selection.kind === "tool" ? workbench.view.selection.toolId : null;

  const sidePanelAvailable = snapshot?.activeView === "threads" && Boolean(workbenchTarget);

  const sidePanelVisible = sidePanelAvailable && workbench.view.visibility === "visible";
  const panels = usePanelMotion({
    sidePanelVisible,
    sidePanelAvailable,
    sidebarOpen: !snapshot?.sidebarCollapsed,
    ready: Boolean(snapshot),
  });

  // Where no thread workbench applies (New thread, or no thread selected), the panel shows only Agents.

  const [agentsAsideOpen, setAgentsAsideOpen] = useState(false);

  const agentsAsideAvailable =
    snapshot?.activeView === "new-thread" ||
    (snapshot?.activeView === "threads" && !workbenchTarget);

  const agentsAsideVisible = agentsAsideAvailable && agentsAsideOpen;

  const selectedTranscriptForSession =
    selectedTranscript &&
    selectedWorkspace &&
    selectedSession &&
    selectedTranscript.workspaceId === selectedWorkspace.id &&
    selectedTranscript.sessionId === selectedSession.id
      ? selectedTranscript
      : null;

  const activeTranscript = selectedTranscriptForSession?.transcript ?? [];
  // ArrowUp in this chat recalls this chat's own prompts, not the last one sent anywhere.
  const chatPrompts = useMemo(
    () => chatPromptHistory(selectedTranscriptForSession?.transcript ?? []),
    [selectedTranscriptForSession?.transcript],
  );

  const pins = usePinnedCards(selectedSessionKey, activeTranscript);

  const scheduledOrigins = useMemo(() => {
    if (!snapshot?.scheduledTasks || !selectedWorkspace || !selectedSession) {
      return new Map();
    }

    return scheduledOriginsByMessageId(
      snapshot.scheduledTasks,

      selectedWorkspace.id,

      selectedSession.id,

      pins.timeline,
    );
  }, [pins.timeline, selectedSession, selectedWorkspace, snapshot?.scheduledTasks]);

  const scheduledBinding = selectedSession
    ? nonCompletedBindingForSession(snapshot?.scheduledTasks ?? [], selectedSession.id)
    : undefined;

  const transcriptHydration = desktop.view.kind === "ready" ? desktop.view.transcript : undefined;

  const transcriptFailed = transcriptHydration?.kind === "failed" ? transcriptHydration : null;

  const isTranscriptLoading =
    Boolean(selectedSession) && !selectedTranscriptForSession && !transcriptFailed;

  const selectedSessionRunning = selectedSession?.status === "running";

  const turnChanges = useTurnChanges({
    api,

    target: workbenchTarget,

    running: selectedSessionRunning,

    workbench,
  });

  const timelineRows = useMemo(
    () =>
      buildDisplayTimelineItems(pins.timeline, {
        lastTurnRunning: selectedSessionRunning,
        turnChanges: turnChanges.turns,
        subagentsWorking: subagentTitles(snapshot),
      }),
    [pins.timeline, selectedSessionRunning, turnChanges.turns, snapshot],
  );

  const viewport = useTimelineViewport({
    sessionKey: selectedSessionKey,

    rows: timelineRows,

    active: snapshot?.activeView === "threads" && Boolean(selectedSession),

    transcriptReady: !isTranscriptLoading && !transcriptFailed,

    paneRef: timelinePaneRef,
  });

  const threadSearch = useThreadSearch(
    timelinePaneRef,

    viewport.navigateToElement,

    viewport.setSearchMode,
  );

  const showSchemaSkewNotice =
    selectedTranscriptForSession?.schemaInfo?.writtenByNewerRuntime === true &&
    Boolean(selectedSessionKey) &&
    !dismissedSchemaSkewSessionKeys.has(selectedSessionKey);

  const selectedSessionCommands = selectedSession
    ? (snapshot?.sessionCommandsBySession[selectedSessionKey] ?? [])
    : [];

  const selectedExtensionUi = selectedSession
    ? snapshot?.sessionExtensionUiBySession[selectedSessionKey]
    : undefined;

  const selectedWorkspaceCommandCompatibility = selectedWorkspace
    ? (snapshot?.extensionCommandCompatibilityByWorkspace[selectedWorkspace.id] ?? [])
    : [];

  const fileWorkbenchContexts = useMemo(
    () =>
      buildFileWorkbenchContexts({
        workspaces: snapshot?.workspaces ?? [],

        selectedWorkspace,

        selectedSessionTitle: selectedExtensionUi?.title || selectedSession?.title,

        rootWorkspace,

        activeWorktrees,
      }),

    [
      activeWorktrees,

      rootWorkspace,

      selectedExtensionUi?.title,

      selectedSession?.title,

      selectedWorkspace,

      snapshot?.workspaces,
    ],
  );

  const selectedExtensionDock = useMemo(
    () => buildExtensionDockModel(selectedExtensionUi),

    [selectedExtensionUi],
  );

  const shownExtensionDock = useDismissibleExtensionDock(
    selectedSessionKey,

    selectedExtensionUi,

    selectedExtensionDock,
  );

  const displayedSessionTitle = selectedExtensionUi?.title ?? selectedSession?.title ?? "";

  const activeExtensionDialog = selectedExtensionUi?.pendingDialogs[0];

  const selectedExtensionUiInstance =
    snapshot?.sessionExtensionUiBySession[selectedSessionKey]?.instanceId;

  const isSelectedExtensionDockExpanded =
    selectedExtensionUiInstance !== undefined &&
    dockExpandedBySession[selectedSessionKey] === selectedExtensionUiInstance;

  const threadSidebarModel = useMemo(
    () => (snapshot ? buildThreadSidebarModel(snapshot) : undefined),

    [snapshot],
  );

  const threadSidebarModelRef = useRef(threadSidebarModel);

  threadSidebarModelRef.current = threadSidebarModel;

  const threadOnScreenKey = snapshot?.activeView === "threads" ? selectedSessionKey : "";

  const threadOnScreenKeyRef = useRef(threadOnScreenKey);

  threadOnScreenKeyRef.current = threadOnScreenKey;

  const selectThreadRef = useRef<(target: { workspaceId: string; sessionId: string }) => void>(
    () => {},
  );

  useEffect(() => {
    // Opening a thread is use; sending always happens in the thread on screen.

    if (!threadOnScreenKey) return;

    saveThreadSwitcherOrder(touchThreadSwitcherOrder(loadThreadSwitcherOrder(), threadOnScreenKey));
  }, [threadOnScreenKey]);

  const threadSwitcher = useThreadSwitcher({
    readSource: () => {
      const currentKey = threadOnScreenKeyRef.current;

      const stored = loadThreadSwitcherOrder();

      // Another window may have used a thread since this one did.

      const order = currentKey ? touchThreadSwitcherOrder(stored, currentKey) : stored;

      const recencyOrder = threadSidebarModelRef.current?.recencyOrder ?? [];

      const entries = orderThreadSwitcherEntries(recencyOrder, order);

      const first = entries[0];

      return {
        entries,

        firstIsCurrent: first !== undefined && sessionThreadKey(first) === currentKey,
      };
    },

    onSelect: (entry) =>
      selectThreadRef.current({ workspaceId: entry.workspaceId, sessionId: entry.session.id }),
  });

  const threadShortcutOrderRef = useRef<readonly ThreadListEntry[] | null>(null);

  const focusComposer = () => {
    window.requestAnimationFrame(() => {
      if (restoreTopmostDialogFocus()) {
        return;
      }

      composerRef.current?.focus();
    });
  };

  const handleViewFileInDiff = useCallback((path: string) => {
    const workspace = selectedWorkspaceRef.current;

    if (!workspace) return;

    const current = workbenchRef.current;

    current.setChanges({
      workspaceId: workspace.id,

      selectedPath: path,

      scope: { kind: "uncommitted" },
    });

    current.openTool({ kind: "changes" });

    setDiffFileRequest({
      sessionKey: selectedSessionKeyRef.current,

      request: { workspaceId: workspace.id, path, nonce: Date.now() },
    });
  }, []);

  const selectedSessionKeyRef = useRef(selectedSessionKey);

  selectedSessionKeyRef.current = selectedSessionKey;

  const selectedWorkspaceRef = useRef(selectedWorkspace);

  selectedWorkspaceRef.current = selectedWorkspace;

  // Snapshot ticks replace selectedWorkspace. A new callback identity reparses every

  // visible assistant message and drops stick-to-bottom while a reply is streaming.

  const handleOpenWorkspaceFileLine = useCallback(
    (target: WorkspaceFileLine) => {
      const workspace = selectedWorkspaceRef.current;

      if (!api || !workspace) {
        return;
      }

      void workbenchRef.current

        .openFile({
          workspaceId: workspace.id,

          path: target.path,

          line: target.line,

          endLine: target.endLine,
        })

        .catch(() => {
          // Missing, unreadable, or outside the workspace: leave the panel unchanged.
        });
    },

    [api],
  );

  const runExtensionCardAction = useExtensionCardActions({
    api,

    target: workbenchTarget,

    openWorkspaceFileLine: handleOpenWorkspaceFileLine,

    composerDraftRef,

    setComposerDraft,

    focusComposer,
  });

  // A diagram pinned from the chat, per chat, shown by the Diagram side-panel tool.
  const [pinnedDiagrams, setPinnedDiagrams] = useState<ReadonlyMap<string, PinnedDiagram>>(
    () => new Map(),
  );
  // Drawn ask_user questions answer into the open chat; their buttons reuse the card actions.
  const generativeUiHost = useMemo<GenerativeUiHost | null>(
    () =>
      api && workbenchTarget
        ? {
            pinDiagram: (node) => {
              const key = `${workbenchTarget.workspaceId}/${workbenchTarget.sessionId}`;
              setPinnedDiagrams((current) => new Map(current).set(key, node));
              workbench.openTool({ kind: "diagram" });
            },
            answer: async (callId, answer) => {
              await api.answerGenerativeUi(
                workbenchTarget.workspaceId,
                workbenchTarget.sessionId,
                callId,
                answer,
              );
            },
            runAction: runExtensionCardAction,
            threadStatus: (threadId) => {
              const child = snapshot?.orchestrationChildren.find(
                (entry) => entry.childSessionId === threadId,
              );
              if (child) return CHILD_STATUS[child.status];
              const session = snapshot?.workspaces
                .flatMap((workspace) => workspace.sessions)
                .find((entry) => entry.id === threadId);
              return session?.status === "running"
                ? "running"
                : session?.status === "failed"
                  ? "failed"
                  : undefined;
            },
          }
        : null,
    [
      api,
      workbenchTarget,
      runExtensionCardAction,
      workbench.openTool,
      snapshot?.orchestrationChildren,
      snapshot?.workspaces,
    ],
  );

  const dismissSchemaSkewNotice = useCallback((sessionKey: string) => {
    setDismissedSchemaSkewSessionKeys((current) => {
      if (current.has(sessionKey)) {
        return current;
      }

      const next = new Set(current);

      next.add(sessionKey);

      return next;
    });
  }, []);

  const openSettings = (workspaceId?: string, section?: SettingsSection) => {
    if (!api) {
      return;
    }

    const nextWorkspaceId =
      workspaceId && rootWorkspaceOptions.some((workspace) => workspace.id === workspaceId)
        ? workspaceId
        : settingsWorkspaceId || rootWorkspaceOptions[0]?.id || "";

    if (nextWorkspaceId) {
      setSettingsWorkspaceId(nextWorkspaceId);
    }

    if (section) {
      setSettingsSection(section);
    }

    void switchActiveView(setSnapshot, () => api.setActiveView("settings"), "settings").catch(
      (error: unknown) => {
        console.error("[renderer] setActiveView failed", error);
      },
    );
  };

  const {
    treeModalState,

    forkModalState,

    closeTreeModal,

    openTreeModal,

    navigateTreeSelection,

    closeForkModal,

    openForkModal,

    handleForkSubmit,

    canUseWorktree,
  } = useTreeForkModals({
    api,

    snapshot,

    setSnapshot,

    selectedWorkspace,

    selectedSession,

    selectedSessionKey,

    rootWorkspace,

    activeView: snapshot?.activeView,

    setComposerDraft,

    focusComposer,
  });

  const slashMenu = useSlashMenu({
    composerDraft,

    setComposerDraft,

    selectedRuntime,

    selectedModelRuntime,

    sessionCommands: selectedSessionCommands,

    commandCompatibility: selectedWorkspaceCommandCompatibility,

    selectedSessionKey,

    selectedSession,

    selectedWorkspace,

    isRunning: selectedSession?.status === "running",

    api,

    setSnapshot,

    focusComposer,

    openSettings,

    updateSnapshot,

    allowTreeCommand: true,

    onRunTreeCommand: openTreeModal,
  });

  const enableSelectedMentionExtension = useCallback(
    (filePath: string) => {
      if (!api || !selectedWorkspace) {
        return Promise.resolve();
      }

      return updateSnapshot(setSnapshot, () =>
        api.setExtensionEnabled(selectedWorkspace.id, filePath, true),
      ).then(() => undefined);
    },

    [api, selectedWorkspace],
  );

  const mentionMenu = useMentionMenu({
    composerDraft,

    setComposerDraft,

    composerRef,

    workspaceId: selectedWorkspace?.id,

    runtime: selectedRuntime,

    api,

    onEnableExtension: enableSelectedMentionExtension,
  });

  const wsMenu = useWorkspaceMenu({
    api,

    workspaces: snapshot?.workspaces ?? [],

    descriptions: snapshot?.workspaceDescriptions ?? {},

    setSnapshot,

    updateSnapshot,
  });

  const threadMenu = useThreadActions({
    api,

    setSnapshot,

    updateSnapshot,

    scheduledTasks: snapshot?.scheduledTasks ?? [],

    sidebarCollapsed: snapshot?.sidebarCollapsed ?? false,

    openScheduledEditor: setScheduledEditor,

    flushComposerDraft,
  });

  const newThread = useNewThreadController({
    api,

    snapshot,

    setSnapshot,

    rootWorkspace,

    rootWorkspaceOptions,

    visibleWorkspaces,

    selectedWorkspace,

    openSettings,

    flushComposerDraft,
  });

  const transcriptAnnotations = useTranscriptAnnotations(selectedSessionKey);

  const {
    composerAttachments,

    submitComposerDraft,

    stopCurrentRun,

    handlePickAttachments,

    handleRemoveAttachment,

    handleEditQueuedMessage,

    handleCancelQueuedEdit,

    handleRemoveQueuedMessage,

    handleSteerQueuedMessage,

    handleComposerPaste,

    handleComposerDrop,

    handlePastedClipboardImage,

    handleComposerKeyDown,

    clearParkedDraft,

    restoreParkedDraft,

    setComposerLimitError,
  } = useSessionComposer({
    api,

    snapshot,

    setSnapshot,

    selectedSession,

    composerDraft,

    setComposerDraft,

    composerDraftRef,

    flushComposerDraft,

    composerRef,

    requiresModelSelection: selectedSessionModelOnboarding.requiresModelSelection,

    openTreeModal,

    handleMentionKeyDown: mentionMenu.handleMentionKeyDown,

    handleSlashKeyDown: slashMenu.handleSlashKeyDown,

    newThreadComposerRef: newThread.composerRef,

    appendNewThreadAttachment: newThread.appendAttachment,

    onNewThreadComposerError: newThread.setComposerError,

    annotations: transcriptAnnotations,

    chatPrompts,
  });

  useEffect(() => {
    const sessionExtensionUiBySession = snapshot?.sessionExtensionUiBySession;

    if (!sessionExtensionUiBySession) {
      setDockExpandedBySession((current) => (Object.keys(current).length > 0 ? {} : current));

      return;
    }

    setDockExpandedBySession((current) => {
      let next: Record<string, string> | undefined;

      for (const [sessionKey, instanceId] of Object.entries(current)) {
        if (
          sessionExtensionUiBySession[sessionKey]?.instanceId === instanceId &&
          hasExtensionDockContent(sessionExtensionUiBySession[sessionKey])
        ) {
          continue;
        }

        if (!next) {
          next = { ...current };
        }

        delete next[sessionKey];
      }

      return next ?? current;
    });
  }, [snapshot?.sessionExtensionUiBySession]);

  useEffect(() => {
    if (rootWorkspaceOptions.length === 0) {
      setSettingsWorkspaceId("");
      return;
    }

    setSettingsWorkspaceId((current) =>
      rootWorkspaceOptions.some((workspace) => workspace.id === current)
        ? current
        : current || rootWorkspaceOptions[0]?.id || "",
    );

    // "" is the Global view; a removed project falls back to it.
    const keepProject = (current: string) =>
      rootWorkspaceOptions.some((workspace) => workspace.id === current) ? current : "";
    setSkillsWorkspaceId(keepProject);
    setExtensionsWorkspaceId(keepProject);
  }, [rootWorkspaceOptions]);

  const primarySidebarToggleVisible = canTogglePrimarySidebar(snapshot?.activeView);

  const sidebarToggleShortcutLabel = api ? getDesktopShortcutLabel(api.platform, "B") : "";

  const primaryView = usePrimaryView(snapshot?.activeView);

  const setActiveView = (view: AppView) => {
    if (!api) return;

    void switchActiveView(setSnapshot, () => api.setActiveView(view), view).catch(
      (error: unknown) => {
        console.error("[renderer] setActiveView failed", error);
      },
    );
  };

  // The page opens on Global (""), the view of what loads everywhere; the picker opens a project.
  const openSkills = () => {
    setSkillsWorkspaceId("");
    setActiveView("skills");
  };

  const openExtensions = () => {
    setExtensionsWorkspaceId("");
    setActiveView("extensions");
  };

  const selectedThreadTarget =
    snapshot?.activeView === "threads" && selectedWorkspace && selectedSession
      ? { workspaceId: selectedWorkspace.id, sessionId: selectedSession.id }
      : undefined;

  const selectedThreadActions =
    selectedThreadTarget && selectedSession
      ? threadMenu.actionsFor({
          workspaceId: selectedThreadTarget.workspaceId,

          session: selectedSession,
        })
      : undefined;

  const selectedRootWorkspaceId = selectedWorkspace?.rootWorkspaceId ?? selectedWorkspace?.id;

  // Whichever composer is on screen (a chat's, or the new-chat one) takes stray typing and pastes.
  useTypeToFocusComposer(() =>
    document.querySelector<HTMLTextAreaElement>(
      "[data-testid='composer'], [data-testid='new-thread-composer']",
    ),
  );

  const commands = useDesktopCommands({
    api,

    snapshot,

    setSnapshot,

    hasWorkspace: rootWorkspaceOptions.length > 0,

    selectedRootWorkspaceId,

    selectedThread: selectedThreadActions
      ? { actions: selectedThreadActions, canSwitchModel: selectedModelOptions.length > 0 }
      : undefined,

    threadSidebarModel,

    threadShortcutOrderRef,

    selectThread: (target) => selectThreadRef.current(target),

    threadSearch,

    workbench,

    sidePanelAvailable,

    sidePanelVisible,

    selectedToolId,

    extensionViews: extensionViews.views,

    openNewThread: newThread.openSurface,

    openFolder: wsMenu.addWorkspace,

    openSettings,

    openSkills,

    openExtensions,

    setActiveView,
  });

  useEffect(() => {
    const removeWorkspacePickedListener = window.piApp?.onWorkspacePicked?.((workspaceId) => {
      newThread.setPendingWorkspaceId(workspaceId);

      newThread.resetSurface();
    });

    const removeClipboardImageListener = window.piApp?.onClipboardImagePasted?.(
      handlePastedClipboardImage,
    );

    return () => {
      removeWorkspacePickedListener?.();

      removeClipboardImageListener?.();
    };
  }, [handlePastedClipboardImage, newThread]);

  useEffect(() => {
    // The composer is keyed by session: focus only after its new node commits.

    // An IPC completion can precede that commit and focus the outgoing node.

    if (snapshot?.activeView !== "threads" || !selectedSessionKey) return;

    if (!restoreTopmostDialogFocus()) composerRef.current?.focus();
  }, [selectedSessionKey, snapshot?.activeView]);

  const [projectFilesOpen, setProjectFilesOpen] = useState(false);

  const [projectFileTabs, setProjectFileTabs] = useState<Record<string, FileWorkbenchTabs>>({});

  // Windows has no native caption buttons (electron/main.ts); every surface draws them last, so
  // they sit above the drag regions (Windows applies those in document order).
  const windowControls = api ? <WindowControls api={api} /> : null;

  if (!api || desktop.view.kind !== "ready" || !snapshot) {
    return (
      <>
        <DesktopStartupSurface
          state={toStartupSurfaceState(desktop.view)}
          onRetry={desktop.retry}
          onRelaunch={desktop.canRelaunch ? desktop.relaunch : undefined}
        />
        {windowControls}
      </>
    );
  }

  const secondarySurfaceView =
    snapshot.activeView === "settings" ||
    snapshot.activeView === "skills" ||
    snapshot.activeView === "extensions"
      ? snapshot.activeView
      : null;

  const filesWorkspace = snapshot.workspaces.find(
    (workspace) => workspace.id === workbench.view.files.workspaceId,
  );

  const filesWorktree = filesWorkspace
    ? linkedWorktreeByWorkspaceId.get(filesWorkspace.id)
    : undefined;

  const projectFilesWorkspace =
    snapshot?.activeView === "new-thread" ? newThread.workspace : selectedWorkspace;

  const projectFilesVisible =
    projectFilesOpen && Boolean(projectFilesWorkspace) && agentsAsideAvailable;

  const browseFiles = () => {
    setAgentsAsideOpen(false);

    if (sidePanelAvailable) {
      setProjectFilesOpen(false);

      workbench.openTool({ kind: "files" });
    } else {
      setProjectFilesOpen(true);
    }
  };

  const mainClassName = panels.mainClassName(
    agentsAsideVisible || projectFilesVisible,
    snapshot.startupDiagnostics.length > 0,
  );

  const handleSetSessionModel = (provider: string, modelId: string) => {
    if (!selectedWorkspace || !selectedSession) {
      return;
    }

    void updateSnapshot(setSnapshot, () =>
      api.setSessionModel(selectedWorkspace.id, selectedSession.id, provider, modelId),
    ).catch((error: unknown) => {
      console.error("[renderer] updateSnapshot failed", error);
    });
  };

  const handleSetSessionThinking = (level: string) => {
    if (!selectedWorkspace || !selectedSession) {
      return;
    }

    void updateSnapshot(setSnapshot, () =>
      api.setSessionThinkingLevel(
        selectedWorkspace.id,
        selectedSession.id,
        level as NonNullable<RuntimeSnapshot["settings"]["defaultThinkingLevel"]>,
      ),
    ).catch((error: unknown) => {
      console.error("[renderer] updateSnapshot failed", error);
    });
  };

  const handleTrySkill = (command: string) => {
    void switchActiveView(setSnapshot, () => api.setActiveView("threads"), "threads").catch(
      (error: unknown) => {
        console.error("[renderer] setActiveView failed", error);
      },
    );

    slashMenu.fillComposerFromSlash(command);
  };

  const handleSelectSession = (target: { workspaceId: string; sessionId: string }) => {
    // Flush any debounced draft write before the active session changes, otherwise the pending

    // write for the current session is lost (and would land on the wrong session if deferred).

    flushComposerDraft();

    viewport.savePosition();

    if (target.workspaceId === selectedWorkspace?.id && target.sessionId === selectedSession?.id)
      focusComposer();

    void switchSession(setSnapshot, api, target).catch((error: unknown) => {
      console.error("[renderer] selectSession failed", error);
    });
  };

  selectThreadRef.current = handleSelectSession;

  const handleRespondToExtensionDialog = (
    response:
      | { readonly requestId: string; readonly value: string }
      | { readonly requestId: string; readonly confirmed: boolean }
      | { readonly requestId: string; readonly cancelled: true },
  ) => {
    if (!selectedWorkspace || !selectedSession) {
      return;
    }

    void updateSnapshot(setSnapshot, () =>
      api.respondToHostUiRequest(selectedWorkspace.id, selectedSession.id, response),
    )
      .then(() => {
        focusComposer();
      })

      .catch((error: unknown) => {
        console.error("[renderer] updateSnapshot failed", error);
      });
  };

  const handleToggleExtensionDock = () => {
    if (!selectedExtensionDock || !selectedExtensionUiInstance) {
      return;
    }

    setDockExpandedBySession((current) => {
      const next = { ...current };

      if (current[selectedSessionKey] === selectedExtensionUiInstance)
        delete next[selectedSessionKey];
      else next[selectedSessionKey] = selectedExtensionUiInstance;

      return next;
    });
  };

  const handleCreateScheduledTaskWithPi = () => {
    void updateSnapshot(setSnapshot, () => api.beginScheduledTaskInterview()).catch(
      (error: unknown) => {
        console.error("[renderer] beginScheduledTaskInterview failed", error);
      },
    );
  };

  const handleSubmitScheduledTask = (input: CreateScheduledTaskInput) => {
    const action =
      scheduledEditor?.mode === "edit"
        ? () => api.updateScheduledTask(scheduledEditor.taskId, input)
        : () => api.createScheduledTask(input);

    void updateSnapshot(setSnapshot, action)
      .then((state) => {
        if (!state.lastError) {
          setScheduledEditor(null);
        }
      })

      .catch((error: unknown) => {
        console.error("[renderer] save scheduled task failed", error);
      });
  };

  const handleOpenScheduledChat = (target: { workspaceId: string; sessionId: string }) => {
    setScheduledEditor(null);

    handleSelectSession(target);
  };

  const needsYouKeys = new Set(sessionsNeedingOwner(snapshot).map((entry) => entry.key));

  const commandPalette =
    commands.paletteMode && threadSidebarModel ? (
      <CommandPaletteSurface
        key={commands.paletteMode}
        api={api}
        mode={commands.paletteMode}
        onModeChange={commands.setPaletteMode}
        onClose={() => commands.setPaletteMode(null)}
        threads={threadSidebarModel.recencyOrder}
        needsYouKeys={needsYouKeys}
        workspaces={threadSidebarModel.folders}
        currentThread={selectedThreadTarget}
        actions={commands.paletteActions}
        fileScope={
          selectedThreadTarget && selectedWorkspace
            ? {
                workspaceId: selectedWorkspace.id,

                label: selectedWorktree?.name ?? selectedWorkspace.name,

                openTabs:
                  workbench.view.files.workspaceId === selectedWorkspace.id
                    ? workbench.view.files.tabs.tabs
                    : [],
              }
            : undefined
        }
        modelScope={
          selectedThreadTarget
            ? {
                options: selectedModelOptions,

                currentProvider: resolvedSessionProvider,

                currentModelId: resolvedSessionModelId,
              }
            : undefined
        }
        onOpenThread={handleSelectSession}
        onOpenWorkspace={wsMenu.selectWorkspace}
        onOpenFile={(path) => {
          if (!selectedWorkspace) return;

          void workbench

            .openFile({ workspaceId: selectedWorkspace.id, path })

            .catch((error: unknown) => {
              console.error("[renderer] open file from palette failed", error);
            });
        }}
        onSelectModel={handleSetSessionModel}
      />
    ) : null;

  if (secondarySurfaceView) {
    return (
      <>
        <SecondarySurfaces
          api={api}
          snapshot={snapshot}
          setSnapshot={setSnapshot}
          activeView={secondarySurfaceView}
          rootWorkspaceOptions={rootWorkspaceOptions}
          settingsSection={settingsSection}
          onSelectSettingsSection={setSettingsSection}
          settingsWorkspaceId={settingsWorkspaceId}
          onSelectSettingsWorkspace={setSettingsWorkspaceId}
          skillsWorkspaceId={skillsWorkspaceId}
          onSelectSkillsWorkspace={setSkillsWorkspaceId}
          extensionsWorkspaceId={extensionsWorkspaceId}
          onSelectExtensionsWorkspace={setExtensionsWorkspaceId}
          onBack={() => setActiveView(primaryView())}
          onSelectView={setActiveView}
          onTrySkill={handleTrySkill}
        />

        {commandPalette}
        {windowControls}
      </>
    );
  }

  return (
    <div className={panels.shellClassName}>
      {panels.sidebarMounted ? (
        <Sidebar
          activeView={snapshot.activeView}
          selectedWorkspace={selectedWorkspace}
          selectedSession={selectedSession}
          visibleWorkspaces={visibleWorkspaces}
          threadSidebarModel={threadSidebarModel ?? buildThreadSidebarModel(snapshot)}
          threadShortcutOrderRef={threadShortcutOrderRef}
          threadGrouping={snapshot.threadGrouping}
          collapsedWorkspaceIds={snapshot.collapsedWorkspaceIds}
          linkedWorktreeByWorkspaceId={linkedWorktreeByWorkspaceId}
          wsMenu={wsMenu}
          threadMenu={threadMenu}
          api={api}
          setSnapshot={setSnapshot}
          updateSnapshot={updateSnapshot}
          onNewThread={(workspaceId) =>
            newThread.openSurface(
              workspaceId ?? selectedWorkspace?.rootWorkspaceId ?? selectedWorkspace?.id,
            )
          }
          onBrowseFiles={browseFiles}
          onSetActiveView={setActiveView}
          onOpenSkills={openSkills}
          onOpenExtensions={openExtensions}
          onOpenSettings={openSettings}
          onArchiveSession={threadMenu.archive}
          onSelectSession={handleSelectSession}
          onSetSessionPinned={threadMenu.setPinned}
          onUnarchiveSession={threadMenu.restore}
        />
      ) : null}

      {/* After the sidebar: Windows applies drag regions in document order, so the

          sidebar's draggable top strip would otherwise swallow this button. */}

      {primarySidebarToggleVisible ? (
        <SidebarToggleButton
          collapsed={snapshot.sidebarCollapsed}
          shortcutLabel={sidebarToggleShortcutLabel}
          onToggle={commands.togglePrimarySidebar}
        />
      ) : null}

      <main className={mainClassName} style={workbenchWidth.style}>
        <Topbar
          activeView={snapshot.activeView}
          rootWorkspace={
            snapshot.activeView === "new-thread"
              ? (newThread.workspace ?? rootWorkspace)
              : rootWorkspace
          }
          selectedWorkspace={selectedWorkspace}
          selectedWorktree={selectedWorktree}
          api={api}
          panelAvailable={sidePanelAvailable || agentsAsideAvailable}
          panelVisible={sidePanelVisible || agentsAsideVisible || projectFilesVisible}
          onTogglePanel={
            projectFilesVisible
              ? () => setProjectFilesOpen(false)
              : agentsAsideAvailable
                ? () => setAgentsAsideOpen((open) => !open)
                : commands.toggleSidePanel
          }
          sessionTitle={
            snapshot.activeView === "threads" && selectedSession ? displayedSessionTitle : undefined
          }
        >
          {snapshot.activeView === "threads" && selectedWorkspace && selectedSession ? (
            <>
              {selectedSession.status === "running" ? (
                <ActivityIndicator
                  label={<RunningLabel startedAt={selectedSession.runningSince} />}
                  state={activityForTranscript(activeTranscript)}
                />
              ) : (
                <div className="chat-header__status" title="Ready for your next message">
                  <StateOrb paused state="listening" />
                  Updated {formatRelativeTime(selectedSession.updatedAt)}
                </div>
              )}

              <div
                className="chat-header__menu-wrap"
                ref={threadMenu.openMenu?.surface === "header" ? threadMenu.menuWrapRef : undefined}
              >
                <button
                  aria-haspopup="menu"

                  aria-expanded={threadMenu.openMenu?.surface === "header"}

                  aria-label="Thread actions"
                  className="icon-button"

                  data-testid="thread-header-menu"
                  type="button"
                  onClick={threadMenu.toggleHeaderMenu}
                >
                  <MoreIcon />
                </button>

                {threadMenu.openMenu?.surface === "header" && selectedThreadActions ? (
                  <ThreadActionsMenu
                    actions={selectedThreadActions}
                    className="chat-header__menu"
                  />
                ) : null}
              </div>
            </>
          ) : null}
        </Topbar>

        {snapshot.startupDiagnostics.length > 0 ? (
          <div className="startup-diagnostics" role="status" data-testid="startup-diagnostics">
            <strong>Some saved workspaces could not be refreshed.</strong>

            <span>
              {snapshot.startupDiagnostics

                .map((diagnostic) => {
                  const workspaceName = diagnostic.workspacePath

                    ?.split(/[\\/]/)

                    .filter(Boolean)

                    .at(-1);

                  return workspaceName ? `${workspaceName} is unavailable.` : diagnostic.message;
                })

                .join(" ")}
            </span>
          </div>
        ) : null}

        <>
          {snapshot.activeView === "scheduled" ? (
            <ScheduledTasksView
              tasks={snapshot.scheduledTasks}
              lastError={snapshot.lastError}
              api={api}
              setSnapshot={setSnapshot}
              updateSnapshot={updateSnapshot}
              onCreateWithPi={handleCreateScheduledTaskWithPi}
              onOpenEditor={setScheduledEditor}
            />
          ) : snapshot.activeView === "usage" ? (
            <UsageView workspaces={snapshot.workspaces} />
          ) : snapshot.activeView === "new-thread" ? (
            rootWorkspaceOptions.length > 0 ? (
              <NewThreadView
                workspaces={rootWorkspaceOptions}
                onOpenFolder={() => wsMenu.addWorkspace()}
                selectedWorkspaceId={newThread.rootWorkspaceId || rootWorkspaceOptions[0]?.id || ""}
                runtime={newThread.runtime}
                environment={newThread.environment}
                prompt={newThread.prompt}
                attachments={newThread.attachments}
                lastError={newThread.composerError}
                provider={newThread.resolvedProvider}
                modelId={newThread.resolvedModelId}
                thinkingLevel={newThread.resolvedThinkingLevel}
                modelOnboarding={newThread.modelOnboarding}
                composerRef={newThread.composerRef}
                activeSlashCommand={newThread.slashMenu.activeSlashFlow?.command}
                activeSlashCommandMeta={newThread.slashMenu.activeSlashFlow?.command?.description}
                slashSections={newThread.slashMenu.slashSections}
                slashOptions={newThread.slashMenu.slashOptions}
                selectedSlashCommand={
                  newThread.slashMenu.activeSlashOptionCommand ??
                  newThread.slashMenu.selectedSlashCommand
                }
                selectedSlashOption={newThread.slashMenu.selectedSlashOption}
                showSlashMenu={newThread.slashMenu.showSlashMenu}
                showSlashOptionMenu={newThread.slashMenu.showSlashOptionMenu}
                slashOptionEmptyState={newThread.slashMenu.slashOptionEmptyState}
                showMentionMenu={newThread.mentionMenu.showMentionMenu}
                mentionOptions={newThread.mentionMenu.mentionOptions}
                selectedMentionIndex={newThread.mentionMenu.selectedIndex}
                onChangePrompt={newThread.setPrompt}
                onSelectEnvironment={newThread.setEnvironment}
                onSelectWorkspace={newThread.selectWorkspace}
                onSetModel={(provider, modelId) => {
                  newThread.setProvider(provider);

                  newThread.setModelId(modelId);
                }}
                onSetThinking={newThread.setThinkingLevel}
                compareModels={newThread.compareModels}
                onToggleCompareModel={newThread.toggleCompareModel}
                extensionFlags={newThread.extensionFlags}
                onSetExtensionFlag={newThread.setExtensionFlag}
                onOpenModelSettings={(section) => openSettings(newThread.workspace?.id, section)}
                onComposerKeyDown={newThread.handleComposerKeyDown}
                onComposerPaste={newThread.handleComposerPaste}
                onComposerDrop={newThread.handleComposerDrop}
                onClearSlashCommand={newThread.slashMenu.resetSlashUi}
                onSelectSlashCommand={(command) => {
                  newThread.slashMenu.applySlashCommandSelection(command, "click");
                }}
                onSelectSlashOption={(option) => {
                  newThread.slashMenu.applySlashOptionSelection(option);
                }}
                onSelectMention={newThread.mentionMenu.insertMention}
                onEnableMentionExtension={newThread.mentionMenu.enableMentionExtension}
                onAddAttachments={newThread.addAttachments}
                onRemoveAttachment={newThread.removeAttachment}
                onSubmit={() => newThread.startThread()}
              />
            ) : (
              <section className="canvas canvas--empty">
                <div className="empty-panel">
                  <div className="session-header__eyebrow">Workspace</div>

                  <h1>Open a folder to start</h1>

                  <p>Add a project folder before creating a new thread.</p>
                </div>
              </section>
            )
          ) : selectedWorkspace && selectedSession ? (
            <>
              <section className="canvas canvas--thread">
                <div className="conversation conversation--thread">
                  {showSchemaSkewNotice ? (
                    <div
                      className="schema-skew-notice"
                      role="status"

                      data-testid="schema-skew-notice"
                    >
                      <span className="schema-skew-notice__text">
                        This session was written by a newer version of pi — some content may not
                        display. Update Pegasus (or open it with the pi CLI) to see everything.
                      </span>

                      <button
                        type="button"
                        className="schema-skew-notice__dismiss"

                        aria-label="Dismiss notice"
                        onClick={() => dismissSchemaSkewNotice(selectedSessionKey)}
                      >
                        Dismiss
                      </button>
                    </div>
                  ) : null}

                  <GenerativeUiContext.Provider value={generativeUiHost}>
                    <ConversationTimeline
                      key={selectedSessionKey}
                      transcript={pins.timeline}
                      isTranscriptLoading={isTranscriptLoading}
                      transcriptFailed={transcriptFailed}
                      onRetryTranscript={desktop.retry}
                      viewport={viewport}
                      threadSearch={threadSearch}
                      onViewFileInDiff={handleViewFileInDiff}
                      onOpenTurnChange={turnChanges.openTurnChange}
                      onOpenWorkspaceFileLine={handleOpenWorkspaceFileLine}
                      onExtensionAction={runExtensionCardAction}
                      extensionToolLabels={extensionToolLabels}
                      workspacePath={selectedWorkspace.path}
                      onForkFromMessage={
                        selectedSession.status === "running" ? undefined : openForkModal
                      }
                      scheduledOrigins={scheduledOrigins}
                      annotations={transcriptAnnotations}
                      platform={api?.platform ?? "linux"}
                    />
                  </GenerativeUiContext.Provider>
                </div>
              </section>

              <ComposerPanel
                key={selectedSessionKey}
                dockedAbove={
                  <ScheduledTaskChip
                    task={scheduledBinding}
                    onOpen={(taskId) => setScheduledEditor({ mode: "edit", taskId })}
                  />
                }
                chatKey={selectedSessionKey}
                onParkedDraft={clearParkedDraft}
                onRestoreParkedDraft={restoreParkedDraft}
                onComposerError={setComposerLimitError}
                preparingTaskDraft={extensionHostActions.preparingTaskDraft}
                activeSlashCommand={slashMenu.activeSlashFlow?.command}
                activeSlashCommandMeta={slashMenu.activeSlashFlow?.command?.description}
                attachments={composerAttachments}
                queuedMessages={queuedComposerMessages}
                editingQueuedMessageId={editingQueuedMessageId}
                composerDraft={composerDraft}
                composerRef={composerRef}
                runtime={selectedModelRuntime}
                usage={
                  selectedSessionKey
                    ? snapshot?.sessionUsageBySession[selectedSessionKey]
                    : undefined
                }
                extensionFlags={snapshot.extensionFlagsBySession[selectedSessionKey]}
                provider={resolvedSessionProvider}
                modelId={resolvedSessionModelId}
                thinkingLevel={resolvedSessionThinkingLevel}
                onClearSlashCommand={slashMenu.resetSlashUi}
                onComposerKeyDown={handleComposerKeyDown}
                onComposerPaste={handleComposerPaste}
                onComposerDrop={handleComposerDrop}
                onPickAttachments={handlePickAttachments}
                onRemoveAttachment={handleRemoveAttachment}
                onEditQueuedMessage={handleEditQueuedMessage}
                onCancelQueuedEdit={handleCancelQueuedEdit}
                onRemoveQueuedMessage={handleRemoveQueuedMessage}
                onSteerQueuedMessage={handleSteerQueuedMessage}
                onSelectSlashCommand={(command) => {
                  slashMenu.applySlashCommandSelection(command, "click");
                }}
                onSelectSlashOption={(option) => {
                  slashMenu.applySlashOptionSelection(option);
                }}
                onSetModel={handleSetSessionModel}
                onSetThinking={handleSetSessionThinking}
                permission={sessionPermissionFromUi(selectedExtensionUi)}
                onSetPermission={sessionPermissionSetter(selectedWorkspace?.id, selectedSession.id)}
                modelOnboarding={selectedSessionModelOnboarding}
                onOpenModelSettings={(section) =>
                  openSettings(selectedWorkspace?.rootWorkspaceId ?? selectedWorkspace?.id, section)
                }
                onSubmit={submitComposerDraft}
                onStop={stopCurrentRun}
                selectedSession={selectedSession}
                lastError={snapshot.lastError}
                selectedSlashCommand={
                  slashMenu.activeSlashOptionCommand ?? slashMenu.selectedSlashCommand
                }
                selectedSlashOption={slashMenu.selectedSlashOption}
                slashOptionEmptyState={slashMenu.slashOptionEmptyState}
                setComposerDraft={setComposerDraft}
                showSlashOptionMenu={slashMenu.showSlashOptionMenu}
                showSlashMenu={slashMenu.showSlashMenu}
                slashOptions={slashMenu.slashOptions}
                slashSections={slashMenu.slashSections}
                showMentionMenu={mentionMenu.showMentionMenu}
                mentionOptions={mentionMenu.mentionOptions}
                selectedMentionIndex={mentionMenu.selectedIndex}
                onSelectMention={mentionMenu.insertMention}
                onEnableMentionExtension={mentionMenu.enableMentionExtension}
                pinnedCards={
                  <PinnedCards
                    pins={pins.visiblePins}
                    collapsedPinIds={pins.collapsedPinIds}
                    onToggle={pins.togglePin}
                    onDismiss={pins.dismissPin}
                    onAction={runExtensionCardAction}
                  />
                }
                extensionDock={shownExtensionDock.dock}
                extensionDockExpanded={isSelectedExtensionDockExpanded}
                onToggleExtensionDock={handleToggleExtensionDock}
                onDismissExtensionDock={shownExtensionDock.dismiss}
                extensionNotices={selectedExtensionUi?.notices}
                annotations={transcriptAnnotations}
              />

              {activeExtensionDialog ? (
                <ExtensionDialog
                  dialog={activeExtensionDialog}
                  onRespond={handleRespondToExtensionDialog}
                />
              ) : null}

              {treeModalState.open ? (
                <TreeModal
                  error={treeModalState.error}
                  loading={treeModalState.loading}
                  submitting={treeModalState.submitting}
                  tree={treeModalState.tree}
                  onClose={closeTreeModal}
                  onNavigate={navigateTreeSelection}
                />
              ) : null}

              {forkModalState.open ? (
                <ForkModal
                  error={forkModalState.error}
                  submitting={forkModalState.submitting}
                  messagePreview={forkModalState.messagePreview}
                  canUseWorktree={canUseWorktree}
                  onClose={closeForkModal}
                  onSubmit={handleForkSubmit}
                />
              ) : null}
            </>
          ) : selectedWorkspace ? (
            <ProjectOverview
              workspace={selectedWorkspace}
              onOpenChat={handleSelectSession}
              onNewChat={() =>
                newThread.openSurface(selectedWorkspace.rootWorkspaceId ?? selectedWorkspace.id)
              }
              onBrowseFiles={browseFiles}
            />
          ) : (
            <section className="canvas canvas--empty">
              <div className="empty-panel">
                <div className="session-header__eyebrow">Workspace</div>

                <h1>Open a folder to start</h1>

                <p>
                  Add project folders, group sessions under them, and jump between threads from the
                  sidebar.
                </p>
              </div>
            </section>
          )}
        </>

        {projectFilesVisible && projectFilesWorkspace && api ? (
          <aside className="workbench side-panel" id="task-workbench" aria-label="Project files">
            <WorkbenchResizeHandle
              onResize={workbenchWidth.setWidth}
              onResizeHeight={workbenchWidth.setHeight}
            />
            <div className="workbench__tabbar">
              <span className="workbench__solo-title">Files · {projectFilesWorkspace.name}</span>

              <button
                className="icon-button"
                type="button"
                aria-label="Close files"
                onClick={() => setProjectFilesOpen(false)}
              >
                <SidePanelIcon />
              </button>
            </div>

            <FileWorkbench
              key={projectFilesWorkspace.id}
              api={api}
              workspace={projectFilesWorkspace}
              worktree={undefined}
              sessionStatus={undefined}
              tabs={projectFileTabs[projectFilesWorkspace.id] ?? EMPTY_FILE_TABS}
              onTabsChange={(update) =>
                setProjectFileTabs((current) => ({
                  ...current,

                  [projectFilesWorkspace.id]:
                    typeof update === "function"
                      ? update(current[projectFilesWorkspace.id] ?? EMPTY_FILE_TABS)
                      : update,
                }))
              }
            />
          </aside>
        ) : null}

        {agentsAsideVisible && !projectFilesVisible ? (
          <aside aria-label="Agents" className="workbench side-panel" id="task-workbench">
            <WorkbenchResizeHandle
              onResize={workbenchWidth.setWidth}
              onResizeHeight={workbenchWidth.setHeight}
            />
            <div className="workbench__tabbar">
              <span className="workbench__solo-title">Agents</span>

              <button
                aria-label="Toggle side panel"

                aria-pressed="true"
                className="workbench__add icon-button"
                onClick={() => setAgentsAsideOpen(false)}
                title="Hide side panel"
                type="button"
              >
                <SidePanelIcon />
              </button>
            </div>

            <AgentsPanel snapshot={snapshot} onSelect={handleSelectSession} />
          </aside>
        ) : null}

        {panels.sidePanelMounted && selectedWorkspace && selectedSession ? (
          <Workbench
            view={sidePanelVisible ? workbench.view : { ...workbench.view, visibility: "visible" }}
            platform={api?.platform ?? "linux"}
            tabHintsVisible={sidePanelTabHintsVisible}
            onResize={workbenchWidth.setWidth}
            onResizeHeight={workbenchWidth.setHeight}
            onTogglePanel={commands.toggleSidePanel}
            extensionViews={extensionViews.views}
            extensionViewsLoading={extensionViews.loading}
            extensionViewsError={extensionViews.error}
            onReloadExtensionViews={extensionViews.reload}
            onOpenTool={workbench.openTool}
            onActivateTool={workbench.activateTool}
            onCloseTool={workbench.closeTool}
            onShowChooser={workbench.showChooser}
            error={workbench.error || extensionHostActions.fileError}
            loading={!workbench.ready}
            onRetryRestore={workbench.retryRestore}
          >
            {activeExtensionView?.state === "ready" && workbenchTarget && api ? (
              <ExtensionViewPanel
                api={api}
                target={workbenchTarget}
                view={activeExtensionView}
                theme={extensionViewTheme}
                onBeforePrepareTaskDraft={extensionHostActions.beforePrepareTaskDraft}
                onPrepareTaskDraftPendingChange={
                  extensionHostActions.handlePrepareTaskDraftPendingChange
                }
              />
            ) : activeTool && activeTool.kind !== "extension" ? (
              renderBuiltinToolPanel(activeTool.kind, {
                agents: () => (
                  <AgentsPanel
                    snapshot={snapshot}
                    onSelect={handleSelectSession}
                    // Stop ends that chat's run (and its own agents) without leaving this chat.
                    onStop={
                      api
                        ? (target) => {
                            void api.cancelCurrentRun(target).catch((error: unknown) => {
                              console.error("[renderer] cancelling agent failed", error);
                            });
                          }
                        : undefined
                    }
                  />
                ),

                diagram: () => {
                  const pinned = pinnedDiagrams.get(
                    `${selectedWorkspace.id}/${selectedSession.id}`,
                  );
                  return (
                    <div className="diagram-panel" data-testid="diagram-panel">
                      {pinned ? (
                        <GenerativeUiContext.Provider value={generativeUiHost}>
                          <DiagramView node={pinned} inPanel />
                        </GenerativeUiContext.Provider>
                      ) : (
                        <div className="diagram-panel__empty" data-testid="diagram-panel-empty">
                          <p className="diagram-panel__empty-title">No diagram pinned</p>
                          <p>
                            When the agent draws a diagram or chart in the chat, it appears there
                            with an "Open in side panel" button. Press it to keep the diagram here
                            while you keep talking.
                          </p>
                          <p>
                            To get one, ask the agent to draw it, for example "diagram how this app
                            is structured".
                          </p>
                        </div>
                      )}
                    </div>
                  );
                },

                changes: () => (
                  <DiffPanel
                    key={selectedSessionKey}
                    workspaceId={selectedWorkspace.id}
                    sessionId={selectedSession.id}
                    api={api}
                    sessionStatus={selectedSession.status}
                    selection={workbench.view.changes}
                    onSelectionChange={workbench.setChanges}
                    onOpenFile={workbench.openFile}
                    fileRequest={
                      diffFileRequest?.sessionKey === selectedSessionKey
                        ? diffFileRequest.request
                        : null
                    }
                    contexts={fileWorkbenchContexts}
                  />
                ),

                files: () =>
                  filesWorkspace ? (
                    <FileWorkbench
                      key={selectedSessionKey}
                      api={api}
                      onTabsChange={workbench.setFiles}
                      sessionStatus={selectedSession.status}
                      tabs={workbench.view.files.tabs}
                      worktree={filesWorktree}
                      workspace={filesWorkspace}
                    />
                  ) : (
                    <p className="workbench__unavailable" role="status">
                      This file checkout is unavailable.
                    </p>
                  ),

                atlas: () => (
                  <AtlasPanel
                    key={selectedWorkspace.id}
                    api={api}
                    workspaceId={selectedWorkspace.id}
                    workspaceName={selectedWorkspace.name}
                    mode={activeTheme.variant}
                    onDescribe={() => wsMenu.describeWorkspace(selectedWorkspace.id)}
                  />
                ),

                terminal: () => (
                  <TerminalPanel
                    key={selectedSessionKey}
                    workspace={selectedWorkspace}
                    sessionId={selectedSession.id}
                    onHide={() => workbench.closeTool("terminal")}
                  />
                ),
              })
            ) : null}
          </Workbench>
        ) : null}
      </main>

      <StatusBar
        api={api}
        provider={resolvedSessionProvider}
        onOpenUsage={() => setActiveView("usage")}
      />

      {scheduledEditor ? (
        <ScheduledTaskEditor
          editor={scheduledEditor}
          task={
            scheduledEditor.mode === "edit"
              ? snapshot.scheduledTasks.find((task) => task.id === scheduledEditor.taskId)
              : undefined
          }
          workspaces={snapshot.workspaces}
          selectedWorkspaceId={snapshot.selectedWorkspaceId}
          busy={false}
          error={snapshot.lastError}
          onClose={() => setScheduledEditor(null)}
          onSubmit={handleSubmitScheduledTask}
          onOpenChat={handleOpenScheduledChat}
        />
      ) : null}

      {wsMenu.folderPickerOpen && api?.workspaceFolders ? (
        <WorkspaceFolderPicker
          adapters={api.workspaceFolders}
          device={wsMenu.folderPickerDevice}
          initialCreateMode={wsMenu.folderPickerCreateMode}
          onClose={wsMenu.closeFolderPicker}
          onDeviceChange={wsMenu.setFolderPickerDevice}
          onOpenResult={wsMenu.handleFolderOpenResult}
          onWindowsFolderCreated={wsMenu.handleWindowsFolderCreated}
        />
      ) : null}

      {threadSwitcher.state?.overlayVisible ? (
        <ThreadSwitcher state={threadSwitcher.state} onChoose={threadSwitcher.choose} />
      ) : null}

      {commandPalette}
      {windowControls}
    </div>
  );
}
