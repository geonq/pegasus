import type { SessionTranscriptDelta } from "./remote-state-delta";
import { RemoteViewState, type ChatTarget } from "./remote-view-state";
import type { DesktopStateUpdate } from "../../contracts/state-patch";
import type { PiDesktopApi } from "../../contracts/ipc";
import {
  acceptComposerAttachments,
  SUPPORTED_COMPOSER_IMAGE_TYPES,
} from "../../contracts/composer-attachments";
import type {
  AppView,
  ComposerAttachment,
  ComposerImageAttachment,
  DesktopAppState,
  SelectedTranscriptRecord,
  ThreadGrouping,
} from "../../contracts/desktop-state";
import type {
  WorkspaceFolderAdapters,
  WorkspaceFolderCreateResult,
  WorkspaceFolderListing,
  WorkspaceFolderOpenResult,
  WorkspaceFolderRoot,
} from "../../contracts/workspace-folders";
import {
  decodeTaskWorkbenchTemplate,
  type SaveTaskWorkbenchTemplateInput,
  type TaskWorkbenchTemplate,
} from "../../contracts/workbench";
import {
  isRemoteDesktopMethod,
  remoteClientIpc,
  type RemoteDesktopEvent,
  type RemoteDesktopMethod,
} from "./remote-desktop-protocol";
import type {
  RemoteDesktopClientPreferences,
  RemoteDesktopClientPreferencesPatch,
} from "./remote-desktop-client-preferences";

type InvokeRemote = (method: RemoteDesktopMethod, args: readonly unknown[]) => Promise<unknown>;
type SubscribeRemote = (listener: (event: RemoteDesktopEvent) => void) => () => void;
type GetLocalPreferences = () => Promise<RemoteDesktopClientPreferences>;
type SetLocalPreferences = (
  patch: RemoteDesktopClientPreferencesPatch,
) => Promise<RemoteDesktopClientPreferences>;

const REMOTE_METHODS = new Set<PropertyKey>([
  "getState",
  "getSelectedTranscript",
  "getSignIns",
  "getAccountStates",
  "getAccountLimits",
  "getClaudeSlots",
  "getUsageReport",
  "loadWorkspaceRuntime",
  "setActiveView",
  "selectWorkspace",
  "selectSession",
  "createSession",
  "startThread",
  "archiveSession",
  "unarchiveSession",
  "cancelCurrentRun",
  "setSessionModel",
  "setDefaultModel",
  "setScopedModelPatterns",
  "setWorkspaceCollapsed",
  "setSidebarCollapsed",
  "markSessionRead",
  "setSessionPinned",
  "setSessionThinkingLevel",
  "setSessionPermission",
  "respondToHostUiRequest",
  "answerGenerativeUi",
  "setDefaultThinkingLevel",
  "setThreadGrouping",
  "listWorkspaceFiles",
  "readWorkspaceFile",
  "removeQueuedComposerMessage",
  "steerQueuedComposerMessage",
]);

/** Review and terminals act on the host checkout and shell, so they pass straight through. */
const PASS_THROUGH_METHODS = new Set<PropertyKey>([
  "getTurnChanges",
  "getReview",
  "getReviewFile",
  "setReviewFileReviewed",
  "changeReviewFileStage",
  "getGitActions",
  "getPullRequestFeedback",
  "draftGitText",
  "runGitAction",
  "sendReviewComments",
  "ensureTerminalPanel",
  "createTerminalSession",
  "setActiveTerminalSession",
  "writeTerminal",
  "resizeTerminal",
  "restartTerminalSession",
  "closeTerminalSession",
  "setTerminalTitle",
]);

const TERMINAL_EVENTS = new Map<PropertyKey, RemoteDesktopEvent["type"]>([
  ["onTerminalData", "terminalData"],
  ["onTerminalExit", "terminalExit"],
  ["onTerminalError", "terminalError"],
]);

