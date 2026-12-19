//! Scheduled tasks (contracts/scheduled-tasks.ts) and workbench layouts (contracts/workbench.ts).
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub use crate::review_types::ReviewScope;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ScheduledTaskStatus {
    Active,
    Paused,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum ScheduledTaskSchedule {
    Once { at: String },
    Daily { hour: u8, minute: u8, time_zone: String },
    Weekly {
        #[ts(type = "Array<0 | 1 | 2 | 3 | 4 | 5 | 6>")]
        days: Vec<u8>,
        hour: u8,
        minute: u8,
        time_zone: String,
    },
    Interval { every_ms: u64 },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum ScheduledTaskTarget {
    NewThread { workspace_id: String },
    ExistingThread { workspace_id: String, session_id: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ScheduledTaskRunOutcome {
    Started,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields)]
pub struct ScheduledTaskRun {
    pub id: String,
    pub session_id: String,
    pub workspace_id: String,
    pub fired_at: String,
    pub instruction: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_message_id: Option<String>,
    pub outcome: ScheduledTaskRunOutcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields)]
pub struct ScheduledTaskRecord {
    pub id: String,
    pub title: String,
    pub instruction: String,
    pub status: ScheduledTaskStatus,
    pub schedule: ScheduledTaskSchedule,
    pub target: ScheduledTaskTarget,
    pub created_at: String,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub runs: Vec<ScheduledTaskRun>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum BuiltinToolKind {
    Agents,
    Files,
    Changes,
    Terminal,
    Atlas,
    Diagram,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum ToolRef {
    Builtin {
        kind: BuiltinToolKind,
    },
    #[serde(rename_all = "camelCase")]
    Extension {
        kind: ExtensionToolKind,
        extension_id: String,
        view_id: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum ExtensionToolKind {
    #[serde(rename = "extension")]
    Extension,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum ToolSelection {
    Chooser,
    Tool { tool_id: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum WorkbenchVisibility {
    Visible,
    Hidden,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct LineMark {
    pub start: u64,
    pub end: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkbenchFileTabs {
    pub tabs: Vec<String>,
    pub active: Option<String>,
    pub line: Option<LineMark>,
    pub line_nonce: u64,
    pub retained: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkbenchFiles {
    pub workspace_id: String,
    pub tabs: WorkbenchFileTabs,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkbenchChanges {
    pub workspace_id: String,
    pub selected_path: Option<String>,
    pub scope: ReviewScope,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct TaskWorkbenchTemplate {
    pub visibility: WorkbenchVisibility,
    pub tools: Vec<ToolRef>,
    pub selection: ToolSelection,
    pub files: WorkbenchFiles,
    pub changes: WorkbenchChanges,
}
