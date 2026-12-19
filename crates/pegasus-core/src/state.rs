//! `DesktopAppState` and its records (apps/desktop/contracts/desktop-state.ts). Field order is the
//! TS declaration order; `tests/state.rs` pins it and checks the TS export.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub use crate::state_driver::*;
pub use crate::state_file::*;
pub use crate::state_tasks::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum AppView {
    Threads,
    NewThread,
    Scheduled,
    Usage,
    Skills,
    Extensions,
    Settings,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum WorkspaceKind {
    Primary,
    Worktree,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum WorktreeStatus {
    Ready,
    Missing,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ThemeMode {
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum ThemePresetId {
    Default,
    Catppuccin,
    TokyoNight,
    Nord,
    Dracula,
    Gruvbox,
    Github,
    Vscode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum ModelSettingsScopeMode {
    AppGlobal,
    PerRepo,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ThreadGrouping {
    Time,
    Workspace,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum ComposerDraftSyncSource {
    State,
    Selection,
    Persist,
    RemotePersist,
    Command,
    ExtensionEditorText,
    QueuedMessageEdit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum SessionStatus {
    Idle,
    Running,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotificationPreferences {
    pub background_completion: bool,
    pub background_failure: bool,
    pub attention_needed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ComposerImageAttachment {
    pub id: String,
    pub kind: ImageKind,
    pub name: String,
    pub mime_type: String,
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(optional_fields)]
pub struct ComposerFileAttachment {
    pub id: String,
    pub kind: FileKind,
    pub name: String,
    pub mime_type: String,
    pub fs_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum ComposerAttachment {
    Image(ComposerImageAttachment),
    File(ComposerFileAttachment),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum QueuedComposerMessageMode {
    #[serde(rename = "steer")]
    Steer,
    #[serde(rename = "followUp")]
    FollowUp,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct QueuedComposerMessage {
    pub id: String,
    pub mode: QueuedComposerMessageMode,
    pub text: String,
    pub attachments: Vec<ComposerAttachment>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields)]
pub struct SessionRecord {
    pub id: String,
    pub title: String,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_viewed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_interacted_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<String>,
    pub preview: String,
    pub status: SessionStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub running_since: Option<String>,
    pub has_unseen_update: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<SessionConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_step: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub touched_files: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum OrchestrationChildThreadStatus {
    Queued,
    Running,
    Waiting,
    Complete,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum OrchestrationSupervisionGate {
    Continue,
    Stop,
    Wake,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum OrchestrationSupervisionStatus {
    Monitoring,
    Attention,
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum OrchestrationEvidenceKind {
    WorkerReport,
    OrchestratorAcceptance,
    OrchestratorObservation,
    OrchestratorAction,
    Command,
    ReviewFinding,
    Blocker,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum OrchestrationEvidenceSource {
    WorkerReported,
    OrchestratorAccepted,
    OrchestratorObserved,
    OrchestratorAction,
    Command,
    Review,
    Blocker,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum OrchestrationEvidenceStatus {
    Reported,
    Accepted,
    Running,
    Passed,
    Failed,
    Blocked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum EvidenceSeverity {
    P0,
    P1,
    P2,
    P3,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(optional_fields)]
pub struct OrchestrationEvidenceGitRef {
    pub workspace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(optional_fields)]
pub struct OrchestrationEvidenceRecord {
    pub id: String,
    pub child_thread_id: String,
    pub kind: OrchestrationEvidenceKind,
    pub source: OrchestrationEvidenceSource,
    pub status: OrchestrationEvidenceStatus,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub severity: Option<EvidenceSeverity>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git: Option<OrchestrationEvidenceGitRef>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(optional_fields)]
pub struct OrchestrationSupervisionLoop {
    pub id: String,
    pub status: OrchestrationSupervisionStatus,
    pub gate: OrchestrationSupervisionGate,
    pub interval_ms: u64,
    pub iteration_count: u64,
    pub last_checked_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<String>,
    pub reason: String,
    pub last_child_status: OrchestrationChildThreadStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stopped_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum TranscriptAuthor {
    Parent,
    Child,
    System,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OrchestrationChildTranscriptMessage {
    pub id: String,
    pub role: TranscriptAuthor,
    pub text: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(optional_fields)]
pub struct OrchestrationChildThread {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_tool_call_id: Option<String>,
    pub parent_workspace_id: String,
    pub parent_session_id: String,
    pub child_workspace_id: String,
    pub child_session_id: String,
    pub title: String,
    pub goal: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    pub status: OrchestrationChildThreadStatus,
    pub latest_transcript: String,
    pub transcript: Vec<OrchestrationChildTranscriptMessage>,
    pub evidence: Vec<OrchestrationEvidenceRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supervision_loop: Option<OrchestrationSupervisionLoop>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum WorktreeSetupRecord {
    Running { step: String },
    NeedsApproval { command: String },
    Failed { message: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields)]
pub struct WorktreeRecord {
    pub id: String,
    pub root_workspace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linked_workspace_id: Option<String>,
    pub name: String,
    pub path: String,
    pub status: WorktreeStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch_name: Option<String>,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup: Option<WorktreeSetupRecord>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SessionExtensionStatusRecord {
    pub key: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SessionExtensionWidgetRecord {
    pub key: String,
    pub lines: Vec<String>,
    pub placement: WidgetPlacement,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SessionExtensionNoticeRecord {
    pub id: String,
    pub level: NoticeLevel,
    pub message: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields)]
pub struct SessionExtensionUiStateRecord {
    pub instance_id: String,
    pub statuses: Vec<SessionExtensionStatusRecord>,
    pub widgets: Vec<SessionExtensionWidgetRecord>,
    pub pending_dialogs: Vec<SessionExtensionDialogRecord>,
    pub notices: Vec<SessionExtensionNoticeRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub editor_text: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum ExtensionCommandCompatibilityStatus {
    Supported,
    TerminalOnly,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExtensionCommandCompatibilityRecord {
    pub command_name: String,
    pub extension_path: String,
    pub status: ExtensionCommandCompatibilityStatus,
    pub message: String,
    pub capability: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields)]
pub struct WorkspaceRecord {
    pub id: String,
    pub name: String,
    pub path: String,
    pub last_opened_at: String,
    pub kind: WorkspaceKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_git_repo: Option<bool>,
    pub sessions: Vec<SessionRecord>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum DiagnosticScope {
    Application,
    Workspace,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields)]
pub struct StartupDiagnostic {
    pub scope: DiagnosticScope,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields)]
pub struct DesktopAppState {
    pub workspaces: Vec<WorkspaceRecord>,
    pub worktrees_by_workspace: Map<Vec<WorktreeRecord>>,
    pub selected_workspace_id: String,
    pub selected_session_id: String,
    pub active_view: AppView,
    pub composer_draft: String,
    pub composer_draft_sync_source: ComposerDraftSyncSource,
    pub composer_draft_sync_nonce: u64,
    pub composer_attachments: Vec<ComposerAttachment>,
    pub queued_composer_messages: Vec<QueuedComposerMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub editing_queued_message_id: Option<String>,
    pub runtime_by_workspace: Map<RuntimeSnapshot>,
    pub session_commands_by_session: Map<Vec<RuntimeCommandRecord>>,
    pub session_usage_by_session: Map<SessionUsageSnapshot>,
    pub session_extension_ui_by_session: Map<SessionExtensionUiStateRecord>,
    pub extension_command_compatibility_by_workspace: Map<Vec<ExtensionCommandCompatibilityRecord>>,
    pub extension_flags_by_workspace: Map<ExtensionFlagValues>,
    pub extension_flags_by_session: Map<ExtensionFlagValues>,
    pub orchestration_children: Vec<OrchestrationChildThread>,
    pub scheduled_tasks: Vec<ScheduledTaskRecord>,
    pub notification_preferences: NotificationPreferences,
    pub integrated_terminal_shell: String,
    pub last_viewed_at_by_session: Map<String>,
    pub last_interacted_at_by_session: Map<String>,
    pub pinned_at_by_session: Map<String>,
    pub snoozed_until_by_session: Map<String>,
    pub pinned_session_order: Vec<String>,
    pub workspace_order: Vec<String>,
    pub model_settings_scope_mode: ModelSettingsScopeMode,
    pub global_model_settings: ModelSettingsSnapshot,
    pub theme_mode: ThemeMode,
    pub theme_preset_id: ThemePresetId,
    pub sidebar_collapsed: bool,
    pub thread_grouping: ThreadGrouping,
    pub workspace_descriptions: Map<String>,
    pub collapsed_workspace_ids: Vec<String>,
    pub enable_transparency: bool,
    pub startup_diagnostics: Vec<StartupDiagnostic>,
    pub revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

impl Default for DesktopAppState {
    /// `createEmptyDesktopAppState()`.
    fn default() -> Self {
        DesktopAppState {
            workspaces: vec![],
            worktrees_by_workspace: Map::new(),
            selected_workspace_id: String::new(),
            selected_session_id: String::new(),
            active_view: AppView::Threads,
            composer_draft: String::new(),
            composer_draft_sync_source: ComposerDraftSyncSource::State,
            composer_draft_sync_nonce: 0,
            composer_attachments: vec![],
            queued_composer_messages: vec![],
            editing_queued_message_id: None,
            runtime_by_workspace: Map::new(),
            session_commands_by_session: Map::new(),
            session_usage_by_session: Map::new(),
            session_extension_ui_by_session: Map::new(),
            extension_command_compatibility_by_workspace: Map::new(),
            extension_flags_by_workspace: Map::new(),
            extension_flags_by_session: Map::new(),
            orchestration_children: vec![],
            scheduled_tasks: vec![],
            notification_preferences: NotificationPreferences {
                background_completion: true,
                background_failure: true,
                attention_needed: true,
            },
            integrated_terminal_shell: String::new(),
            last_viewed_at_by_session: Map::new(),
            last_interacted_at_by_session: Map::new(),
            pinned_at_by_session: Map::new(),
            snoozed_until_by_session: Map::new(),
            pinned_session_order: vec![],
            workspace_order: vec![],
            model_settings_scope_mode: ModelSettingsScopeMode::AppGlobal,
            global_model_settings: ModelSettingsSnapshot {
                enabled_model_patterns: vec![],
                default_provider: None,
                default_model_id: None,
                default_thinking_level: None,
            },
            theme_mode: ThemeMode::System,
            theme_preset_id: ThemePresetId::Default,
            sidebar_collapsed: false,
            thread_grouping: ThreadGrouping::Workspace,
            workspace_descriptions: Map::new(),
            collapsed_workspace_ids: vec![],
            enable_transparency: true,
            startup_diagnostics: vec![],
            revision: 0,
            last_error: None,
        }
    }
}
