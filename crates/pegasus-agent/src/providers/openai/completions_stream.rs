use std::collections::HashMap;

use super::completions_reasoning::{REASONING_FIELDS, append_detail, parse_detail};
use super::http::Failure;
use super::{Out, calculate_cost, js_text};
use crate::providers::anthropic::Event;
use crate::providers::jsonrepair::parse_tool_call_arguments;
use crate::providers::{num, obj, or_zero, s, str_at};
use crate::session::Value;

pub(super) struct Completions {
    model: Value,
    pub supports_finish_reason: bool,
    text: Option<usize>,
    thinking: Option<usize>,
    by_index: HashMap<i64, usize>,
    by_id: HashMap<String, usize>,
    args: HashMap<usize, String>,
    details: Option<Vec<Value>>,
    reasoning_field: Option<&'static str>,
    opaque: Option<String>,
    has_finish_reason: bool,
}

fn present(v: Option<&Value>) -> Option<&Value> {
    v.filter(|v| **v != Value::Null)
}

fn nested<'a>(v: &'a Value, a: &str, b: &str) -> Option<&'a Value> {
    v.get(a).and_then(|x| x.get(b))
}

fn first_present(candidates: [Option<&Value>; 3]) -> f64 {
    candidates.into_iter().flatten().find(|v| **v != Value::Null).and_then(Value::as_f64).unwrap_or(0.0)
}

fn parse_usage(raw: &Value, model: &Value) -> Value {
    let prompt = or_zero(raw.get("prompt_tokens"));
    let cache_read = first_present([nested(raw, "prompt_tokens_details", "cached_tokens"), raw.get("prompt_cache_hit_tokens"), raw.get("cached_tokens")]);
    let cache_write = or_zero(nested(raw, "prompt_tokens_details", "cache_write_tokens"));
    let input = (prompt - cache_read - cache_write).max(0.0);
    let output = or_zero(raw.get("completion_tokens"));
    let reasoning = or_zero(nested(raw, "completion_tokens_details", "reasoning_tokens"));
    let mut usage = obj([
        ("input", num(input)),
        ("output", num(output)),
        ("cacheRead", num(cache_read)),
        ("cacheWrite", num(cache_write)),
        ("reasoning", num(if reasoning == 0.0 { or_zero(raw.get("reasoning_tokens")) } else { reasoning })),
        ("totalTokens", num(input + output + cache_read + cache_write)),
        ("cost", obj([("input", num(0.0)), ("output", num(0.0)), ("cacheRead", num(0.0)), ("cacheWrite", num(0.0)), ("total", num(0.0))])),
    ]);
    calculate_cost(model, &mut usage);
    usage
}

fn map_stop(reason: &Value) -> (&'static str, Option<String>) {
    match reason.as_str() {
        Some("stop" | "end") => ("stop", None),
        Some("length") => ("length", None),
        Some("function_call" | "tool_calls") => ("toolUse", None),
        _ => ("error", Some(format!("Provider finish_reason: {}", js_text(Some(reason))))),
    }
}

impl Completions {
    pub fn new(model: &Value) -> Completions {
        Completions { model: model.clone(), supports_finish_reason: true, text: None, thinking: None, by_index: HashMap::new(), by_id: HashMap::new(), args: HashMap::new(), details: None, reasoning_field: None, opaque: None, has_finish_reason: false }
    }

    pub fn apply_details(&self, out: &mut Out) {
        let signature = match (&self.details, &self.opaque) {
            (Some(details), _) => Value::Array(details.clone()).to_js_string(),
            (None, Some(opaque)) => {
                let mut signature = obj([]);
                if let Some(field) = self.reasoning_field {
                    signature.set("field", s(field));
                }
                signature.set("reasoning_opaque", s(opaque.as_str()));
                signature.to_js_string()
            }
            (None, None) => return,
        };
        for block in out.content().iter_mut().filter(|b| str_at(b, "type") == Some("thinking")) {
            block.set("thinkingSignature", s(signature.as_str()));
        }
    }

