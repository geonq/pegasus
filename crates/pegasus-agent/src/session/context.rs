
use std::collections::HashMap;

use super::Value;
use super::time::date_time;

pub(crate) fn obj(pairs: Vec<(&str, Option<Value>)>) -> Value {
    Value::Object(pairs.into_iter().filter_map(|(k, v)| v.map(|v| (k.to_owned(), v))).collect())
}

pub(crate) fn text(s: &str) -> Value {
    Value::String(s.to_owned())
}

pub(crate) fn field(v: &Value, key: &str) -> Option<Value> {
    v.get(key).cloned()
}

pub(crate) fn type_of(entry: &Value) -> &str {
    entry.get("type").and_then(Value::as_str).unwrap_or("")
}

pub(crate) fn id_of(entry: &Value) -> &str {
    entry.get("id").and_then(Value::as_str).unwrap_or("")
}

pub(crate) fn parent_of(entry: &Value) -> Option<&str> {
    entry.get("parentId").and_then(Value::as_str).filter(|s| !s.is_empty())
}

pub(crate) fn message_role(entry: &Value) -> &str {
    entry.get("message").and_then(|m| m.get("role")).and_then(Value::as_str).unwrap_or("")
}

fn is_nullish(v: Option<&Value>) -> bool {
    matches!(v, None | Some(Value::Null))
}

pub fn content_text(content: Option<&Value>, separator: &str) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .map(|b| match b.get("text") {
                Some(Value::String(s)) => s.as_str(),
                _ => "",
            })
            .collect::<Vec<_>>()
            .join(separator),
        _ => String::new(),
    }
}

#[derive(Clone, Copy)]
pub enum Leaf<'a> {
    Last,
    Root,
    Id(&'a str),
}

pub(crate) fn index_of(entries: &[Value]) -> HashMap<&str, usize> {
    entries.iter().enumerate().map(|(i, e)| (id_of(e), i)).collect()
}

pub fn build_session_path<'a>(entries: &'a [Value], leaf: Leaf<'_>) -> Vec<&'a Value> {
    let index = index_of(entries);
    let start = match leaf {
        Leaf::Root => return Vec::new(),
        Leaf::Id(id) => index.get(id).map(|i| &entries[*i]).or(entries.last()),
        Leaf::Last => entries.last(),
    };
    let mut path = Vec::new();
    let mut current = start;
    while let Some(entry) = current {
        // shortcut: a parentId cycle ends the walk (pi would hang), a corrupt file must not freeze the app.
        if path.len() > entries.len() {
            break;
        }
        path.push(entry);
        current = parent_of(entry).and_then(|p| index.get(p)).map(|i| &entries[*i]);
    }
    path.reverse();
    path
}

pub fn create_branch_summary_message(summary: Option<Value>, from_id: Option<Value>, timestamp: Option<&Value>) -> Value {
    obj(vec![
        ("role", Some(text("branchSummary"))),
        ("summary", summary),
        ("fromId", from_id),
        ("timestamp", Some(Value::Number(date_time(timestamp)))),
    ])
}

pub fn create_compaction_summary_message(summary: Option<Value>, tokens_before: Option<Value>, timestamp: Option<&Value>) -> Value {
    obj(vec![
        ("role", Some(text("compactionSummary"))),
        ("summary", summary),
        ("tokensBefore", tokens_before),
        ("timestamp", Some(Value::Number(date_time(timestamp)))),
    ])
}

fn with_content(message: &Value, content: Value) -> Value {
    let mut copy = message.clone();
    copy.set("content", content);
    copy
}

