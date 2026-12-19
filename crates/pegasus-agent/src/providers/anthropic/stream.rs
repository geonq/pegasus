//! Port of the `stream` event loop in pi-ai 1.5.2 `anthropic-messages.ts`: Anthropic SSE events in,
//! assistant-message events out. Partial messages are not emitted; the final message rides on `Done`/`Error`.

use std::collections::HashMap;

use super::request::from_claude_code_name;
use crate::providers::jsonrepair::{parse_json_with_repair, parse_tool_call_arguments};
use crate::providers::{num, now_ms, obj, s, str_at};
use crate::session::Value;

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Start,
    TextStart { index: usize },
    TextDelta { index: usize, delta: String },
    TextEnd { index: usize, content: String },
    ThinkingStart { index: usize },
    ThinkingDelta { index: usize, delta: String },
    ThinkingEnd { index: usize, content: String },
    ToolCallStart { index: usize },
    ToolCallDelta { index: usize, delta: String },
    ToolCallEnd { index: usize, tool_call: Value },
    Done { reason: String, message: Value },
    Error { reason: String, error: Value },
}

impl Event {
    /// The shape of the pi-ai `AssistantMessageEvent` without `partial`.
    pub fn to_json(&self) -> Value {
        let idx = |i: &usize| num(*i as f64);
        match self {
            Event::Start => obj([("type", s("start"))]),
            Event::TextStart { index } => obj([("type", s("text_start")), ("contentIndex", idx(index))]),
            Event::TextDelta { index, delta } => obj([("type", s("text_delta")), ("contentIndex", idx(index)), ("delta", s(delta.as_str()))]),
            Event::TextEnd { index, content } => obj([("type", s("text_end")), ("contentIndex", idx(index)), ("content", s(content.as_str()))]),
            Event::ThinkingStart { index } => obj([("type", s("thinking_start")), ("contentIndex", idx(index))]),
            Event::ThinkingDelta { index, delta } => obj([("type", s("thinking_delta")), ("contentIndex", idx(index)), ("delta", s(delta.as_str()))]),
            Event::ThinkingEnd { index, content } => obj([("type", s("thinking_end")), ("contentIndex", idx(index)), ("content", s(content.as_str()))]),
            Event::ToolCallStart { index } => obj([("type", s("toolcall_start")), ("contentIndex", idx(index))]),
            Event::ToolCallDelta { index, delta } => obj([("type", s("toolcall_delta")), ("contentIndex", idx(index)), ("delta", s(delta.as_str()))]),
            Event::ToolCallEnd { index, tool_call } => obj([("type", s("toolcall_end")), ("contentIndex", idx(index)), ("toolCall", tool_call.clone())]),
            Event::Done { reason, message } => obj([("type", s("done")), ("reason", s(reason.as_str())), ("message", message.clone())]),
            Event::Error { reason, error } => obj([("type", s("error")), ("reason", s(reason.as_str())), ("error", error.clone())]),
        }
    }
}

struct Open {
    content_index: usize,
    arguments: Option<String>,
}

pub struct Accumulator {
    pub output: Value,
    model: Value,
    cost_rates: Value,
    tools: Vec<Value>,
    is_oauth: bool,
    open: HashMap<i64, Open>,
    transformations: Option<Vec<Value>>,
}

pub fn new_output(model: &Value) -> Value {
    let zero = || num(0.0);
    obj([
        ("role", s("assistant")),
        ("content", Value::Array(Vec::new())),
        ("api", model.get("api").cloned().unwrap_or(Value::Null)),
        ("provider", model.get("provider").cloned().unwrap_or(Value::Null)),
        ("model", model.get("id").cloned().unwrap_or(Value::Null)),
        (
            "usage",
            obj([
                ("input", zero()),
                ("output", zero()),
                ("cacheRead", zero()),
                ("cacheWrite", zero()),
                ("totalTokens", zero()),
                ("cost", obj([("input", zero()), ("output", zero()), ("cacheRead", zero()), ("cacheWrite", zero()), ("total", zero())])),
            ]),
        ),
        ("stopReason", s("pending")),
        ("timestamp", num(now_ms())),
    ])
}

