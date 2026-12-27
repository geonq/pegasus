//! The words on tool and thinking rows. Port of the text helpers in `timeline-item.tsx`, `tool-labels.ts`,
//! `tool-output-images.ts` and `extractDiffFromOutput` in `diff-inline.tsx`.

use serde_json::Value;

use crate::timeline_model::base_tool_name;

/// "get_issue" becomes "Get issue".
pub fn human_tool_name(name: &str) -> String {
    let words = base_tool_name(name).split(['_', '-']).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    let words = words.trim();
    let mut chars = words.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => name.to_owned(),
    }
}

pub fn worked_duration(ms: i64) -> String {
    let seconds = ((ms + 500).div_euclid(1000)).max(1);
    let (minutes, rest) = (seconds / 60, seconds % 60);
    match (minutes / 60, minutes % 60) {
        (0, 0) => format!("{seconds}s"),
        (0, _) if rest > 0 => format!("{minutes}m {rest}s"),
        (0, _) => format!("{minutes}m"),
        (hours, 0) => format!("{hours}h"),
        (hours, minutes) => format!("{hours}h {minutes}m"),
    }
}

/// The bold line a provider opens its reasoning with, without the markers.
pub fn thinking_title(text: &str) -> Option<String> {
    let text = text.trim_start();
    let body = text.strip_prefix("**").or_else(|| text.strip_prefix("__"))?;
    let line = body.split(['\n', '\r']).next()?;
    let end = line.char_indices().skip(1).map(|(at, _)| at).find(|&at| {
        let Some(rest) = body[at..].strip_prefix("**").or_else(|| body[at..].strip_prefix("__")) else { return false };
        let space = &rest[..rest.len() - rest.trim_start().len()];
        space.len() == rest.len() || space.contains('\n')
    })?;
    let title = line[..end].replace(['*', '_', '`'], "");
    let title = title.trim();
    (!title.is_empty()).then(|| title.to_owned())
}

pub fn is_write_tool(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    ["write", "edit", "patch", "apply"].iter().any(|word| name.contains(word))
}

pub fn file_name(input: Option<&Value>) -> Option<&str> {
    let input = input?;
    let path = ["file_path", "filePath", "path", "filename"].iter().filter_map(|key| input.get(key)).find(|v| !v.is_null())?;
    path.as_str().filter(|path| !path.is_empty())
}

pub fn diff_text(output: Option<&Value>) -> Option<&str> {
    fn diff(text: &str) -> Option<&str> {
        (text.contains("@@") || text.starts_with("diff ")).then_some(text)
    }
    let output = output?;
    if let Some(text) = output.as_str() {
        return diff(text);
    }
    let own = output.get("diff").and_then(Value::as_str);
    own.or_else(|| output.get("details")?.get("diff")?.as_str()).or_else(|| {
        let parts = output.get("content")?.as_array()?.iter();
        parts.filter(|part| part["type"] == "text").filter_map(|part| part["text"].as_str()).find_map(diff)
    })
}

/// Added and removed lines.
pub fn diff_stats(diff: &str) -> (usize, usize) {
    let count = |sign: &str, header: &str| diff.split('\n').filter(|l| l.starts_with(sign) && !l.starts_with(header)).count();
    (count("+", "+++"), count("-", "---"))
}

fn image_note(block: &Value) -> String {
    format!("[{} image]", block["mimeType"].as_str().unwrap_or("image"))
}

fn hide_images(value: &mut Value) {
    if value["type"] == "image" && value["data"].is_string() {
        value["data"] = image_note(value).into();
    }
    match value {
        Value::Array(items) => items.iter_mut().for_each(hide_images),
        Value::Object(fields) => fields.values_mut().for_each(hide_images),
        _ => {}
    }
}

fn json(value: &Value) -> String {
    let mut value = value.clone();
    if value.is_array() || value.is_object() {
        hide_images(&mut value);
    }
    serde_json::to_string_pretty(&value).unwrap_or_default()
}

/// A shell command as `$ command`, other arguments as `key: value`.
pub fn readable_input(input: &Value) -> String {
    let fields = match input {
        Value::String(text) => return text.clone(),
        Value::Object(fields) => fields,
        _ => return json(input),
    };
    let command = fields.get("command");
    let shell = command.and_then(Value::as_str).map(|c| format!("$ {c}"));
    let odd = command.filter(|c| !c.is_string()).map(|c| ("command", c));
    let rest = fields.iter().map(|(k, v)| (k.as_str(), v)).filter(|(k, _)| *k != "command").chain(odd);
    let rest = rest.map(|(key, value)| match value {
        Value::String(text) => format!("{key}: {text}"),
        _ => format!("{key}: {}", json(value)),
    });
    shell.into_iter().chain(rest).collect::<Vec<_>>().join("\n")
}

/// A result's text as written; other shapes as JSON.
pub fn readable_output(output: &Value) -> String {
    if let Some(text) = output.as_str() {
        return text.to_owned();
    }
    let parts = output.get("content").and_then(Value::as_array).filter(|parts| !parts.is_empty()).and_then(|parts| {
        let line = |part: &Value| match part["type"].as_str()? {
            "text" => part["text"].as_str().map(str::to_owned),
            "image" => Some(image_note(part)),
            _ => None,
        };
        parts.iter().map(line).collect::<Option<Vec<_>>>()
    });
    parts.map_or_else(|| json(output), |parts| parts.join("\n"))
}
