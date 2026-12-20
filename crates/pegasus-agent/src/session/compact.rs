
use super::Value;
use super::context::{Projection, build_session_projection, current_system_message, id_of, type_of, Leaf};

pub const DEFAULT_RESERVE_TOKENS: f64 = 16384.0;
pub const DEFAULT_KEEP_RECENT_TOKENS: f64 = 20000.0;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CompactionSettings {
    pub enabled: bool,
    pub reserve_tokens: f64,
    pub keep_recent_tokens: f64,
}

impl Default for CompactionSettings {
    fn default() -> Self {
        CompactionSettings { enabled: true, reserve_tokens: DEFAULT_RESERVE_TOKENS, keep_recent_tokens: DEFAULT_KEEP_RECENT_TOKENS }
    }
}

fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn str_len(v: Option<&Value>) -> usize {
    v.and_then(Value::as_str).map_or(0, js_len)
}

const ESTIMATED_IMAGE_CHARS: usize = 4800;

fn content_chars(content: Option<&Value>) -> usize {
    match content {
        Some(Value::String(s)) => js_len(s),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .map(|b| match b.get("type").and_then(Value::as_str) {
                Some("text") => str_len(b.get("text")),
                Some("image") => ESTIMATED_IMAGE_CHARS,
                _ => 0,
            })
            .sum(),
        _ => 0,
    }
}

fn ceil_quarter(chars: usize) -> f64 {
    (chars as f64 / 4.0).ceil()
}

pub fn estimate_tokens(message: &Value) -> f64 {
    let role = message.get("role").and_then(Value::as_str).unwrap_or("");
    let chars = match role {
        "system" => {
            let mut chars = content_chars(message.get("content"));
            if let Some(Value::Object(sections)) = message.get("sections") {
                chars += sections.iter().filter(|(_, v)| v.truthy()).map(|(_, v)| str_len(Some(v))).sum::<usize>();
            }
            if let Some(tools) = message.get("toolsAdded").filter(|t| t.truthy()) {
                chars += js_len(&tools.to_js_string());
            }
            chars
        }
        "user" | "custom" | "toolResult" => content_chars(message.get("content")),
        "assistant" => message
            .get("content")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|b| match b.get("type").and_then(Value::as_str) {
                Some("text") => str_len(b.get("text")),
                Some("thinking") => str_len(b.get("thinking")),
                Some("toolCall") => str_len(b.get("name")) + b.get("arguments").map_or(0, |a| js_len(&a.to_js_string())),
                _ => 0,
            })
            .sum(),
        "bashExecution" => str_len(message.get("command")) + str_len(message.get("output")),
        "branchSummary" | "compactionSummary" => str_len(message.get("summary")),
        _ => 0,
    };
    ceil_quarter(chars)
}

fn num(v: Option<&Value>) -> f64 {
    v.and_then(Value::as_f64).unwrap_or(f64::NAN)
}

pub fn calculate_context_tokens(usage: &Value) -> f64 {
    let total = num(usage.get("totalTokens"));
    if total != 0.0 && !total.is_nan() {
        return total;
    }
    num(usage.get("input")) + num(usage.get("output")) + num(usage.get("cacheRead")) + num(usage.get("cacheWrite"))
}

fn assistant_usage(message: &Value) -> Option<&Value> {
    if message.get("role").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let usage = message.get("usage").filter(|u| u.truthy())?;
    if matches!(message.get("stopReason").and_then(Value::as_str), Some("aborted" | "error")) {
        return None;
    }
    (calculate_context_tokens(usage) > 0.0).then_some(usage)
}

pub fn last_assistant_usage(entries: &[Value]) -> Option<&Value> {
    entries.iter().rev().filter(|e| type_of(e) == "message").find_map(|e| e.get("message").and_then(assistant_usage))
}

#[derive(Debug, Clone, PartialEq)]
pub struct ContextEstimate {
    pub tokens: f64,
    pub usage_tokens: f64,
    pub trailing_tokens: f64,
    pub last_usage_index: Option<usize>,
}

pub fn estimate_context_tokens(messages: &[Value]) -> ContextEstimate {
    let Some(index) = messages.iter().rposition(|m| assistant_usage(m).is_some()) else {
        let estimated: f64 = messages.iter().map(estimate_tokens).sum();
        return ContextEstimate { tokens: estimated, usage_tokens: 0.0, trailing_tokens: estimated, last_usage_index: None };
    };
    let usage_tokens = calculate_context_tokens(assistant_usage(&messages[index]).expect("rposition matched"));
    let trailing_tokens: f64 = messages[index + 1..].iter().map(estimate_tokens).sum();
    ContextEstimate { tokens: usage_tokens + trailing_tokens, usage_tokens, trailing_tokens, last_usage_index: Some(index) }
}

