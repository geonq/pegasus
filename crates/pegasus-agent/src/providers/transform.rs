//! Port of pi-ai `api/transform-messages.ts`: history clean-up before a provider converts it.

use std::collections::{HashMap, HashSet};

use super::{js_trim, now_ms, num, obj, s, str_at};
use crate::session::Value;

const NON_VISION_USER: &str = "(image omitted: model does not support images)";
const NON_VISION_TOOL: &str = "(tool image omitted: model does not support images)";
const ERROR_TOOL_IMAGE: &str = "(image attached after the tool results)";

pub struct ErrorImageSplit {
    pub content: Vec<Value>,
    pub caption: String,
    pub images: Vec<Value>,
}

fn kind(v: &Value) -> Option<&str> {
    str_at(v, "type")
}

fn blocks(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], |a| a.as_slice())
}

fn replace_images(content: &[Value], placeholder: &str) -> Vec<Value> {
    let mut result = Vec::new();
    let mut previous = false;
    for block in content {
        if kind(block) == Some("image") {
            if !previous {
                result.push(obj([("type", s("text")), ("text", s(placeholder))]));
            }
            previous = true;
            continue;
        }
        result.push(block.clone());
        previous = str_at(block, "text") == Some(placeholder);
    }
    result
}

/// Anthropic rejects images in error tool results: they follow all results of the turn instead.
pub fn split_error_tool_result_images(msg: &Value) -> Option<ErrorImageSplit> {
    if !msg.get("isError").is_some_and(Value::truthy) {
        return None;
    }
    let content = msg.get("content").map_or(&[][..], blocks);
    let images: Vec<Value> = content.iter().filter(|b| kind(b) == Some("image")).cloned().collect();
    if images.is_empty() {
        return None;
    }
    let caption = format!(
        "Images from the error result of tool call {} ({}):",
        str_at(msg, "toolCallId").unwrap_or("undefined"),
        str_at(msg, "toolName").unwrap_or("undefined")
    );
    Some(ErrorImageSplit { content: replace_images(content, ERROR_TOOL_IMAGE), caption, images })
}

fn downgrade_images(messages: Vec<Value>) -> Vec<Value> {
    messages
        .into_iter()
        .map(|mut msg| {
            match str_at(&msg, "role") {
                Some("user") if msg.get("content").and_then(Value::as_array).is_some() => {
                    let next = replace_images(blocks(msg.get("content").unwrap()), NON_VISION_USER);
                    msg.set("content", Value::Array(next));
                }
                Some("toolResult") => {
                    let next = replace_images(msg.get("content").map_or(&[][..], blocks), NON_VISION_TOOL);
                    msg.set("content", Value::Array(next));
                }
                _ => {}
            }
            msg
        })
        .collect()
}

pub struct TargetModel<'a> {
    pub provider: &'a str,
    pub api: &'a str,
    pub id: &'a str,
    pub vision: bool,
}