fn or_zero(v: Option<&Value>) -> f64 {
    v.and_then(Value::as_f64).filter(|n| *n != 0.0 && !n.is_nan()).unwrap_or(0.0)
}

fn present(v: Option<&Value>) -> Option<f64> {
    v.filter(|v| !matches!(v, Value::Null)).and_then(Value::as_f64)
}

fn pad(sse_event: &str) -> String {
    sse_event.to_owned()
}

impl Accumulator {
    pub fn new(model: &Value, tools: &[Value], is_oauth: bool) -> Accumulator {
        Accumulator {
            output: new_output(model),
            model: model.clone(),
            cost_rates: model.get("cost").cloned().unwrap_or(Value::Null),
            tools: tools.to_vec(),
            is_oauth,
            open: HashMap::new(),
            transformations: None,
        }
    }

    fn usage(&self, key: &str) -> f64 {
        self.output.get("usage").and_then(|u| u.get(key)).and_then(Value::as_f64).unwrap_or(0.0)
    }

    fn set_usage(&mut self, key: &str, value: f64) {
        if let Some(u) = self.output.get_mut("usage") {
            u.set(key, num(value));
        }
    }

    fn usage_total(&mut self) {
        let total = self.usage("input") + self.usage("output") + self.usage("cacheRead") + self.usage("cacheWrite");
        self.set_usage("totalTokens", total);
    }

    /// pi-ai `calculateCost`, same operation order so the floats match bit for bit.
    fn calculate_cost(&mut self) {
        let input_tokens = self.usage("input") + self.usage("cacheRead") + self.usage("cacheWrite");
        let mut rates = self.cost_rates.clone();
        let mut matched = -1.0;
        if let Some(tiers) = self.cost_rates.get("tiers").and_then(Value::as_array) {
            for tier in tiers {
                let above = tier.get("inputTokensAbove").and_then(Value::as_f64).unwrap_or(f64::NAN);
                if input_tokens > above && above > matched {
                    rates = tier.clone();
                    matched = above;
                }
            }
        }
        let rate = |k: &str| rates.get(k).and_then(Value::as_f64).unwrap_or(f64::NAN);
        let long_write = self.output.get("usage").and_then(|u| u.get("cacheWrite1h")).and_then(Value::as_f64).unwrap_or(0.0);
        let short_write = self.usage("cacheWrite") - long_write;
        let input = (rate("input") / 1_000_000.0) * self.usage("input");
        let output = (rate("output") / 1_000_000.0) * self.usage("output");
        let cache_read = (rate("cacheRead") / 1_000_000.0) * self.usage("cacheRead");
        let cache_write = (rate("cacheWrite") * short_write + rate("input") * 2.0 * long_write) / 1_000_000.0;
        let total = input + output + cache_read + cache_write;
        if let Some(cost) = self.output.get_mut("usage").and_then(|u| u.get_mut("cost")) {
            for (k, v) in [("input", input), ("output", output), ("cacheRead", cache_read), ("cacheWrite", cache_write), ("total", total)] {
                cost.set(k, num(v));
            }
            cost.set("totalFromProvider", Value::Bool(false));
        }
    }

    fn content(&mut self) -> &mut Vec<Value> {
        match self.output.get_mut("content") {
            Some(Value::Array(items)) => items,
            _ => unreachable!("output.content is created as an array"),
        }
    }

    fn push_block(&mut self, block: Value, arguments: Option<String>, anthropic_index: i64) -> usize {
        self.content().push(block);
        let content_index = self.content().len() - 1;
        self.open.insert(anthropic_index, Open { content_index, arguments });
        content_index
    }