const LOCAL_METHODS = new Set<PropertyKey>([
  "ping",
  "getThemeMode",
  "getResolvedTheme",
  "onThemeChanged",
  "onWindowFocused",
  "toggleWindowMaximize",
  "minimizeWindow",
  "closeWindow",
  "openNewWindow",
  "closePane",
  "isWindowMaximized",
  "onWindowMaximizedChanged",
  "onWindowActiveChanged",
  "openExternal",
  "relaunchApplication",
  // Each app updates itself; the Mac reads its host's version in main, not through the renderer.
  "getAppVersion",
  "getUpdateStatus",
  "checkForAppUpdate",
  "installAppUpdate",
  "onUpdateStatus",
  "getPathForFile",
  "readClipboardImage",
  "onPendingComposerDraftFlush",
  "persistComposerDraft",
  "updateComposerDraft",
  // Focus decides which window's keyboard shortcuts yield to the terminal: this window's.
  "setTerminalFocused",
  "setSidePanelFocused",
]);

/** Reuse the existing typed PiDesktopApi surface while rejecting unimplemented cross-host calls. */
export function createRemoteDesktopClientApi(
  localApi: PiDesktopApi,
  invokeRemote: InvokeRemote,
  subscribeRemote: SubscribeRemote,
  getLocalPreferences: GetLocalPreferences,
  setLocalPreferences: SetLocalPreferences,
): PiDesktopApi {
  // Drafts stay on this client, one per chat like the host keeps them: the renderer flushes the
  // draft of the chat it leaves, and a single shared draft carried that text into the next chat.
  const localDrafts = new Map<string, string>();
  // Attachments stay here too: the host cannot read this machine's files, so images are sent as
  // bytes with the message.
  const localAttachments = new Map<string, readonly ComposerAttachment[]>();
  const draftKey = (target: { readonly workspaceId: string; readonly sessionId: string }) =>
    `${target.workspaceId}:${target.sessionId}`;
  const setLocalDraft = (
    target: { readonly workspaceId: string; readonly sessionId: string },
    draft: string,
  ) => {
    if (draft) localDrafts.set(draftKey(target), draft);
    else localDrafts.delete(draftKey(target));
  };
  const workbenchKey = (target: { readonly workspaceId: string; readonly sessionId: string }) =>
    `pegasus.workbench:${draftKey(target)}`;
  const localWorkbench = new Map<string, TaskWorkbenchTemplate>();
  const readLocalWorkbench = (target: {
    readonly workspaceId: string;
    readonly sessionId: string;
  }): TaskWorkbenchTemplate | null => {
    const key = workbenchKey(target);
    const kept = localWorkbench.get(key);
    if (kept) return kept;
    try {
      const raw = globalThis.localStorage?.getItem(key);
      return raw ? decodeTaskWorkbenchTemplate(JSON.parse(raw)) : null;
    } catch {
      // An unreadable saved layout starts fresh instead of blocking the panel.
      return null;
    }
  };
  const writeLocalWorkbench = (
    target: { readonly workspaceId: string; readonly sessionId: string },
    template: TaskWorkbenchTemplate,
  ) => {
    const key = workbenchKey(target);
    localWorkbench.set(key, template);
    try {
      globalThis.localStorage?.setItem(key, JSON.stringify(template));
    } catch {
      // Storage full or unavailable: the layout still holds for this run.
    }
  };
  const selectedTarget = (state: DesktopAppState) => ({
    workspaceId: state.selectedWorkspaceId,
    sessionId: state.selectedSessionId,
  });
  let localPreferences: RemoteDesktopClientPreferences | undefined;
  const preferencesReady = getLocalPreferences().then((preferences) => {
    localPreferences = preferences;
    return preferences;
  });
  let draftEdits = 0;
  let sendFailure:
    { readonly chat: string; readonly title: string; readonly message: string } | undefined;
  const sendFailureText = (chat: string) =>
    sendFailure &&
    (sendFailure.chat === chat
      ? sendFailure.message
      : `Sending your message in "${sendFailure.title}" failed; its text is back in that chat. ${sendFailure.message}`);
  const overlay = (state: DesktopAppState): DesktopAppState => ({
    ...state,
    ...localPreferences,
    composerDraft: localDrafts.get(draftKey(selectedTarget(state))) ?? "",
    composerDraftSyncSource: "state",
    composerDraftSyncNonce: (state.composerDraftSyncNonce ?? 0) + draftEdits,
    composerAttachments: localAttachments.get(draftKey(selectedTarget(state))) ?? [],
    editingQueuedMessageId: undefined,
    lastError: sendFailureText(draftKey(selectedTarget(state))) ?? state.lastError,
  });
  const view = new RemoteViewState(overlay);
  const stateListeners = new Set<(update: DesktopStateUpdate) => void>();
  const transcriptListeners = new Set<(record: SelectedTranscriptRecord | null) => void>();
  const deltaListeners = new Set<(delta: SessionTranscriptDelta) => void>();
  let deliveredChat: string | undefined;

  const getState = async (): Promise<DesktopAppState> => {
    const [state] = await Promise.all([invokeRemote("getState", []), preferencesReady]);
    view.takeStream(state as DesktopAppState);
    return view.shownStream()!;
  };
  const shownState = async (): Promise<DesktopAppState> => view.shown() ?? (await getState());
  const publishState = (update: DesktopStateUpdate | null) => {
    if (update) for (const listener of stateListeners) listener(update);
  };
  const publishTranscript = (record: SelectedTranscriptRecord | null) => {
    deliveredChat = record ? draftKey(record) : undefined;
    for (const listener of transcriptListeners) listener(record);
  };
  const receive = (event: RemoteDesktopEvent) => {
    if (event.type === "stateChanged") {
      view.takeStream(event.state);
      publishState(view.shownStream());
    } else if (event.type === "statePatch") {
      const patch = view.takePatch(event.patch);
      if (patch === "gap") {
        void getState()
          .then(publishState)
          .catch((error: unknown) => console.error("[remote-client] state pull failed", error));
      } else if (patch !== "old") publishState(patch);
    } else if (event.type === "selectedTranscriptChanged") {
      if (view.accepts(event.transcript)) publishTranscript(event.transcript);
    } else if (event.type === "sessionTranscriptDelta") {
      if (view.accepts(event.delta)) for (const listener of deltaListeners) listener(event.delta);
    }
  };
  subscribeRemote((event) => {
    const needsPreferences = event.type === "stateChanged" || event.type === "statePatch";
    if (localPreferences || !needsPreferences) receive(event);
    else void preferencesReady.then(() => receive(event)).catch(() => undefined);
  });

  // why: the host sends to the chat it has open, so a message must not overtake a chat switch.
  let hostQueue: Promise<unknown> = Promise.resolve();
  const inOrder = <T>(action: () => Promise<T>): Promise<T> => {
    const result = hostQueue.then(action);
    hostQueue = result.catch(() => undefined);
    return result;
  };
  const invokeState = async (
    method: RemoteDesktopMethod,
    args: readonly unknown[],
  ): Promise<DesktopAppState> => {
    const [state] = await Promise.all([invokeRemote(method, args), preferencesReady]);
    return state as DesktopAppState;
  };
  const runState = async (
    method: RemoteDesktopMethod,
    args: readonly unknown[],
  ): Promise<DesktopAppState> => view.takeReply(await invokeState(method, args));
  const inShownChat = <T>(action: () => Promise<T>): Promise<T> => {
    const shown = view.shown();
    const chat = shown ? selectedTarget(shown) : undefined;
    return inOrder(async () => {
      const host = view.hostTarget();
      if (chat?.sessionId && host && draftKey(host) !== draftKey(chat)) {
        const state = await runState("selectSession", [chat]);
        const opened = view.hostTarget() ?? selectedTarget(state);
        if (draftKey(opened) !== draftKey(chat))
          throw new Error("The Windows host could not open this chat. Try again.");
      }
      return action();
    });
  };

  const showHostChat = () => {
    publishState(view.shownStream());
    void invokeRemote("getSelectedTranscript", [])
      .then((record) => {
        const transcript = record as SelectedTranscriptRecord | null;
        if (view.accepts(transcript)) publishTranscript(transcript);
      })
      .catch((error: unknown) => console.error("[remote-client] transcript pull failed", error));
  };
  const openChatNow = (target: ChatTarget): Partial<DesktopAppState> | undefined => {
    const state = view.shown();
    const known = state?.workspaces
      .find((workspace) => workspace.id === target.workspaceId)
      ?.sessions.some((session) => session.id === target.sessionId);
    if (!state || !known) return undefined;
    const changed = draftKey(selectedTarget(state)) !== draftKey(target);
    if (!changed && state.activeView === "threads") return undefined;
    view.open(target);
    if (changed) {
      if (sendFailure?.chat === draftKey(selectedTarget(state))) sendFailure = undefined;
      deliveredChat = undefined;
      void invokeRemote("getTranscript", [target])
        .then((record) => {
          const now = view.shown();
          if (!record || !now || deliveredChat === draftKey(target)) return;
          if (draftKey(selectedTarget(now)) === draftKey(target))
            publishTranscript(record as SelectedTranscriptRecord);
        })
        .catch((error: unknown) => console.error("[remote-client] chat preview failed", error));
    }
    return view.chatValues();
  };
  const selectSession = (target: ChatTarget): Promise<DesktopAppState> => {
    const selection = view.pendingFor(target);
    return inOrder(async () => {
      if (selection && !view.isPending(selection)) return shownState();
      let reply: DesktopAppState;
      try {
        reply = await invokeState("selectSession", [target]);
      } catch (error) {
        if (selection && view.isPending(selection)) {
          view.release();
          showHostChat();
        }
        throw error;
      }
      const moved = !selection || view.confirm(selection, reply);
      const shown = view.takeReply(reply);
      if (!moved) showHostChat();
      return shown;
    });
  };
  const getSelectedTranscript = async (): Promise<SelectedTranscriptRecord | null> => {
    const shown = view.shown();
    const chat = shown ? selectedTarget(shown) : undefined;
    const record = await (chat && view.pendingFor(chat)
      ? invokeRemote("getTranscript", [chat])
      : invokeRemote("getSelectedTranscript", []));
    return record as SelectedTranscriptRecord | null;
  };

  const addLocalAttachments = async (
    incoming: readonly ComposerAttachment[],
  ): Promise<DesktopAppState> => {
    const state = await shownState();
    const key = draftKey(selectedTarget(state));
    const existing = localAttachments.get(key) ?? [];
    const result = incoming.every((attachment) => attachment.kind === "image")
      ? acceptComposerAttachments(existing, incoming)
      : { ok: false as const, error: new Error("Only images can be sent to the Windows host.") };
    if (!result.ok) return { ...state, lastError: result.error.message };
    if (incoming.length > 0) localAttachments.set(key, [...existing, ...result.attachments]);
    return shownState();
  };
  const overlayLocalPreferences = async (state: DesktopAppState) => {
    await preferencesReady;
    return view.takeReply(state);
  };
  const updatePreferences = async (
    patch: RemoteDesktopClientPreferencesPatch,
  ): Promise<DesktopAppState> => {
    localPreferences = await setLocalPreferences(patch);
    return shownState();
  };
  const remoteApi = new Proxy(localApi as PiDesktopApi & { [key: string]: unknown }, {
    get(target, property, receiver) {
      if (property === "backend") return "windows";
      if (property === "onStateChanged") {
        return (listener: (update: DesktopStateUpdate) => void) => {
          stateListeners.add(listener);
          return () => stateListeners.delete(listener);
        };
      }
      if (property === "onSelectedTranscriptChanged") {
        return (listener: (record: SelectedTranscriptRecord | null) => void) => {
          transcriptListeners.add(listener);
          return () => transcriptListeners.delete(listener);
        };
      }
      // The renderer owns delta ordering and snapshot recovery, just as for local sessions.
      if (property === "onSessionTranscriptDelta") {
        return (listener: (delta: SessionTranscriptDelta) => void) => {
          deltaListeners.add(listener);
          return () => deltaListeners.delete(listener);
        };
      }
      if (PASS_THROUGH_METHODS.has(property)) {
        return (...args: unknown[]) => {
          // JSON turns a trailing undefined into null, which the host rejects as an argument.
          while (args.length > 0 && args[args.length - 1] === undefined) args.pop();
          return invokeRemote(property as RemoteDesktopMethod, args);
        };
      }
      const terminalEvent = TERMINAL_EVENTS.get(property);
      if (terminalEvent) {
        return (listener: (event: unknown) => void) =>
          subscribeRemote((event) => {
            if (event.type === terminalEvent)
              listener((event as { readonly event: unknown }).event);
          });
      }
      if (REMOTE_METHODS.has(property)) {
        switch (property) {
          case "getState":
            return getState;
          case "getSelectedTranscript":
            return getSelectedTranscript;
          case "getSignIns":
            return () => invokeRemote("getSignIns", []);
          case "getAccountStates":
            return () => invokeRemote("getAccountStates", []);
          case "getAccountLimits":
            return (options?: { readonly cachedOnly?: boolean }) =>
              invokeRemote("getAccountLimits", options === undefined ? [] : [options]);
          case "getClaudeSlots":
            return () => invokeRemote("getClaudeSlots", []);
          case "getUsageReport":
            return () => invokeRemote("getUsageReport", []);
          case "selectWorkspace":
            return (workspaceId: string) =>
              inOrder(() => runState("selectWorkspace", [workspaceId]));
          case "selectSession":
            return selectSession;
          case "createSession":
            return (input: unknown) => inOrder(() => runState("createSession", [input]));
          case "startThread":
            return (input: unknown) => inOrder(() => runState("startThread", [input]));
          case "archiveSession":
          case "unarchiveSession":
            return (target: unknown) => runState(property, [target]);
          case "cancelCurrentRun":
            return (target?: unknown) =>
              target === undefined
                ? inShownChat(() => runState("cancelCurrentRun", []))
                : runState("cancelCurrentRun", [target]);
          case "setSessionModel":
            return (...args: unknown[]) => runState("setSessionModel", args);
          case "setDefaultModel":
            return (...args: unknown[]) => runState("setDefaultModel", args);
          case "setScopedModelPatterns":
          case "setWorkspaceCollapsed":
          case "setSidebarCollapsed":
          case "markSessionRead":
          case "setSessionPinned":
            return (...args: unknown[]) => runState(property, args);
          case "setSessionThinkingLevel":
            return (...args: unknown[]) => runState("setSessionThinkingLevel", args);
          case "setSessionPermission":
            return (...args: unknown[]) => runState("setSessionPermission", args);
          case "respondToHostUiRequest":
            return (...args: unknown[]) => runState("respondToHostUiRequest", args);
          case "answerGenerativeUi":
            return (...args: unknown[]) => runState("answerGenerativeUi", args);
          case "setDefaultThinkingLevel":
            return (...args: unknown[]) => runState("setDefaultThinkingLevel", args);
          case "setThreadGrouping":
            return (grouping: ThreadGrouping) => runState("setThreadGrouping", [grouping]);
          case "loadWorkspaceRuntime":
            return (workspaceId: string, options?: { readonly refresh?: boolean }) =>
              runState(
                "loadWorkspaceRuntime",
                options === undefined ? [workspaceId] : [workspaceId, options],
              );
          case "setActiveView":
            return (activeView: AppView) => inOrder(() => runState("setActiveView", [activeView]));
          case "listWorkspaceFiles":
            return (...args: unknown[]) => invokeRemote("listWorkspaceFiles", args);
          case "readWorkspaceFile":
            return (...args: unknown[]) => invokeRemote("readWorkspaceFile", args);
          case "removeQueuedComposerMessage":
          case "steerQueuedComposerMessage":
            return (messageId: string) => inShownChat(() => runState(property, [messageId]));
        }
      }
      // The Mac records here and the PC's Whisper transcribes; audio goes only to the paired PC.
      if (property === "transcribeAudio") {
        return (input: unknown) => invokeRemote("transcribeAudio", [input]);
      }
      if (property === "submitComposer") {
        return async (text: string, options?: { readonly deliverAs?: "steer" | "followUp" }) => {
          const shown = view.shown();
          const key = shown ? draftKey(selectedTarget(shown)) : undefined;
          const attachments = key ? (localAttachments.get(key) ?? []) : [];
          const sessionId = shown?.selectedSessionId;
          const sendOptions = {
            ...(sessionId ? { sessionId } : {}),
            ...(options?.deliverAs === "steer" ? { deliverAs: "steer" as const } : {}),
            ...(attachments.length > 0 ? { attachments } : {}),
          };
          sendFailure = undefined;
          try {
            await inShownChat(() =>
              invokeRemote(
                "sendText",
                Object.keys(sendOptions).length > 0 ? [text, sendOptions] : [text],
              ),
            );
          } catch (error) {
            const now = view.shown();
            if (!shown || !key || !now) throw error;
            const openChat = draftKey(selectedTarget(now));
            const title = shown.workspaces
              .flatMap((workspace) => workspace.sessions)
              .find((session) => session.id === sessionId)?.title;
            const message = error instanceof Error ? error.message : String(error);
            sendFailure = { chat: key, title: title ?? "another chat", message };
            // why: the composer still open on this chat puts the text back itself.
            if (openChat !== key)
              localDrafts.set(key, [text, localDrafts.get(key)].filter(Boolean).join("\n\n"));
            throw new Error(sendFailureText(openChat));
          }
          if (shown) setLocalDraft(selectedTarget(shown), "");
          if (key) localAttachments.delete(key);
          return shownState();
        };
      }
      if (property === "addComposerAttachments") {
        return (attachments: readonly ComposerAttachment[]) => addLocalAttachments(attachments);
      }
      if (property === "pickComposerAttachments") {
        return async () => addLocalAttachments(await pickLocalImages());
      }
      if (property === "removeComposerAttachment") {
        return async (attachmentId: string) => {
          const state = await shownState();
          const key = draftKey(selectedTarget(state));
          const next = (localAttachments.get(key) ?? []).filter(
            (attachment) => attachment.id !== attachmentId,
          );
          if (next.length > 0) localAttachments.set(key, next);
          else localAttachments.delete(key);
          return shownState();
        };
      }
      // This client keeps its draft locally, so editing a queued message brings its text back to
      // the composer and takes it out of the queue; sending it again queues or sends it as usual.
      if (property === "editQueuedComposerMessage") {
        return async (messageId: string) => {
          const shown = view.shown();
          const queued = shown?.queuedComposerMessages.find((message) => message.id === messageId);
          if (!shown || !queued) return shownState();
          await inShownChat(() => runState("removeQueuedComposerMessage", [messageId]));
          setLocalDraft(selectedTarget(shown), queued.text);
          draftEdits += 1;
          return shownState();
        };
      }
      // Tool tabs are this window's layout, so this client keeps them itself, like drafts. Without
      // this the side panel failed every restore on the Mac and stayed stuck on an error.
      if (property === "getTaskWorkbenchTemplate") {
        return async (target: { readonly workspaceId: string; readonly sessionId: string }) =>
          readLocalWorkbench(target);
      }
      if (property === "saveTaskWorkbenchTemplate") {
        return async (input: SaveTaskWorkbenchTemplateInput) => {
          writeLocalWorkbench(input.target, decodeTaskWorkbenchTemplate(input.template));
        };
      }
      if (property === "cancelQueuedComposerEdit") {
        return shownState;
      }
      if (property === "setEnableTransparency") {
        return (enabled: boolean) => updatePreferences({ enableTransparency: enabled });
      }
      if (property === "setThemeMode") {
        return (themeMode: RemoteDesktopClientPreferences["themeMode"]) =>
          updatePreferences({ themeMode });
      }
      if (property === "setThemePresetId") {
        return (themePresetId: RemoteDesktopClientPreferences["themePresetId"]) =>
          updatePreferences({ themePresetId });
      }
      if (property === "updateComposerDraft") {
        return async (
          draft: string,
          target?: { readonly workspaceId: string; readonly sessionId: string },
        ) => {
          const shown = view.shown();
          const owner = target ?? (shown ? selectedTarget(shown) : undefined);
          if (owner) setLocalDraft(owner, draft);
          if (shown) draftEdits += 1;
          return shownState();
        };
      }
      if (property === "persistComposerDraft") {
        return async (input: {
          readonly target: { readonly workspaceId: string; readonly sessionId: string };
          readonly draft: string;
        }) => {
          setLocalDraft(input.target, input.draft);
        };
      }
      if (LOCAL_METHODS.has(property)) {
        const value = Reflect.get(target, property, receiver) as unknown;
        if (typeof value !== "function") return value;
        return value.bind(target) as (...args: unknown[]) => unknown;
      }
      if (typeof property === "string" && property.startsWith("on")) {
        return () => () => undefined;
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== "function") return value;
      return async () => {
        throw new Error(
          `The ${String(property)} capability is not available in remote desktop mode.`,
        );
      };
    },
  });
  const workspaceFolders: WorkspaceFolderAdapters = {
    windows: createRemoteWorkspaceFolderAdapter("windows", invokeRemote, overlayLocalPreferences),
    mac: createRemoteWorkspaceFolderAdapter("mac", invokeRemote, overlayLocalPreferences),
  };
  return { ...remoteApi, backend: "windows", workspaceFolders, openChatNow };
}

