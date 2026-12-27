use std::collections::HashMap;

use super::http::Failure;
use super::{Out, calculate_cost, js_text, text_or};
use crate::providers::anthropic::Event;
use crate::providers::jsonrepair::parse_tool_call_arguments;
use crate::providers::{now_ms, num, obj, or_zero, s, str_at};
use crate::session::Value;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Thinking,
    Text,
    Tool,
}

struct Slot {
    kind: Kind,
    index: usize,
    args: String,
}

pub(super) struct Responses {
    model: Value,
    request_tier: Option<String>,
    codex: bool,
    slots: HashMap<i64, Slot>,
    reasoning_blocks: HashMap<String, usize>,
    unfinished: Vec<usize>,
    saw_terminal: bool,
}

fn fail(message: impl Into<String>) -> Failure {
    Failure::plain(message)
}

fn partial_args(text: &str) -> Value {
    if text.is_empty() {
        return obj([]);
    }
    match parse_tool_call_arguments(text).0 {
        v @ Value::Object(_) => v,
        _ => obj([]),
    }
}

fn truthy_str(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str).filter(|t| !t.is_empty())
}

fn tier_multiplier(model: &Value, codex: bool, tier: Option<&str>) -> f64 {
    let expensive = if str_at(model, "id") == Some("gpt-5.5") { 2.5 } else { 2.0 };
    match tier {
        Some("flex") => 0.5,
        Some("priority") => expensive,
        Some("fast") if !codex => expensive,
        _ => 1.0,
    }
}

fn append_reasoning_removals(out: &mut Out, transformations: Option<&Value>) {
    let removals: Vec<Value> = transformations
        .and_then(Value::as_array)
        .map_or(&[][..], |a| a.as_slice())
        .iter()
        .filter(|t| str_at(t, "type") == Some("reasoning") && str_at(t, "action") == Some("removed") && str_at(t, "reason") != Some("turn_boundary"))
        .map(|t| Value::Object(["type", "id", "action", "reason"].iter().filter_map(|k| t.get(k).map(|v| ((*k).to_owned(), v.clone()))).collect()))
        .collect();
    if removals.is_empty() {
        return;
    }
    let diagnostic = obj([
        ("type", s("openai_input_transformations")),
        ("timestamp", num(now_ms())),
        ("details", obj([("transformations", Value::Array(removals))])),
    ]);
    let mut diagnostics = out.output.get("diagnostics").and_then(Value::as_array).cloned().unwrap_or_default();
    diagnostics.push(diagnostic);
    out.output.set("diagnostics", Value::Array(diagnostics));
}

impl Responses {
    pub fn new(model: &Value, request_tier: Option<String>, codex: bool) -> Responses {
        Responses { model: model.clone(), request_tier, codex, slots: HashMap::new(), reasoning_blocks: HashMap::new(), unfinished: Vec::new(), saw_terminal: false }
    }

    fn apply_phase(out: &mut Out, item: &Value) {
        if str_at(item, "type") == Some("message") && str_at(item, "phase") == Some("final_answer") {
            out.output.set("stopReason", s("stop"));
        }
    }

    fn slot(&self, output_index: i64, kind: Kind) -> Option<(usize, String)> {
        self.slots.get(&output_index).filter(|slot| slot.kind == kind).map(|slot| (slot.index, slot.args.clone()))
    }

    fn create_slot(&mut self, out: &mut Out, output_index: i64, item: &Value) -> Result<bool, Failure> {
        match str_at(item, "type") {
            Some("reasoning") => {
                let index = out.push_block(obj([("type", s("thinking")), ("thinking", s(""))]));
                self.slots.insert(output_index, Slot { kind: Kind::Thinking, index, args: String::new() });
                out.emit(Event::ThinkingStart { index });
            }
            Some("message") => {
                Self::apply_phase(out, item);
                let index = out.push_block(obj([("type", s("text")), ("text", s(""))]));
                self.slots.insert(output_index, Slot { kind: Kind::Text, index, args: String::new() });
                out.emit(Event::TextStart { index });
            }
            Some("function_call") => {
                let args = truthy_str(item.get("arguments")).unwrap_or("").to_owned();
                let mut block = obj([
                    ("type", s("toolCall")),
                    ("id", s(format!("{}|{}", js_text(item.get("call_id")), js_text(item.get("id"))))),
                    ("name", item.get("name").cloned().unwrap_or(Value::Null)),
                    ("arguments", partial_args(&args)),
                ]);
                if let Some(ns) = item.get("namespace") {
                    block.set("namespace", ns.clone());
                }
                let index = out.push_block(block);
                self.unfinished.push(index);
                self.slots.insert(output_index, Slot { kind: Kind::Tool, index, args });
                out.emit(Event::ToolCallStart { index });
            }
            Some("custom_tool_call") => return Err(fail("OpenAI custom (grammar) tool calls are not ported to the Rust OpenAI clients yet")),
            _ => return Ok(false),
        }
        Ok(true)
    }

