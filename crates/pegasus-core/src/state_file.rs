//! ui-state.json v2..v19 (electron/persistence/app-store-persistence.ts). Field order is the order the
//! app writes (`ui-state-persistence.ts` persistUiState, version last), so a decoded file re-encodes
//! to the same bytes.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_json::value::RawValue;
use ts_rs::TS;

use crate::state::*;

pub const UI_STATE_VERSION: u8 = 19;
const MAX_TRANSCRIPT: usize = 40;
const MAX_EVIDENCE: usize = 80;
const MAX_TABS: usize = 100;
const MAX_TOOLS: usize = 32;
const RETIRED_TOOLS: &[&str] = &["worktrees"];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(optional_fields)]
pub struct PartialNotificationPreferences {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background_completion: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background_failure: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attention_needed: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(optional_fields)]
pub struct PersistedUiState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "Record<string, TaskWorkbenchTemplate>")]
    pub task_workbench_templates_by_session: Option<Map<Box<RawValue>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_view: Option<AppView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub composer_draft: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub composer_drafts_by_session: Option<Map<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extension_command_compatibility_by_workspace: Option<Map<Vec<ExtensionCommandCompatibilityRecord>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extension_flags_by_workspace: Option<Map<ExtensionFlagValues>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extension_flags_by_session: Option<Map<ExtensionFlagValues>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notification_preferences: Option<PartialNotificationPreferences>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disabled_builtin_extensions: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub integrated_terminal_shell: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_viewed_at_by_session: Option<Map<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_interacted_at_by_session: Option<Map<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_at_by_session: Option<Map<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snoozed_until_by_session: Option<Map<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_session_order: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_order: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_settings_scope_mode: Option<ModelSettingsScopeMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_global_model_settings: Option<ModelSettingsSnapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub theme_mode: Option<ThemeMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub theme_preset_id: Option<ThemePresetId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sidebar_collapsed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_grouping: Option<ThreadGrouping>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_descriptions: Option<Map<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collapsed_workspace_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_multiple: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enable_transparency: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "Array<OrchestrationChildThread>")]
    pub orchestration_children: Option<Vec<Box<RawValue>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(type = "Record<string, Array<unknown>>", optional)]
    pub composer_attachments_by_session: Option<Map<Vec<Box<RawValue>>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(type = "Record<string, Array<unknown>>", optional)]
    pub transcripts: Option<Map<Vec<Box<RawValue>>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19")]
    pub version: Option<u8>,
    /// Top-level key order of the file this came from; `encode_ui_state` keeps it.
    #[serde(skip)]
    #[ts(skip)]
    pub key_order: Vec<String>,
}

/// A decoded file: the raw records stay in `PersistedUiState` (so it re-encodes byte-equal), the
/// typed views are what the app reads.
#[derive(Debug, Clone)]
pub struct DecodedUiState {
    pub file: PersistedUiState,
    pub templates: Map<TaskWorkbenchTemplate>,
    pub orchestration_children: Vec<OrchestrationChildThread>,
}