function createRemoteWorkspaceFolderAdapter(
  device: "windows" | "mac",
  invokeRemote: InvokeRemote,
  overlayState: (state: DesktopAppState) => Promise<DesktopAppState>,
): NonNullable<PiDesktopApi["workspaceFolders"]>["windows"] {
  return {
    async listRoots() {
      return (await invokeRemote("listWorkspaceFolderRoots", [
        device,
      ])) as readonly WorkspaceFolderRoot[];
    },
    async list(rootId, relativePath) {
      const args = relativePath === undefined ? [device, rootId] : [device, rootId, relativePath];
      return (await invokeRemote("listWorkspaceFolders", args)) as WorkspaceFolderListing;
    },
    async open(rootId, relativePath) {
      const result = (await invokeRemote("addWorkspaceFolder", [device, rootId, relativePath])) as
        WorkspaceFolderOpenResult | undefined;
      if (result?.device === "windows") {
        return { ...result, state: await overlayState(result.state) };
      }
      return result as WorkspaceFolderOpenResult;
    },
    async create(rootId, parentRelativePath, name) {
      const result = (await invokeRemote("createWorkspaceFolder", [
        device,
        rootId,
        parentRelativePath,
        name,
      ])) as WorkspaceFolderCreateResult;
      if (result.device === "windows") {
        return { ...result, state: await overlayState(result.state) };
      }
      return result;
    },
  };
}