pub fn estimate_projected_context_tokens(projection: &Projection, branch: &[&Value]) -> ContextEstimate {
    let estimate = estimate_context_tokens(&projection.messages);
    if let Some(usage_index) = estimate.last_usage_index {
        let mut start = 0;
        let mut usage_entry = None;
        for entry in &projection.entries {
            let next = start + entry.messages.len();
            if usage_index < next {
                usage_entry = Some(id_of(&entry.source));
                break;
            }
            start = next;
        }
        let usage_pos = usage_entry.and_then(|id| branch.iter().position(|e| id_of(e) == id)).map(|p| p as i64).unwrap_or(-1);
        let invalidating = branch.iter().rposition(|e| matches!(type_of(e), "context_edit" | "compaction")).map(|p| p as i64).unwrap_or(-1);
        if usage_pos > invalidating {
            return estimate;
        }
    }
    let system = current_system_message(&projection.messages);
    let mut tokens = system.as_ref().map_or(0.0, estimate_tokens);
    tokens += projection
        .messages
        .iter()
        .filter(|m| m.get("role").and_then(Value::as_str) != Some("system"))
        .map(estimate_tokens)
        .sum::<f64>();
    ContextEstimate { tokens, usage_tokens: 0.0, trailing_tokens: tokens, last_usage_index: None }
}

pub fn should_compact(context_tokens: f64, context_window: f64, settings: &CompactionSettings) -> bool {
    settings.enabled && context_tokens > context_window - settings.reserve_tokens
}

fn role(message: &Value) -> &str {
    message.get("role").and_then(Value::as_str).unwrap_or("")
}

fn is_cut_point(message: &Value) -> bool {
    matches!(role(message), "user" | "assistant" | "bashExecution" | "custom" | "branchSummary" | "compactionSummary")
}

fn is_turn_start(message: &Value) -> bool {
    matches!(role(message), "user" | "bashExecution" | "custom" | "branchSummary" | "compactionSummary")
}

fn projected_turn_start(entry: &super::ProjectedEntry) -> bool {
    type_of(&entry.source) != "compaction" && entry.messages.iter().any(is_turn_start)
}

fn find_turn_start(entries: &[super::ProjectedEntry], index: usize, start: usize) -> Option<usize> {
    (start..=index).rev().find(|i| projected_turn_start(&entries[*i]))
}

#[derive(Debug, Clone, PartialEq)]
pub struct CutPoint {
    pub first_kept_entry_index: usize,
    pub turn_start_index: Option<usize>,
    pub is_split_turn: bool,
}

pub fn find_projected_cut_point(entries: &[super::ProjectedEntry], start: usize, end: usize, keep_recent_tokens: f64) -> CutPoint {
    let cut_points: Vec<usize> = (start..end)
        .filter(|i| type_of(&entries[*i].source) != "compaction" && entries[*i].messages.iter().any(is_cut_point))
        .collect();
    if cut_points.is_empty() {
        return CutPoint { first_kept_entry_index: start, turn_start_index: None, is_split_turn: false };
    }
    let mut accumulated = 0.0;
    let mut exceeded = false;
    let mut cut = cut_points[0];
    for i in (start..end).rev() {
        let tokens: f64 = entries[i].messages.iter().map(estimate_tokens).sum();
        if tokens == 0.0 {
            continue;
        }
        accumulated += tokens;
        if accumulated >= keep_recent_tokens {
            exceeded = true;
            cut = cut_points.iter().copied().find(|c| *c >= i).unwrap_or(*cut_points.last().expect("non-empty"));
            break;
        }
    }
    let suffix = &entries[(cut + 1).min(end)..end];
    let intrinsically_visible = |e: &super::ProjectedEntry| {
        type_of(&e.source) != "context_edit" && !super::entry_to_context_messages(&e.source).is_empty()
    };
    let omitted = |e: &super::ProjectedEntry| intrinsically_visible(e) && e.messages.is_empty();
    let omitted_ids: Vec<&str> = suffix.iter().filter(|e| omitted(e)).map(|e| id_of(&e.source)).collect();
    let has_external_replacement = suffix.iter().any(|e| {
        type_of(&e.source) == "context_edit"
            && e.source.get("replacement").is_some_and(|r| *r != Value::Null)
            && !omitted_ids.contains(&e.source.get("targetId").and_then(Value::as_str).unwrap_or(""))
    });
    let recovery_omission = exceeded
        && !has_external_replacement
        && suffix.iter().any(|e| type_of(&e.source) == "message" && role_of_source(&e.source) == "assistant" && omitted(e))
        && suffix.iter().all(|e| type_of(&e.source) != "compaction" && (!intrinsically_visible(e) || omitted(e)));
    if recovery_omission {
        cut += 1;
    }
    while cut > start {
        let previous = &entries[cut - 1];
        if type_of(&previous.source) == "compaction" || !previous.messages.is_empty() {
            break;
        }
        cut -= 1;
    }
    let starts_turn = projected_turn_start(&entries[cut]);
    let turn_start = if starts_turn { None } else { find_turn_start(entries, cut, start) };
    CutPoint { first_kept_entry_index: cut, turn_start_index: turn_start, is_split_turn: !starts_turn && turn_start.is_some() }
}