/// `decodePersistedUiState`: an invalid file is an error (the caller keeps the original); one bad
/// workbench layout is dropped, like the TS reader.
pub fn decode_ui_state(text: &str) -> Result<DecodedUiState, String> {
    let root: Value = serde_json::from_str(text).map_err(|e| format!("Invalid ui-state JSON: {e}"))?;
    if !root.is_object() {
        return Err("Invalid ui-state: expected an object; original data was retained.".into());
    }
    // Raw records keep their text; compact it first (keys in place) so they encode like the writer.
    let text = &serde_json::to_string(&serde_json::from_str::<Ordered>(text).map_err(|e| format!("Invalid ui-state JSON: {e}"))?)
        .map_err(|e| e.to_string())?;
    let mut file: PersistedUiState =
        serde_json::from_str(text).map_err(|e| format!("Invalid ui-state: {e}; original data was retained."))?;
    file.key_order = serde_json::from_str::<Map<serde::de::IgnoredAny>>(text).map_err(|e| e.to_string())?.into_keys().collect();
    let version = file.version;
    if let Some(v) = version
        && !(2..=UI_STATE_VERSION).contains(&v)
    {
        return Err(format!("Invalid ui-state field version ({v})"));
    }
    if file.task_workbench_templates_by_session.is_some() && version.is_some_and(|v| v < 18) {
        return Err("Invalid ui-state field workbench templates before v18".into());
    }
    for (key, flags) in [&file.extension_flags_by_workspace, &file.extension_flags_by_session].into_iter().flatten().flatten() {
        if key.is_empty() || flags.keys().any(String::is_empty) {
            return Err(format!("Invalid ui-state field extensionFlags.{key}"));
        }
    }
    for key in file.extension_command_compatibility_by_workspace.iter().flat_map(|m| m.keys()) {
        if key.is_empty() {
            return Err("Invalid ui-state field extensionCommandCompatibilityByWorkspace".into());
        }
    }
    for (name, records) in [("composerAttachmentsBySession", &file.composer_attachments_by_session), ("transcripts", &file.transcripts)] {
        for (id, entries) in records.iter().flatten() {
            let entries: Vec<Value> = entries.iter().map(|e| serde_json::from_str(e.get()).unwrap_or(Value::Null)).collect();
            if id.is_empty() || entries.iter().any(|e| !e.is_object()) {
                return Err(format!("Invalid ui-state field {name}.{id}"));
            }
            if name == "composerAttachmentsBySession" {
                entries.iter().try_for_each(check_legacy_attachment)?;
            }
        }
    }
    let templates = file
        .task_workbench_templates_by_session
        .iter()
        .flatten()
        .filter_map(|(key, raw)| {
            let raw = serde_json::from_str(raw.get()).ok()?;
            decode_template(key, &raw).ok().map(|t| (key.clone(), t))
        })
        .collect();
    let orchestration_children = file
        .orchestration_children
        .iter()
        .flatten()
        .enumerate()
        .map(|(i, raw)| decode_child(&serde_json::from_str(raw.get()).unwrap_or(Value::Null)).map_err(|e| format!("Invalid ui-state field orchestrationChildren[{i}]: {e}")))
        .collect::<Result<_, _>>()?;
    Ok(DecodedUiState { file, templates, orchestration_children })
}

/// A JSON value that keeps object key order.
#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum Ordered {
    Null,
    Bool(bool),
    Number(serde_json::Number),
    String(String),
    Array(Vec<Ordered>),
    Object(Map<Ordered>),
}

/// Compact JSON plus a newline, as `writePersistedUiState` writes it. Keys keep the decoded file's
/// order; keys it lacked follow in struct order (the app's writer order).
pub fn encode_ui_state(file: &PersistedUiState) -> String {
    let text = serde_json::to_string(file).expect("ui-state serializes");
    let mut fields: Map<Box<RawValue>> = serde_json::from_str(&text).expect("ui-state is an object");
    let mut ordered: Map<Box<RawValue>> = Map::with_capacity(fields.len());
    for key in &file.key_order {
        if let Some(v) = fields.shift_remove(key) {
            ordered.insert(key.clone(), v);
        }
    }
    ordered.extend(fields);
    let mut out = serde_json::to_string(&ordered).expect("ui-state serializes");
    out.push('\n');
    out
}

fn check_legacy_attachment(entry: &Value) -> Result<(), String> {
    let fail = || Err("Invalid saved attachment; original data was retained.".to_string());
    let Some(item) = entry.as_object() else { return fail() };
    let s = |k: &str| item.get(k).and_then(Value::as_str);
    if s("id").is_none() || s("name").is_none() || s("mimeType").is_none() {
        return fail();
    }
    let file = item.get("kind").and_then(Value::as_str) == Some("file");
    let allowed: &[&str] =
        if file { &["id", "kind", "name", "mimeType", "fsPath", "sizeBytes"] } else { &["id", "kind", "name", "mimeType", "data"] };
    if item.keys().any(|k| !allowed.contains(&k.as_str())) {
        return fail();
    }
    let image = item.get("kind").is_none_or(|k| k == "image") && s("data").is_some();
    let size_ok = item.get("sizeBytes").is_none_or(|v| v.as_f64().is_some_and(|n| n >= 0.0));
    if image || (file && s("fsPath").is_some() && size_ok) { Ok(()) } else { fail() }
}