pub fn entry_to_context_messages(entry: &Value) -> Vec<Value> {
    match type_of(entry) {
        "message" => {
            let Some(message) = entry.get("message") else { return Vec::new() };
            let role = message.get("role").and_then(Value::as_str).unwrap_or("");
            if is_nullish(message.get("content")) {
                if role == "system" {
                    return vec![with_content(message, text(""))];
                }
                if matches!(role, "user" | "assistant" | "toolResult") {
                    return vec![with_content(message, Value::Array(Vec::new()))];
                }
            }
            vec![message.clone()]
        }
        "custom_message" => {
            let content = match entry.get("content") {
                None | Some(Value::Null) => Value::Array(Vec::new()),
                Some(c) => c.clone(),
            };
            vec![obj(vec![
                ("role", Some(text("custom"))),
                ("customType", field(entry, "customType")),
                ("content", Some(content)),
                ("display", field(entry, "display")),
                ("details", field(entry, "details")),
                ("timestamp", Some(Value::Number(date_time(entry.get("timestamp"))))),
            ])]
        }
        "branch_summary" if entry.get("summary").is_some_and(Value::truthy) => {
            vec![create_branch_summary_message(field(entry, "summary"), field(entry, "fromId"), entry.get("timestamp"))]
        }
        "compaction" => {
            let summary =
                create_compaction_summary_message(field(entry, "summary"), field(entry, "tokensBefore"), entry.get("timestamp"));
            match entry.get("systemMessage") {
                Some(system) if system.truthy() => vec![system.clone(), summary],
                _ => vec![summary],
            }
        }
        _ => Vec::new(),
    }
}

fn session_settings(path: &[&Value]) -> (Value, Option<Value>) {
    let mut thinking = text("off");
    let mut model = None;
    for entry in path {
        match type_of(entry) {
            "thinking_level_change" => thinking = entry.get("thinkingLevel").cloned().unwrap_or(Value::Null),
            "model_change" => {
                model = Some(obj(vec![("provider", field(entry, "provider")), ("modelId", field(entry, "modelId"))]));
            }
            "message" if message_role(entry) == "assistant" => {
                let message = entry.get("message");
                model = Some(obj(vec![
                    ("provider", message.and_then(|m| field(m, "provider"))),
                    ("modelId", message.and_then(|m| field(m, "model"))),
                ]));
            }
            _ => {}
        }
    }
    (thinking, model)
}

