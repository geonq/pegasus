import type { DesktopAppState } from "../../contracts/desktop-state";
import { applyDesktopStatePatch, type DesktopStatePatch } from "../../contracts/state-patch";

export type ChatTarget = { readonly workspaceId: string; readonly sessionId: string };

export interface PendingSelection {
  readonly target: ChatTarget;
  confirmedAt?: number;
}

const VIEW_KEYS = [
  "selectedWorkspaceId",
  "selectedSessionId",
  "activeView",
  "editingQueuedMessageId",
  "composerDraft",
  "composerDraftSyncSource",
  "composerDraftSyncNonce",
] as const satisfies readonly (keyof DesktopAppState)[];

const CHAT_KEYS = ["queuedComposerMessages", "composerAttachments", "lastError"] as const;

export class RemoteViewState {
  private streamed: DesktopAppState | null = null;
  private latest: DesktopAppState | null = null;
  private pending: PendingSelection | undefined;
  private chatChanged = false;

  constructor(private readonly overlay: (state: DesktopAppState) => DesktopAppState) {}

  shown(): DesktopAppState | null {
    return this.latest && this.view(this.latest);
  }

  shownStream(): DesktopAppState | null {
    return this.streamed && this.view(this.streamed);
  }

  hostTarget(): ChatTarget | undefined {
    return (
      (this.latest && {
        workspaceId: this.latest.selectedWorkspaceId,
        sessionId: this.latest.selectedSessionId,
      }) ??
      undefined
    );
  }

  takeStream(state: DesktopAppState): void {
    this.settle(state.revision);
    if (!this.streamed || state.revision >= this.streamed.revision) this.streamed = state;
    this.adopt(this.streamed);
  }

  takeReply(state: DesktopAppState): DesktopAppState {
    this.settle(state.revision);
    this.adopt(state);
    return this.view(this.latest ?? state);
  }

  takePatch(patch: DesktopStatePatch): DesktopStatePatch | "old" | "gap" {
    if (this.streamed && patch.revision <= this.streamed.revision) return "old";
    if (!this.streamed || patch.baseRevision !== this.streamed.revision) return "gap";
    const switching = this.pending !== undefined || this.chatChanged;
    this.chatChanged = false;
    this.settle(patch.revision);
    const before = this.streamed;
    this.streamed = applyDesktopStatePatch(before, patch);
    this.adopt(this.streamed);
    const shown = this.view(this.streamed);
    const switched =
      switching ||
      before.selectedSessionId !== this.streamed.selectedSessionId ||
      before.selectedWorkspaceId !== this.streamed.selectedWorkspaceId;
    const keys = [
      ...Object.keys(patch.set),
      ...VIEW_KEYS,
      ...(switched ? CHAT_KEYS : []),
    ] as readonly (keyof DesktopAppState)[];
    return { ...patch, set: Object.fromEntries(keys.map((key) => [key, shown[key]])) };
  }

  open(target: ChatTarget): PendingSelection {
    if (!this.pending || this.pending.confirmedAt !== undefined || !this.accepts(target))
      this.pending = { target };
    return this.pending;
  }

  pendingFor(target: ChatTarget): PendingSelection | undefined {
    return this.pending && this.accepts(target) ? this.pending : undefined;
  }

  chatValues(): Partial<DesktopAppState> {
    const shown = this.shown();
    if (!shown) return {};
    return Object.fromEntries([...VIEW_KEYS, ...CHAT_KEYS].map((key) => [key, shown[key]]));
  }

  confirm(selection: PendingSelection, reply: DesktopAppState): boolean {
    if (this.pending !== selection) return true;
    const moved =
      reply.selectedWorkspaceId === selection.target.workspaceId &&
      reply.selectedSessionId === selection.target.sessionId;
    if (!moved || (this.streamed?.revision ?? -1) >= reply.revision) this.release();
    else selection.confirmedAt = reply.revision;
    return moved;
  }

  isPending(selection: PendingSelection): boolean {
    return this.pending === selection;
  }

  release(): void {
    this.pending = undefined;
    this.chatChanged = true;
  }

  accepts(chat: ChatTarget | null): boolean {
    if (!this.pending) return true;
    const { target } = this.pending;
    return chat?.workspaceId === target.workspaceId && chat.sessionId === target.sessionId;
  }

  private settle(revision: number): void {
    const confirmedAt = this.pending?.confirmedAt;
    if (confirmedAt !== undefined && revision >= confirmedAt) this.release();
  }

  private adopt(state: DesktopAppState): void {
    if (!this.latest || state.revision >= this.latest.revision) this.latest = state;
  }

  private view(state: DesktopAppState): DesktopAppState {
    const target = this.pending?.target;
    if (!target) return this.overlay(state);
    const reached =
      state.selectedWorkspaceId === target.workspaceId &&
      state.selectedSessionId === target.sessionId;
    return this.overlay(
      reached
        ? { ...state, activeView: "threads" }
        : {
            ...state,
            selectedWorkspaceId: target.workspaceId,
            selectedSessionId: target.sessionId,
            activeView: "threads",
            queuedComposerMessages: [],
            lastError: undefined,
          },
    );
  }
}