    fn delta_text(&mut self, out: &mut Out, output_index: i64, kind: Kind, key: &str, delta: &str) {
        let Some((index, _)) = self.slot(output_index, kind) else { return };
        let block = out.block(index);
        let current = text_or(block.get(key)).to_owned();
        block.set(key, s(format!("{current}{delta}")));
        out.emit(if kind == Kind::Thinking { Event::ThinkingDelta { index, delta: delta.to_owned() } } else { Event::TextDelta { index, delta: delta.to_owned() } });
    }

    fn set_tool_args(&mut self, out: &mut Out, output_index: i64, text: String) {
        if let Some(slot) = self.slots.get_mut(&output_index) {
            slot.args = text;
            let args = partial_args(&slot.args);
            out.block(slot.index).set("arguments", args);
        }
    }

    pub fn process(&mut self, out: &mut Out, event: &Value) -> Result<(), Failure> {
        let output_index = event.get("output_index").and_then(Value::as_f64).map_or(-1, |n| n as i64);
        match str_at(event, "type") {
            Some("response.created") => {
                if let Some(id) = event.get("response").and_then(|r| r.get("id")) {
                    out.output.set("responseId", id.clone());
                }
            }
            Some("response.output_item.added") => {
                if let Some(item) = event.get("item") {
                    self.create_slot(out, output_index, item)?;
                }
            }
            Some("response.reasoning_summary_text.delta" | "response.reasoning_text.delta") => {
                self.delta_text(out, output_index, Kind::Thinking, "thinking", &js_text(event.get("delta")));
            }
            Some("response.reasoning_summary_part.done") => self.delta_text(out, output_index, Kind::Thinking, "thinking", "\n\n"),
            Some("response.output_text.delta" | "response.refusal.delta") => {
                self.delta_text(out, output_index, Kind::Text, "text", &js_text(event.get("delta")));
            }
            Some("response.function_call_arguments.delta") => {
                if let (Some((index, args)), Some(delta)) = (self.slot(output_index, Kind::Tool), event.get("delta").and_then(Value::as_str)) {
                    self.set_tool_args(out, output_index, format!("{args}{delta}"));
                    out.emit(Event::ToolCallDelta { index, delta: delta.to_owned() });
                }
            }
            Some("response.function_call_arguments.done") => {
                if let (Some((index, args)), Some(text)) = (self.slot(output_index, Kind::Tool), event.get("arguments").and_then(Value::as_str)) {
                    let delta = text.strip_prefix(args.as_str()).map(str::to_owned);
                    self.set_tool_args(out, output_index, text.to_owned());
                    if let Some(delta) = delta.filter(|d| !d.is_empty()) {
                        out.emit(Event::ToolCallDelta { index, delta });
                    }
                }
            }
            Some("response.output_item.done") => self.item_done(out, output_index, event)?,
            Some("response.completed" | "response.incomplete") => self.finalize(out, event.get("response"))?,
            Some("error") => {
                return Err(fail(format!("Error Code {}: {}", js_text(event.get("code")), js_text(event.get("message")))));
            }
            Some("response.failed") => {
                self.saw_terminal = true;
                let response = event.get("response");
                if let Some(status) = response.and_then(|r| r.get("status")).filter(|v| **v != Value::Null) {
                    out.output.set("rawStopReason", status.clone());
                }
                let error = response.and_then(|r| r.get("error")).filter(|e| e.truthy());
                let details = response.and_then(|r| r.get("incomplete_details")).filter(|d| d.truthy());
                let message = match (error, details.and_then(|d| truthy_str(d.get("reason")))) {
                    (Some(e), _) => {
                        let code = truthy_str(e.get("code")).unwrap_or("unknown");
                        let message = truthy_str(e.get("message")).unwrap_or("no message");
                        format!("{code}: {message}")
                    }
                    (None, Some(reason)) => format!("incomplete: {reason}"),
                    (None, None) => "Unknown error (no error details in response)".to_owned(),
                };
                return Err(fail(message));
            }
            _ => {}
        }
        Ok(())
    }

