import { sessionKey } from "@pi-gui/session-driver";
import type { SessionDriverEvent, SessionRef } from "@pi-gui/session-driver";
import type { PiSdkDriver } from "@pi-gui/pi-sdk-driver";
import type { RuntimeCommandRecord } from "@pi-gui/session-driver/runtime-types";
import type {
  DesktopAppState,
  ExtensionCommandCompatibilityRecord,
} from "../../contracts/desktop-state";
import {
  type PendingRuntimeCommandExecution,
  getLearnedCommandCompatibility,
  recordLearnedCommandCompatibility,
} from "./extension-command-compatibility";
import type { SessionStateMap } from "./session-state-map";

/** What session commands need from the app store; the store owns all of it. */
export interface SessionCommandsHost {
  readonly driver: Pick<PiSdkDriver, "getSessionCommands">;
  readonly sessionState: Pick<
    SessionStateMap,
    "sessionCommandsBySession" | "sessionSubscriptions" | "sessionErrorsBySession"
  >;
  readonly extensionCommandCompatibilityByWorkspace: Map<
    string,
    Map<string, ExtensionCommandCompatibilityRecord>
  >;
  readonly pendingRuntimeCommandsBySession: Map<string, PendingRuntimeCommandExecution>;
  readonly reportedCompatibilityIssuesBySession: Map<string, Set<string>>;
  state(): DesktopAppState;
  setState(next: DesktopAppState): void;
  emit(): DesktopAppState;
  syncDerivedSessionState(state: DesktopAppState, sessionRef: SessionRef): DesktopAppState;
}

/** Each thread's slash commands, refreshed from pi, and what pi-gui learned about extension commands. */
export class SessionCommands {
  constructor(private readonly host: SessionCommandsHost) {}

  private get driver() {
    return this.host.driver;
  }
  private get sessionState() {
    return this.host.sessionState;
  }
  private get extensionCommandCompatibilityByWorkspace() {
    return this.host.extensionCommandCompatibilityByWorkspace;
  }
  private get pendingRuntimeCommandsBySession() {
    return this.host.pendingRuntimeCommandsBySession;
  }
  private get reportedCompatibilityIssuesBySession() {
    return this.host.reportedCompatibilityIssuesBySession;
  }
  private get state() {
    return this.host.state();
  }
  private set state(next: DesktopAppState) {
    this.host.setState(next);
  }
  private emit() {
    return this.host.emit();
  }
  private syncDerivedSessionState(state: DesktopAppState, sessionRef: SessionRef) {
    return this.host.syncDerivedSessionState(state, sessionRef);
  }

  /**
   * Trailing-edge coalescers for per-session command refreshes, keyed by session
   * key. A refresh request that arrives while one is already in flight marks it
   * dirty instead of starting another driver round-trip; the runner then does one
   * trailing refresh so the final state is never dropped.
   */
  private readonly sessionCommandRefreshers = new Map<string, { dirty: boolean }>();

  async refreshSessionCommands(sessionRef: SessionRef): Promise<void> {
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
  refreshSessionCommandsCoalesced(sessionRef: SessionRef): void {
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

  async refreshSessionCommandsForWorkspace(workspaceId: string): Promise<void> {
    const sessionRefs = this.sessionRefsForWorkspace(workspaceId);
    await Promise.all(sessionRefs.map((sessionRef) => this.refreshSessionCommands(sessionRef)));
  }

  reportExtensionCompatibilityIssue(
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

  sessionRefsForWorkspace(workspaceId: string): SessionRef[] {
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