    fn ensure_text(&mut self, out: &mut Out) -> usize {
        if let Some(i) = self.text {
            return i;
        }
        let i = out.push_block(obj([("type", s("text")), ("text", s(""))]));
        self.text = Some(i);
        out.emit(Event::TextStart { index: i });
        i
    }

    fn ensure_thinking(&mut self, out: &mut Out, signature: &str) -> usize {
        if let Some(i) = self.thinking {
            return i;
        }
        let i = out.push_block(obj([("type", s("thinking")), ("thinking", s("")), ("thinkingSignature", s(signature))]));
        self.thinking = Some(i);
        out.emit(Event::ThinkingStart { index: i });
        i
    }

    fn tool_call(&mut self, out: &mut Out, call: &Value) -> Result<(), Failure> {
        let function = present(call.get("function"));
        let custom = present(call.get("custom"));
        if custom.is_some() && function.is_none() {
            return Err(Failure::plain("OpenAI custom (grammar) tool calls are not ported to the Rust OpenAI clients yet"));
        }
        let stream_index = call.get("index").and_then(Value::as_f64).map(|n| n as i64);
        let name = function.and_then(|f| present(f.get("name"))).or_else(|| custom.and_then(|c| present(c.get("name")))).and_then(Value::as_str).unwrap_or("");
        let id = call.get("id").and_then(Value::as_str).filter(|i| !i.is_empty());
        let found = stream_index.and_then(|i| self.by_index.get(&i).copied()).or_else(|| id.and_then(|i| self.by_id.get(i).copied()));
        let index = match found {
            Some(i) => i,
            None => {
                let block = obj([("type", s("toolCall")), ("id", s(id.unwrap_or(""))), ("name", s(name)), ("arguments", obj([]))]);
                let i = out.push_block(block);
                self.args.insert(i, String::new());
                out.emit(Event::ToolCallStart { index: i });
                i
            }
        };
        if let Some(si) = stream_index {
            self.by_index.entry(si).or_insert(index);
        }
        if let Some(id) = id {
            self.by_id.insert(id.to_owned(), index);
        }
        let block = out.block(index);
        if !block.get("name").is_some_and(Value::truthy) && !name.is_empty() {
            block.set("name", s(name));
        }
        if !block.get("id").is_some_and(Value::truthy) && let Some(id) = id {
            block.set("id", s(id));
        }
        let mut delta = String::new();
        if let Some(args) = function.and_then(|f| f.get("arguments")).and_then(Value::as_str).filter(|a| !a.is_empty()) {
            delta = args.to_owned();
            let text = self.args.entry(index).or_default();
            text.push_str(args);
            let partial = match parse_tool_call_arguments(text).0 {
                v @ Value::Object(_) => v,
                _ => obj([]),
            };
            out.block(index).set("arguments", partial);
        }
        out.emit(Event::ToolCallDelta { index, delta });
        Ok(())
    }