fn role_of_source(entry: &Value) -> &str {
    entry.get("message").and_then(|m| m.get("role")).and_then(Value::as_str).unwrap_or("")
}

#[derive(Debug, Default, Clone, PartialEq)]
pub struct FileOps {
    pub read: Vec<String>,
    pub written: Vec<String>,
    pub edited: Vec<String>,
}

fn add_unique(list: &mut Vec<String>, path: &str) {
    if !list.iter().any(|p| p == path) {
        list.push(path.to_owned());
    }
}

fn add_file_op(tool: &str, arguments: Option<&Value>, ops: &mut FileOps) {
    let Some(path) = arguments.and_then(|a| a.get("path")).and_then(Value::as_str).filter(|p| !p.is_empty()) else { return };
    match tool {
        "read" => add_unique(&mut ops.read, path),
        "write" => add_unique(&mut ops.written, path),
        "edit" => add_unique(&mut ops.edited, path),
        _ => {}
    }
}

pub fn extract_file_ops_from_message(message: &Value, ops: &mut FileOps) {
    match role(message) {
        "toolResult" => {
            let calls = message.get("nestedCalls").and_then(|n| n.get("calls")).and_then(Value::as_array);
            for call in calls.into_iter().flatten() {
                add_file_op(call.get("name").and_then(Value::as_str).unwrap_or(""), call.get("arguments"), ops);
            }
        }
        "assistant" => {
            for block in message.get("content").and_then(Value::as_array).into_iter().flatten() {
                if block.get("type").and_then(Value::as_str) == Some("toolCall") && block.get("arguments").is_some() && block.get("name").is_some() {
                    add_file_op(block.get("name").and_then(Value::as_str).unwrap_or(""), block.get("arguments"), ops);
                }
            }
        }
        _ => {}
    }
}

pub fn compute_file_lists(ops: &FileOps) -> (Vec<String>, Vec<String>) {
    let mut modified: Vec<String> = Vec::new();
    for path in ops.edited.iter().chain(&ops.written) {
        add_unique(&mut modified, path);
    }
    let mut read: Vec<String> = ops.read.iter().filter(|f| !modified.contains(f)).cloned().collect();
    let by_utf16 = |a: &String, b: &String| a.encode_utf16().cmp(b.encode_utf16());
    read.sort_by(by_utf16);
    modified.sort_by(by_utf16);
    (read, modified)
}

