import {
  type DesktopAppState,
  type NotificationPreferences,
  type ThemeMode,
  type ThemePresetId,
  type ThreadGrouping,
  isThemeMode,
  isThemePresetId,
} from "../../contracts/desktop-state";

/** What the UI preference setters need from the app store; the store owns all of it. */
export interface UiPreferencesHost {
  state(): DesktopAppState;
  setState(next: DesktopAppState): void;
  initialize(): Promise<void>;
  /** Pass the sidebar only when the owner toggles it; otherwise the saved choice stays. */
  persistUiState(sidebarCollapsed?: boolean): Promise<void>;
  emit(): DesktopAppState;
}

/** App-wide UI preferences: theme, sidebar, grouping, folder order and descriptions, terminal shell. */
export class UiPreferences {
  constructor(private readonly host: UiPreferencesHost) {}

  private get state() {
    return this.host.state();
  }
  private set state(next: DesktopAppState) {
    this.host.setState(next);
  }
  private initialize() {
    return this.host.initialize();
  }
  private persistUiState() {
    return this.host.persistUiState();
  }
  private emit() {
    return this.host.emit();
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
    await this.host.persistUiState(sidebarCollapsed);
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
}