    fn delta(&mut self, out: &mut Out, delta: &Value) -> Result<(), Failure> {
        let field = REASONING_FIELDS.into_iter().find(|f| delta.get(f).and_then(Value::as_str).is_some_and(|v| !v.is_empty()));
        if let Some(field) = field {
            let text = delta.get(field).and_then(Value::as_str).unwrap_or("").to_owned();
            let opencode = str_at(&self.model, "provider") == Some("opencode-go") && field == "reasoning";
            let signature = if opencode { "reasoning_content" } else { field };
            self.reasoning_field = Some(signature);
            let index = self.ensure_thinking(out, signature);
            let block = out.block(index);
            let joined = format!("{}{text}", js_text(block.get("thinking")));
            block.set("thinking", s(joined));
            out.emit(Event::ThinkingDelta { index, delta: text });
        }
        if let Some(opaque) = delta.get("reasoning_opaque").and_then(Value::as_str).filter(|o| !o.is_empty()) {
            self.ensure_thinking(out, "");
            self.opaque = Some(opaque.to_owned());
        }
        if let Some(details) = delta.get("reasoning_details").and_then(Value::as_array) {
            for detail in details.iter().filter_map(parse_detail) {
                self.ensure_thinking(out, "");
                append_detail(self.details.get_or_insert_with(Vec::new), detail);
            }
        }
        if let Some(content) = delta.get("content").and_then(Value::as_str).filter(|c| !c.is_empty()) {
            let index = self.ensure_text(out);
            let block = out.block(index);
            let joined = format!("{}{content}", js_text(block.get("text")));
            block.set("text", s(joined));
            out.emit(Event::TextDelta { index, delta: content.to_owned() });
        }
        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                self.tool_call(out, call)?;
            }
        }
        Ok(())
    }

    pub fn process(&mut self, out: &mut Out, chunk: &Value) -> Result<(), Failure> {
        if !matches!(chunk, Value::Object(_) | Value::Array(_)) {
            return Ok(());
        }
        if !out.output.get("responseId").is_some_and(Value::truthy) && let Some(id) = chunk.get("id").filter(|i| i.truthy()) {
            out.output.set("responseId", id.clone());
        }
        let model_id = str_at(&self.model, "id").unwrap_or("");
        if let Some(m) = str_at(chunk, "model").filter(|m| !m.is_empty() && *m != model_id)
            && !out.output.get("responseModel").is_some_and(Value::truthy)
        {
            out.output.set("responseModel", s(m));
        }
        let chunk_usage = chunk.get("usage").filter(|u| u.truthy());
        if let Some(usage) = chunk_usage {
            out.output.set("usage", parse_usage(usage, &self.model));
        }
        let Some(choice) = chunk.get("choices").and_then(Value::as_array).and_then(|c| c.first()).filter(|c| c.truthy()) else { return Ok(()) };
        if chunk_usage.is_none() && let Some(usage) = choice.get("usage").filter(|u| u.truthy()) {
            out.output.set("usage", parse_usage(usage, &self.model));
        }
        if let Some(reason) = choice.get("finish_reason").filter(|r| r.truthy()) {
            out.output.set("rawStopReason", reason.clone());
            let (stop, error) = map_stop(reason);
            out.output.set("stopReason", s(stop));
            if let Some(e) = error {
                out.output.set("errorMessage", s(e));
            }
            self.has_finish_reason = true;
        }
        if let Some(delta) = choice.get("delta").filter(|d| d.truthy()) {
            self.delta(out, delta)?;
        }
        Ok(())
    }

    pub fn finish(&mut self, out: &mut Out, aborted: bool) -> Result<(), Failure> {
        for index in 0..out.content().len() {
            let block = out.block(index).clone();
            match str_at(&block, "type") {
                Some("text") => out.emit(Event::TextEnd { index, content: js_text(block.get("text")) }),
                Some("thinking") => out.emit(Event::ThinkingEnd { index, content: js_text(block.get("thinking")) }),
                Some("toolCall") => {
                    let text = self.args.remove(&index).unwrap_or_default();
                    let (parsed, error) = parse_tool_call_arguments(&text);
                    let block = out.block(index);
                    block.set("arguments", parsed);
                    if let Some(e) = error {
                        block.set("argumentsError", s(e));
                    }
                    let tool_call = block.clone();
                    out.emit(Event::ToolCallEnd { index, tool_call });
                }
                _ => {}
            }
        }
        if aborted || out.stop_reason() == "aborted" {
            return Err(Failure::plain(super::http::ABORTED));
        }
        if !self.has_finish_reason && !self.supports_finish_reason {
            let has_tool = out.content().iter().any(|b| str_at(b, "type") == Some("toolCall"));
            out.output.set("stopReason", s(if has_tool { "toolUse" } else { "stop" }));
        }
        if out.stop_reason() == "error" {
            let message = str_at(&out.output, "errorMessage").filter(|m| !m.is_empty()).unwrap_or("Provider returned an error stop reason").to_owned();
            return Err(Failure::plain(message));
        }
        if (self.supports_finish_reason && !self.has_finish_reason) || out.stop_reason() == "pending" {
            return Err(Failure::plain("Stream ended without finish_reason"));
        }
        Ok(())
    }
}