    /// The `message_start` usage; a missing `usage` object counts as zeros.
    fn on_message_start(&mut self, ev: &Value) {
        let message = ev.get("message");
        if let Some(id) = message.and_then(|m| m.get("id")) {
            self.output.set("responseId", id.clone());
        }
        if let Some(Value::Array(t)) = message.and_then(|m| m.get("input_transformations")) {
            self.transformations = Some(t.clone());
        }
        let response_model = message.and_then(|m| str_at(m, "model")).map(str::to_owned);
        let model_id = str_at(&self.model, "id").unwrap_or("").to_owned();
        let mut fallback_cost = None;
        if let Some(rm) = response_model.as_deref().filter(|m| *m != model_id) {
            self.output.set("responseModel", s(rm));
            let provider = str_at(&self.model, "provider").unwrap_or("").to_owned();
            fallback_cost = self
                .model
                .get("compat")
                .and_then(|c| c.get("allowedFallbackModels"))
                .and_then(Value::as_array)
                .and_then(|list| list.iter().find(|f| str_at(f, "provider") == Some(provider.as_str()) && str_at(f, "model") == Some(rm)))
                .and_then(|f| f.get("cost"))
                .cloned();
        }
        self.cost_rates = fallback_cost.unwrap_or_else(|| self.model.get("cost").cloned().unwrap_or(Value::Null));
        let usage = message.and_then(|m| m.get("usage"));
        let field = |k: &str| or_zero(usage.and_then(|u| u.get(k)));
        self.set_usage("input", field("input_tokens"));
        self.set_usage("output", field("output_tokens"));
        self.set_usage("cacheRead", field("cache_read_input_tokens"));
        self.set_usage("cacheWrite", field("cache_creation_input_tokens"));
        let one_hour = or_zero(usage.and_then(|u| u.get("cache_creation")).and_then(|c| c.get("ephemeral_1h_input_tokens")));
        self.set_usage("cacheWrite1h", one_hour);
        self.usage_total();
        self.calculate_cost();
    }

    fn on_message_delta(&mut self, ev: &Value) -> Result<(), String> {
        if let Some(Value::Array(t)) = ev.get("input_transformations") {
            self.transformations = Some(t.clone());
        }
        let stop = ev.get("delta").and_then(|d| d.get("stop_reason")).filter(|v| v.truthy());
        if let Some(stop) = stop.and_then(Value::as_str) {
            self.output.set("rawStopReason", s(stop));
            let explanation = ev.get("delta").and_then(|d| d.get("stop_details")).and_then(|d| str_at(d, "explanation")).filter(|e| !e.is_empty());
            let (reason, error) = match stop {
                "end_turn" | "pause_turn" | "stop_sequence" => ("stop", None),
                "max_tokens" => ("length", None),
                "tool_use" => ("toolUse", None),
                "refusal" => ("error", Some(explanation.unwrap_or("The model refused to complete the request").to_owned())),
                "sensitive" => ("error", Some("Provider stopped with: sensitive".to_owned())),
                other => return Err(format!("Unhandled stop reason: {other}")),
            };
            self.output.set("stopReason", s(reason));
            if let Some(e) = error {
                self.output.set("errorMessage", s(e));
            }
        }
        if let Some(usage) = ev.get("usage").filter(|u| !matches!(u, Value::Null)) {
            for (src, dst) in [("input_tokens", "input"), ("output_tokens", "output"), ("cache_read_input_tokens", "cacheRead"), ("cache_creation_input_tokens", "cacheWrite")] {
                if let Some(n) = present(usage.get(src)) {
                    self.set_usage(dst, n);
                }
            }
            if let Some(n) = present(usage.get("cache_creation").and_then(|c| c.get("ephemeral_1h_input_tokens"))) {
                self.set_usage("cacheWrite1h", n);
            }
            if let Some(n) = present(usage.get("output_tokens_details").and_then(|d| d.get("thinking_tokens"))) {
                self.set_usage("reasoning", n);
            }
        }
        self.usage_total();
        self.calculate_cost();
        Ok(())
    }

    fn block(&mut self, anthropic_index: i64) -> Option<(usize, &mut Value)> {
        let content_index = self.open.get(&anthropic_index)?.content_index;
        self.content().get_mut(content_index).map(|b| (content_index, b))
    }

    fn append_str(block: &mut Value, key: &str, extra: &str) -> Option<()> {
        let current = block.get(key).and_then(Value::as_str).unwrap_or("");
        let next = format!("{current}{extra}");
        block.set(key, s(next));
        Some(())
    }

