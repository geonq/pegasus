import { join } from "node:path";
import type { ExtensionFlagValues } from "@pi-gui/session-driver";
import type {
  ComposerAttachment,
  DesktopAppState,
  ExtensionCommandCompatibilityRecord,
} from "../../contracts/desktop-state";
import type { TaskWorkbenchTemplate } from "../../contracts/workbench";
import { cloneComposerAttachments, mapToRecord } from "../application/app-store-utils";
import {
  restoreCompatibilityByWorkspace,
  serializeCompatibilityByWorkspace,
} from "../conversation/extension-command-compatibility";
import { reconcilePinnedSessionOrder, type SessionMarks } from "../conversation/session-marks";
import type { SessionStateMap } from "../conversation/session-state-map";
import type {
  StreamingUiPublisher,
  TrailingThrottle,
} from "../conversation/streaming-ui-publisher";
import { quarantinePersistedComposerAttachments } from "../ipc/composer-attachment-pixels";
import * as orchestration from "../orchestration/app-store-orchestration";
import { hasStoredModelSettings } from "../runtime-settings/model-settings-scope";
import {
  readPersistedUiState,
  type LegacyPersistedUiState,
  type PersistedUiState,
  writePersistedUiState,
} from "./app-store-persistence";
import type { AttachmentStore } from "./attachment-store";

/** What ui-state persistence needs from the app store; the store owns all of it. */
export interface UiStatePersistenceHost {
  readonly sessionState: Pick<
    SessionStateMap,
    | "composerAttachmentsBySession"
    | "composerDraftsBySession"
    | "extensionFlagsBySession"
    | "lastInteractedAtBySession"
    | "lastViewedAtBySession"
    | "pinnedAtBySession"
    | "pinnedSessionOrder"
    | "snoozedUntilBySession"
  >;
  readonly taskWorkbenchTemplatesBySession: Map<string, TaskWorkbenchTemplate>;
  readonly extensionCommandCompatibilityByWorkspace: Map<
    string,
    Map<string, ExtensionCommandCompatibilityRecord>
  >;
  readonly extensionFlagsByWorkspace: Map<string, ExtensionFlagValues>;
  readonly disabledBuiltinExtensions: Set<string>;
  readonly attachmentStore: Pick<AttachmentStore, "listKeys" | "read" | "write">;
  readonly sessionMarks: Pick<SessionMarks, "scheduleSnoozeWake">;
  readonly streamingUiPublisher: Pick<StreamingUiPublisher, "clear">;
  readonly streamingStatePublisher: Pick<TrailingThrottle, "cancel">;
  state(): DesktopAppState;
  setState(next: DesktopAppState): void;
  initialize(): Promise<void>;
  persistScheduledTasks(): Promise<void>;
}

const PROGRESS_SAVE_MS = 10_000;

/** ui-state.json and saved attachments: what the app restores after a restart, and when it writes. */
export class UiStatePersistence {
  private readonly uiStateFilePath: string;
  private persistUiStateTimer: NodeJS.Timeout | undefined;
  // why: the live state follows the focused pane, and new panes start collapsed.
  private savedSidebarCollapsed: boolean | undefined;
  persistenceReadiness: "pending" | "ready" | "blocked" = "pending";
  private startupRefresh: Promise<void> = Promise.resolve();

  constructor(
    private readonly host: UiStatePersistenceHost,
    options: { readonly userDataDir: string },
  ) {
    this.uiStateFilePath = join(options.userDataDir, "ui-state.json");
  }

  private get sessionState() {
    return this.host.sessionState;
  }
  private get taskWorkbenchTemplatesBySession() {
    return this.host.taskWorkbenchTemplatesBySession;
  }
  private get extensionCommandCompatibilityByWorkspace() {
    return this.host.extensionCommandCompatibilityByWorkspace;
  }
  private get extensionFlagsByWorkspace() {
    return this.host.extensionFlagsByWorkspace;
  }
  private get disabledBuiltinExtensions() {
    return this.host.disabledBuiltinExtensions;
  }
  private get attachmentStore() {
    return this.host.attachmentStore;
  }
  private get sessionMarks() {
    return this.host.sessionMarks;
  }
  private get streamingUiPublisher() {
    return this.host.streamingUiPublisher;
  }
  private get streamingStatePublisher() {
    return this.host.streamingStatePublisher;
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
  private persistScheduledTasks() {
    return this.host.persistScheduledTasks();
  }

  /** Startup's deferred refresh writes ui-state.json on its own; flush must outlast it. */
  trackStartupRefresh(refresh: Promise<void>): void {
    this.startupRefresh = refresh;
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
    // Whoever deletes the data folder or quits after this resolves must not race that write.
    await this.startupRefresh;
  }

  restorePersistedUiState(persisted: LegacyPersistedUiState): void {
    this.savedSidebarCollapsed = persisted.sidebarCollapsed;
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
    this.sessionMarks.scheduleSnoozeWake();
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

  async migrateLegacyPersistence(persisted: LegacyPersistedUiState): Promise<number> {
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

  async validatePersistedAttachments(): Promise<number> {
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

  async readUiState(): Promise<LegacyPersistedUiState> {
    return readPersistedUiState(this.uiStateFilePath);
  }

  async persistUiState(sidebarCollapsed = this.savedSidebarCollapsed): Promise<void> {
    this.savedSidebarCollapsed = sidebarCollapsed;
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
      sidebarCollapsed: this.savedSidebarCollapsed || undefined,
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

  schedulePersistProgress(): void {
    if (!this.persistUiStateTimer) this.schedulePersistUiState(PROGRESS_SAVE_MS);
  }

  schedulePersistUiState(delayMs = 250): void {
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
    }, delayMs);
  }

  blockPersistence(): void {
    this.persistenceReadiness = "blocked";
    if (this.persistUiStateTimer) {
      clearTimeout(this.persistUiStateTimer);
      this.persistUiStateTimer = undefined;
    }
  }
}