    fn item_done(&mut self, out: &mut Out, output_index: i64, event: &Value) -> Result<(), Failure> {
        let Some(item) = event.get("item") else { return Ok(()) };
        Self::apply_phase(out, item);
        if !self.slots.contains_key(&output_index) {
            self.create_slot(out, output_index, item)?;
        }
        let kind = str_at(item, "type");
        if kind == Some("reasoning")
            && let Some((index, _)) = self.slot(output_index, Kind::Thinking)
        {
            let join = |key: &str| {
                item.get(key)
                    .and_then(Value::as_array)
                    .map(|parts| parts.iter().map(|p| js_text(p.get("text"))).collect::<Vec<_>>().join("\n\n"))
                    .unwrap_or_default()
            };
            let (summary, content) = (join("summary"), join("content"));
            let block = out.block(index);
            let thinking = if !summary.is_empty() {
                summary
            } else if !content.is_empty() {
                content
            } else {
                text_or(block.get("thinking")).to_owned()
            };
            block.set("thinking", s(thinking.as_str()));
            block.set("thinkingSignature", s(item.to_js_string()));
            if let Some(id) = str_at(item, "id") {
                self.reasoning_blocks.insert(id.to_owned(), index);
            }
            out.emit(Event::ThinkingEnd { index, content: thinking });
            self.slots.remove(&output_index);
        } else if kind == Some("message")
            && let Some((index, _)) = self.slot(output_index, Kind::Text)
        {
            let text: String = item
                .get("content")
                .and_then(Value::as_array)
                .map(|parts| parts.iter().map(|c| if str_at(c, "type") == Some("output_text") { js_text(c.get("text")) } else { js_text(c.get("refusal")) }).collect())
                .unwrap_or_default();
            let mut payload = obj([("v", num(1.0))]);
            if let Some(id) = item.get("id") {
                payload.set("id", id.clone());
            }
            if let Some(phase) = truthy_str(item.get("phase")) {
                payload.set("phase", s(phase));
            }
            let block = out.block(index);
            block.set("text", s(text.as_str()));
            block.set("textSignature", s(payload.to_js_string()));
            out.emit(Event::TextEnd { index, content: text });
            self.slots.remove(&output_index);
        } else if kind == Some("function_call")
            && let Some((index, args)) = self.slot(output_index, Kind::Tool)
        {
            let args = truthy_str(item.get("arguments")).map_or(args, str::to_owned);
            let (parsed, error) = parse_tool_call_arguments(&args);
            let block = out.block(index);
            block.set("arguments", parsed);
            if let Some(e) = error {
                block.set("argumentsError", s(e));
            }
            if let Some(ns) = item.get("namespace") {
                block.set("namespace", ns.clone());
            }
            let tool_call = block.clone();
            self.unfinished.retain(|i| *i != index);
            out.emit(Event::ToolCallEnd { index, tool_call });
            self.slots.remove(&output_index);
        }
        Ok(())
    }

    fn finalize(&mut self, out: &mut Out, response: Option<&Value>) -> Result<(), Failure> {
        self.saw_terminal = true;
        let response = response.filter(|r| r.truthy());
        self.backfill_reasoning(out, response);
        append_reasoning_removals(out, response.and_then(|r| r.get("input_transformations")));
        if let Some(id) = response.and_then(|r| r.get("id")).filter(|v| v.truthy()) {
            out.output.set("responseId", id.clone());
        }
        if let Some(usage) = response.and_then(|r| r.get("usage")).filter(|u| u.truthy()) {
            let details = usage.get("input_tokens_details");
            let cached = or_zero(details.and_then(|d| d.get("cached_tokens")));
            let cache_write = or_zero(details.and_then(|d| d.get("cache_write_tokens")));
            let input = (or_zero(usage.get("input_tokens")) - cached - cache_write).max(0.0);
            out.output.set(
                "usage",
                obj([
                    ("input", num(input)),
                    ("output", num(or_zero(usage.get("output_tokens")))),
                    ("cacheRead", num(cached)),
                    ("cacheWrite", num(cache_write)),
                    ("reasoning", num(or_zero(usage.get("output_tokens_details").and_then(|d| d.get("reasoning_tokens"))))),
                    ("totalTokens", num(or_zero(usage.get("total_tokens")))),
                    ("cost", obj([("input", num(0.0)), ("output", num(0.0)), ("cacheRead", num(0.0)), ("cacheWrite", num(0.0)), ("total", num(0.0))])),
                ]),
            );
        }
        if let Some(usage) = out.output.get_mut("usage") {
            calculate_cost(&self.model, usage);
        }
        let response_tier = response.and_then(|r| r.get("service_tier")).and_then(Value::as_str);
        let tier = if self.codex {
            match (response_tier, self.request_tier.as_deref()) {
                (Some("default"), Some(req @ ("flex" | "priority"))) => Some(req),
                (resp, req) => resp.or(req),
            }
        } else {
            response_tier.or(self.request_tier.as_deref())
        };
        let multiplier = tier_multiplier(&self.model, self.codex, tier);
        if multiplier != 1.0
            && let Some(cost) = out.output.get_mut("usage").and_then(|u| u.get_mut("cost"))
        {
            let mut total = 0.0;
            for key in ["input", "output", "cacheRead", "cacheWrite"] {
                let scaled = cost.get(key).and_then(Value::as_f64).unwrap_or(0.0) * multiplier;
                cost.set(key, num(scaled));
                total += scaled;
            }
            cost.set("total", num(total));
        }
        let status = response.and_then(|r| r.get("status")).and_then(Value::as_str);
        let reason = response.and_then(|r| r.get("incomplete_details")).and_then(|d| d.get("reason")).and_then(Value::as_str);
        if let Some(status) = status {
            out.output.set("rawStopReason", s(reason.map_or_else(|| status.to_owned(), |r| format!("{status}.{r}"))));
        }
        let (stop, error) = match status {
            None | Some("completed" | "in_progress" | "queued") => ("stop", None),
            Some("incomplete") => match reason {
                Some("max_output_tokens") => ("length", None),
                Some(r) => ("error", Some(format!("Response incomplete: {r}"))),
                None => ("error", Some("Response incomplete without a provider reason".to_owned())),
            },
            Some("failed" | "cancelled") => ("error", None),
            Some(other) => return Err(fail(format!("Unhandled stop reason: {other}"))),
        };
        out.output.set("stopReason", s(stop));
        match error {
            Some(e) => out.output.set("errorMessage", s(e)),
            None => out.output.remove("errorMessage"),
        }
        let has_tool = out.content().iter().any(|b| str_at(b, "type") == Some("toolCall"));
        if has_tool && stop == "stop" {
            out.output.set("stopReason", s("toolUse"));
        }
        Ok(())
    }

