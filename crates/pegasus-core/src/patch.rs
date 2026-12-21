use crate::protocol::SessionTranscriptDelta;
use crate::state::DesktopAppState;
use indexmap::{IndexMap, IndexSet};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

pub const PATCH_VERSION: u32 = 1;
pub const TRANSCRIPT_DELTA_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopStatePatch {
    pub version: u32,
    pub sequence: u64,
    pub base_revision: u64,
    pub revision: u64,
    pub set: Map<String, Value>,
    pub maps: IndexMap<String, MapPatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspaces: Option<WorkspacesPatch>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MapPatch {
    pub set: Map<String, Value>,
    pub del: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkspacesPatch {
    pub order: Vec<String>,
    pub upserts: Vec<WorkspaceUpsert>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceUpsert {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record: Option<Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_order: Option<Vec<String>>,
    pub id: String,
    pub sessions: Vec<Value>,
}

#[derive(Debug, Clone)]
pub enum TranscriptChange {
    None,
    Full,
    Delta(SessionTranscriptDelta),
}

fn state_object(state: &DesktopAppState) -> Map<String, Value> {
    match serde_json::to_value(state) {
        Ok(Value::Object(map)) => map,
        _ => unreachable!("DesktopAppState serializes to an object with string keys"),
    }
}

fn id_of(value: &Value) -> &str {
    value.get("id").and_then(Value::as_str).unwrap_or_default()
}

fn list<'a>(value: Option<&'a Value>) -> &'a [Value] {
    value.and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default()
}

fn ids(items: &[Value]) -> Vec<String> {
    items.iter().map(|item| id_of(item).to_string()).collect()
}

fn same_ids(left: &[Value], right: &[Value]) -> bool {
    left.len() == right.len() && left.iter().zip(right).all(|(a, b)| id_of(a) == id_of(b))
}

fn without_sessions(workspace: &Map<String, Value>) -> Map<String, Value> {
    let mut record = workspace.clone();
    record.remove("sessions");
    record
}

fn diff_workspaces(previous: &[Value], next: &[Value]) -> Option<WorkspacesPatch> {
    let before: HashMap<&str, &Map<String, Value>> =
        previous.iter().filter_map(Value::as_object).map(|w| (w.get("id").and_then(Value::as_str).unwrap_or_default(), w)).collect();
    let mut upserts = Vec::new();
    for workspace in next.iter().filter_map(Value::as_object) {
        let id = workspace.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
        let sessions = list(workspace.get("sessions"));
        let Some(old) = before.get(id.as_str()) else {
            upserts.push(WorkspaceUpsert {
                record: Some(without_sessions(workspace)),
                session_order: Some(ids(sessions)),
                id,
                sessions: sessions.to_vec(),
            });
            continue;
        };
        let old_sessions_list = list(old.get("sessions"));
        let old_sessions: HashMap<&str, &Value> = old_sessions_list.iter().map(|s| (id_of(s), s)).collect();
        let changed: Vec<Value> = sessions.iter().filter(|s| old_sessions.get(id_of(s)) != Some(s)).cloned().collect();
        let record_changed = without_sessions(old) != without_sessions(workspace);
        let order_changed = !same_ids(old_sessions_list, sessions);
        if !record_changed && !order_changed && changed.is_empty() {
            continue;
        }
        upserts.push(WorkspaceUpsert {
            record: record_changed.then(|| without_sessions(workspace)),
            session_order: order_changed.then(|| ids(sessions)),
            id,
            sessions: changed,
        });
    }
    if upserts.is_empty() && same_ids(previous, next) {
        return None;
    }
    Some(WorkspacesPatch { order: ids(next), upserts })
}

pub fn diff_desktop_state(previous: &DesktopAppState, next: &DesktopAppState, sequence: u64) -> Option<DesktopStatePatch> {
    let before = state_object(previous);
    let after = state_object(next);
    let mut set = Map::new();
    let mut maps = IndexMap::new();
    let mut changed = false;
    let keys: IndexSet<&String> = before.keys().chain(after.keys()).collect();
    for key in keys {
        if key == "workspaces" || key == "revision" {
            continue;
        }
        let (old, new) = (before.get(key), after.get(key));
        if let (Some(Value::Object(old)), Some(Value::Object(new))) = (old, new) {
            let mut entries = MapPatch { set: Map::new(), del: Vec::new() };
            for (entry, value) in new {
                if old.get(entry) != Some(value) {
                    entries.set.insert(entry.clone(), value.clone());
                }
            }
            entries.del = old.keys().filter(|entry| !new.contains_key(*entry)).cloned().collect();
            if !entries.set.is_empty() || !entries.del.is_empty() {
                maps.insert(key.clone(), entries);
                changed = true;
            }
            continue;
        }
        if old != new {
            // why: like JSON.stringify of the TS patch, a removed key has no value to send.
            if let Some(value) = new {
                set.insert(key.clone(), value.clone());
            }
            changed = true;
        }
    }
    let workspaces = diff_workspaces(list(before.get("workspaces")), list(after.get("workspaces")));
    if !changed && workspaces.is_none() {
        return None;
    }
    Some(DesktopStatePatch {
        version: PATCH_VERSION,
        sequence,
        base_revision: previous.revision,
        revision: next.revision,
        set,
        maps,
        workspaces,
    })
}

fn apply_workspaces(current: &[Value], patch: &WorkspacesPatch) -> Vec<Value> {
    let mut by_id: HashMap<String, Value> = current.iter().map(|w| (id_of(w).to_string(), w.clone())).collect();
    for upsert in &patch.upserts {
        let old = by_id.get(&upsert.id).and_then(Value::as_object).cloned();
        let Some(record) = upsert.record.clone().or_else(|| old.as_ref().map(without_sessions)) else {
            continue;
        };
        let old_sessions = list(old.as_ref().and_then(|o| o.get("sessions")));
        let mut sessions_by_id: HashMap<String, Value> = old_sessions.iter().map(|s| (id_of(s).to_string(), s.clone())).collect();
        for session in &upsert.sessions {
            sessions_by_id.insert(id_of(session).to_string(), session.clone());
        }
        let order = upsert.session_order.clone().unwrap_or_else(|| ids(old_sessions));
        let sessions: Vec<Value> = order.iter().filter_map(|id| sessions_by_id.get(id).cloned()).collect();
        let mut workspace = match (old, &upsert.record) {
            (Some(old), None) => old,
            _ => record,
        };
        workspace.insert("sessions".into(), Value::Array(sessions));
        by_id.insert(upsert.id.clone(), Value::Object(workspace));
    }
    patch.order.iter().filter_map(|id| by_id.get(id).cloned()).collect()
}

pub fn apply_desktop_state_patch(state: &DesktopAppState, patch: &DesktopStatePatch) -> Result<DesktopAppState, serde_json::Error> {
    let mut result = state_object(state);
    let workspaces = list(result.get("workspaces")).to_vec();
    for (key, value) in &patch.set {
        result.insert(key.clone(), value.clone());
    }
    for (key, entries) in &patch.maps {
        let mut map = match result.get(key) {
            Some(Value::Object(map)) => map.clone(),
            _ => Map::new(),
        };
        for (entry, value) in &entries.set {
            map.insert(entry.clone(), value.clone());
        }
        for entry in &entries.del {
            map.remove(entry);
        }
        result.insert(key.clone(), Value::Object(map));
    }
    if let Some(patch) = &patch.workspaces {
        result.insert("workspaces".into(), Value::Array(apply_workspaces(&workspaces, patch)));
    }
    result.insert("revision".into(), patch.revision.into());
    serde_json::from_value(Value::Object(result))
}

pub fn transcript_change(previous: Option<&Value>, next: Option<&Value>, sequence: u64) -> TranscriptChange {
    let (Some(previous), Some(next)) = (previous, next) else {
        return if previous.is_none() && next.is_none() { TranscriptChange::None } else { TranscriptChange::Full };
    };
    if previous.get("workspaceId") != next.get("workspaceId") || previous.get("sessionId") != next.get("sessionId") {
        return TranscriptChange::Full;
    }
    let before = list(previous.get("transcript"));
    let after = list(next.get("transcript"));
    let old_by_id: HashMap<&str, &Value> = before.iter().map(|item| (id_of(item), item)).collect();
    let new_ids: HashSet<&str> = after.iter().map(id_of).collect();
    let kept: Vec<&str> = before.iter().map(id_of).filter(|id| new_ids.contains(id)).collect();
    for (index, item) in after.iter().enumerate() {
        let in_order = match kept.get(index) {
            Some(expected) => id_of(item) == *expected,
            None => !old_by_id.contains_key(id_of(item)),
        };
        if !in_order {
            return TranscriptChange::Full;
        }
    }
    let mut patches: Vec<Value> =
        before.iter().filter(|item| !new_ids.contains(id_of(item))).map(|item| json!({"type": "remove", "id": id_of(item)})).collect();
    for item in after {
        match old_by_id.get(id_of(item)) {
            None => patches.push(json!({"type": "append", "item": item})),
            Some(old) if serde_json::to_string(old).ok() != serde_json::to_string(item).ok() => {
                patches.push(json!({"type": "update", "id": id_of(item), "item": item}))
            }
            Some(_) => {}
        }
    }
    if patches.is_empty() {
        return TranscriptChange::None;
    }
    let text = |key: &str| next.get(key).and_then(Value::as_str).unwrap_or_default().to_string();
    TranscriptChange::Delta(SessionTranscriptDelta {
        version: TRANSCRIPT_DELTA_VERSION,
        sequence,
        workspace_id: text("workspaceId"),
        session_id: text("sessionId"),
        patches,
    })
}

pub fn apply_transcript_delta(current: Option<&Value>, delta: &SessionTranscriptDelta) -> Option<Value> {
    let current = current?.as_object()?;
    if delta.version != TRANSCRIPT_DELTA_VERSION
        || current.get("workspaceId").and_then(Value::as_str) != Some(delta.workspace_id.as_str())
        || current.get("sessionId").and_then(Value::as_str) != Some(delta.session_id.as_str())
    {
        return None;
    }
    let mut items = list(current.get("transcript")).to_vec();
    for patch in &delta.patches {
        let item = patch.get("item").cloned().unwrap_or(Value::Null);
        let position = items.iter().position(|existing| existing.get("id") == patch.get("id"));
        match (patch.get("type").and_then(Value::as_str), position) {
            (Some("append"), _) => items.push(item),
            (Some("remove"), Some(index)) => {
                items.remove(index);
            }
            (Some("remove"), None) => {}
            (_, Some(index)) => items[index] = item,
            (_, None) => items.push(item),
        }
    }
    let mut record = current.clone();
    record.insert("transcript".into(), Value::Array(items));
    Some(Value::Object(record))
}