/** The host's file dialog would browse the host's disk, so the picker runs on this machine. */
function pickLocalImages(): Promise<ComposerImageAttachment[]> {
  // The preload runs in the page, but this tsconfig keeps DOM types out of electron/.
  const page = globalThis as unknown as {
    readonly document: {
      createElement(tag: "input"): {
        type: string;
        multiple: boolean;
        accept: string;
        readonly files: ArrayLike<File> | null;
        addEventListener(type: "change" | "cancel", listener: () => void, options: object): void;
        click(): void;
      };
    };
  };
  return new Promise((resolve, reject) => {
    const input = page.document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = SUPPORTED_COMPOSER_IMAGE_TYPES.map((type) => type.mimeType).join(",");
    input.addEventListener("cancel", () => resolve([]), { once: true });
    input.addEventListener(
      "change",
      () => {
        void Promise.all(Array.from(input.files ?? [], readImageFile)).then(resolve, reject);
      },
      { once: true },
    );
    input.click();
  });
}

async function readImageFile(file: File): Promise<ComposerImageAttachment> {
  return {
    id: crypto.randomUUID(),
    kind: "image",
    name: file.name,
    mimeType: file.type,
    data: Buffer.from(await file.arrayBuffer()).toString("base64"),
  };
}

export function remoteClientInvocationFromIpc(value: unknown): {
  readonly method: RemoteDesktopMethod;
  readonly args: readonly unknown[];
} {
  if (!isRecord(value) || typeof value.method !== "string" || !Array.isArray(value.args)) {
    throw new TypeError("Remote desktop invocation is invalid.");
  }
  const method = value.method as RemoteDesktopMethod;
  if (!isRemoteDesktopMethod(method)) {
    throw new TypeError("Remote desktop method is not available.");
  }
  return { method, args: value.args };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