fn text(value: &str, limit: usize) -> Result<(), String> {
    if value.trim().is_empty() || value.chars().count() > limit || value.contains('\0') {
        return Err("invalid or oversized reference".into());
    }
    Ok(())
}

/// `decodeTaskWorkbenchTemplate` plus the reader's key check.
pub fn decode_template(key: &str, raw: &Value) -> Result<TaskWorkbenchTemplate, String> {
    if key.is_empty() || key.chars().count() > 8192 {
        return Err("Invalid workbench task reference".into());
    }
    let mut raw = raw.clone();
    let mut retired: Vec<String> = vec![];
    if let Some(tools) = raw.get_mut("tools").and_then(Value::as_array_mut) {
        if tools.len() > MAX_TOOLS {
            return Err("tools".into());
        }
        tools.retain(|t| match t.get("kind").and_then(Value::as_str) {
            Some(k) if RETIRED_TOOLS.contains(&k) && t.as_object().is_some_and(|o| o.len() == 1) => {
                retired.push(k.into());
                false
            }
            _ => true,
        });
    }
    if let Some(scope) = raw.pointer("/changes/scope").and_then(Value::as_object) {
        let allowed: &[&str] = match scope.get("kind").and_then(Value::as_str) {
            Some("branch") => &["kind", "baseRef"],
            Some("turn") => &["kind", "checkpointId"],
            _ => &["kind"],
        };
        if scope.keys().any(|k| !allowed.contains(&k.as_str())) {
            return Err("scope fields".into());
        }
    }
    if let Some(changes) = raw.get_mut("changes").and_then(Value::as_object_mut) {
        changes.entry("scope").or_insert_with(|| serde_json::json!({ "kind": "uncommitted" }));
    }
    let mut t: TaskWorkbenchTemplate = serde_json::from_value(raw).map_err(|e| e.to_string())?;
    let ids: Vec<String> = t.tools.iter().map(tool_ref_id).collect();
    if (1..ids.len()).any(|i| ids[..i].contains(&ids[i])) {
        return Err("duplicate tool".into());
    }
    for tool in &t.tools {
        if let ToolRef::Extension { extension_id, view_id, .. } = tool {
            text(extension_id, 256)?;
            text(view_id, 256)?;
        }
    }
    if let ToolSelection::Tool { tool_id } = &t.selection
        && !ids.contains(tool_id)
    {
        if !retired.contains(tool_id) {
            return Err("selection".into());
        }
        t.selection = ids.first().map_or(ToolSelection::Chooser, |id| ToolSelection::Tool { tool_id: id.clone() });
    }
    let tabs = &t.files.tabs;
    for list in [&tabs.tabs, &tabs.retained] {
        if list.len() > MAX_TABS || (1..list.len()).any(|i| list[..i].contains(&list[i])) {
            return Err("file references".into());
        }
        list.iter().try_for_each(|p| text(p, 4096))?;
    }
    if let Some(active) = &tabs.active {
        text(active, 4096)?;
        if !tabs.tabs.contains(active) {
            return Err("active file".into());
        }
    }
    if tabs.retained.iter().any(|p| !tabs.tabs.contains(p)) {
        return Err("retained file".into());
    }
    if let Some(line) = &tabs.line
        && (line.start < 1 || line.end < line.start || tabs.active.is_none())
    {
        return Err("line".into());
    }
    text(&t.files.workspace_id, 4096)?;
    text(&t.changes.workspace_id, 4096)?;
    if let Some(p) = &t.changes.selected_path {
        text(p, 4096)?;
    }
    match &t.changes.scope {
        ReviewScope::Branch { base_ref: Some(s) } | ReviewScope::Turn { checkpoint_id: Some(s) } => text(s, 4096)?,
        _ => {}
    }
    Ok(t)
}