    fn on_block_start(&mut self, ev: &Value, out: &mut Vec<Event>) -> Result<(), String> {
        let index = ev.get("index").and_then(Value::as_f64).unwrap_or(0.0) as i64;
        let Some(cb) = ev.get("content_block") else { return Ok(()) };
        let text_or_empty = |k: &str| s(str_at(cb, k).unwrap_or(""));
        match str_at(cb, "type") {
            Some("fallback") => {
                if !self.content().is_empty() {
                    return Err("Anthropic performed an unsupported mid-output model fallback".into());
                }
            }
            Some("text") => {
                let i = self.push_block(obj([("type", s("text")), ("text", text_or_empty("text"))]), None, index);
                out.push(Event::TextStart { index: i });
            }
            Some("thinking") => {
                let block = obj([("type", s("thinking")), ("thinking", text_or_empty("thinking")), ("thinkingSignature", text_or_empty("signature"))]);
                let i = self.push_block(block, None, index);
                out.push(Event::ThinkingStart { index: i });
            }
            Some("redacted_thinking") => {
                let mut block = obj([("type", s("thinking")), ("thinking", s("[Reasoning redacted]"))]);
                if let Some(d) = cb.get("data").filter(|d| !matches!(d, Value::Null)) {
                    block.set("thinkingSignature", d.clone());
                }
                block.set("redacted", Value::Bool(true));
                let i = self.push_block(block, None, index);
                out.push(Event::ThinkingStart { index: i });
            }
            Some("tool_use") => {
                let name = str_at(cb, "name").unwrap_or("");
                let name = if self.is_oauth { from_claude_code_name(name, &self.tools) } else { name.to_owned() };
                let input = cb.get("input").filter(|v| !matches!(v, Value::Null)).cloned().unwrap_or_else(|| obj([]));
                let block = obj([("type", s("toolCall")), ("id", cb.get("id").cloned().unwrap_or(Value::Null)), ("name", s(name)), ("arguments", input)]);
                let i = self.push_block(block, Some(String::new()), index);
                out.push(Event::ToolCallStart { index: i });
            }
            _ => {}
        }
        Ok(())
    }

    fn on_block_delta(&mut self, ev: &Value, out: &mut Vec<Event>) {
        let index = ev.get("index").and_then(Value::as_f64).unwrap_or(0.0) as i64;
        let Some(delta) = ev.get("delta") else { return };
        let kind = str_at(delta, "type").unwrap_or("");
        let part = |k: &str| str_at(delta, k).unwrap_or("undefined").to_owned();
        let args_text = self.open.get(&index).and_then(|o| o.arguments.clone());
        let Some((i, block)) = self.block(index) else { return };
        let block_type = str_at(block, "type").map(str::to_owned);
        match (kind, block_type.as_deref()) {
            ("text_delta", Some("text")) => {
                let d = part("text");
                Self::append_str(block, "text", &d);
                out.push(Event::TextDelta { index: i, delta: d });
            }
            ("thinking_delta", Some("thinking")) => {
                let d = part("thinking");
                Self::append_str(block, "thinking", &d);
                out.push(Event::ThinkingDelta { index: i, delta: d });
            }
            ("input_json_delta", Some("toolCall")) if args_text.is_some() => {
                let d = part("partial_json");
                if let Some(o) = self.open.get_mut(&index) {
                    o.arguments.get_or_insert_with(String::new).push_str(&d);
                }
                out.push(Event::ToolCallDelta { index: i, delta: d });
            }
            ("signature_delta", Some("thinking")) => {
                let d = part("signature");
                Self::append_str(block, "thinkingSignature", &d);
            }
            _ => {}
        }
    }

    fn on_block_stop(&mut self, ev: &Value, out: &mut Vec<Event>) {
        let index = ev.get("index").and_then(Value::as_f64).unwrap_or(0.0) as i64;
        let Some(open) = self.open.remove(&index) else { return };
        let Some(block) = self.content().get_mut(open.content_index) else { return };
        let text = |b: &Value, k: &str| str_at(b, k).unwrap_or("").to_owned();
        match str_at(block, "type") {
            Some("text") => out.push(Event::TextEnd { index: open.content_index, content: text(block, "text") }),
            Some("thinking") => out.push(Event::ThinkingEnd { index: open.content_index, content: text(block, "thinking") }),
            Some("toolCall") if open.arguments.is_some() => {
                let (args, error) = parse_tool_call_arguments(open.arguments.as_deref().unwrap_or(""));
                block.set("arguments", args);
                if let Some(e) = error {
                    block.set("argumentsError", s(e));
                }
                out.push(Event::ToolCallEnd { index: open.content_index, tool_call: block.clone() });
            }
            _ => {}
        }
    }