    fn backfill_reasoning(&self, out: &mut Out, response: Option<&Value>) {
        for item in response.and_then(|r| r.get("output")).and_then(Value::as_array).map_or(&[][..], |a| a.as_slice()) {
            let Some(encrypted) = item.get("encrypted_content").filter(|e| e.truthy()) else { continue };
            if str_at(item, "type") != Some("reasoning") {
                continue;
            }
            let Some(index) = str_at(item, "id").and_then(|id| self.reasoning_blocks.get(id)) else { continue };
            let block = out.block(*index);
            let Some(signature) = truthy_str(block.get("thinkingSignature")).and_then(|t| Value::parse(t).ok()) else { continue };
            if signature.get("encrypted_content").is_some_and(Value::truthy) {
                continue;
            }
            let mut stored = signature;
            stored.set("encrypted_content", encrypted.clone());
            block.set("thinkingSignature", s(stored.to_js_string()));
        }
    }

    pub fn finish(&self, out: &Out) -> Result<(), Failure> {
        if !self.saw_terminal {
            return Err(fail("OpenAI Responses stream ended before a terminal response event"));
        }
        if out.stop_reason() == "toolUse"
            && let Some(index) = self.unfinished.first()
        {
            let block = out.output.get("content").and_then(Value::as_array).and_then(|c| c.get(*index));
            return Err(fail(format!(
                "OpenAI Responses stream completed with an unfinished tool call: {} ({})",
                js_text(block.and_then(|b| b.get("name"))),
                js_text(block.and_then(|b| b.get("id")))
            )));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn withheld_reasoning_is_recorded_except_at_turn_boundaries() {
        let model = Value::parse(r#"{"id":"gpt-6.2","provider":"openai","api":"openai-responses"}"#).unwrap();
        let mut out = Out::new(&model, tokio::sync::mpsc::unbounded_channel().0);
        append_reasoning_removals(&mut out, Some(&Value::parse(r#"[null,{"type":"reasoning","id":"rs_1","action":"removed","reason":"turn_boundary"}]"#).unwrap()));
        assert!(out.output.get("diagnostics").is_none());
        append_reasoning_removals(&mut out, Some(&Value::parse(r#"[{"reason":"prefix_mismatch","action":"removed","id":"rs_2","type":"reasoning","x":1}]"#).unwrap()));
        let diagnostic = &out.output.get("diagnostics").and_then(Value::as_array).unwrap()[0];
        assert_eq!(str_at(diagnostic, "type"), Some("openai_input_transformations"));
        assert_eq!(
            diagnostic.get("details").unwrap().to_js_string(),
            r#"{"transformations":[{"type":"reasoning","id":"rs_2","action":"removed","reason":"prefix_mismatch"}]}"#
        );
    }
}
