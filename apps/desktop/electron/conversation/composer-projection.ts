import { sessionKey } from "@pi-gui/session-driver";
import type { SessionQueuedMessage, SessionRef } from "@pi-gui/session-driver";
import type {
  ComposerAttachment,
  ComposerDraftSyncSource,
  DesktopAppState,
  DesktopAppViewState,
  QueuedComposerMessage,
} from "../../contracts/desktop-state";
import {
  cloneComposerAttachment,
  cloneComposerAttachments,
  mergeQueuedComposerMessages,
  toSessionRef,
} from "../application/app-store-utils";
import type { RefreshStateOptions } from "../application/refresh-state-options";
import type { QueuedComposerEditState, SessionStateMap } from "./session-state-map";

/** What the composer projection needs from the app store; the store owns all of it. */
export interface ComposerProjectionHost {
  readonly sessionState: Pick<
    SessionStateMap,
    | "composerDraftsBySession"
    | "composerAttachmentsBySession"
    | "queuedComposerMessagesBySession"
    | "queuedComposerEditsBySession"
    | "sessionErrorsBySession"
  >;
  state(): DesktopAppState;
  setState(next: DesktopAppState): void;
  isSelectedSession(sessionRef: SessionRef): boolean;
}

/** Projects the state one window sees: its thread's draft and sync nonce, attachments, queue and error. */
export class ComposerProjection {
  constructor(private readonly host: ComposerProjectionHost) {}

  private get sessionState() {
    return this.host.sessionState;
  }
  private get state() {
    return this.host.state();
  }
  private set state(next: DesktopAppState) {
    this.host.setState(next);
  }
  private isSelectedSession(sessionRef: SessionRef) {
    return this.host.isSelectedSession(sessionRef);
  }

  private composerDraftSyncTarget: SessionRef | undefined;
  private composerDraftProjectionNonce = 0;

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

  selectedSessionRefForView(view: DesktopAppViewState): SessionRef | undefined {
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

  resolveComposerDraft(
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

  resolveComposerDraftSync(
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

  resolveComposerAttachments(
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

  resolveQueuedComposerMessages(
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

  resolveEditingQueuedMessageId(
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

  resolveSelectedSessionError(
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
}