    /// Applies one Anthropic stream event; an `Err` ends the stream with that message.
    pub fn apply(&mut self, ev: &Value) -> Result<Vec<Event>, String> {
        let mut out = Vec::new();
        match str_at(ev, "type") {
            Some("message_start") => self.on_message_start(ev),
            Some("content_block_start") => self.on_block_start(ev, &mut out)?,
            Some("content_block_delta") => self.on_block_delta(ev, &mut out),
            Some("content_block_stop") => self.on_block_stop(ev, &mut out),
            Some("message_delta") => self.on_message_delta(ev)?,
            _ => {}
        }
        Ok(out)
    }

    /// Checks after the stream ends; mirrors the order of pi's post-loop `throw`s.
    pub fn finish(&mut self) -> Result<Event, String> {
        match str_at(&self.output, "stopReason") {
            Some("pending") => return Err("Anthropic stream ended without a stop reason".into()),
            Some("aborted" | "error") => {
                let message = str_at(&self.output, "errorMessage").filter(|m| !m.is_empty()).unwrap_or("An unknown error occurred");
                return Err(message.to_owned());
            }
            _ => {}
        }
        if let Some(list) = self.transformations.take().filter(|l| !l.is_empty()) {
            let items: Vec<Value> = list
                .iter()
                .map(|t| {
                    let mut item = obj([]);
                    for k in ["type", "path", "reason"] {
                        if let Some(v) = t.get(k).filter(|v| !matches!(v, Value::Null)) {
                            item.set(k, v.clone());
                        }
                    }
                    item
                })
                .collect();
            let diag = obj([("type", s("anthropic_input_transformations")), ("timestamp", num(now_ms())), ("details", obj([("transformations", Value::Array(items))]))]);
            self.output.set("diagnostics", Value::Array(vec![diag]));
        }
        Ok(Event::Done { reason: str_at(&self.output, "stopReason").unwrap_or("stop").to_owned(), message: self.output.clone() })
    }

    pub fn fail(&mut self, aborted: bool, message: &str) -> Event {
        let reason = if aborted { "aborted" } else { "error" };
        self.output.set("stopReason", s(reason));
        self.output.set("errorMessage", s(message));
        Event::Error { reason: reason.to_owned(), error: self.output.clone() }
    }
}

/// What the SSE layer hands over: a parsed event or the end-of-stream verdict, in pi's `iterateAnthropicEvents` order.
pub struct EventFilter {
    saw_start: bool,
    saw_end: bool,
}

impl EventFilter {
    pub fn new() -> Self {
        EventFilter { saw_start: false, saw_end: false }
    }

    pub fn accept(&mut self, sse: &super::super::sse::SseEvent) -> Result<Option<Value>, String> {
        const NAMES: [&str; 6] = ["message_start", "message_delta", "message_stop", "content_block_start", "content_block_delta", "content_block_stop"];
        if sse.event.as_deref() == Some("error") {
            return Err(sse.data.clone());
        }
        let name = sse.event.as_deref().unwrap_or("");
        if !NAMES.contains(&name) {
            return Ok(None);
        }
        match parse_json_with_repair(&sse.data) {
            Ok(ev) => {
                match str_at(&ev, "type") {
                    Some("message_start") => self.saw_start = true,
                    Some("message_stop") => self.saw_end = true,
                    _ => {}
                }
                Ok(Some(ev))
            }
            Err(e) => Err(format!("Could not parse Anthropic SSE event {}: {e}; data={}; raw={}", pad(name), sse.data, sse.raw.join("\\n"))),
        }
    }

    pub fn end(&self) -> Result<(), String> {
        if self.saw_start && !self.saw_end { Err("Anthropic stream ended before message_stop".into()) } else { Ok(()) }
    }
}