pub fn build_context_entries<'a>(entries: &'a [Value], leaf: Leaf<'_>) -> Vec<&'a Value> {
    let path = build_session_path(entries, leaf);
    let Some(compaction_idx) = path.iter().rposition(|e| type_of(e) == "compaction") else {
        return path;
    };
    let compaction = path[compaction_idx];
    let compaction_idx = path.iter().position(|e| id_of(e) == id_of(compaction)).unwrap_or(compaction_idx);
    let first_kept = compaction.get("firstKeptEntryId").and_then(Value::as_str);
    let mut context = vec![compaction];
    let mut found = false;
    for entry in &path[..compaction_idx] {
        if Some(id_of(entry)) == first_kept {
            found = true;
        }
        if found && !(type_of(entry) == "message" && message_role(entry) == "system") {
            context.push(entry);
        }
    }
    context.extend(&path[compaction_idx + 1..]);
    context
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProjectedEntry {
    pub source: Value,
    pub messages: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Projection {
    pub entries: Vec<ProjectedEntry>,
    pub messages: Vec<Value>,
    pub thinking_level: Value,
    pub model: Option<Value>,
}

pub fn project_context_entry(entry: &Value, edit: Option<&Value>) -> Vec<Value> {
    let messages = entry_to_context_messages(entry);
    let Some(edit) = edit else { return messages };
    let replacement = match edit.get("replacement") {
        Some(Value::Null) | None => return Vec::new(),
        Some(r) => r,
    };
    messages
        .into_iter()
        .map(|message| {
            let role = message.get("role").and_then(Value::as_str).unwrap_or("");
            if !matches!(role, "user" | "assistant" | "toolResult" | "custom") {
                return message;
            }
            let replacement_content = replacement.get("content").cloned().unwrap_or(Value::Null);
            let content = match &replacement_content {
                Value::String(s) if matches!(role, "assistant" | "toolResult") => {
                    Value::Array(vec![obj(vec![("type", Some(text("text"))), ("text", Some(text(s)))])])
                }
                other => other.clone(),
            };
            with_content(&message, content)
        })
        .collect()
}

pub fn build_session_projection(entries: &[Value], leaf: Leaf) -> Projection {
    let path = build_session_path(entries, leaf);
    let (thinking_level, model) = session_settings(&path);
    let context = build_context_entries(entries, leaf);
    let mut edits: HashMap<&str, &Value> = HashMap::new();
    for entry in &context {
        if type_of(entry) == "context_edit" {
            edits.insert(entry.get("targetId").and_then(Value::as_str).unwrap_or(""), entry);
        }
    }
    let projected: Vec<ProjectedEntry> = context
        .iter()
        .enumerate()
        .map(|(index, source)| ProjectedEntry {
            source: (*source).clone(),
            messages: if type_of(source) == "compaction" && index > 0 {
                Vec::new()
            } else {
                project_context_entry(source, edits.get(id_of(source)).copied())
            },
        })
        .collect();
    let messages = projected.iter().flat_map(|p| p.messages.clone()).collect();
    Projection { entries: projected, messages, thinking_level, model }
}

fn current_tools(messages: &[Value]) -> Vec<(String, Value)> {
    let mut tools: Vec<(String, Value)> = Vec::new();
    for message in messages.iter().filter(|m| m.get("role").and_then(Value::as_str) == Some("system")) {
        for tool in message.get("toolsRemoved").and_then(Value::as_array).into_iter().flatten() {
            let name = tool.get("name").and_then(Value::as_str).unwrap_or("");
            tools.retain(|(n, _)| n != name);
        }
        for tool in message.get("toolsAdded").and_then(Value::as_array).into_iter().flatten() {
            let name = tool.get("name").and_then(Value::as_str).unwrap_or("").to_owned();
            match tools.iter_mut().find(|(n, _)| *n == name) {
                Some(slot) => slot.1 = tool.clone(),
                None => tools.push((name, tool.clone())),
            }
        }
    }
    tools
}

pub fn current_system_message(messages: &[Value]) -> Option<Value> {
    let mut content = Vec::new();
    let mut sections: Vec<(String, Value)> = Vec::new();
    let mut timestamp: Option<Value> = None;
    for message in messages.iter().filter(|m| m.get("role").and_then(Value::as_str) == Some("system")) {
        if timestamp.is_none() && !is_nullish(message.get("timestamp")) {
            timestamp = message.get("timestamp").cloned();
        }
        let part = content_text(message.get("content"), "\n");
        if !part.is_empty() {
            content.push(part);
        }
        if let Some(Value::Object(fields)) = message.get("sections") {
            for (name, value) in fields {
                if *value == Value::Null {
                    sections.retain(|(n, _)| n != name);
                } else if let Some(slot) = sections.iter_mut().find(|(n, _)| n == name) {
                    slot.1 = value.clone();
                } else {
                    sections.push((name.clone(), value.clone()));
                }
            }
        }
    }
    let tools = current_tools(messages);
    if timestamp.is_none() && tools.is_empty() {
        return None;
    }
    Some(obj(vec![
        ("role", Some(text("system"))),
        ("content", Some(Value::String(content.join("\n\n")))),
        ("sections", (!sections.is_empty()).then_some(Value::Object(sections))),
        ("toolsAdded", (!tools.is_empty()).then(|| Value::Array(tools.into_iter().map(|(_, t)| t).collect()))),
        ("timestamp", Some(timestamp.unwrap_or(Value::Number(0.0)))),
    ]))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(t: &str) -> Value {
        Value::parse(t).unwrap()
    }

    #[test]
    fn system_message_replays_sections_and_tools() {
        let messages = vec![
            v(r#"{"role":"system","content":"base","sections":{"a":"1","b":"2"},"toolsAdded":[{"name":"x"},{"name":"y"}],"timestamp":5}"#),
            v(r#"{"role":"user","content":"hi"}"#),
            v(r#"{"role":"system","content":[{"type":"text","text":"more"}],"sections":{"a":null,"c":"3"},"toolsRemoved":[{"name":"x"}],"toolsAdded":[{"name":"z"}],"timestamp":9}"#),
        ];
        assert_eq!(
            current_system_message(&messages).unwrap().to_js_string(),
            r#"{"role":"system","content":"base\n\nmore","sections":{"b":"2","c":"3"},"toolsAdded":[{"name":"y"},{"name":"z"}],"timestamp":5}"#
        );
        assert!(current_system_message(&[v(r#"{"role":"user","content":"hi"}"#)]).is_none());
    }

    #[test]
    fn path_stops_on_cycles_and_unknown_leaf_falls_back_to_last() {
        let entries = vec![v(r#"{"id":"a","parentId":"b"}"#), v(r#"{"id":"b","parentId":"a"}"#)];
        assert!(build_session_path(&entries, Leaf::Last).len() <= 3);
        assert_eq!(id_of(build_session_path(&entries, Leaf::Id("zzz")).last().unwrap()), "b");
        assert!(build_session_path(&entries, Leaf::Root).is_empty());
    }
}