pub fn format_file_operations(read: &[String], modified: &[String]) -> String {
    let mut sections = Vec::new();
    if !read.is_empty() {
        sections.push(format!("<read-files>\n{}\n</read-files>", read.join("\n")));
    }
    if !modified.is_empty() {
        sections.push(format!("<modified-files>\n{}\n</modified-files>", modified.join("\n")));
    }
    if sections.is_empty() { String::new() } else { format!("\n\n{}", sections.join("\n\n")) }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CompactionPreparation {
    pub first_kept_entry_id: String,
    pub messages_to_summarize: Vec<Value>,
    pub turn_prefix_messages: Vec<Value>,
    pub is_split_turn: bool,
    pub tokens_before: f64,
    pub previous_summary: Option<Value>,
    pub file_ops: FileOps,
    pub settings: CompactionSettings,
}

fn summarizable(entry: &super::ProjectedEntry) -> Vec<Value> {
    if type_of(&entry.source) == "compaction" {
        return Vec::new();
    }
    entry.messages.iter().filter(|m| role(m) != "system").cloned().collect()
}

pub fn prepare_compaction(path_entries: &[Value], settings: CompactionSettings) -> Option<CompactionPreparation> {
    if path_entries.last().is_some_and(|e| type_of(e) == "compaction") {
        return None;
    }
    let projection = build_session_projection(path_entries, Leaf::Last);
    let entries = &projection.entries;
    let previous = entries.iter().position(|e| type_of(&e.source) == "compaction" && !e.messages.is_empty());
    let previous_summary = previous.and_then(|i| entries[i].source.get("summary").cloned());
    let boundary_start = previous.map_or(0, |i| i + 1);
    let boundary_end = entries.len();
    let branch: Vec<&Value> = path_entries.iter().collect();
    let tokens_before = estimate_projected_context_tokens(&projection, &branch).tokens;
    let cut = find_projected_cut_point(entries, boundary_start, boundary_end, settings.keep_recent_tokens);
    let first_kept = entries.get(cut.first_kept_entry_index).map(|e| &e.source)?;
    let first_kept_entry_id = first_kept.get("id").filter(|v| v.truthy()).and_then(Value::as_str)?.to_owned();
    let history_end = match (cut.is_split_turn, cut.turn_start_index) {
        (true, Some(turn)) => turn,
        _ => cut.first_kept_entry_index,
    };
    let messages_to_summarize: Vec<Value> = entries.get(boundary_start..history_end).unwrap_or(&[]).iter().flat_map(summarizable).collect();
    let turn_prefix_messages: Vec<Value> = match cut.turn_start_index.filter(|_| cut.is_split_turn) {
        Some(turn) => entries.get(turn..cut.first_kept_entry_index).unwrap_or(&[]).iter().flat_map(summarizable).collect(),
        None => Vec::new(),
    };
    if messages_to_summarize.is_empty() && turn_prefix_messages.is_empty() {
        return None;
    }
    let mut file_ops = FileOps::default();
    if let Some(i) = previous {
        let compaction = &entries[i].source;
        if !compaction.get("fromHook").is_some_and(Value::truthy)
            && let Some(details) = compaction.get("details").filter(|d| d.truthy()) {
                for f in details.get("readFiles").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                    add_unique(&mut file_ops.read, f);
                }
                for f in details.get("modifiedFiles").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                    add_unique(&mut file_ops.edited, f);
                }
            }
    }
    for message in &messages_to_summarize {
        extract_file_ops_from_message(message, &mut file_ops);
    }
    if cut.is_split_turn {
        for message in &turn_prefix_messages {
            extract_file_ops_from_message(message, &mut file_ops);
        }
    }
    Some(CompactionPreparation {
        first_kept_entry_id,
        messages_to_summarize,
        turn_prefix_messages,
        is_split_turn: cut.is_split_turn,
        tokens_before,
        previous_summary,
        file_ops,
        settings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(t: &str) -> Value {
        Value::parse(t).unwrap()
    }

    #[test]
    fn token_estimates_use_utf16_length() {
        assert_eq!(estimate_tokens(&v(r#"{"role":"user","content":"😀😀"}"#)), 1.0);
        assert_eq!(estimate_tokens(&v(r#"{"role":"user","content":[{"type":"image"},{"type":"text","text":"abcd"}]}"#)), 1201.0);
        assert_eq!(estimate_tokens(&v(r#"{"role":"toolResult","content":[]}"#)), 0.0);
    }

    #[test]
    fn usage_skips_aborted_and_zero() {
        let aborted = v(r#"{"role":"assistant","stopReason":"aborted","usage":{"input":5,"output":5}}"#);
        let zero = v(r#"{"role":"assistant","usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}}"#);
        let good = v(r#"{"role":"assistant","usage":{"totalTokens":40}}"#);
        assert!(assistant_usage(&aborted).is_none() && assistant_usage(&zero).is_none());
        let estimate = estimate_context_tokens(&[good, v(r#"{"role":"user","content":"abcdefgh"}"#)]);
        assert_eq!((estimate.tokens, estimate.last_usage_index), (42.0, Some(0)));
    }

    #[test]
    fn file_lists_are_sorted_and_split() {
        let mut ops = FileOps::default();
        for (tool, path) in [("read", "b"), ("read", "a"), ("edit", "c"), ("write", "a")] {
            add_file_op(tool, Some(&v(&format!(r#"{{"path":"{path}"}}"#))), &mut ops);
        }
        let (read, modified) = compute_file_lists(&ops);
        assert_eq!((read, modified), (vec!["b".to_owned()], vec!["a".to_owned(), "c".to_owned()]));
        assert_eq!(format_file_operations(&["b".into()], &[]), "\n\n<read-files>\nb\n</read-files>");
    }
}
