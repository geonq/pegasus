import { sessionKey } from "@pi-gui/session-driver";
import type { HostUiResponse, SessionDriverEvent, SessionRef } from "@pi-gui/session-driver";
import {
  applyHostUiRequestToExtensionUiState,
  isExtensionUiDialogRequest,
  type PiSdkDriver,
} from "@pi-gui/pi-sdk-driver";
import type { DesktopAppState, SessionExtensionNoticeRecord } from "../../contracts/desktop-state";
import type { RefreshStateOptions } from "../application/refresh-state-options";
import {
  createEmptyExtensionUiState,
  type SessionStateMap,
} from "../conversation/session-state-map";
import {
  EXTENSION_NOTICE_TIMEOUT_MS,
  appendExtensionNotice,
  extensionNoticeFromRequest,
  extensionNoticeTimerId,
  removeExtensionNotice,
} from "./extension-notices";

type ExtensionUiDialogRequest = Extract<
  SessionDriverEvent,
  { type: "hostUiRequest" }
>["request"] & {
  readonly requestId: string;
  readonly timeoutMs?: number;
};

/** What extension dialogs and notices need from the app store; the store owns all of it. */
export interface ExtensionDialogsHost {
  readonly driver: Pick<PiSdkDriver, "respondToHostUiRequest">;
  readonly sessionState: Pick<SessionStateMap, "extensionUiBySession">;
  state(): DesktopAppState;
  setState(next: DesktopAppState): void;
  initialize(): Promise<void>;
  emit(): DesktopAppState;
  refreshState(options?: RefreshStateOptions): Promise<DesktopAppState>;
  withErrorHandling(fn: () => Promise<DesktopAppState>): Promise<DesktopAppState>;
  syncDerivedSessionState(state: DesktopAppState, sessionRef: SessionRef): DesktopAppState;
  setComposerDraftForSession(
    sessionRef: SessionRef,
    draft: string,
    source: "extension-editor-text",
  ): void;
  shouldKeepSessionDialogs(sessionRef: SessionRef): boolean;
}

/** Extension host UI requests per thread: pending dialogs with their timeouts, notices, editor text. */
export class ExtensionDialogs {
  constructor(private readonly host: ExtensionDialogsHost) {}

  private get driver() {
    return this.host.driver;
  }
  private get sessionState() {
    return this.host.sessionState;
  }
  private get state() {
    return this.host.state();
  }
  private set state(next: DesktopAppState) {
    this.host.setState(next);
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
  private withErrorHandling(fn: () => Promise<DesktopAppState>) {
    return this.host.withErrorHandling(fn);
  }
  private syncDerivedSessionState(state: DesktopAppState, sessionRef: SessionRef) {
    return this.host.syncDerivedSessionState(state, sessionRef);
  }
  private setComposerDraftForSession(
    sessionRef: SessionRef,
    draft: string,
    source: "extension-editor-text",
  ) {
    this.host.setComposerDraftForSession(sessionRef, draft, source);
  }
  private shouldKeepSessionDialogs(sessionRef: SessionRef) {
    return this.host.shouldKeepSessionDialogs(sessionRef);
  }

  private readonly extensionDialogTimeoutTimers = new Map<string, NodeJS.Timeout>();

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

  clearExtensionUiForSession(sessionRef: SessionRef): void {
    const key = sessionKey(sessionRef);
    if (!this.sessionState.extensionUiBySession.has(key)) {
      return;
    }

    this.clearExtensionDialogTimeoutsForSession(sessionRef);
    this.sessionState.extensionUiBySession.delete(key);
    this.state = this.syncDerivedSessionState(this.state, sessionRef);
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

  applyHostUiRequest(event: Extract<SessionDriverEvent, { type: "hostUiRequest" }>): void {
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

  clearExtensionDialogTimeoutsForSession(sessionRef: SessionRef): void {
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
  addExtensionNotice(sessionRef: SessionRef, notice: SessionExtensionNoticeRecord): void {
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
}
