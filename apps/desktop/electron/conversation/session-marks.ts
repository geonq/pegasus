import type { BrowserWindow } from "electron";
import { sessionKey } from "@pi-gui/session-driver";
import type { SessionRef } from "@pi-gui/session-driver";
import type {
  DesktopAppState,
  SessionRecord,
  WorkspaceSessionTarget,
} from "../../contracts/desktop-state";
import { latestSessionActivityAt, mapToRecord, toSessionRef } from "../application/app-store-utils";
import type { SessionStateMap } from "./session-state-map";
import { isSessionActivelyViewed, isSessionVisibleInWindow } from "./session-visibility";

/** What session marks need from the app store; the store owns all of it. */
export interface SessionMarksHost {
  readonly sessionState: Pick<
    SessionStateMap,
    | "pinnedAtBySession"
    | "pinnedSessionOrder"
    | "snoozedUntilBySession"
    | "lastViewedAtBySession"
    | "lastInteractedAtBySession"
    | "transcriptCache"
  >;
  readonly restoredSelectedSessionKeysAwaitingSelection: ReadonlySet<string>;
  state(): DesktopAppState;
  setState(next: DesktopAppState): void;
  initialize(): Promise<void>;
  emit(): DesktopAppState;
  persistUiState(): Promise<void>;
  schedulePersistUiState(): void;
  withError(error: unknown): Promise<DesktopAppState>;
  sessionFromState(sessionRef: SessionRef): SessionRecord | undefined;
  getWindow(): BrowserWindow | null;
}

/** Per-thread marks the person sets or earns by looking: pins, snoozes, last viewed, last message sent. */
export class SessionMarks {
  constructor(private readonly host: SessionMarksHost) {}

  private get sessionState() {
    return this.host.sessionState;
  }
  private get restoredSelectedSessionKeysAwaitingSelection() {
    return this.host.restoredSelectedSessionKeysAwaitingSelection;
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
  private persistUiState() {
    return this.host.persistUiState();
  }
  private schedulePersistUiState() {
    this.host.schedulePersistUiState();
  }
  private withError(error: unknown) {
    return this.host.withError(error);
  }
  private sessionFromState(sessionRef: SessionRef) {
    return this.host.sessionFromState(sessionRef);
  }
  private getWindow() {
    return this.host.getWindow();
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
  scheduleSnoozeWake(): void {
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

  markSelectedSessionViewedIfVisible(): boolean {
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

  markSessionViewedIfActivelyViewed(sessionRef: SessionRef): boolean {
    const active = isSessionActivelyViewed(this.state, sessionRef, this.getWindow());
    if (!active) {
      return false;
    }

    return this.markSessionViewed(sessionRef);
  }

  markSessionViewed(sessionRef: SessionRef, fallbackViewedAt = new Date().toISOString()): boolean {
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
}

export function reconcilePinnedSessionOrder(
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