pub fn transform_messages(messages: &[Value], model: &TargetModel, normalize_id: &dyn Fn(&str) -> String) -> Vec<Value> {
    let mut normalized: Vec<Value> = messages
        .iter()
        .map(|m| {
            let mut m = m.clone();
            if matches!(m.get("content"), None | Some(Value::Null)) {
                m.set("content", Value::Array(Vec::new()));
            }
            m
        })
        .collect();
    if !model.vision {
        normalized = downgrade_images(normalized);
    }

    let mut id_map: HashMap<String, String> = HashMap::new();
    let transformed: Vec<Value> = normalized
        .into_iter()
        .map(|mut msg| match str_at(&msg, "role") {
            Some("toolResult") => {
                if let Some(new) = str_at(&msg, "toolCallId").and_then(|id| id_map.get(id)) {
                    let new = new.clone();
                    msg.set("toolCallId", s(new));
                }
                msg
            }
            Some("assistant") => {
                let same = str_at(&msg, "provider") == Some(model.provider)
                    && str_at(&msg, "api") == Some(model.api)
                    && str_at(&msg, "model") == Some(model.id);
                let mut out = Vec::new();
                for block in msg.get("content").map_or(&[][..], blocks) {
                    match kind(block) {
                        Some("thinking") => {
                            if !same {
                                continue;
                            }
                            let signed = block.get("redacted").is_some_and(Value::truthy) || block.get("thinkingSignature").is_some_and(Value::truthy);
                            let empty = block.get("thinking").and_then(Value::as_str).is_none_or(|t| js_trim(t).is_empty());
                            if signed || !empty {
                                out.push(block.clone());
                            }
                        }
                        Some("text") => out.push(if same {
                            block.clone()
                        } else {
                            obj([("type", s("text")), ("text", block.get("text").cloned().unwrap_or(Value::Null))])
                        }),
                        Some("toolCall") => {
                            let mut call = block.clone();
                            if !same {
                                if call.get("thoughtSignature").is_some_and(Value::truthy) {
                                    call.remove("thoughtSignature");
                                }
                                if let Some(id) = str_at(&call, "id") {
                                    let new = normalize_id(id);
                                    if new != id {
                                        id_map.insert(id.to_owned(), new.clone());
                                        call.set("id", s(new));
                                    }
                                }
                            }
                            out.push(call);
                        }
                        _ => out.push(block.clone()),
                    }
                }
                msg.set("content", Value::Array(out));
                msg
            }
            _ => msg,
        })
        .collect();

    let mut result = Vec::new();
    let mut pending: Vec<Value> = Vec::new();
    let mut answered: HashSet<String> = HashSet::new();
    let close = |result: &mut Vec<Value>, pending: &mut Vec<Value>, answered: &mut HashSet<String>| {
        if pending.is_empty() {
            return;
        }
        for call in pending.drain(..) {
            let id = str_at(&call, "id").unwrap_or_default();
            if !answered.contains(id) {
                result.push(obj([
                    ("role", s("toolResult")),
                    ("toolCallId", s(id)),
                    ("toolName", call.get("name").cloned().unwrap_or(Value::Null)),
                    ("content", Value::Array(vec![obj([("type", s("text")), ("text", s("No result provided"))])])),
                    ("isError", Value::Bool(true)),
                    ("timestamp", num(now_ms())),
                ]));
            }
        }
        answered.clear();
    };
    for msg in transformed {
        match str_at(&msg, "role") {
            Some("assistant") => {
                close(&mut result, &mut pending, &mut answered);
                if matches!(str_at(&msg, "stopReason"), Some("error" | "aborted")) {
                    continue;
                }
                let calls: Vec<Value> = msg.get("content").map_or(&[][..], blocks).iter().filter(|b| kind(b) == Some("toolCall")).cloned().collect();
                if !calls.is_empty() {
                    pending = calls;
                    answered.clear();
                }
                result.push(msg);
            }
            Some("toolResult") => {
                answered.insert(str_at(&msg, "toolCallId").unwrap_or_default().to_owned());
                result.push(msg);
            }
            Some("user") => {
                close(&mut result, &mut pending, &mut answered);
                result.push(msg);
            }
            _ => result.push(msg),
        }
    }
    close(&mut result, &mut pending, &mut answered);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(text: &str) -> Value {
        Value::parse(text).unwrap()
    }

    #[test]
    fn orphaned_calls_get_a_result_and_errored_turns_are_dropped() {
        let history = [
            msg(r#"{"role":"user","content":"a"}"#),
            msg(r#"{"role":"assistant","content":[{"type":"toolCall","id":"t1","name":"read","arguments":{}}],"stopReason":"toolUse","provider":"p","api":"x","model":"m"}"#),
            msg(r#"{"role":"user","content":"b"}"#),
            msg(r#"{"role":"assistant","content":[],"stopReason":"error","provider":"p","api":"x","model":"m"}"#),
        ];
        let model = TargetModel { provider: "p", api: "x", id: "m", vision: true };
        let out = transform_messages(&history, &model, &|id| id.to_owned());
        let roles: Vec<_> = out.iter().map(|m| str_at(m, "role").unwrap()).collect();
        assert_eq!(roles, ["user", "assistant", "toolResult", "user"]);
        assert_eq!(str_at(&out[2], "toolCallId"), Some("t1"));
    }
}