pub fn tool_ref_id(tool: &ToolRef) -> String {
    match tool {
        ToolRef::Builtin { kind } => serde_json::to_value(kind).unwrap().as_str().unwrap().to_string(),
        ToolRef::Extension { extension_id, view_id, .. } => {
            serde_json::to_string(&["extension", extension_id, view_id]).unwrap()
        }
    }
}

fn non_empty(v: &Value, key: &str) -> Result<String, String> {
    match v.get(key) {
        Some(Value::String(s)) if !s.is_empty() => Ok(s.clone()),
        _ => Err(key.to_string()),
    }
}

/// `toPersistedOrchestrationChildren` for one child: required fields must be non-empty, the rest
/// get the TS defaults, transcript keeps the last 40 and evidence the first 80.
fn decode_child(raw: &Value) -> Result<OrchestrationChildThread, String> {
    let obj = raw.as_object().ok_or("expected an object")?;
    // The TS validator lists no `role` key for saved children.
    if obj.contains_key("role") {
        return Err("role (unsupported field)".into());
    }
    let id = non_empty(raw, "id")?;
    let parent_workspace_id = non_empty(raw, "parentWorkspaceId")?;
    for key in ["parentSessionId", "title", "goal", "createdAt", "updatedAt"] {
        non_empty(raw, key)?;
    }
    let mut child = obj.clone();
    let status = child.entry("status").or_insert_with(|| "running".into()).clone();
    if !matches!(child.get("childWorkspaceId"), Some(Value::String(s)) if !s.is_empty()) {
        child.insert("childWorkspaceId".into(), parent_workspace_id.into());
    }
    child.entry("childSessionId").or_insert_with(|| "".into());
    let transcript: Vec<OrchestrationChildTranscriptMessage> =
        serde_json::from_value(child.remove("transcript").unwrap_or_else(|| Value::Array(vec![]))).map_err(|e| format!("transcript: {e}"))?;
    let mut transcript: Vec<_> =
        transcript.into_iter().filter(|m| !m.id.is_empty() && !m.text.is_empty() && !m.created_at.is_empty()).collect();
    transcript.drain(..transcript.len().saturating_sub(MAX_TRANSCRIPT));
    child.insert("transcript".into(), Value::Array(vec![]));
    let mut evidence = vec![];
    for entry in child.remove("evidence").and_then(|v| v.as_array().cloned()).unwrap_or_default() {
        let mut e = entry.as_object().ok_or("evidence")?.clone();
        e.insert("childThreadId".into(), id.clone().into());
        for key in ["id", "title", "createdAt"] {
            non_empty(&Value::Object(e.clone()), key).map_err(|k| format!("evidence.{k}"))?;
        }
        if let Some(git) = e.get("git") {
            non_empty(git, "workspaceId").map_err(|_| "evidence.git")?;
        }
        e.retain(|_, v| !matches!(v, Value::String(s) if s.is_empty()));
        evidence.push(serde_json::from_value::<OrchestrationEvidenceRecord>(Value::Object(e)).map_err(|e| format!("evidence: {e}"))?);
    }
    evidence.truncate(MAX_EVIDENCE);
    child.insert("evidence".into(), Value::Array(vec![]));
    if let Some(Value::Object(lp)) = child.get_mut("supervisionLoop") {
        lp.entry("lastChildStatus").or_insert(status);
        for key in ["id", "lastCheckedAt", "reason"] {
            non_empty(&Value::Object(lp.clone()), key).map_err(|k| format!("supervisionLoop.{k}"))?;
        }
        if lp.get("intervalMs").and_then(Value::as_u64).unwrap_or(0) == 0 {
            return Err("supervisionLoop.intervalMs".into());
        }
    }
    let mut out: OrchestrationChildThread = serde_json::from_value(Value::Object(child)).map_err(|e| e.to_string())?;
    if out.latest_transcript.is_empty() {
        out.latest_transcript = transcript.last().map_or_else(|| out.goal.clone(), |m| m.text.clone());
    }
    out.transcript = transcript;
    out.evidence = evidence;
    Ok(out)
}
